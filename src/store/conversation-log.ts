/**
 * 대화 기록(raw_log)을 읽고 쓰는 함수들. 대화 저장·검색, 세션별 앞뒤 대화, 기억 정리가 어디까지 읽었는지(정리 표시)를 다룬다.
 * Store(store/store.ts)가 이 함수들을 묶어 메서드로 내놓는다.
 */
import type { DatabaseSync } from 'node:sqlite';
import { transaction } from './schema.ts';
import { getMeta, setMeta } from './meta-usage.ts';
import { ftsQuery, indexText, queryTerms } from './search-terms.ts';

export interface LogEntry {
  id: number;
  session_id: string;
  message_uuid: string;
  role: 'user' | 'assistant';
  content: string;
  created_at: string;
}

/**
 * Front of a user row the person sent while the secretary was still working (a queued message the turn took in,
 * log/ingest-transcript.ts). Such a row is said inside a turn, so it does not start one: readers that count turns or
 * look for a turn's prompt pass it over.
 */
export const QUEUED_PREFIX = '[끼어든 말] ';
/** The front of the row the app's end-of-turn summary tool (…__wrap_up) left (log/transcript-entries.ts): a recap, not an answer. */
export const RECAP_PREFIX = '[턴 요약]';

/** Front of the user row a compaction leaves (the summary of the earlier talk): not something the person said. */
export const COMPACT_SUMMARY_PREFIX = 'This session is being continued from a previous conversation';

const CONSOLIDATED_KEY = 'consolidated_through_log_id';

/** Idempotent: entries already archived (same message_uuid) are skipped, and so are entries the user deleted (purged_log_ids). */
export function appendLog(db: DatabaseSync, entries: Array<Omit<LogEntry, 'id'>>): number {
  if (entries.length === 0) return 0;
  const insert = db.prepare(
    `INSERT OR IGNORE INTO raw_log (session_id, message_uuid, role, content, created_at)
     SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM purged_log_ids WHERE message_uuid = ?)`,
  );
  const index = db.prepare('INSERT INTO raw_log_fts (rowid, terms) VALUES (?, ?)');
  return transaction(db, () => {
    let added = 0;
    for (const e of entries) {
      const { changes, lastInsertRowid } = insert.run(e.session_id, e.message_uuid, e.role, e.content, e.created_at, e.message_uuid);
      if (Number(changes) === 0) continue;
      index.run(Number(lastInsertRowid), indexText(e.content));
      added++;
    }
    return added;
  });
}

export function searchLog(db: DatabaseSync, query: string, opts: { limit: number; sessionId?: string }): Array<LogEntry & { rank: number }> {
  const match = ftsQuery(queryTerms(query));
  if (!match) return [];
  const params: Array<string | number> = [match];
  let sessionFilter = '';
  if (opts.sessionId) {
    sessionFilter = 'AND l.session_id = ?';
    params.push(opts.sessionId);
  }
  return db
    .prepare(
      `SELECT l.*, bm25(raw_log_fts) AS rank
       FROM raw_log_fts JOIN raw_log l ON l.id = raw_log_fts.rowid
       WHERE raw_log_fts MATCH ? ${sessionFilter}
       ORDER BY rank LIMIT ?`,
    )
    .all(...params, opts.limit) as unknown as Array<LogEntry & { rank: number }>;
}

/**
 * Run after a turn is archived: the memories this session saved during the turn (`ids`, read from its transcript:
 * log/turn-memories.ts; created after its prompt and not yet linked) point at that prompt, so their source conversation
 * can be opened later. Only those: a memory another session or the memory consolidation saved meanwhile is not this turn's.
 */
export function linkTurnMemories(db: DatabaseSync, sessionId: string, ids: number[]): number {
  const wanted = [...new Set(ids.filter((i) => Number.isInteger(i) && i > 0))];
  if (!wanted.length) return 0;
  const prompt = db
    .prepare("SELECT id, created_at FROM raw_log WHERE session_id = ? AND role = 'user' AND substr(content, 1, ?) != ? ORDER BY id DESC LIMIT 1")
    .get(sessionId, QUEUED_PREFIX.length, QUEUED_PREFIX) as { id: number; created_at: string } | undefined;
  if (!prompt) return 0;
  const { changes } = db
    .prepare(`UPDATE memories SET source_log_id = ?, source_session = ? WHERE source_log_id IS NULL AND created_at >= ? AND id IN (${wanted.map(() => '?').join(', ')})`)
    .run(prompt.id, sessionId, new Date(Date.parse(prompt.created_at)).toISOString(), ...wanted);
  return Number(changes);
}

/** One logged row without its text: what lists of rows to delete show. */
export interface LogRowInfo {
  id: number;
  session_id: string;
  message_uuid: string;
  role: 'user' | 'assistant';
  chars: number;
  created_at: string;
}

