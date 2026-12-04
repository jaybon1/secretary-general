/**
 * 기억(memories)과 핵심 프로필(profile)을 DB에 읽고 쓰는 함수들. 저장·무효 처리·검색 후보·의미 검색 벡터·주제 수를 다룬다.
 * Store(store/store.ts)가 이 함수들을 묶어 메서드로 내놓는다.
 */
import type { DatabaseSync } from 'node:sqlite';
import { BUDGET } from '../core/config.ts';
import { transaction } from './schema.ts';
import { assertNoThreat } from './injection-screen.ts';
import { userWords } from './user-title.ts';
import { estimateTokens } from '../core/token-estimate.ts';
import { ftsQuery, indexText, queryTerms } from './search-terms.ts';
import { nowIso } from '../core/kst-time.ts';
import { redactSecrets } from '../core/secret-mask.ts';
import { copyActionRow, setCloseKind, type CloseKind } from './memory-actions.ts';
import { cleanTag, tagList, TAGS_SHOWN_SQL, TAGS_SQL, TOPIC_SQL, TOPIC_TAG_SQL, trailingTagBracket } from './tag-names.ts';

export const MEMORY_KINDS = ['fact', 'preference', 'decision', 'event', 'action', 'person', 'note', 'summary'] as const;
/** Who decided what a memory says (migration 26): the user said it, the user picked it, the secretary recommended it, the secretary did it. */
export const MEMORY_ORIGINS = ['user_said', 'user_chose', 'assistant_proposed', 'assistant_did'] as const;
export type MemoryOrigin = (typeof MEMORY_ORIGINS)[number];
/** The short mark a memory line shows (memory/recall.ts formatMemory). */
export const ORIGIN_WORDS: Record<MemoryOrigin, string> = { user_said: '사용자가 말함', user_chose: '사용자가 고름', assistant_proposed: '비서가 권함', assistant_did: '비서가 함' };

/** A topic gets a summary memory once it has this many active memories. */
export const SUMMARY_MIN_MEMORIES = 10;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export interface Memory {
  id: number;
  kind: MemoryKind;
  content: string;
  /** Its tags in order, joined by spaces (the tag tables, migration 21): what the word index and the meaning vector read. */
  tags: string;
  /** Its tags in order, joined by ", ": what a line shows (tag-names.ts shownTags). From the database; a memory made in code has none. */
  tags_shown?: string;
  /** Its topic key (store/tag-names.ts topicKey): the first tag, or "비서/<second tag>"; '' without tags. */
  topic: string;
  importance: number;
  valid_from: string;
  valid_to: string | null;
  superseded_by: number | null;
  invalid_reason: string | null;
  source_session: string | null;
  source_log_id: number | null;
  created_at: string;
  last_accessed_at: string | null;
  access_count: number;
  /** Who decided it (migration 26); null when not known. Absent on a DB before migration 26. */
  origin?: MemoryOrigin | null;
  /** JSON array of the conversation rows it rests on besides source_log_id (carried from what it replaced); null when none. */
  evidence_log_ids?: string | null;
}

/**
 * Who decided a memory when the writer did not say (origin left out): a decision is the user's (picked when its quote is
 * a labelled answer like "b1 c1"), a memory written "비서가 … 권함" or "비서가 … 정해 진행" is the secretary's; null otherwise.
 */
export function guessOrigin(kind: MemoryKind, content: string, quote?: string): MemoryOrigin | null {
  // A decision holds what the user decided (the tools refuse one the secretary is said to have made), whatever else it mentions.
  if (kind === 'decision') return quote && /^\s*[a-z]{1,3}\d{1,2}\b/i.test(quote) ? 'user_chose' : 'user_said';
  if (/비서가\s[^.。]{0,80}?권(함|했|한다)/u.test(content)) return 'assistant_proposed';
  if (/비서가\s[^.。]{0,80}?정해\s?(진행|넣|줄|바꿨|했)/u.test(content)) return 'assistant_did';
  return null;
}

/** Every conversation row a memory rests on: its own row, then the rows carried from what it replaced, each once. */
export function evidenceOf(m: Pick<Memory, 'source_log_id' | 'evidence_log_ids'>): number[] {
  const extra = m.evidence_log_ids ? (JSON.parse(m.evidence_log_ids) as number[]) : [];
  return [...new Set([...(m.source_log_id !== null ? [m.source_log_id] : []), ...extra])];
}

export interface Profile {
  version: number;
  content: string;
  reason: string | null;
  tokens: number;
  created_at: string;
}

