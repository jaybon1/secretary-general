/**
 * One memory consolidation run, the same way whoever starts it: the idle jobs once talk has paused (idle/idle-jobs.ts,
 * by 'idle'), or the user's /consolidate (the consolidate skill runs `node src/cli.ts memory-consolidation
 * --detach`, by 'manual'). It runs as the staff member memory-consolidation (src/staff/memory-consolidation.json:
 * model, tools, time limit; its steps in the skill's references/procedure.md) in its own empty folder
 * (workspaces/_staff/memory-consolidation), through run-job -Staff memory-consolidation. Its report waits in the DB until "기억 정리 확인"
 * (memory/consolidate-notice.ts), with the counts of what it wrote under it (memory/consolidate-tally.ts: counted by the
 * program, not the model) and the answers to labelled questions it read that still have no memory (memory/missed-answers.ts);
 * a line per run goes to the folder's runs-<secretary id>.jsonl. It runs on the staff member's provider while the usage
 * guard lets work go there, else on another attached subscription with room (run-job -Account, staff/launch.ts
 * staffAccountArgs); with every one at the limit it does not start.
 *
 * Only one runs at a time: the start is claimed in one DB transaction (checked and recorded together), and a record
 * whose process is gone does not hold the next one off (staff/job-record.ts).
 *
 * In the memory-consolidation feature, not the idle jobs one: with the idle jobs turned off, /consolidate still runs.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertModelCallsAllowed } from '../core/no-model-calls.ts';
import { PROJECT_ROOT } from '../core/config.ts';
import { nowIso } from '../core/kst-time.ts';
import { scriptPath } from '../core/paths.ts';
import { finishJob, jobFailedWithin, jobRunning, readJob, type JobRecord } from '../staff/job-record.ts';
import { runJobScript, sessionIdOf, staffAccountArgs, stripSessionLine } from '../staff/launch.ts';
import { runAccount } from '../usage/subscription-routing.ts';
import { archiveStaffTranscripts } from '../staff/transcript-archive.ts';
import { transaction } from '../store/schema.ts';
import type { Store } from '../store/store.ts';
import { fixStaffFolder, readStaff, recordStaffRun, staffInstructions, type StaffConfig } from '../staff/staff.ts';
import { saveConsolidateReport, type ConsolidateReport } from './consolidate-notice.ts';
import { readTally, startTally, tallyLine, todoSection } from './consolidate-tally.ts';
import { missedAnswers, missedSection } from './missed-answers.ts';
import { CLI, STAFF } from '../core/names.ts';
import { topicLines } from './topic-summary.ts';
import { reviewSection } from './consolidate-review.ts';

export const CONSOLIDATE_STAFF = STAFF.memoryConsolidation;
const CONSOLIDATE_JOB_KEY = 'consolidate_job';

export type ConsolidateBy = 'idle' | 'manual';
export interface ConsolidateJob extends JobRecord {
  by?: ConsolidateBy;
}

const staff = (root = PROJECT_ROOT) => readStaff(CONSOLIDATE_STAFF, root);
/** A run may take the staff member's time limit; a record older than that (and a minute) is a dead one. */
const limitMs = (w: StaffConfig) => (w.timeoutMinutes + 1) * 60_000;

export function consolidateJob(store: Store): ConsolidateJob | undefined {
  return readJob<ConsolidateJob>(store, CONSOLIDATE_JOB_KEY);
}

export function consolidateRunning(store: Store, now = Date.now(), alive?: (pid: number) => boolean): boolean {
  return jobRunning(consolidateJob(store), limitMs(staff()), now, alive);
}

/** A run failed less than the staff member's retry wait ago (the idle tick does not hammer a broken setup). */
export function consolidateFailedRecently(store: Store, now = Date.now()): boolean {
  return jobFailedWithin(consolidateJob(store), (staff().retryAfterFailMinutes ?? 0) * 60_000, now);
}

/** The staff member's instructions (references/procedure.md of the consolidate skill). */
export function consolidatePrompt(root = PROJECT_ROOT): string {
  return staffInstructions(staff(root), root).trim();
}

/** The topic summary step's instructions, beside the procedure (references/topic-summary.md of the consolidate skill). */
export const TOPIC_SUMMARY_FILE = '.agents/skills/consolidate/references/topic-summary.md';
export function topicSummaryPrompt(root = PROJECT_ROOT): string {
  return staffInstructions({ ...staff(root), instructions: TOPIC_SUMMARY_FILE }, root).trim();
}
/** A list_topics line that asks for a summary to be written. */
const SUMMARY_DUE = /→ (새로 만듦|다시 씀)$/;

/**
 * Claims the start: in one transaction, nothing running → this run's record. Returns the record, or null when another
 * run holds it (its record is in `consolidateJob`).
 */
export function claimConsolidate(store: Store, by: ConsolidateBy, pid = process.pid, alive?: (pid: number) => boolean): ConsolidateJob | null {
  const limit = limitMs(staff());
  return transaction(store.db, () => {
    if (jobRunning(consolidateJob(store), limit, Date.now(), alive)) return null;
    const job: ConsolidateJob = { startedAt: nowIso(), pid, by };
    store.setJson(CONSOLIDATE_JOB_KEY, job);
    return job;
  });
}

export interface ConsolidateRun {
  /** null: another consolidation was running, nothing started. */
  report: ConsolidateReport | null;
  running?: ConsolidateJob;
}