/** Log rows of these transcript messages (a recap's derived uuid included), oldest first, without their text. */
export function logInfoByUuids(db: DatabaseSync, uuids: string[]): LogRowInfo[] {
  const get = db.prepare('SELECT id, session_id, message_uuid, role, length(content) AS chars, created_at FROM raw_log WHERE message_uuid IN (?, ?)');
  const rows = uuids.flatMap((u) => get.all(u, `${u}:recap`) as unknown as LogRowInfo[]);
  return [...new Map(rows.map((r) => [r.id, r])).values()].sort((a, b) => a.id - b.id);
}

/** Still-valid memories linked to these log entries, or among `ids`, with when they were saved. */
export function memoriesForRewind(db: DatabaseSync, logIds: number[], ids: number[]): Array<{ id: number; created_at: string }> {
  const byLog = db.prepare('SELECT id, created_at FROM memories WHERE source_log_id = ? AND valid_to IS NULL');
  const byId = db.prepare('SELECT id, created_at FROM memories WHERE id = ? AND valid_to IS NULL');
  const rows = [...logIds.flatMap((i) => byLog.all(i)), ...ids.flatMap((i) => byId.all(i))] as Array<{ id: number; created_at: string }>;
  return [...new Map(rows.map((r) => [r.id, r])).values()];
}

/**
 * Removes log entries for good (log/purge.ts deleteLogRows: rows the user deleted, or a branch a rewind abandoned) and
 * invalidates `forgetIds` in one transaction. The rows' identifiers go on purged_log_ids, so ingest never logs them
 * again. Memories, works and their history rows that pointed at a removed entry lose the link (the row is gone), and a decision's
 * quote copied from it is deleted with it (the user's words go where the user sent them).
 * raw_log ids are never handed out again (AUTOINCREMENT, migration 11), so no watermark needs to move.
 */
export function dropLogEntries(db: DatabaseSync, logIds: number[], forgetIds: number[], reason: string, at: string): { forgotten: number[] } {
  return transaction(db, () => {
    const invalidate = db.prepare('UPDATE memories SET valid_to = ?, invalid_reason = ?, superseded_by = NULL WHERE id = ? AND valid_to IS NULL');
    const forgotten = forgetIds.filter((id) => Number(invalidate.run(at, reason, id).changes) > 0);
    const block = db.prepare('INSERT OR REPLACE INTO purged_log_ids (message_uuid, log_id, session_id, purged_at) SELECT message_uuid, id, session_id, ? FROM raw_log WHERE id = ?');
    const unlinkMemory = db.prepare('UPDATE memories SET source_log_id = NULL WHERE source_log_id = ?');
    // Works and their history (migration 28; the main agenda's own table before it) keep their rows but lose the one they cited.
    const linked = ['works', 'work_events', 'main_agenda'].filter((t) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t));
    const unlinkWorks = linked.map((t) => db.prepare(`UPDATE ${t} SET source_log_id = NULL WHERE source_log_id = ?`));
    // A decision's quote of the user's words (migration 18) goes with the row it was copied from (none before that table).
    const quotes = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_quotes'").get();
    const dropQuote = quotes ? db.prepare('DELETE FROM memory_quotes WHERE log_id = ?') : null;
    // An action's marks (migration 19) keep their state but lose the row they cited.
    const actions = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_actions'").get();
    const unlinkActions = actions
      ? db.prepare('UPDATE memory_actions SET marked_log_id = CASE WHEN marked_log_id = ?1 THEN NULL ELSE marked_log_id END, done_log_id = CASE WHEN done_log_id = ?1 THEN NULL ELSE done_log_id END WHERE marked_log_id = ?1 OR done_log_id = ?1')
      : null;
    // The reason left for an answer without a memory (migration 23) goes with its row.
    const reasons = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'missed_answer_reasons'").get();
    const dropReason = reasons ? db.prepare('DELETE FROM missed_answer_reasons WHERE log_id = ?') : null;
    // An answer's draft (migration 27) holds the same text as its row: it goes with it.
    const drafts = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'structured_messages'").get();
    const dropDraft = drafts ? db.prepare('DELETE FROM structured_messages WHERE raw_log_id = ?') : null;
    const unindex = db.prepare('DELETE FROM raw_log_fts WHERE rowid = ?');
    const remove = db.prepare('DELETE FROM raw_log WHERE id = ?');
    for (const id of logIds) {
      block.run(at, id);
      unlinkMemory.run(id);
      for (const u of unlinkWorks) u.run(id);
      dropQuote?.run(id);
      unlinkActions?.run(id);
      dropReason?.run(id);
      dropDraft?.run(id);
      unindex.run(id);
      remove.run(id);
    }
    return { forgotten };
  });
}

/** The conversation around one log entry, within its session, oldest first. */
export function logAround(db: DatabaseSync, logId: number, before: number, after: number): LogEntry[] {
  const center = db.prepare('SELECT session_id FROM raw_log WHERE id = ?').get(logId) as { session_id: string } | undefined;
  if (!center) return [];
  const earlier = db
    .prepare('SELECT * FROM raw_log WHERE session_id = ? AND id < ? ORDER BY id DESC LIMIT ?')
    .all(center.session_id, logId, before) as unknown as LogEntry[];
  const rest = db
    .prepare('SELECT * FROM raw_log WHERE session_id = ? AND id >= ? ORDER BY id LIMIT ?')
    .all(center.session_id, logId, after + 1) as unknown as LogEntry[];
  return [...earlier.reverse(), ...rest];
}