export interface NewMemory {
  kind: MemoryKind;
  content: string;
  tags?: string[];
  importance?: number;
  validFrom?: string;
  /** Ids of memories this one replaces; they are invalidated, not deleted. */
  supersedes?: number[];
  sourceSession?: string;
  sourceLogId?: number;
  /** Who decided it (migration 26). */
  origin?: MemoryOrigin | null;
  /** How the to-do memories among `supersedes` are closed (action_closes); other kinds are left as they are. */
  closeAs?: { kind: CloseKind; by: string };
  /**
   * The highest memory id the caller's duplicate check saw. If another writer saved a memory
   * since, the insert is refused with MemoryRaceError so the caller checks again (optimistic lock).
   */
  expectMaxId?: number;
}

/** Another writer saved a memory between the caller's duplicate check and its insert. */
export class MemoryRaceError extends Error {}

// ---- tags (the tag tables, migration 21) ------------------------------------

const withTagTables = new WeakSet<DatabaseSync>();
/** Whether this DB has the tag tables (a DB before migration 21 still keeps the tags in memories.tags: tests of old migrations write there). */
function tagTables(db: DatabaseSync): boolean {
  if (withTagTables.has(db)) return true;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_tags'").get()) return false;
  withTagTables.add(db);
  return true;
}

/** Every column of memory row `a` as Memory has them. */
const MEMORY_COLS = (a = 'm') => `${a}.*, ${TAGS_SQL(a)} AS tags, ${TAGS_SHOWN_SQL(a)} AS tags_shown, ${TOPIC_SQL(a)} AS topic`;
/** Rows whose topic key is `?` (a topic tag alone also takes in a split topic's memories: list_memories topic '비서'). */
const TOPIC_WHERE = (a = 'm') => `? IN (${TOPIC_SQL(a)}, ${TOPIC_TAG_SQL(a)})`;

/**
 * Sets a memory's tags (cleaned, in order, the first its topic), each name read as the name it is an alias of. Done in the
 * caller's transaction. Returns the names kept, in order.
 */
function writeTags(db: DatabaseSync, memoryId: number, tags: readonly string[]): string[] {
  db.prepare('DELETE FROM memory_tags WHERE memory_id = ?').run(memoryId);
  const add = db.prepare('INSERT INTO tags (name, created_at) VALUES (?, ?) ON CONFLICT (name) DO NOTHING');
  const get = db.prepare('SELECT t.id, t.name, a.id AS alias_id, a.name AS alias_name FROM tags t LEFT JOIN tags a ON a.id = t.alias_of WHERE t.name = ?');
  const link = db.prepare('INSERT INTO memory_tags (memory_id, tag_id, position, is_topic) VALUES (?, ?, ?, ?)');
  const now = nowIso();
  const kept: string[] = [];
  const ids = new Set<number>();
  for (const name of tagList(tags)) {
    add.run(name, now);
    const r = get.get(name) as { id: number; name: string; alias_id: number | null; alias_name: string | null };
    const id = r.alias_id ?? r.id;
    if (ids.has(id)) continue;
    ids.add(id);
    link.run(memoryId, id, kept.length, kept.length === 0 ? 1 : 0);
    kept.push(r.alias_name ?? r.name);
  }
  return kept;
}


/** A memory's tags in order (the first its topic). */
export function tagsOf(db: DatabaseSync, memoryId: number): string[] {
  return (
    db.prepare('SELECT t.name FROM memory_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.memory_id = ? ORDER BY mt.position').all(memoryId) as Array<{ name: string }>
  ).map((r) => r.name);
}

/** Its word index entry made again from its content and tags, and its meaning vector dropped for the server to make again. */
function reindexInTx(db: DatabaseSync, memoryId: number): void {
  const m = db.prepare(`SELECT content, ${TAGS_SQL('m')} AS tags FROM memories m WHERE id = ?`).get(memoryId) as { content: string; tags: string } | undefined;
  if (!m) return;
  db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(memoryId);
  db.prepare('INSERT INTO memories_fts (rowid, terms) VALUES (?, ?)').run(memoryId, indexText(m.content, m.tags));
  db.prepare('DELETE FROM memory_vectors WHERE memory_id = ?').run(memoryId);
}

/**
 * The DB cleanup (memory/memory-cleanup.ts): a live memory's tags written again at the end of its content
 * (tag-names.ts trailingTagBracket) taken off, the bracket's other words kept as tags, indexed again. null when it has none.
 */
