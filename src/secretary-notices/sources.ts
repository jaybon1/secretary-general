/**
 * The records that are files, read into rows of the secretary's notices (notices.ts) by the hooks: the DB backup's run
 * lines (db-backup.jsonl, core/backup-record.ts) and the hook failures (hook-errors.jsonl, core/hook-errors.ts). The files
 * stay: the dashboard and a look into a cause read them. What was told is the rows' status and, for a file read line by
 * line, how far it was read (secretary_notice_cursors), no longer a mark of its own in meta or beside the file; the old
 * marks are read once when the first row of their source is made, then dropped, so nothing told before is told again.
 *
 * - DB backup gone stale: one row per stale run line, waiting for the user's "seen" (needs_ack); none while one is open.
 * - Hook failures: each Stop hook failure (the next question is the first place it can be told), the same failure
 *   REPEAT_COUNT times in a week (waits for "seen"; one open row per failure), and at session start the count of all
 *   failures since the last count (attached once).
 * - The stalled jobs' lines the prompt hook had not told before the table (job-stalls.seen): rows once, then the file goes.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BACKUP_TOLD_KEY, backupStale } from '../core/backup-record.ts';
import { besideHookErrors, HOOK_ERRORS_TOLD_KEY, readHookErrorLines, REPEAT_WINDOW_MS, STOP_PENDING_NAME, stopFailureText, summarizeHookErrors } from '../core/hook-errors.ts';
import { NOTICE_SOURCE } from '../core/names.ts';
import { readJsonFile } from '../core/json-file.ts';
import type { Store } from '../store/store.ts';
import { formatStall, LEGACY_SEEN_FILE, readStallsFrom, stallsDir, WAKE_STREAK } from '../workspace/job-stalls.ts';

/** The hook-failure rows are told by kind: the dedupe key starts with it (render.ts picks the words by it). */
export const HOOK_ERROR_KINDS = ['stop', 'repeat', 'summary'] as const;
export type HookErrorKind = (typeof HOOK_ERROR_KINDS)[number];
export const hookErrorKind = (dedupeKey: string | null): HookErrorKind => (HOOK_ERROR_KINDS.find((k) => dedupeKey?.startsWith(`${k}:`)) ?? 'summary');

/** The cursor of the per-question reading (Stop failures, repeats) and of the session-start count. */
const HOOK_CURSOR = NOTICE_SOURCE.hookError;
const HOOK_SUMMARY_CURSOR = `${NOTICE_SOURCE.hookError}:summary`;

const isOpen = (status: string, needsAck: number) => status === 'pending' || (status === 'seen' && needsAck === 1);

/** A stale DB backup: one row per newest run line, none while an earlier one is not acked. Returns the row id added. */
export function syncBackup(store: Store, now = Date.now()): number | null {
  const stale = backupStale(now);
  if (!stale) return null;
  const legacy = store.getMeta(BACKUP_TOLD_KEY);
  const rows = store.listNotices({ source: NOTICE_SOURCE.dbBackup, limit: 20 });
  if (rows.some((r) => isOpen(r.status, r.needs_ack))) return null;
  // Told before the table (the old mark is this run line): kept as seen and acked, not told again.
  const told = legacy === stale.lastAt;
  if (legacy !== undefined) store.deleteMeta(BACKUP_TOLD_KEY);
  const r = store.addNotice({
    kind: 'notify',
    source: NOTICE_SOURCE.dbBackup,
    title: 'DB 백업 밀림',
    body: stale.text,
    needsAck: true,
    dedupeKey: `run:${stale.lastAt}`,
    ...(told ? { status: 'acked' as const } : {}),
  });
  return r.added && !told ? r.notice.id : null;
}

const hashOf = (text: string) => crypto.createHash('sha1').update(text).digest('hex').slice(0, 10);

/**
 * Hook failures since the cursor. Every question: each Stop failure and each repeating failure (an open repeat row of the
 * same failure is not doubled). At session start also the count since the last count. Returns the row ids added.
 */