/** The most recently active session other than `excludeId` (by its entries of `role`, when given), with that entry's time. */
export function lastOtherSession(db: DatabaseSync, excludeId?: string, role?: 'user' | 'assistant'): { session_id: string; last_at: string } | undefined {
  return db
    .prepare(`SELECT session_id, created_at AS last_at FROM raw_log WHERE session_id != ? ${role ? 'AND role = ?' : ''} ORDER BY id DESC LIMIT 1`)
    .get(...(role ? [excludeId ?? '', role] : [excludeId ?? ''])) as { session_id: string; last_at: string } | undefined;
}

/** Each of these sessions' newest conversation row time (sessions with none are left out). */
export function lastLogAtBySession(db: DatabaseSync, ids: string[]): Map<string, string> {
  if (!ids.length) return new Map();
  const rows = db
    .prepare(`SELECT session_id, max(created_at) AS last_at FROM raw_log WHERE session_id IN (${ids.map(() => '?').join(', ')}) GROUP BY session_id`)
    .all(...ids) as Array<{ session_id: string; last_at: string }>;
  return new Map(rows.map((r) => [r.session_id, r.last_at]));
}

/** The last `n` entries of a session (id or 8-char prefix), oldest first. */
export function sessionTail(db: DatabaseSync, sessionId: string, n: number, role?: 'user' | 'assistant'): LogEntry[] {
  const rows = db
    .prepare(`SELECT * FROM raw_log WHERE session_id LIKE ? ${role ? 'AND role = ?' : ''} ORDER BY id DESC LIMIT ?`)
    .all(...(role ? [`${sessionId}%`, role, n] : [`${sessionId}%`, n])) as unknown as LogEntry[];
  return rows.reverse();
}

/**
 * A session's last answer (id or 8-char prefix): its newest assistant row that is not the app's end-of-turn recap
 * (RECAP_PREFIX), which is logged after the answer and holds no labelled questions nor closing list.
 */
export function lastAnswer(db: DatabaseSync, sessionId: string): LogEntry | undefined {
  return db
    .prepare(`SELECT * FROM raw_log WHERE session_id LIKE ? AND role = 'assistant' AND substr(content, 1, ?) != ? ORDER BY id DESC LIMIT 1`)
    .get(`${sessionId}%`, RECAP_PREFIX.length, RECAP_PREFIX) as unknown as LogEntry | undefined;
}

/** A session's entries with id in (afterId, beforeId), oldest first. */
export function sessionBetween(db: DatabaseSync, sessionId: string, afterId: number, beforeId: number, role?: 'user' | 'assistant'): LogEntry[] {
  return db
    .prepare(`SELECT * FROM raw_log WHERE session_id LIKE ? AND id > ? AND id < ? ${role ? 'AND role = ?' : ''} ORDER BY id`)
    .all(...(role ? [`${sessionId}%`, afterId, beforeId, role] : [`${sessionId}%`, afterId, beforeId])) as unknown as LogEntry[];
}

/** When the newest log entry was written (any session), or undefined for an empty log. */
export function lastLogAt(db: DatabaseSync): string | undefined {
  return (db.prepare('SELECT max(created_at) AS t FROM raw_log').get() as { t: string | null }).t ?? undefined;
}

/** Every log entry after `logId`, across sessions, oldest first. */
export function logAfter(db: DatabaseSync, logId: number): LogEntry[] {
  return db.prepare('SELECT * FROM raw_log WHERE id > ? ORDER BY id').all(logId) as unknown as LogEntry[];
}

/** Log entries with id in (afterId, throughId], across sessions, oldest first. */
export function logRange(db: DatabaseSync, afterId: number, throughId: number): LogEntry[] {
  return db.prepare('SELECT * FROM raw_log WHERE id > ? AND id <= ? ORDER BY id').all(afterId, throughId) as unknown as LogEntry[];
}

/** The last log id written before `iso` (0 when none was). */
export function lastLogIdBefore(db: DatabaseSync, iso: string): number {
  return Number((db.prepare('SELECT coalesce(max(id), 0) AS n FROM raw_log WHERE created_at < ?').get(iso) as { n: number }).n);
}

// ---- consolidation watermark ----------------------------------------------

/** Log entries after the consolidation watermark, oldest first. */
export function unconsolidatedLog(db: DatabaseSync, limit: number): LogEntry[] {
  return db.prepare('SELECT * FROM raw_log WHERE id > ? ORDER BY id LIMIT ?').all(consolidatedThrough(db), limit) as unknown as LogEntry[];
}

export function consolidatedThrough(db: DatabaseSync): number {
  return Number(getMeta(db, CONSOLIDATED_KEY) ?? 0);
}

export function markConsolidated(db: DatabaseSync, throughLogId: number): void {
  if (throughLogId < consolidatedThrough(db)) {
    throw new Error(`watermark only moves forward (currently ${consolidatedThrough(db)})`);
  }
  setMeta(db, CONSOLIDATED_KEY, String(throughLogId));
}