export function stripTrailingTags(db: DatabaseSync, memoryId: number): { content: string; tags: string[] } | null {
  return transaction(db, () => {
    const m = db.prepare('SELECT content FROM memories WHERE id = ? AND valid_to IS NULL').get(memoryId) as { content: string } | undefined;
    const tags = tagsOf(db, memoryId);
    const cut = m && trailingTagBracket(m.content, tags);
    if (!cut) return null;
    db.prepare('UPDATE memories SET content = ? WHERE id = ?').run(cut.content, memoryId);
    const kept = writeTags(db, memoryId, [...tags, ...cut.extra]);
    reindexInTx(db, memoryId);
    return { content: cut.content, tags: kept };
  });
}

/** Unlinks topic summaries from conversation rows (only the consolidation writes them; an old link step tied them to a chat). */
export function unlinkSummaries(db: DatabaseSync, ids: number[]): number {
  return transaction(db, () => {
    const stmt = db.prepare("UPDATE memories SET source_log_id = NULL, source_session = NULL WHERE id = ? AND kind = 'summary'");
    return ids.reduce((n, id) => n + Number(stmt.run(id).changes), 0);
  });
}

/** Live memories other than topic summaries with their topic tag and kind (memory/memory-pairs.ts groups close pairs by it). */
export function liveTopicTags(db: DatabaseSync): Array<{ id: number; kind: MemoryKind; topic: string }> {
  return db.prepare(`SELECT id, kind, ${TOPIC_TAG_SQL('m')} AS topic FROM memories m WHERE valid_to IS NULL AND kind != 'summary'`).all() as Array<{
    id: number;
    kind: MemoryKind;
    topic: string;
  }>;
}

/** Pairs of memories the consolidation has judged (memory_pair_checks), as "older:newer". */
export function checkedPairs(db: DatabaseSync): Set<string> {
  return new Set((db.prepare('SELECT older_id, newer_id FROM memory_pair_checks').all() as Array<{ older_id: number; newer_id: number }>).map((r) => `${r.older_id}:${r.newer_id}`));
}

export function recordPairCheck(db: DatabaseSync, olderId: number, newerId: number, verdict: string): void {
  db.prepare('INSERT OR REPLACE INTO memory_pair_checks (older_id, newer_id, verdict, checked_at) VALUES (?, ?, ?, ?)').run(olderId, newerId, verdict, nowIso());
}

/** The live memories each of these conversation rows gave (source_log_id), by row. */
export function memoriesFromRows(db: DatabaseSync, logIds: number[]): Map<number, number[]> {
  const out = new Map<number, number[]>();
  if (!logIds.length) return out;
  const rows = db
    .prepare(`SELECT id, source_log_id FROM memories WHERE valid_to IS NULL AND source_log_id IN (SELECT value FROM json_each(?)) ORDER BY id`)
    .all(JSON.stringify(logIds)) as Array<{ id: number; source_log_id: number }>;
  for (const r of rows) out.set(r.source_log_id, [...(out.get(r.source_log_id) ?? []), r.id]);
  return out;
}

/** Why the consolidation left an answer to a labelled question without a memory (memory/missed-answers.ts). */
export const ANSWER_REASON_KINDS = ['question_back', 'one_off', 'already_saved', 'changed_later'] as const;
export type AnswerReasonKind = (typeof ANSWER_REASON_KINDS)[number];
export interface AnswerReason {
  log_id: number;
  reason: AnswerReasonKind;
  /** already_saved: the memory that has it; changed_later: the memory of the later decision. */
  memory_id: number | null;
  set_at: string;
}

/** The reason left for an answer row (the last one counts: a run that looks again replaces it). */
export function setAnswerReason(db: DatabaseSync, logId: number, reason: AnswerReasonKind, memoryId: number | null): void {
  db.prepare('INSERT OR REPLACE INTO missed_answer_reasons (log_id, reason, memory_id, set_at) VALUES (?, ?, ?, ?)').run(logId, reason, memoryId, nowIso());
}