/** One consolidation run (claimed first), its report saved for "기억 정리 확인". */
export async function runConsolidate(
  store: Store,
  by: ConsolidateBy = 'manual',
  run: (promptFile: string, w: StaffConfig) => Promise<string> = runConsolidateJob,
): Promise<ConsolidateRun> {
  const w = staff();
  const job = claimConsolidate(store, by);
  if (!job) return { report: null, running: consolidateJob(store) };
  const fromLogId = store.consolidatedThrough();
  // What this run writes is counted by its own memory server (memory/consolidate-tally.ts) and put under its report.
  startTally(store);
  const file = path.join(os.tmpdir(), `secretary-consolidate-${process.pid}.txt`);
  let report: ConsolidateReport;
  let sessionId: string | undefined;
  try {
    // Its folder and role (workspaces/_staff/memory-consolidation) are made here when missing, so a new install needs no step first.
    fixStaffFolder(w);
    fs.writeFileSync(file, consolidatePrompt(), 'utf8');
    const raw = await run(file, w);
    sessionId = sessionIdOf(raw);
    const out = stripSessionLine(raw);
    const through = store.consolidatedThrough();
    report =
      through > fromLogId
        ? { at: nowIso(), ok: true, by, text: out, fromLogId, throughLogId: through }
        : { at: nowIso(), ok: false, by, text: `정리 위치가 그대로다(#${fromLogId}). 정리 작업의 마지막 말: ${out.slice(0, 500)}`, fromLogId, throughLogId: through };
  } catch (err) {
    report = { at: nowIso(), ok: false, by, text: (err as Error).message, fromLogId, throughLogId: store.consolidatedThrough() };
  } finally {
    fs.rmSync(file, { force: true });
  }
  // The topic summaries in a run of their own (runTopicSummaryStep).
  if (report.ok) {
    const summaries = await runTopicSummaryStep(store, run, w);
    if (summaries) report.text += `\n\n${summaries}`;
  }
  const tally = readTally(store);
  report.text += `\n\n${tallyLine(tally)}`;
  // Rest to-dos to check and the run's look at the to-dos only words can tell (counted from the DB, not by the model).
  const todos = todoSection(store, tally);
  if (todos) report.text += `\n\n${todos}`;
  // What the review found and how the run answered (memory/consolidate-review.ts): a problem not taken is the secretary's to look at.
  const reviewed = reviewSection(tally);
  if (reviewed) report.text += `\n\n${reviewed}`;
  // Answers to labelled questions this run read that still have no memory after the model looked again
  // (memory/missed-answers.ts): listed and counted by the program for the secretary.
  if (report.throughLogId > fromLogId) {
    const missed = missedSection(missedAnswers(store, fromLogId, report.throughLogId));
    if (missed) report.text += `\n\n${missed}`;
  }
  const done = finishJob(store, CONSOLIDATE_JOB_KEY, job, report.ok, report.ok ? undefined : report.text.slice(0, 300));
  saveConsolidateReport(store, report);
  recordStaffRun(w, { at: report.at, by, ok: report.ok, fromLogId, throughLogId: report.throughLogId, ms: done.ms, pid: process.pid, ...(sessionId ? { sessionId } : {}) });
  // Claude Code removes transcripts after 30 days; a copy keeps a run's tool calls and verdicts to look at later.
  // The reviewer's sessions too (what it looked up before it judged), beside the review record (memory/consolidate-review.ts reviewLog).
  for (const who of [() => w, () => readStaff(STAFF.memoryReview)]) {
    try {
      archiveStaffTranscripts(who());
    } catch {}
  }
  return { report };
}

/**
 * The topic summaries in a run of their own, only when a topic is due (topicLines): the main run's long context made
 * each summary step cost as much as half the run (2026-11-22 measure), and most runs have no topic due. Returns the
 * report's lines for it ('' when no topic was due). Also run alone by the evaluation (memory-eval --summary-from).
 */
export async function runTopicSummaryStep(store: Store, run: (promptFile: string, w: StaffConfig) => Promise<string>, w = staff()): Promise<string> {
  if (!topicLines(store).some((l) => SUMMARY_DUE.test(l))) return '';
  const file = path.join(os.tmpdir(), `secretary-topic-summary-${process.pid}.txt`);
  try {
    fs.writeFileSync(file, topicSummaryPrompt(), 'utf8');
    const out = stripSessionLine(await run(file, w));
    return `주제 요약(따로 돈 단계):\n${out.trim()}`;
  } catch (err) {
    return `주제 요약 단계 실패: ${(err as Error).message.slice(0, 300)}`;
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/** On the staff member's provider, or another subscription with room when the usage guard holds it (staff/launch.ts staffAccountArgs). */
async function runConsolidateJob(promptFile: string, w: StaffConfig): Promise<string> {
  return runJobScript(['-Staff', CONSOLIDATE_STAFF, ...staffAccountArgs(w)], promptFile, w.timeoutMinutes * 60_000);
}

/**
 * Whether a consolidation could start now as far as usage goes: false when every subscription it may run on is at the
 * usage guard's limit (the idle jobs then wait, with no run and no failure recorded, and try again on a later tick).
 */
export function consolidateAccountFree(pick: (preferred: string) => string | null = (p) => runAccount(p)): boolean {
  return pick(staff().provider) !== null;
}

/**
 * /consolidate: starts the run in a detached process and returns at once. The child claims
 * the start itself; a run already going is told here and nothing is started.
 */
export function spawnConsolidate(store: Store): { started: boolean; pid?: number; running?: ConsolidateJob } {
  if (consolidateRunning(store)) return { started: false, running: consolidateJob(store) };
  assertModelCallsAllowed('consolidate');
  const child = spawn(process.execPath, ['--no-warnings', scriptPath('cli'), CLI.memoryConsolidation], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: PROJECT_ROOT,
  });
  child.unref();
  return { started: true, pid: child.pid };
}
