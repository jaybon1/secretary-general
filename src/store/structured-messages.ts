/**
 * Messages kept as the fields they were made from (table structured_messages, store/schema.ts migration 27). The first kind
 * is the answer tool's drafts (answer-compose/): one row per call, the last one of a turn being the draft the answer is
 * to be. The Stop hook settles it once the turn ends: markdown emptied when the answer that went out is the draft (the
 * conversation row raw_log_id holds the text), kept when it went out otherwise.
 */
import type { DatabaseSync } from 'node:sqlite';
import { QUEUED_PREFIX } from './conversation-log.ts';

export const MESSAGE_KINDS = ['secretary_answer'] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export interface StructuredMessage {
  id: number;
  kind: MessageKind;
  schema_version: number;
  session_id: string | null;
  turn_id: string | null;
  raw_log_id: number | null;
  source: string;
  json: string;
  markdown: string | null;
  created_at: string;
}

export function addStructuredMessage(
  db: DatabaseSync,
  m: { kind: MessageKind; schemaVersion: number; sessionId: string | null; turnId: string | null; source: string; json: unknown; markdown: string },
): number {
  const r = db
    .prepare('INSERT INTO structured_messages (kind, schema_version, session_id, turn_id, source, json, markdown, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(m.kind, m.schemaVersion, m.sessionId, m.turnId, m.source, JSON.stringify(m.json), m.markdown, new Date().toISOString());
  return Number(r.lastInsertRowid);
}

/** The last message of a kind made for one of a session's turns, at or after `since` (an ISO time; '' for any). */
export function lastStructuredMessage(db: DatabaseSync, kind: MessageKind, sessionId: string, turnIds: readonly string[], since = ''): StructuredMessage | undefined {
  if (!turnIds.length) return undefined;
  return db
    .prepare(`SELECT * FROM structured_messages WHERE kind = ? AND session_id = ? AND turn_id IN (${turnIds.map(() => '?').join(', ')}) AND created_at >= ? ORDER BY id DESC LIMIT 1`)
    .get(kind, sessionId, ...turnIds, since) as unknown as StructuredMessage | undefined;
}

/** Once the turn ended: the conversation row the answer went into, and the markdown emptied when the answer was the draft. */
export function settleStructuredMessage(db: DatabaseSync, id: number, v: { rawLogId?: number | null; same: boolean }): void {
  db.prepare(`UPDATE structured_messages SET raw_log_id = coalesce(?, raw_log_id)${v.same ? ", markdown = ''" : ''} WHERE id = ?`).run(v.rawLogId ?? null, id);
}

/** Whether an answer's kept fields say what was done with the user's words (user_words, or a user answer item's handled). */
function dealtWithWords(json: string): boolean {
  try {
    const j = JSON.parse(json) as { user_words?: { saved?: unknown[]; not_saved?: unknown }; handled?: Array<{ saved?: unknown[]; not_saved?: unknown }> };
    return !!(j.user_words?.saved?.length || j.user_words?.not_saved || j.handled?.some((h) => h.saved?.length || h.not_saved));
  } catch {
    return false;
  }
}

/**
 * The user rows among `rows` whose turn the answer tool settled with the user's words dealt with (saved, or why not):
 * an answer draft tied to a row of the same session after the user row and before the session's next prompt (a word
 * typed during the turn is not one). The memory consolidation looks again only at the other rows' decisions (the user's
 * call, 2026-12-01: the secretary already said, in that turn, what each of those words left).
 */
export function composedUserRows(db: DatabaseSync, rows: ReadonlyArray<{ id: number; session_id: string; role: string }>): Set<number> {
  const out = new Set<number>();
  const next = db.prepare(`SELECT min(id) AS id FROM raw_log WHERE session_id = ? AND role = 'user' AND id > ? AND substr(content, 1, ?) != ?`);
  const drafts = db.prepare(`SELECT json FROM structured_messages WHERE kind = 'secretary_answer' AND session_id = ? AND raw_log_id > ? AND raw_log_id < ?`);
  for (const r of rows) {
    if (r.role !== 'user') continue;
    const bound = (next.get(r.session_id, r.id, QUEUED_PREFIX.length, QUEUED_PREFIX) as { id: number | null } | undefined)?.id ?? Number.MAX_SAFE_INTEGER;
    if ((drafts.all(r.session_id, r.id, bound) as Array<{ json: string }>).some((d) => dealtWithWords(d.json))) out.add(r.id);
  }
  return out;
}

/**
 * What the answer tool added to its fields as the answer shows them, kept in the json beside the fields (`shown`, schema 7):
 * the questions' labels in order, and the steps of "다음 행동 및 순서" as written (the remaining-questions step first, a wait
 * step in the program's words). The secretary cannot pass it (the tool's input is strict).
 */
export interface ShownValues {
  labels: string[];
  steps: string[];
}

/** The last answer as its kept fields have it: the conclusion, the questions asked (label and short name), the closing steps. */
export interface AnswerFields {
  conclusion: string;
  questions: Array<{ label: string; short: string }>;
  steps: string[];
}

/**
 * The fields of the answer that went out as a conversation row (the draft the Stop hook tied to it); undefined when none is
 * tied to it (an answer made without the answer tool, a CLI with no hooks) or the kept fields have no `shown` (before schema 7).
 */
export function answerFieldsOf(db: DatabaseSync, rawLogId: number): AnswerFields | undefined {
  const row = db.prepare("SELECT json FROM structured_messages WHERE kind = 'secretary_answer' AND raw_log_id = ? ORDER BY id DESC LIMIT 1").get(rawLogId) as { json: string } | undefined;
  if (!row) return undefined;
  try {
    const j = JSON.parse(row.json) as { conclusion?: unknown; questions?: Array<{ short?: unknown }>; shown?: ShownValues };
    if (typeof j.conclusion !== 'string' || !Array.isArray(j.shown?.steps) || !Array.isArray(j.shown?.labels)) return undefined;
    const labels = j.shown.labels;
    return {
      conclusion: j.conclusion,
      questions: (j.questions ?? []).map((q, i) => ({ label: String(labels[i] ?? '?'), short: String(q.short ?? '') })),
      steps: j.shown.steps.map(String),
    };
  } catch {
    return undefined;
  }
}

export function getStructuredMessage(db: DatabaseSync, id: number): StructuredMessage | undefined {
  return db.prepare('SELECT * FROM structured_messages WHERE id = ?').get(id) as unknown as StructuredMessage | undefined;
}