/** The reasons left for these answer rows, by row. */
export function answerReasons(db: DatabaseSync, logIds: number[]): Map<number, AnswerReason> {
  if (!logIds.length) return new Map();
  const rows = db
    .prepare('SELECT log_id, reason, memory_id, set_at FROM missed_answer_reasons WHERE log_id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(logIds)) as unknown as AnswerReason[];
  return new Map(rows.map((r) => [r.log_id, r]));
}

// ---- memories -------------------------------------------------------------

export function remember(db: DatabaseSync, input: NewMemory): { id: number; superseded: number[] } {
  return transaction(db, () => rememberInTx(db, input));
}

function rememberInTx(db: DatabaseSync, input: NewMemory): { id: number; superseded: number[] } {
  let content = redactSecrets(input.content.trim());
  if (!content) throw new Error('content is empty');
  assertNoThreat(content, '기억', userWords(db));
  let tags = tagList(input.tags);
  // Tags written again at the end of the content (" [텃밭 업무 3]") would show twice: taken off, their other words kept as tags.
  const bracket = trailingTagBracket(content, tags);
  if (bracket) {
    content = bracket.content;
    tags = tagList([...tags, ...bracket.extra]);
  }
  const now = nowIso();
  // Store every timestamp as UTC ISO so ordering and display stay consistent.
  const t = input.validFrom === undefined ? Date.parse(now) : Date.parse(input.validFrom);
  if (Number.isNaN(t)) throw new Error(`valid_from is not a date: ${input.validFrom}`);
  const validFrom = new Date(t).toISOString();

  if (input.expectMaxId !== undefined && maxMemoryId(db) > input.expectMaxId) {
    throw new MemoryRaceError(`memory saved by another writer after #${input.expectMaxId}`);
  }
  const tables = tagTables(db);
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO memories (kind, content, ${tables ? '' : 'tags, '}importance, valid_from, source_session, source_log_id, created_at)
       VALUES (?, ?, ${tables ? '' : '?, '}?, ?, ?, ?, ?)`,
    )
    .run(
      input.kind,
      content,
      ...(tables ? [] : [tags.join(' ')]),
      input.importance ?? 3,
      validFrom,
      input.sourceSession ?? null,
      input.sourceLogId ?? null,
      now,
    );
  const id = Number(lastInsertRowid);
  if (input.origin && originColumns(db)) db.prepare('UPDATE memories SET origin = ? WHERE id = ?').run(input.origin, id);
  const names = tables ? writeTags(db, id, tags) : tags;
  db.prepare('INSERT INTO memories_fts (rowid, terms) VALUES (?, ?)').run(id, indexText(content, names.join(' ')));

  const superseded: number[] = [];
  for (const oldId of input.supersedes ?? []) {
    if (oldId === id) continue;
    if (invalidateInTx(db, oldId, `superseded by #${id}`, id, now)) {
      superseded.push(oldId);
      if (input.closeAs) setCloseKind(db, oldId, input.closeAs.kind, input.closeAs.by);
    }
  }
  return { id, superseded };
}

/** What the consolidation's judge writes for one candidate (memory/consolidate-verdicts.ts applyPlan). */
export interface JudgedWrite {
  /** The new memory (the candidate, or what it adds to a memory it repeats), replacing its `supersedes`. */
  save?: NewMemory;
  /** Old memories replaced by an existing one that already says the candidate. */
  replaceWith?: { by: number; ids: number[] };
  /** Replaced memories whose other part still holds: that part becomes a memory of its own. */
  rests: Array<{ id: number; content: string }>;
  /**
   * The memory the saved one is a rewrite of (a pair's newer memory with the older one's still-true part merged in): its
   * to-do values and its decision quote go to the saved memory.
   */
  carryFrom?: number;
}

/**
 * The judge's writes in one transaction, so a replaced memory never ends without the part that still held (fix C4 of the
 * 2026-11-13 source review: many live memories hold several decisions, and one changing must not end the others). A
 * remainder takes the old memory's kind, tags, importance, valid_from, session and conversation row; the old one keeps
 * pointing at what replaced it (superseded_by) and its invalid_reason names the remainder, so the history reads both ways.
 */
export function rememberJudged(db: DatabaseSync, w: JudgedWrite): { saved?: number; superseded: number[]; rests: Array<{ old: number; id: number }> } {
  return transaction(db, () => {
    const superseded: number[] = [];
    let saved: number | undefined;
    if (w.save) {
      const r = rememberInTx(db, w.save);
      saved = r.id;
      superseded.push(...r.superseded);
      if (w.carryFrom !== undefined) {
        copyActionRow(db, w.carryFrom, saved);
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_quotes'").get())
          db.prepare('INSERT OR IGNORE INTO memory_quotes (memory_id, quote, status, log_id, line, checked_at) SELECT ?, quote, status, log_id, line, checked_at FROM memory_quotes WHERE memory_id = ?').run(saved, w.carryFrom);
      }
    }
    if (w.replaceWith) {
      const by = getMemory(db, w.replaceWith.by);
      if (by && by.valid_to === null) {
        for (const id of w.replaceWith.ids) if (id !== by.id && invalidateInTx(db, id, `superseded by #${by.id}`, by.id, nowIso())) superseded.push(id);
      }
    }
    const rests: Array<{ old: number; id: number }> = [];
    for (const r of w.rests) {
      const old = getMemory(db, r.id);
      // Only a memory this write replaced: one replaced by someone else meanwhile keeps its own history.
      if (!old || !superseded.includes(r.id)) continue;
      const { id } = rememberInTx(db, {
        kind: old.kind,
        content: r.content,
        tags: tagsOf(db, old.id),
        importance: old.importance,
        validFrom: old.valid_from,
        sourceSession: old.source_session ?? undefined,
        sourceLogId: old.source_log_id ?? undefined,
      });
      db.prepare(`UPDATE memories SET invalid_reason = invalid_reason || ? WHERE id = ?`).run(` · 바뀌지 않은 나머지 → #${id}`, r.id);
      // An action's remainder keeps its owner, due date and condition (memory-actions.ts).
      if (old.kind === 'action') copyActionRow(db, r.id, id);
      rests.push({ old: r.id, id });
    }
    return { saved, superseded, rests };
  });
}

