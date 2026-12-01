/**
 * The secretary's idle jobs: work done in the background once talk has paused, so no command or
 * waiting is needed. Windows Task Scheduler ('Secretary Idle Jobs (<secretary id>)',scripts/scheduled/install-scheduled-tasks.ps1 -Task idle-jobs)
 * runs `node src/cli.ts idle-jobs` every 5 minutes; it lives apart from every chat session
 * and the secretary server, so /clear, more talk or a server restart do not stop it.
 *
 *   - memory consolidation: run once CONSOLIDATE_MIN entries are waiting and talk has paused CONSOLIDATE_IDLE_MS, or the
 *     latest answer ended with "다음 행동 및 순서: 없음" and no prompt came since (memory/consolidate-notice.ts
 *     nothingNextMark: talk that goes on may never pause 30 minutes, and such an answer closes a topic). The run is
 *     the staff member memory-consolidation's (memory/consolidate-run.ts, the same one /consolidate
 *     starts): its report waits in the DB; the next answer carries one line asking the user to say "기억 정리 확인", and
 *     that prompt gets the report so the secretary goes through it with the user (memory/consolidate-notice.ts). It runs
 *     on a subscription the usage guard lets through (its staff member's, else another with room); with none, it waits.
 *
 *   - regular jobs: the user's list (this-secretary.local.json idle-jobs.regularJobs, `node src/cli.ts regular-job`), each
 *     with its own interval: a program step with no model first, a model step only when that asks for one, a report as a
 *     wake. Each job whose turn has come is started in a process of its own and marked running (regular-jobs.ts).
 *
 *   - calendar: the to-do summary's events fetched every 30 minutes whether talk paused or not, when a key is set
 *     (todo-summary/calendar.ts; no model).
 *
 *   - the secretary's notices: a wake nobody delivered, a failed wake once the usage guard lets it go (one more try, then
 *     the phone and the next question), a phone row whose push failed (secretary-notices/notices.ts noticeIdleTick).
 *
 *   - the works: a work going or waiting on the user with no history for long is told; a repeated work whose runs failed
 *     several times in a row is told and set to the user's turn (work-checks.ts, thresholds in work-checks.json).
 *
 *   - detached jobs' records: the folders of jobs started with -Detach (bg-jobs/<id>, scripts/lib/detached-job.ps1) that
 *     ended over BG_JOB_KEEP_MS ago are deleted (2026-11-17 the user's call: nobody looked at an ended one again).
 *
 * Each tick checks the DB only (no model) unless a job is due. A job records itself in meta while it
 * runs, so overlapping ticks (a consolidation can outlast 5 minutes) do not start it twice.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CONSOLIDATE_MARK_PREFIXES, CONSOLIDATE_STEP, nothingNextMark, type ConsolidateReport } from '../memory/consolidate-notice.ts';
import { consolidateAccountFree, consolidateFailedRecently, consolidateRunning, runConsolidate } from '../memory/consolidate-run.ts';
import { regularJobsTick } from './regular-jobs.ts';
import { NUDGED_PREFIX as CONTEXT_NUDGED_PREFIX } from '../hooks/context-size-nudge.ts';
import { pruneIngestOffsets } from '../log/ingest-transcript.ts';
import type { Store } from '../store/store.ts';
import { lastActivityMs } from '../log/catch-up.ts';
import { GUARD_SESSION_PREFIXES } from '../mistake-guards/stop-guard.ts';
import { calendarDue, fetchCalendar, type FetchRecord } from '../todo-summary/calendar.ts';
import { TODO_MARK_PREFIXES } from '../todo-summary/todo-summary.ts';
import { readJsonStrict } from '../core/json-file.ts';
import { pidAlive } from '../core/windows-process.ts';
import { noticeIdleTick } from '../secretary-notices/notices.ts';
import { TURN_SESSION_PREFIXES } from '../answer-compose/turns.ts';
import { LATER_SESSION_PREFIXES } from '../store/turn-later.ts';
import { OUTWARD_SESSION_PREFIXES } from '../outward-gate/gate.ts';
import { runWorkChecks } from './work-checks.ts';

export const CONSOLIDATE_IDLE_MS = 30 * 60 * 1000;
/** Entries waiting before an idle consolidation starts: the same count the /consolidate nudge steps by (consolidate-notice.ts). */
export const CONSOLIDATE_MIN = CONSOLIDATE_STEP;
/** "Tell this session once" marks of sessions quiet this long are dropped by the idle tick. */
const SESSION_MARK_KEEP_MS = 7 * 24 * 3600 * 1000;

export interface IdleDeps {
  now?: number;
  dirs?: string[];
  /** null: another consolidation was running and nothing started. */
  consolidate?: (store: Store) => Promise<ConsolidateReport | null>;
  /** The calendar fetch, when one is due (calendarDue); 'skipped' without a key. */
  fetchCalendar?: (store: Store) => Promise<FetchRecord | 'skipped'>;
  calendarDue?: (store: Store, now: number) => boolean;
  /** The detached jobs' records folder to tidy (cli: <this secretary's state folder>/bg-jobs); none given, none tidied. */
  bgJobsRoot?: string;
  /** Instead of the notices' tick (secretary-notices/notices.ts noticeIdleTick). */
  notices?: (store: Store) => Promise<string[]>;
  /** Instead of the works' look (work-checks.ts runWorkChecks). */
  workChecks?: (store: Store) => string[];
  /** Instead of the regular jobs' tick (regular-jobs.ts regularJobsTick). */
  regularJobs?: (store: Store) => string[];
  /** Whether a subscription the consolidation may run on is under the usage guard's limit (consolidate-run.ts consolidateAccountFree). */
  consolidateAccountFree?: () => boolean;
}