export function syncHookErrors(store: Store, o: { sessionStart?: boolean; now?: number } = {}): number[] {
  const now = o.now ?? Date.now();
  const lines = readHookErrorLines();
  const added: number[] = [];
  const add = (n: Parameters<Store['addNotice']>[0]) => {
    const r = store.addNotice(n);
    if (r.added && r.notice.status === 'pending') added.push(r.notice.id);
  };
  let cursor = store.noticeCursor(HOOK_CURSOR);
  if (cursor === undefined) {
    // The first reading after the table came: the lines before now were told the old way; only the Stop failures the old
    // file still held for a next question become rows.
    cursor = lines.at(-1)?.at ?? new Date(now).toISOString();
    const pendingFile = besideHookErrors(STOP_PENDING_NAME);
    const pending = readJsonFile<Record<string, { at: string; whole: boolean; parts: string[]; error: string }>>(pendingFile) ?? {};
    for (const p of Object.values(pending)) {
      if (!p || typeof p.at !== 'string') continue;
      add({ kind: 'notify', source: NOTICE_SOURCE.hookError, title: 'Stop 훅 실패', body: stopFailureText({ at: p.at, local: '', hook: 'stop', error: p.error, cwd: '', ...(p.whole ? {} : { part: p.parts.join(', ') }) }), dedupeKey: `stop:${p.at}` });
    }
    fs.rmSync(pendingFile, { force: true });
    store.setNoticeCursor(HOOK_CURSOR, cursor);
  }
  const fresh = lines.filter((l) => l.at > cursor!);
  for (const l of fresh.filter((x) => x.hook === 'stop')) add({ kind: 'notify', source: NOTICE_SOURCE.hookError, title: 'Stop 훅 실패', body: stopFailureText(l), dedupeKey: `stop:${l.at}` });
  if (fresh.length) {
    const open = store.listNotices({ source: NOTICE_SOURCE.hookError, limit: 200 }).filter((r) => r.status !== 'acked' && r.dedupe_key?.startsWith('repeat:'));
    for (const rep of summarizeHookErrors(fresh, lines, now).repeats) {
      const h = hashOf(rep.key);
      if (open.some((r) => r.dedupe_key!.startsWith(`repeat:${h}:`))) continue;
      add({ kind: 'notify', source: NOTICE_SOURCE.hookError, title: '같은 훅 실패 되풀이', body: rep.text, needsAck: true, dedupeKey: `repeat:${h}:${fresh.at(-1)!.at}` });
    }
    store.setNoticeCursor(HOOK_CURSOR, fresh.map((l) => l.at).sort().at(-1)!);
  }
  if (o.sessionStart) {
    const legacy = store.getMeta(HOOK_ERRORS_TOLD_KEY);
    const since = store.noticeCursor(HOOK_SUMMARY_CURSOR) ?? legacy ?? new Date(now - REPEAT_WINDOW_MS).toISOString();
    if (legacy !== undefined) store.deleteMeta(HOOK_ERRORS_TOLD_KEY);
    const counted = lines.filter((l) => l.at > since);
    if (counted.length) {
      const newest = counted.map((l) => l.at).sort().at(-1)!;
      const { head } = summarizeHookErrors(counted, lines, now);
      add({ kind: 'notify', source: NOTICE_SOURCE.hookError, title: '지난번 알린 뒤 훅 실패', body: head, dedupeKey: `summary:${newest}` });
      store.setNoticeCursor(HOOK_SUMMARY_CURSOR, newest);
    } else if (!store.noticeCursor(HOOK_SUMMARY_CURSOR)) store.setNoticeCursor(HOOK_SUMMARY_CURSOR, since);
  }
  return added;
}

/** The stalled jobs' lines not told before the notices table (job-stalls.seen beside the file): rows once, then the mark goes. */
export function adoptLegacyStalls(store: Store, dir = stallsDir()): number[] {
  const seenFile = path.join(dir, LEGACY_SEEN_FILE);
  if (!fs.existsSync(seenFile)) return [];
  let seen = 0;
  try {
    seen = Number(fs.readFileSync(seenFile, 'utf8').trim()) || 0;
  } catch {}
  const added: number[] = [];
  for (const r of readStallsFrom(seen, dir).records) {
    const n = store.addNotice({ kind: 'notify', source: NOTICE_SOURCE.jobStall, title: stallTitle(r.streak), body: formatStall(r), dedupeKey: `stall:${r.at}:${r.key}` });
    if (n.added) added.push(n.notice.id);
  }
  fs.rmSync(seenFile, { force: true });
  return added;
}

/** A stall row's title. */
export const stallTitle = (streak: number) => (streak >= WAKE_STREAK ? `작업 멈춤: 같은 작업 ${streak}번 연달아` : '작업 멈춤');

/** Every file record read into rows, as the prompt hook runs it (sessionStart: the session-start hook, with the count). */
export function syncFileSources(store: Store, o: { sessionStart?: boolean; now?: number } = {}): void {
  syncBackup(store, o.now);
  syncHookErrors(store, o);
  adoptLegacyStalls(store);
}