export function maxMemoryId(db: DatabaseSync): number {
  return Number((db.prepare('SELECT max(id) AS n FROM memories').get() as { n: number | null }).n ?? 0);
}

/**
 * Active memories (summaries left out) among `ids` saved after `sinceIso`: the candidates
 * a new memory may be repeating.
 */
export function recentMemories(db: DatabaseSync, ids: number[], sinceIso: string): Memory[] {
  if (ids.length === 0) return [];
  return db
    .prepare(
      `SELECT ${MEMORY_COLS('m')} FROM memories m WHERE id IN (${ids.map(() => '?').join(',')})
       AND valid_to IS NULL AND kind != 'summary' AND created_at >= ? ORDER BY id`,
    )
    .all(...ids, sinceIso) as unknown as Memory[];
}

/** Marks a memory as no longer true. History is kept; it just stops being recalled. */
export function forget(db: DatabaseSync, id: number, reason: string, closeAs?: { kind: CloseKind; by: string }): boolean {
  return transaction(db, () => {
    const done = invalidateInTx(db, id, reason, null, nowIso());
    if (done && closeAs) setCloseKind(db, id, closeAs.kind, closeAs.by);
    return done;
  });
}

/**
 * Marks a memory as replaced by one already saved (`byId`, active): the memory consolidation's judge, when a memory
 * saved in the chat already says what the candidate says and an old one it changes or ends is still live.
 */
export function supersedeWith(db: DatabaseSync, id: number, byId: number): boolean {
  return transaction(db, () => {
    const by = db.prepare('SELECT valid_to FROM memories WHERE id = ?').get(byId) as { valid_to: string | null } | undefined;
    if (!by || by.valid_to !== null || id === byId) return false;
    return invalidateInTx(db, id, `superseded by #${byId}`, byId, nowIso());
  });
}

/**
 * Makes a memory live again after it was replaced or marked untrue by mistake (the memory consolidation's review: a wrong
 * replacement is undone), with how a to-do ended taken off. The evidence carried to its replacement stays there too.
 */
export function restoreMemory(db: DatabaseSync, id: number): boolean {
  return transaction(db, () => {
    const { changes } = db.prepare('UPDATE memories SET valid_to = NULL, invalid_reason = NULL, superseded_by = NULL WHERE id = ? AND valid_to IS NOT NULL').run(id);
    if (Number(changes) > 0) db.prepare('DELETE FROM action_closes WHERE memory_id = ?').run(id);
    return Number(changes) > 0;
  });
}

/**
 * A memory written again in its own row (the answer tool's memory action called again with the same key and new words:
 * answer-compose/memory-actions.ts): its kind, words, tags, importance, origin and valid_from as `input` has them, indexed
 * again with its vector dropped. Of what it replaces, one `input.supersedes` no longer names that this memory replaced is
 * made live again, and one newly named is replaced (`before`: what it replaced till now). Its conversation row stays.
 */