/** An ended detached job's records are kept this long after it ended. */
export const BG_JOB_KEEP_MS = 30 * 24 * 3600 * 1000;


/** The newest change in a folder (its files, or the folder itself when empty). */
function newestMs(dir: string): number {
  let ms = fs.statSync(dir).mtimeMs;
  for (const f of fs.readdirSync(dir)) {
    try {
      ms = Math.max(ms, fs.statSync(path.join(dir, f)).mtimeMs);
    } catch {}
  }
  return ms;
}

/**
 * Deletes the records of detached jobs that ended over `keepMs` ago; returns their ids. Ended means: exit.txt is there
 * (the launch script writes it last; ended when it was written), or job.json's process is gone without one (it died;
 * ended at the folder's last change). A job without exit.txt whose process is there, or without a readable pid, is
 * never touched: it may still be running.
 */
export function pruneBgJobs(root: string, now = Date.now(), keepMs = BG_JOB_KEEP_MS, alive: (pid: number) => boolean = pidAlive): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(root, e.name);
    try {
      const exit = path.join(dir, 'exit.txt');
      let ended: number;
      if (fs.existsSync(exit)) ended = fs.statSync(exit).mtimeMs;
      else {
        const pid = Number((readJsonStrict(path.join(dir, 'job.json')) as { pid?: unknown }).pid);
        if (!Number.isInteger(pid) || pid <= 0 || alive(pid)) continue;
        ended = newestMs(dir);
      }
      if (now - ended < keepMs) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(e.name);
    } catch {
      // Unreadable job.json, a file in use: kept, tried again next tick.
    }
  }
  return removed;
}

/** One tick: runs whatever is due and says what it did (for the log and a manual run). */
export async function runIdleJobs(store: Store, deps: IdleDeps = {}): Promise<string[]> {
  const now = deps.now ?? Date.now();
  // Housekeeping, DB only: marks of long-quiet sessions and read positions of deleted transcripts.
  store.pruneSessionMeta([...CONSOLIDATE_MARK_PREFIXES, CONTEXT_NUDGED_PREFIX, ...GUARD_SESSION_PREFIXES, ...TODO_MARK_PREFIXES, ...TURN_SESSION_PREFIXES, ...LATER_SESSION_PREFIXES, ...OUTWARD_SESSION_PREFIXES], SESSION_MARK_KEEP_MS, now);
  pruneIngestOffsets(store);
  const idle = now - lastActivityMs(store, deps.dirs);
  const did: string[] = [];
  if (deps.bgJobsRoot) {
    const gone = pruneBgJobs(deps.bgJobsRoot, now);
    if (gone.length) did.push(`bg-jobs-pruned ${gone.length}`);
  }
  // The secretary's notices: wakes nobody delivered, failed wakes once the usage guard lets them go, phone rows whose push
  // failed (secretary-notices/notices.ts). Before the consolidation, which can take minutes.
  try {
    did.push(...(await (deps.notices ?? ((s: Store) => noticeIdleTick(s)))(store)));
  } catch (err) {
    did.push(`notices-failed(${(err as Error).message.slice(0, 80)})`);
  }
  // The works: stalled ones told, a repeated work failing in a row told and set to the user's turn (work-checks.ts). DB only.
  try {
    did.push(...(deps.workChecks ?? ((s: Store) => runWorkChecks(s, { now })))(store));
  } catch (err) {
    did.push(`work-checks-failed(${(err as Error).message.slice(0, 80)})`);
  }
  // The regular jobs whose turn has come, each started in a process of its own (regular-jobs.ts): a long one holds up nothing here.
  try {
    did.push(...(deps.regularJobs ?? ((s: Store) => regularJobsTick(s, { now })))(store));
  } catch (err) {
    did.push(`regular-jobs-failed(${(err as Error).message.slice(0, 80)})`);
  }
  // First: it takes a second or two, and a consolidation below can take minutes.
  if ((deps.calendarDue ?? ((s: Store, n: number) => calendarDue(s, n)))(store, now)) {
    const r = await (deps.fetchCalendar ?? fetchCalendar)(store);
    if (r !== 'skipped') did.push(r.ok ? 'calendar' : 'calendar-failed');
  }
  const idleMin = Math.floor(idle / 60_000);
  const pending = store.stats().unconsolidated;
  // Which of the two let a consolidation start; the "없음" answer is named in the log line ('quiet' first: it was the only one before).
  const settled = idle >= CONSOLIDATE_IDLE_MS ? 'quiet' : nothingNextMark(store) ? 'nothing-next' : undefined;
  const due = settled && pending >= CONSOLIDATE_MIN && !consolidateRunning(store, now) && !consolidateFailedRecently(store, now);
  // Every subscription it may run on at the usage guard's limit: it waits (no run, no failure), a later tick tries again.
  if (due && !(deps.consolidateAccountFree ?? (() => consolidateAccountFree()))()) did.push('consolidate-waits-usage');
  else if (due) {
    const report = await (deps.consolidate ?? (async (s: Store) => (await runConsolidate(s, 'idle')).report))(store);
    const word = report === null ? 'consolidate-already-running' : report.ok ? 'consolidate' : 'consolidate-failed';
    did.push(settled === 'nothing-next' ? `${word} (after-nothing-next)` : word);
  }
  if (did.length) store.logUsage('idle_jobs', 0, { did, idleMin, pending });
  return did.length ? did : [`할 일 없음 (대화 멈춘 지 ${idleMin}분, 정리 대기 ${pending}건)`];
}