export function rewriteMemory(db: DatabaseSync, id: number, input: NewMemory, before: number[]): { superseded: number[]; revived: number[] } {
  return transaction(db, () => {
    const row = db.prepare('SELECT id FROM memories WHERE id = ?').get(id);
    if (!row) throw new Error(`기억 #${id}이 없음`);
    let content = redactSecrets(input.content.trim());
    if (!content) throw new Error('content is empty');
    assertNoThreat(content, '기억', userWords(db));
    let tags = tagList(input.tags);
    const bracket = trailingTagBracket(content, tags);
    if (bracket) {
      content = bracket.content;
      tags = tagList([...tags, ...bracket.extra]);
    }
    const sets = ['kind = ?', 'content = ?', 'importance = ?'];
    const params: Array<string | number | null> = [input.kind, content, input.importance ?? 3];
    if (input.validFrom !== undefined) {
      const t = Date.parse(input.validFrom);
      if (Number.isNaN(t)) throw new Error(`valid_from is not a date: ${input.validFrom}`);
      sets.push('valid_from = ?');
      params.push(new Date(t).toISOString());
    }
    if (originColumns(db)) {
      sets.push('origin = ?');
      params.push(input.origin ?? null);
    }
    if (!tagTables(db)) {
      sets.push('tags = ?');
      params.push(tags.join(' '));
    }
    db.prepare(`UPDATE memories SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
    if (tagTables(db)) writeTags(db, id, tags);
    reindexInTx(db, id);
    const want = new Set((input.supersedes ?? []).filter((x) => x !== id));
    const revived: number[] = [];
    for (const old of before) {
      if (want.has(old)) continue;
      const { changes } = db.prepare('UPDATE memories SET valid_to = NULL, invalid_reason = NULL, superseded_by = NULL WHERE id = ? AND superseded_by = ?').run(old, id);
      if (Number(changes) > 0) {
        db.prepare('DELETE FROM action_closes WHERE memory_id = ?').run(old);
        revived.push(old);
      }
    }
    const superseded = before.filter((x) => want.has(x) && !revived.includes(x));
    const now = nowIso();
    for (const old of want) {
      if (before.includes(old)) continue;
      if (invalidateInTx(db, old, `superseded by #${id}`, id, now)) {
        superseded.push(old);
        if (input.closeAs) setCloseKind(db, old, input.closeAs.kind, input.closeAs.by);
      }
    }
    return { superseded, revived };
  });
}

/** A memory's conversation row set when it has none (the Stop hook, for what the answer tool saved: by the row its quote or answer stands in). */
export function linkMemoryRow(db: DatabaseSync, id: number, logId: number, sessionId: string): boolean {
  return Number(db.prepare('UPDATE memories SET source_log_id = ?, source_session = ? WHERE id = ? AND source_log_id IS NULL').run(logId, sessionId, id).changes) > 0;
}

function invalidateInTx(db: DatabaseSync, id: number, reason: string, supersededBy: number | null, at: string): boolean {
  const { changes } = db
    .prepare(
      `UPDATE memories SET valid_to = ?, invalid_reason = ?, superseded_by = ?
       WHERE id = ? AND valid_to IS NULL`,
    )
    .run(at, reason, supersededBy, id);
  const done = Number(changes) > 0;
  if (done && supersededBy !== null) carryEvidence(db, id, supersededBy);
  return done;
}

const withOrigin = new WeakSet<DatabaseSync>();
/** Whether this DB has memories.origin and evidence_log_ids (migration 26; a test of an older migration has not). */
function originColumns(db: DatabaseSync): boolean {
  if (withOrigin.has(db)) return true;
  if (!db.prepare("SELECT 1 FROM pragma_table_info('memories') WHERE name = 'evidence_log_ids'").get()) return false;
  withOrigin.add(db);
  return true;
}

/**
 * The rows a replaced memory rested on go to the memory that replaced it (its evidence_log_ids), so a rewrite, a merge or
 * a restatement kept in its place never loses where its parts came from.
 */
function carryEvidence(db: DatabaseSync, fromId: number, toId: number): void {
  if (!originColumns(db)) return;
  const from = db.prepare('SELECT source_log_id, evidence_log_ids FROM memories WHERE id = ?').get(fromId) as Pick<Memory, 'source_log_id' | 'evidence_log_ids'> | undefined;
  const to = db.prepare('SELECT kind, source_log_id, evidence_log_ids FROM memories WHERE id = ?').get(toId) as Pick<Memory, 'kind' | 'source_log_id' | 'evidence_log_ids'> | undefined;
  // A topic summary rests on its topic's memories, not on rows.
  if (!from || !to || to.kind === 'summary') return;
  const own = to.source_log_id;
  const rows = [...new Set([...(to.evidence_log_ids ? (JSON.parse(to.evidence_log_ids) as number[]) : []), ...evidenceOf(from)])].filter((r) => r !== own).sort((a, b) => a - b);
  db.prepare('UPDATE memories SET evidence_log_ids = ? WHERE id = ?').run(rows.length ? JSON.stringify(rows) : null, toId);
}

export function getMemory(db: DatabaseSync, id: number): Memory | undefined {
  return db.prepare(`SELECT ${MEMORY_COLS('m')} FROM memories m WHERE id = ?`).get(id) as Memory | undefined;
}

export function listMemories(
  db: DatabaseSync,
  opts: { kind?: MemoryKind; topic?: string; includeInvalid?: boolean; limit?: number } = {},
): Memory[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (!opts.includeInvalid) where.push('valid_to IS NULL');
  if (opts.kind) {
    where.push('kind = ?');
    params.push(opts.kind);
  }
  if (opts.topic) {
    // The topic key ("텃밭", "비서/상황판"), or a topic tag alone.
    where.push(TOPIC_WHERE('m'));
    params.push(cleanTag(opts.topic));
  }
  const sql = `SELECT ${MEMORY_COLS('m')} FROM memories m ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
               ORDER BY id DESC LIMIT ?`;
  return db.prepare(sql).all(...params, opts.limit ?? 50) as unknown as Memory[];
}

/** Full-text candidates, best bm25 first. `rank` is FTS5 bm25 (lower = better). */
export function searchMemories(
  db: DatabaseSync,
  query: string,
  opts: { includeInvalid?: boolean; limit: number },
): Array<Memory & { rank: number }> {
  const match = ftsQuery(queryTerms(query));
  if (!match) return [];
  return db
    .prepare(
      `SELECT ${MEMORY_COLS('m')}, bm25(memories_fts) AS rank
       FROM memories_fts JOIN memories m ON m.id = memories_fts.rowid
       WHERE memories_fts MATCH ? ${opts.includeInvalid ? '' : 'AND m.valid_to IS NULL'}
       ORDER BY rank LIMIT ?`,
    )
    .all(match, opts.limit) as unknown as Array<Memory & { rank: number }>;
}

/** Document frequency of each term across all indexed memories, plus the corpus size. */
export function corpusStats(db: DatabaseSync, terms: string[]): { docCount: number; docFreq: Map<string, number> } {
  const docCount = Number((db.prepare('SELECT count(*) n FROM memories_fts').get() as { n: number }).n);
  const docFreq = new Map<string, number>();
  if (terms.length > 0) {
    const rows = db
      .prepare(`SELECT term, doc FROM memories_vocab WHERE term IN (${terms.map(() => '?').join(',')})`)
      .all(...terms) as Array<{ term: string; doc: number }>;
    for (const r of rows) docFreq.set(r.term, Number(r.doc));
  }
  return { docCount, docFreq };
}

export function memoriesWithoutVector(db: DatabaseSync, model: string): Array<{ id: number; content: string; tags: string }> {
  return db
    .prepare(
      `SELECT m.id, m.content, ${TAGS_SQL('m')} AS tags FROM memories m
       LEFT JOIN memory_vectors v ON v.memory_id = m.id AND v.model = ?
       WHERE v.memory_id IS NULL ORDER BY m.id`,
    )
    .all(model) as Array<{ id: number; content: string; tags: string }>;
}

/** Removes vectors left by an earlier model or embedding input. */
export function dropVectorsExcept(db: DatabaseSync, model: string): void {
  db.prepare('DELETE FROM memory_vectors WHERE model != ?').run(model);
}

export function saveVectors(db: DatabaseSync, model: string, rows: Array<{ id: number; vector: Float32Array }>): void {
  const stmt = db.prepare('INSERT OR REPLACE INTO memory_vectors (memory_id, model, vector) VALUES (?, ?, ?)');
  transaction(db, () => {
    for (const r of rows) stmt.run(r.id, model, new Uint8Array(r.vector.buffer, r.vector.byteOffset, r.vector.byteLength));
  });
}

/** Active memories per topic key (tag-names.ts topicKey), summaries not counted, with the topic's current summary id if any. */
export function topics(
  db: DatabaseSync,
): Array<{ topic: string; count: number; summaryId: number | null; summaryAt: string | null; latestAt: string }> {
  const rows = db
    .prepare(`SELECT id, kind, ${TOPIC_SQL('m')} AS topic, created_at FROM memories m WHERE valid_to IS NULL ORDER BY id`)
    .all() as Array<{ id: number; kind: string; topic: string; created_at: string }>;
  const by = new Map<string, { topic: string; count: number; summaryId: number | null; summaryAt: string | null; latestAt: string }>();
  for (const r of rows) {
    const topic = r.topic;
    if (!topic) continue;
    const t = by.get(topic) ?? { topic, count: 0, summaryId: null, summaryAt: null, latestAt: '' };
    if (r.kind === 'summary') {
      t.summaryId = r.id;
      t.summaryAt = r.created_at;
    } else {
      t.count++;
      if (r.created_at > t.latestAt) t.latestAt = r.created_at;
    }
    by.set(topic, t);
  }
  return [...by.values()].sort((a, b) => b.count - a.count);
}

/** Active memories of a topic key made after `after` (a summary's created_at), summaries left out, oldest first. */
export function newerInTopic(db: DatabaseSync, topic: string, after: string, limit: number): number[] {
  const t = cleanTag(topic);
  if (!t) return [];
  const rows = db
    .prepare(
      `SELECT id FROM memories m WHERE valid_to IS NULL AND kind != 'summary' AND created_at > ?
       AND ${TOPIC_SQL('m')} = ? ORDER BY id LIMIT ?`,
    )
    .all(after, t, limit) as Array<{ id: number }>;
  return rows.map((r) => r.id);
}

/**
 * The topic's memories that stopped holding after `after` (a topic summary's time): replaced or marked untrue since the
 * summary was written, so the summary may still say them (fix C11 of the 2026-11-13 source review; hindsight keeps
 * "retractions" apart from new memories because a vanished memory raises no "newer" mark). Summaries are left out.
 */
export function endedInTopic(db: DatabaseSync, topic: string, after: string, limit: number): Array<{ id: number; by: number | null }> {
  const t = cleanTag(topic);
  if (!t) return [];
  return (
    db
      .prepare(
        `SELECT id, superseded_by AS by FROM memories m WHERE valid_to IS NOT NULL AND valid_to > ? AND kind != 'summary'
         AND ${TOPIC_SQL('m')} = ? ORDER BY id LIMIT ?`,
      )
      .all(after, t, limit) as Array<{ id: number; by: number | null }>
  ).map((r) => ({ id: r.id, by: r.by }));
}

export function vectors(db: DatabaseSync, model: string, includeInvalid = false): Array<{ id: number; vector: Float32Array }> {
  const rows = db
    .prepare(
      `SELECT v.memory_id AS id, v.vector FROM memory_vectors v JOIN memories m ON m.id = v.memory_id
       WHERE v.model = ? ${includeInvalid ? '' : 'AND m.valid_to IS NULL'}`,
    )
    .all(model) as Array<{ id: number; vector: Uint8Array }>;
  return rows.map((r) => ({ id: r.id, vector: new Float32Array(r.vector.slice().buffer) })); // copy: the blob may not be 4-byte aligned
}

/**
 * What changes when the vectors of `model` change from outside (a memory's vector dropped to be made again, a model's
 * vectors dropped): their count and highest rowid. The semantic-search server keeps the vectors in memory and reads
 * them again only when this changes (it knows its own writes).
 */
export function vectorStamp(db: DatabaseSync, model: string): string {
  const r = db.prepare('SELECT count(*) AS n, coalesce(max(rowid), 0) AS top FROM memory_vectors WHERE model = ?').get(model) as { n: number; top: number };
  return `${r.n}:${r.top}`;
}

/** The ids of the memories that hold now (not replaced or marked untrue). */
export function liveMemoryIds(db: DatabaseSync): Set<number> {
  return new Set((db.prepare('SELECT id FROM memories WHERE valid_to IS NULL').all() as Array<{ id: number }>).map((r) => r.id));
}

export function touch(db: DatabaseSync, ids: number[]): void {
  if (ids.length === 0) return;
  const stmt = db.prepare('UPDATE memories SET last_accessed_at = ?, access_count = access_count + 1 WHERE id = ?');
  const now = nowIso();
  transaction(db, () => {
    for (const id of ids) stmt.run(now, id);
  });
}

/** Active memories saved in a session (linked by the Stop hook or /consolidate). */
export function sessionMemoryIds(db: DatabaseSync, sessionId: string): number[] {
  return (
    db.prepare('SELECT id FROM memories WHERE source_session = ? AND valid_to IS NULL ORDER BY id').all(sessionId) as Array<{ id: number }>
  ).map((r) => r.id);
}

/** Tags as the word index and the meaning vector read them: cleaned (tag-names.ts tagList) and joined by spaces. */
export function normalizeTags(tags: string[] | undefined): string {
  return tagList(tags).join(' ');
}

// ---- profile --------------------------------------------------------------

export function getProfile(db: DatabaseSync): Profile | undefined {
  return db.prepare('SELECT * FROM profile ORDER BY version DESC LIMIT 1').get() as Profile | undefined;
}

export function updateProfile(db: DatabaseSync, content: string, reason: string): Profile {
  const text = content.trim();
  assertNoThreat(text, '프로필', userWords(db));
  const tokens = estimateTokens(text);
  if (tokens > BUDGET.profileMax) {
    throw new Error(
      `profile is ~${tokens} tokens, over the ${BUDGET.profileMax}-token cap. ` +
        'Compress it: move details into memories and keep only what every conversation needs.',
    );
  }
  const now = nowIso();
  const { lastInsertRowid } = db
    .prepare('INSERT INTO profile (content, reason, tokens, created_at) VALUES (?, ?, ?, ?)')
    .run(text, reason, tokens, now);
  return { version: Number(lastInsertRowid), content: text, reason, tokens, created_at: now };
}
