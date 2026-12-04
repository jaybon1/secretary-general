/**
 * The open questions the secretary asked (label + text, kept in the session_questions table: one open row per label and
 * one closed row per label, store/schema.ts migration 27), carried across secretary sessions:
 * read from each answer by the Stop hook, relabelled A, B, … for a new session. The pointers to the previous
 * session are in situation-board-notice.ts, the going works in workspace/watch-check.ts.
 *
 * Also the question labels per session (once their own file): the next free label is counted here so the secretary never
 * has to. A new session (or /clear, which starts one) begins after the open questions it carried over, relabelled A, B, …
 * (carryOverQuestions); a compaction keeps the session, so labels go on where they were. The Stop hook reads the
 * "X. …?" question lines (also "X(note). …?") of each turn's text; the prompt hook says the next label, after every
 * label the session asked with.
 */
import type { Store } from './store.ts';
import { atomic } from './schema.ts';
import { TAG } from '../core/names.ts';

/** How far the Stop hook has read the conversation into the list (the last answer's log id). */
const CURSOR_KEY = 'open_questions_cursor';
/** Who asks and who is to answer the questions this file keeps (the table may hold other sessions' later). */
const ASKED_BY = 'secretary';
const ASKED_TO = 'user';
/** Questions nobody returned to within this long are dropped. */
const EXPIRE_MS = 7 * 24 * 3600 * 1000;
export interface QuestionDef {
  text: string;
  session: string;
  at: string;
  /** Log id of the message that asked it: the question's lasting id across relabels. */
  logId?: number;
  /** Labels it had in earlier sessions, oldest first. */
  formerly?: string[];
  /** Its short name as the closing step last gave it ("AA(할 일 고치는 기억 도구)"): the to-do summary shows it. */
  name?: string;
  /** Its fields as the answer tool passed them (session_questions.options): the user's pick is read by them first. */
  shape?: QuestionShape;
}

/**
 * A question as the answer tool's passed fields had it (the user's call 2026-11-29): the Stop hook keeps it with the open
 * question (session_questions.options), so a later "b1" is said with its option's words without reading the answer's text
 * again (answer-compose/turn-items.ts optionsFor).
 */
export interface QuestionShape {
  label: string;
  short: string;
  text: string;
  /** The options' words in order, "기타 (직접 입력)" left out (the program adds it). */
  options: string[];
  /** The recommended option's number (from 1), null for none. */
  recommended: number | null;
  origin: string;
  /**
   * A conditional question's condition (the answer tool's depends_on, the user's call 2026-12-04): asked only for that
   * option of that question (its label as now: a new session relabels it with the rest). settleConditions reads it.
   */
  dependsOn?: QuestionCondition;
}

/**
 * A conditional question's condition: asked only when question `label` gets one of `option` (one number, or several:
 * "B(A가 1이나 2일 때만)", the user's call 2026-12-04). A shape kept before then has a single number.
 */
export interface QuestionCondition {
  label: string;
  option: number | number[];
}
/** The options a condition accepts, in order, each once. */
export const conditionOptions = (c: Pick<QuestionCondition, 'option'>): number[] => [...new Set(Array.isArray(c.option) ? c.option : [c.option])];

/** A question's words for comparing: letters and digits only. */
const bare = (t: string) => t.replace(/[\s\p{P}\p{S}]/gu, '');
/** Whether a question block read from the answer is the question the passed fields asked (its sentence's start in the block). */
const sameQuestion = (block: string, shape: QuestionShape) => {
  const k = bare(shape.text).slice(0, 12);
  return !!k && bare(block).includes(k);
};
/**
 * Why a question left the open list (fix C12 of the 2026-11-13 source review, after gbrain's open loops that close "by
 * state transition, never delete" and stamp who closed them): the user answered it by label (`answered`, evidence: the
 * user's row), the secretary's closing list left it out (`not-in-list`, evidence: the secretary's answer), nobody came
 * back to it for EXPIRE_MS (`expired`), the talk that asked it was deleted (`purged`), or it was a conditional question
 * whose condition can no longer be met (`condition-unmet`, the user's call 2026-12-04): the question it leans on was
 * answered with another option, or left the list without an answer (closed by the secretary, put off, expired, deleted,
 * or itself closed so). No answer will come for it either way: a to-do waiting on it is told to the secretary (questionUnmet).
 * session_questions.close_reason's CHECK list is this list (store/schema.ts migration 32).
 */
export const CLOSE_REASONS = ['answered', 'not-in-list', 'expired', 'purged', 'condition-unmet'] as const;
export type CloseReason = (typeof CLOSE_REASONS)[number];
export interface ClosedQuestion {
  at: string;
  reason: CloseReason;
  /** The log row that closed it (the user's answer, or the secretary's answer without it). */
  evidence?: number;
  /** The row that asked it. */
  logId?: number;
  /** Labels it had in earlier sessions. */
  formerly?: string[];
}
interface OpenState {
  lastLogId: number;
  open: string[];
  defs: Record<string, QuestionDef>;
  /** Questions closed within EXPIRE_MS, by the label they had then, with why and the row that shows it. */
  closed?: Record<string, ClosedQuestion>;
}

/**
 * Which carried question each new session gave which label (carryOverQuestions), by session: the open list is one for all
 * sessions and moves on, so an answer read later (the memory consolidation, a day or two on) could not tell that "a1" in a
 * new session answered a question first asked in an earlier one unless the first answer had shown it again. The question
 * answers reader (memory/missed-answers.ts labelAnswers) starts a session's open list from this.
 */
export const CARRIED_KEY = 'carried_questions';
export interface CarriedQuestion {
  label: string;
  /** The row that first asked it. */
  logId: number;
  /** Its labels in earlier sessions, oldest first (the last is the one it had just before). */
  formerly: string[];
  /** The question line as carried ("A. …?"). */
  text: string;
}
type CarriedState = Record<string, { at: string; questions: CarriedQuestion[] }>;
/** A session's record is kept this long after it started (like the closed records): its answers are read within days. */
export const CARRIED_KEEP_MS = 7 * 24 * 3600 * 1000;

/** The questions a session was given at its start, relabelled (empty when it carried none, or its record is gone). */
export function carriedQuestions(store: Store, sessionId: string): CarriedQuestion[] {
  return store.getJson<CarriedState>(CARRIED_KEY)?.[sessionId]?.questions ?? [];
}

/** Keeps a new session's carried questions; records older than CARRIED_KEEP_MS go. */
function noteCarried(store: Store, sessionId: string, questions: CarriedQuestion[], now = Date.now()): void {
  const cutoff = now - CARRIED_KEEP_MS;
  const kept = Object.fromEntries(Object.entries(store.getJson<CarriedState>(CARRIED_KEY) ?? {}).filter(([sid, r]) => sid !== sessionId && Date.parse(r.at) >= cutoff));
  if (questions.length) kept[sessionId] = { at: new Date(now).toISOString(), questions };
  store.setJson(CARRIED_KEY, kept satisfies CarriedState);
}

/** Closed records kept after the questions closed (one week like the open ones), older ones dropped. */
function keepClosed(closed: Record<string, ClosedQuestion> | undefined, open: string[], cutoff: number): Record<string, ClosedQuestion> {
  // A label asked again is open, not closed.
  return Object.fromEntries(Object.entries(closed ?? {}).filter(([l, c]) => !open.includes(l) && Date.parse(c.at) >= cutoff));
}

/** "A. …", "**A.** …", and with a note in brackets after the label: "T(S 다시). …", "A(옛 G, #1234). …". */
export const LABEL_LINE = /^\s*(?:[-*]\s*)?\**([A-Z]{1,2})(?:\s?\([^()\n]{1,60}\))?\.\**\s+\S/;
/**
 * Where the answer lists its unanswered labels: a step of the closing "다음 행동 및 순서:" list, "N. 남은 질문에 답해
 * 주세요: A(알림 시각), B(…)". Once all are settled the step is left out and nothing else is written (2026-11-12, the
 * user's call): a closing list without the step closes them (NEXT_ACTION_LINE). Still read: the line of its own used
 * before, "남은 질문: A(…), B" and "남은 질문: 없음", since a session that loaded the earlier rules keeps writing it until
 * it restarts. Not "남은 질문에서 뺀 것: …" (a purge result relayed). Also the step written on the closing list's own
 * line, "다음 행동 및 순서: 남은 질문에 답해 주세요: AN(옛 형식)" (once read as a list without the step, and an open question was dropped).
 */
const REMAINING_LINE = /^\s*(?:[-*]\s*)?(?:\**다음 행동 및 순서\**\s*[:：]\**\s*)?(?:\**\d{1,2}[.)]\**\s*)?\**남은 질문(?:에\s*답해\s*주세요)?\**\s*[:：](.*)$/m;

/** The closing list's head, "다음 행동 및 순서:" (also "다음 행동 및 순서: 없음" on one line, bold or as a heading). */
const NEXT_ACTION_LINE = /^\s*(?:#{1,6}\s*)?\**다음 행동 및 순서\**\s*[:：]/m;

/**
 * The answer ends with "다음 행동 및 순서: 없음": nothing for the user to do now, nothing waited for (an answer waiting on
 * background work lists it as a numbered step, so it is not this). Read from the last closing-list head to the end:
 * only "없음" there (on the head's line or the next one, bold or with a full stop or a note in brackets). The memory
 * consolidation starts after such an answer (memory/consolidate-notice.ts nothingNextMark).
 */
export function closesWithNothingNext(answer: string): boolean {
  const heads = [...answer.matchAll(new RegExp(NEXT_ACTION_LINE.source, 'gm'))];
  const last = heads.at(-1);
  if (!last) return false;
  const rest = answer.slice(last.index + last[0].length).replace(/\*\*/g, '').trim();
  return /^없음\s*(?:[.。]|\([^()\n]*\))?$/.test(rest);
}

/**
 * Where an answer's closing part starts: the "다루는 업무:" list right above the closing list, or the last closing-list
 * head ("다음 행동 및 순서:"); -1 when it has neither. The situation board shows an answer's last steps from here.
 */
export function closingPartAt(answer: string): number {
  const last = [...answer.matchAll(new RegExp(NEXT_ACTION_LINE.source, 'gm'))].at(-1);
  if (!last) return -1;
  const works = [...answer.slice(0, last.index).matchAll(/^\s*\**다루는 업무\**\s*[:：]/gm)].at(-1);
  return works ? works.index : last.index;
}

/** A=0 … Z=25, AA=26 … */
export function labelIndex(label: string): number {
  return label.length === 1 ? label.charCodeAt(0) - 65 : (label.charCodeAt(0) - 64) * 26 + label.charCodeAt(1) - 65;
}
export function labelAt(i: number): string {
  return i < 26 ? String.fromCharCode(65 + i) : String.fromCharCode(64 + Math.floor(i / 26)) + String.fromCharCode(65 + (i % 26));
}

/**
 * Labeled questions defined in one assistant message: the "A. …?" line and the lines under it up to a blank line (its
 * "> 비서 판단:" line, options and basis lines), joined, whole. The block ends at the blank line, so its length is the
 * one paragraph's: no cap, so the carried question keeps every option.
 */
export function parseQuestions(text: string): Record<string, string> {
  const lines = text.split('\n');
  const found: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const m = LABEL_LINE.exec(lines[i]);
    if (!m) continue;
    const block = [lines[i]];
    for (let j = i + 1; j < lines.length && lines[j].trim() && !LABEL_LINE.test(lines[j]) && !REMAINING_LINE.test(lines[j]); j++) block.push(lines[j]);
    const joined = block.map((l) => l.trim()).join(' ').replace(/\*\*/g, '');
    if (joined.includes('?')) found[m[1]] = joined;
  }
  return found;
}

/**
 * Labels on the remaining-questions line (REMAINING_LINE: the closing step "N. 남은 질문에 답해 주세요: …" or the old
 * "남은 질문: …" line); null when there is no such line, [] for "없음". The list is "A(알림 시각), B(…)":
 * the notes in brackets are left out and each item gives the label at its front (after a "보류:"-like prefix), so a
 * capital word in a note ("F(새PC UAC 단계)") or in an item's words is not taken for a label.
 */
export function parseRemaining(text: string): string[] | null {
  const m = REMAINING_LINE.exec(text);
  if (!m) return null;
  let line = m[1];
  // Innermost brackets first, so a note with brackets inside goes whole.
  for (let prev = ''; prev !== line; ) [prev, line] = [line, line.replace(/[(（][^()（）]*[)）]/g, ' ')];
  const labels: string[] = [];
  for (const item of line.split(/[,，、·;]/)) {
    const x = /^\**([A-Z]{1,2})\**(?![A-Za-z0-9])/.exec(item.trim().replace(/^[^A-Z:：]*[:：]\s*/, '').replace(/^[\s*]+/, ''));
    if (x) labels.push(x[1]);
  }
  return labels;
}

/**
 * The short names the remaining-questions line gives its labels: "AA(할 일 고치는 기억 도구), AB" → { AA: '할 일 고치는 기억
 * 도구' }. A label without a note in brackets has none. Commas inside a note ("A(옛 G, #1234)") stay in it.
 */
export function parseRemainingNames(text: string): Record<string, string> {
  const m = REMAINING_LINE.exec(text);
  if (!m) return {};
  const items: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of m[1]) {
    if (ch === '(' || ch === '（') depth++;
    else if ((ch === ')' || ch === '）') && depth > 0) depth--;
    if (depth === 0 && /[,，、·;]/.test(ch)) {
      items.push(cur);
      cur = '';
    } else cur += ch;
  }
  items.push(cur);
  const names: Record<string, string> = {};
  for (const item of items) {
    const x = /^\**([A-Z]{1,2})\**\s*[(（](.+)[)）]\**\s*$/.exec(item.trim().replace(/^[^A-Z:：(（]*[:：]\s*/, '').replace(/^[\s*]+/, ''));
    // Not the carried label's origin ("A(옛 G, #1234)"), which says where it came from, not what it asks.
    if (x && x[2].trim() && !/^옛\s*[A-Z]{1,2}\s*(?:[,，]\s*#\d+)?$|^#\d+$/.test(x[2].trim())) names[x[1]] = x[2].trim();
  }
  return names;
}

/**
 * The rows a question line names as where it was first asked: a carried question shown again in a new session reads
 * "A(옛 G, #1234). …?" (carryOverQuestions), so the line names row 1234 and its label then, G. Empty for a new question.
 */
export function shownAgainFrom(line: string): Array<{ row: number; label?: string }> {
  const note = /^\s*(?:[-*]\s*)?\**[A-Z]{1,2}\s?\(([^()\n]{1,60})\)/.exec(line)?.[1];
  if (!note) return [];
  const old = /옛\s*([A-Z]{1,2})(?![A-Za-z])/.exec(note)?.[1];
  return [...note.matchAll(/#(\d+)/g)].map((m) => ({ row: Number(m[1]), ...(old ? { label: old } : {}) }));
}

/** Labels the user picked an option for ("c1", "A2 B1"); a bare "e - …" is discussion, not an answer. */
export function parseAnswers(text: string): string[] {
  return [...text.matchAll(/(?<![A-Za-z])([A-Za-z]{1,2})(\d{1,2})(?![\dA-Za-z])/g)].map((x) => x[1].toUpperCase());
}

/** The user's picks with their option numbers ("c1", "A2 B1" → C 1, A 2, B 1), as parseAnswers reads the labels. */
export function parsePicks(text: string): Array<{ label: string; option: number }> {
  return [...text.matchAll(/(?<![A-Za-z])([A-Za-z]{1,2})(\d{1,2})(?![\dA-Za-z])/g)].map((x) => ({ label: x[1].toUpperCase(), option: Number(x[2]) }));
}

/**
 * Labels a line of the user's starts with, followed by a mark: "zz - 이건 …", "zz: …", "zz) …" (also "–", "—", "："). Not
 * an answer by itself (it may ask back, parseAnswers keeps it out of the closed list), but words said about the question:
 * the missed-decision check (memory/missed-answers.ts) reads them along with the picks.
 */
export function parseLabelReplies(text: string): string[] {
  return [...text.matchAll(/^[ \t]*(?:[-*][ \t]+)?([A-Za-z]{1,2})[ \t]*[-–—:：)]/gm)].map((x) => x[1].toUpperCase());
}

/**
 * The open labels after one assistant answer, from those open before it (the Stop hook's rule, updateOpenQuestions): its
 * remaining-questions step and its new question lines; a closing list without the step leaves only its new ones; no
 * closing list keeps the earlier ones, less those the user answered by label since (`answered`).
 */
export function openAfterAnswer(before: string[], answer: string, answered: (label: string) => boolean): string[] {
  const newLabels = Object.keys(parseQuestions(answer));
  const remaining = parseRemaining(answer);
  if (remaining) return [...new Set([...remaining, ...newLabels])];
  if (NEXT_ACTION_LINE.test(answer)) return newLabels;
  return [...new Set([...before.filter((l) => !answered(l)), ...newLabels])];
}

interface QuestionRow {
  session_id: string | null;
  label: string;
  short: string | null;
  text: string;
  state: 'open' | 'closed';
  close_reason: CloseReason | null;
  closed_at: string | null;
  closed_log_id: number | null;
  answered_log_id: number | null;
  asked_log_id: number | null;
  formerly: string | null;
  asked_at: string | null;
  options: string | null;
}

/** The list as the table holds it; undefined when nothing was ever kept (a new install). */
function loadState(store: Store): OpenState | undefined {
  const rows = store.db.prepare('SELECT * FROM session_questions WHERE asked_by = ? AND asked_to = ? ORDER BY id').all(ASKED_BY, ASKED_TO) as unknown as QuestionRow[];
  const cursor = store.getMeta(CURSOR_KEY);
  if (!rows.length && cursor === undefined) return undefined;
  const state: OpenState = { lastLogId: Number(cursor ?? 0) || 0, open: [], defs: {}, closed: {} };
  const list = (v: string | null): string[] | undefined => {
    const a = v ? (JSON.parse(v) as string[]) : [];
    return a.length ? a : undefined;
  };
  for (const r of rows) {
    const formerly = list(r.formerly);
    if (r.state === 'open') {
      state.open.push(r.label);
      state.defs[r.label] = {
        text: r.text,
        session: r.session_id ?? '',
        at: r.asked_at ?? '',
        ...(r.asked_log_id ? { logId: r.asked_log_id } : {}),
        ...(formerly ? { formerly } : {}),
        ...(r.short ? { name: r.short } : {}),
        ...(shapeOf(r.options) ? { shape: shapeOf(r.options)! } : {}),
      };
    } else {
      const evidence = r.answered_log_id ?? r.closed_log_id;
      state.closed![r.label] = {
        at: r.closed_at ?? '',
        reason: r.close_reason ?? 'expired',
        ...(evidence ? { evidence } : {}),
        ...(r.asked_log_id ? { logId: r.asked_log_id } : {}),
        ...(formerly ? { formerly } : {}),
      };
    }
  }
  return state;
}

/** A kept question shape, or undefined when the column is empty or not one. */
function shapeOf(v: string | null): QuestionShape | undefined {
  if (!v) return undefined;
  try {
    const o = JSON.parse(v) as QuestionShape;
    return Array.isArray(o?.options) ? o : undefined;
  } catch {
    return undefined;
  }
}

function readState(store: Store): OpenState {
  return loadState(store) ?? { lastLogId: 0, open: [], defs: {} };
}

/**
 * Writes the list whole: the table then holds exactly its open questions (with their definitions) and its closed ones.
 * Callers that read first read and write in one transaction (atomic). Rows already as they are stay untouched.
 */
function writeState(store: Store, state: OpenState): void {
  atomic(store.db, () => {
    const now = new Date().toISOString();
    const json = (v: string[] | undefined) => (v?.length ? JSON.stringify(v) : null);
    const want: QuestionRow[] = [];
    for (const l of new Set(state.open)) {
      const d = state.defs[l];
      want.push({ session_id: d?.session || null, label: l, short: d?.name ?? null, text: d?.text ?? '', state: 'open', close_reason: null, closed_at: null, closed_log_id: null, answered_log_id: null, asked_log_id: d?.logId ?? null, formerly: json(d?.formerly), asked_at: d?.at || null, options: d?.shape ? JSON.stringify(d.shape) : null });
    }
    for (const [l, c] of Object.entries(state.closed ?? {})) {
      const answered = c.reason === 'answered' ? (c.evidence ?? null) : null;
      want.push({ session_id: null, label: l, short: null, text: '', state: 'closed', close_reason: c.reason, closed_at: c.at, closed_log_id: answered === null ? (c.evidence ?? null) : null, answered_log_id: answered, asked_log_id: c.logId ?? null, formerly: json(c.formerly), asked_at: null, options: null });
    }
    const keys = new Set(want.map((w) => `${w.state}\0${w.label}`));
    const have = store.db.prepare('SELECT id, state, label FROM session_questions WHERE asked_by = ? AND asked_to = ?').all(ASKED_BY, ASKED_TO) as Array<{ id: number; state: string; label: string }>;
    const drop = store.db.prepare('DELETE FROM session_questions WHERE id = ?');
    for (const h of have) if (!keys.has(`${h.state}\0${h.label}`)) drop.run(h.id);
    const put = store.db.prepare(`INSERT INTO session_questions
      (asked_by, asked_to, session_id, label, short, text, state, close_reason, closed_at, closed_log_id, answered_log_id, asked_log_id, formerly, asked_at, options, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (asked_by, asked_to, state, label) DO UPDATE SET
        session_id = excluded.session_id, short = excluded.short, text = excluded.text, close_reason = excluded.close_reason,
        closed_at = excluded.closed_at, closed_log_id = excluded.closed_log_id, answered_log_id = excluded.answered_log_id,
        asked_log_id = excluded.asked_log_id, formerly = excluded.formerly, asked_at = excluded.asked_at, options = excluded.options, updated_at = excluded.updated_at
      WHERE session_id IS NOT excluded.session_id OR short IS NOT excluded.short OR text IS NOT excluded.text
        OR close_reason IS NOT excluded.close_reason OR closed_at IS NOT excluded.closed_at OR closed_log_id IS NOT excluded.closed_log_id
        OR answered_log_id IS NOT excluded.answered_log_id OR asked_log_id IS NOT excluded.asked_log_id OR formerly IS NOT excluded.formerly
        OR asked_at IS NOT excluded.asked_at OR options IS NOT excluded.options`);
    for (const w of want) put.run(ASKED_BY, ASKED_TO, w.session_id, w.label, w.short, w.text, w.state, w.close_reason, w.closed_at, w.closed_log_id, w.answered_log_id, w.asked_log_id, w.formerly, w.asked_at, w.options, now);
    store.setMeta(CURSOR_KEY, String(state.lastLogId));
  });
}

/** The list's shape as tests and the evaluation set's case databases give it. */
export interface OpenQuestionState {
  lastLogId: number;
  open: string[];
  defs: Record<string, QuestionDef>;
  closed?: Record<string, ClosedQuestion>;
}

/** The open-question list whole, as kept (undefined before anything was): tests and case databases read and set it this way. */
export const readOpenQuestionState = (store: Store): OpenQuestionState | undefined => loadState(store);
export const writeOpenQuestionState = (store: Store, state: OpenQuestionState): void => writeState(store, state);

/**
 * Stop hook: fold the session's latest assistant message into the open-question list (`now`: the evaluation set replays old talk).
 * Read and written in one transaction: two Stop hooks at once (two secretaries, a session and its handoff) would each
 * read the old list and the later write would drop the other's new labels. `shapes`: the questions as the answer tool's
 * pass had them, by label; one the answer asks with the same sentence is kept with its question. `answeredRows`: the
 * questions the answer tool's pass closed through handled, by label, with the user row that answered each (an answer in
 * words, not only a pick): they close as answered on that row, so a "question answered" to-do condition is met.
 * `askedBack`: the labels whose answer the pass handled as asked back (question_back): a pick of theirs is not an answer,
 * so they stay open, or close as left out of the closing list, never as answered.
 */
export function updateOpenQuestions(
  store: Store,
  sessionId: string,
  now = Date.now(),
  shapes: Record<string, QuestionShape> = {},
  answeredRows: Record<string, number> = {},
  askedBack: readonly string[] = [],
): void {
  atomic(store.db, () => updateInTx(store, sessionId, now, shapes, answeredRows, new Set(askedBack.map((l) => l.toUpperCase()))));
}

function updateInTx(store: Store, sessionId: string, now: number, shapes: Record<string, QuestionShape>, answeredRows: Record<string, number>, askedBack: ReadonlySet<string>): void {
  // The answer, not the app's end-of-turn recap row after it (no labelled questions, no closing list).
  const last = store.lastAnswer(sessionId);
  const state = readState(store);
  if (!last || last.id <= state.lastLogId) return;
  const defs = parseQuestions(last.content);
  const newLabels = Object.keys(defs);
  // Which user row answered which label since the last reply (the latest answer wins): the closed record's evidence. A
  // pick the answer asked back about is no answer.
  const answeredAt = new Map<string, number>();
  for (const u of store.sessionBetween(sessionId, state.lastLogId, last.id, 'user')) for (const l of parseAnswers(u.content)) if (!askedBack.has(l)) answeredAt.set(l, u.id);
  // The answer tool's handled closed these, an answer in words included (a pick read above keeps its own row): answered
  // on the row of the words, if that row came since the last reply.
  for (const [l, row] of Object.entries(answeredRows)) if (!answeredAt.has(l) && row > state.lastLogId && row < last.id) answeredAt.set(l, row);
  // A closing list without the remaining step settles everything asked before; no closing list (a short explanation, say)
  // keeps the list, less what the user answered by label since the last reply.
  let open = openAfterAnswer(state.open, last.content, (l) => answeredAt.has(l));
  // A carried question shown again ("A(옛 G, #1234). …?", the first answer of a new session) is the same question, not a
  // new one: it keeps the row that asked it and its earlier labels, so a to-do waiting on "1234:G" still finds it answered.
  const shownAgain = (l: string) => state.open.includes(l) && !!state.defs[l]?.logId && shownAgainFrom(defs[l]).some((x) => x.row === state.defs[l].logId);
  const closed = { ...state.closed };
  const close = (l: string, reason: CloseReason, evidence?: number) => {
    const def = state.defs[l];
    // Expiry happens now (`now`: the evaluation set replays old talk); the others when this answer was given.
    closed[l] = { at: reason === 'expired' ? new Date(now).toISOString() : last.created_at, reason, ...(evidence ? { evidence } : {}), ...(def?.logId ? { logId: def.logId } : {}), ...(def?.formerly?.length ? { formerly: def.formerly } : {}) };
  };
  // Still open, and not a label asked anew in this answer (which makes it another question: the old one closed here).
  const stays = (l: string) => open.includes(l) && (!newLabels.includes(l) || shownAgain(l));
  // A conditional question the answer left out while the question it leans on leaves without the user's answer too (the
  // answer tool's pass closed both: the secretary closed or deferred that one, compose.ts with goneWithClosed): closed
  // below as condition-unmet like one the answer still listed, not as not-in-list, so both paths leave one reason.
  const leftOut: string[] = [];
  for (const l of state.open) {
    if (stays(l)) continue;
    const dep = state.defs[l]?.shape?.dependsOn;
    if (answeredAt.has(l)) close(l, 'answered', answeredAt.get(l));
    else if (dep && !answeredAt.has(dep.label) && (state.open.includes(dep.label) ? !stays(dep.label) : !!closed[dep.label] && closed[dep.label].reason !== 'answered')) leftOut.push(l);
    else close(l, 'not-in-list', last.id);
  }
  for (const [label, text] of Object.entries(defs)) {
    const shape = shapes[label] && sameQuestion(text, shapes[label]) ? { shape: shapes[label] } : {};
    state.defs[label] = shownAgain(label) ? { ...state.defs[label], text, at: last.created_at, ...shape } : { text, session: sessionId, at: last.created_at, logId: last.id, ...shape };
  }
  // The closing step's names for its labels (asked now or before): the latest one is kept.
  for (const [label, name] of Object.entries(parseRemainingNames(last.content))) if (state.defs[label]) state.defs[label] = { ...state.defs[label], name };
  const cutoff = now - EXPIRE_MS;
  for (const l of open) if (state.defs[l] && Date.parse(state.defs[l].at) < cutoff) close(l, 'expired');
  open = open.filter((l) => !state.defs[l] || Date.parse(state.defs[l].at) >= cutoff);
  // A conditional question whose question it leans on left without an answer now (or before) goes with it. The next
  // turn's notice tells only those the answer still listed: one it left out was told by the answer tool's pass.
  const cascaded = closeLeaningOnUnanswered([...open, ...leftOut], state.defs, closed, last.created_at);
  for (const l of leftOut) if (cascaded.open.includes(l)) close(l, 'not-in-list', last.id);
  open = cascaded.open.filter((l) => !leftOut.includes(l));
  noteCascade(store, cascaded.outcomes.filter((o) => !leftOut.includes(o.label)));
  const kept: Record<string, QuestionDef> = {};
  for (const l of open) if (state.defs[l]) kept[l] = state.defs[l];
  writeState(store, { lastLogId: last.id, open, defs: kept, closed: keepClosed(closed, open, cutoff) });
}

/**
 * Conditional questions still open whose question they lean on has left the list without the user's answer (the user's
 * call 2026-12-04): closed by the secretary's open_questions close or defer, left out of the closing list, expired,
 * deleted, or itself closed as condition-unmet. Their condition can no longer be met, so they close as 'condition-unmet'
 * too, gone over until nothing more closes (one leaning on one closed here goes as well). One whose question was answered
 * is settleConditions' (the pick tells whether the condition was met). `closed` is filled in place.
 */
function closeLeaningOnUnanswered(open: string[], defs: Record<string, QuestionDef>, closed: Record<string, ClosedQuestion>, at: string): { open: string[]; outcomes: ConditionOutcome[] } {
  let left = [...open];
  const outcomes: ConditionOutcome[] = [];
  for (let changed = true; changed; ) {
    changed = false;
    for (const l of left) {
      const dep = defs[l]?.shape?.dependsOn;
      const base = dep && !left.includes(dep.label) ? closed[dep.label] : undefined;
      if (!dep || !base || base.reason === 'answered') continue;
      const def = defs[l];
      closed[l] = { at, reason: 'condition-unmet', ...(def?.logId ? { logId: def.logId } : {}), ...(def?.formerly?.length ? { formerly: def.formerly } : {}) };
      outcomes.push({ kind: 'unmet', label: l, on: dep.label, option: dep.option, baseClosed: base.reason, ...(base.reason === 'condition-unmet' ? { cascade: true } : {}) });
      left = left.filter((x) => x !== l);
      changed = true;
    }
  }
  return { open: left, outcomes };
}

/**
 * The conditional questions closed outside the prompt hook (the Stop hook's fold, a deletion), kept until the next
 * turn's notice tells them (takeCascadeNotes): the turn that closed them has already answered.
 */
const CASCADE_KEY = 'condition_cascade_notes';
function noteCascade(store: Store, outcomes: ConditionOutcome[]): void {
  if (!outcomes.length) return;
  store.setJson(CASCADE_KEY, [...(store.getJson<ConditionOutcome[]>(CASCADE_KEY) ?? []), ...outcomes].slice(-50));
}

/** Prompt hook: the conditional questions closed since the last turn's notice (closeLeaningOnUnanswered), each once. */
export function takeCascadeNotes(store: Store): ConditionOutcome[] {
  return atomic(store.db, () => {
    const notes = store.getJson<ConditionOutcome[]>(CASCADE_KEY) ?? [];
    if (notes.length) store.deleteMeta(CASCADE_KEY);
    return notes;
  });
}

/**
 * Whether a "question answered" condition names a question closed as condition-unmet (its answer will never come): the
 * secretary's to-do notice tells such a to-do, to be closed or given another condition (todo-summary/todo-summary.ts
 * dueNotice), rather than waiting on it for good. "<row>:<label>", a bare row (every question it asked) or a bare label.
 */
export function questionUnmet(store: Store, value: string): boolean {
  const keys = openQuestionKeys(store);
  if (!keys) return false;
  const m = /^(\d+)(?::([A-Z]{1,2}))?$/.exec(value);
  if (!m) return !keys.labels.has(value) && keys.closed.get(value)?.reason === 'condition-unmet';
  const row = Number(m[1]);
  const named = (labels: string[]) => !m[2] || labels.includes(m[2]);
  if ((keys.openByAsked.get(row) ?? []).some((l) => named([l]))) return false;
  const closed = (keys.closedByAsked.get(row) ?? []).filter((r) => named([r.label, ...(r.formerly ?? [])]));
  return closed.some((r) => r.reason === 'condition-unmet') && closed.every((r) => r.reason !== 'answered');
}

/**
 * What became of a conditional question (QuestionShape.dependsOn) when the user's words answered around it:
 *   unmet   the question it leans on was picked with another option: the program closed it (and the ones leaning on it);
 *   unclear the question it leans on was answered in words or with "기타 (직접 입력)" (the condition cannot be told), or
 *           with another option while this one was answered too: left open for the secretary to judge;
 *   early   this one was answered while the question it leans on is still open and unanswered: the answer stands, its
 *           condition is the secretary's to check.
 */
export interface ConditionOutcome {
  kind: 'unmet' | 'unclear' | 'early';
  label: string;
  /** The condition: the question it leans on and its option (or options). */
  on: string;
  option: number | number[];
  /** The option the user picked for the question it leans on (none for words); 'other' for "기타 (직접 입력)". */
  picked?: number | 'other';
  /** Closed because the question it leans on was itself closed as condition-unmet (unmet only). */
  cascade?: boolean;
  /**
   * Closed because the question it leans on left the list without the user's answer (unmet only, closeLeaningOnUnanswered):
   * how that one was closed.
   */
  baseClosed?: CloseReason;
}

/**
 * Prompt hook (the user's call 2026-12-04): the user's words read for the open conditional questions (settled as
 * ConditionOutcome says). A question closed here leaves the open list at once, so the turn's open questions, the answer
 * tool's judgments and the remaining step go on without it. It closes as 'condition-unmet' (no answer will come: a to-do
 * waiting on its answer is told to the secretary, questionUnmet).
 */
export function settleConditions(store: Store, words: string, now = Date.now()): ConditionOutcome[] {
  return atomic(store.db, () => settleInTx(store, words, now));
}

function settleInTx(store: Store, words: string, now: number): ConditionOutcome[] {
  const state = loadState(store);
  if (!state || !words.trim()) return [];
  const picks = parsePicks(words);
  const replies = new Set(parseLabelReplies(words));
  const pickedOf = (l: string) => [...new Set(picks.filter((p) => p.label === l).map((p) => p.option))];
  const answered = (l: string) => pickedOf(l).length > 0 || replies.has(l);
  const out: ConditionOutcome[] = [];
  const closing = new Set<string>();
  // Closed ones may close those leaning on them in turn: gone over until nothing more closes.
  for (let changed = true; changed; ) {
    changed = false;
    for (const l of state.open) {
      const dep = state.defs[l]?.shape?.dependsOn;
      if (!dep || closing.has(l) || out.some((o) => o.label === l) || !state.open.includes(dep.label)) continue;
      const base = { label: l, on: dep.label, option: dep.option };
      if (closing.has(dep.label)) {
        if (answered(l)) out.push({ ...base, kind: 'unclear' });
        else {
          out.push({ ...base, kind: 'unmet', cascade: true });
          closing.add(l);
        }
        changed = true;
        continue;
      }
      if (!answered(dep.label)) {
        if (answered(l)) out.push({ ...base, kind: 'early' });
        continue;
      }
      const options = state.defs[dep.label]?.shape?.options.length;
      const got = pickedOf(dep.label);
      const pick = got.length === 1 ? got[0] : undefined;
      // In words, two picks at once, or "기타 (직접 입력)" (the option after the passed ones): the condition cannot be told.
      if (pick === undefined || (options !== undefined && pick > options)) out.push({ ...base, kind: 'unclear', ...(pick !== undefined ? { picked: 'other' as const } : {}) });
      else if (!conditionOptions(dep).includes(pick)) {
        if (answered(l)) out.push({ ...base, kind: 'unclear', picked: pick });
        else {
          out.push({ ...base, kind: 'unmet', picked: pick });
          closing.add(l);
          changed = true;
        }
      }
    }
  }
  if (closing.size) {
    const at = new Date(now).toISOString();
    const closed = { ...state.closed };
    for (const l of closing) {
      const def = state.defs[l];
      closed[l] = { at, reason: 'condition-unmet', ...(def?.logId ? { logId: def.logId } : {}), ...(def?.formerly?.length ? { formerly: def.formerly } : {}) };
    }
    const open = state.open.filter((l) => !closing.has(l));
    writeState(store, { lastLogId: state.lastLogId, open, defs: Object.fromEntries(open.map((l) => [l, state.defs[l]]).filter(([, d]) => d)), closed });
  }
  return out;
}

/**
 * After conversation rows were deleted (log/purge.ts deleteLogRows: "비서 대화 삭제" or a rewind): open questions asked in
 * them leave the list (their text came from those rows). Returns their labels; dryRun only reports.
 */
export function dropQuestionsFrom(store: Store, logIds: number[], dryRun = false): string[] {
  return atomic(store.db, () => dropInTx(store, logIds, dryRun));
}

function dropInTx(store: Store, logIds: number[], dryRun: boolean): string[] {
  const gone = new Set(logIds);
  // The sessions' carried records hold the question text too: those asked in the deleted rows go with them.
  const carried = store.getJson<CarriedState>(CARRIED_KEY);
  if (carried && !dryRun) {
    let changed = false;
    for (const [sid, rec] of Object.entries(carried)) {
      const questions = rec.questions.filter((q) => !gone.has(q.logId));
      if (questions.length === rec.questions.length) continue;
      changed = true;
      if (questions.length) carried[sid] = { ...rec, questions };
      else delete carried[sid];
    }
    if (changed) store.setJson(CARRIED_KEY, carried);
  }
  const state = loadState(store);
  if (!state) return [];
  const labels = Object.keys(state.defs).filter((l) => state.defs[l].logId !== undefined && gone.has(state.defs[l].logId!));
  const dropped = state.open.filter((l) => labels.includes(l));
  if (dryRun) return dropped;
  const defs = Object.fromEntries(Object.entries(state.defs).filter(([l]) => !labels.includes(l)));
  if (!labels.length) return dropped;
  const closed = { ...state.closed };
  const at = new Date().toISOString();
  for (const l of dropped) closed[l] = { at, reason: 'purged', ...(state.defs[l]?.formerly?.length ? { formerly: state.defs[l].formerly } : {}) };
  // A conditional question asked in a kept row whose question went with the deleted ones goes too.
  const cascaded = closeLeaningOnUnanswered(state.open.filter((l) => !labels.includes(l)), defs, closed, at);
  noteCascade(store, cascaded.outcomes);
  writeState(store, { lastLogId: state.lastLogId, open: cascaded.open, defs, closed });
  return dropped;
}

/** What the open-question list knows now: whether a label (or the row that asked) is still open (todo-summary/conditions.ts). */
export interface QuestionKeys {
  /** The open labels with the labels they had in earlier sessions. */
  labels: Set<string>;
  /** Questions closed in the last EXPIRE_MS, by the label they had when closed and by their earlier labels. */
  closed: Map<string, ClosedQuestion>;
  /** How many questions are open now. */
  openCount: number;
  /** The log rows that asked the open questions (a question's lasting id across relabels). */
  askedAt: Set<number>;
  /** Questions closed in the last EXPIRE_MS, by the log row that asked them (one row may ask several), each with its label when closed. */
  closedByAsked: Map<number, Array<ClosedQuestion & { label: string }>>;
  /** The open questions' labels (with their earlier ones), by the log row that asked them. */
  openByAsked: Map<number, string[]>;
}

/**
 * Undefined when there is no list yet (a new install): then nothing can be said about a line. Closed records are pruned
 * when the Stop hook folds an answer in (updateOpenQuestions, with the time the talk was given), not here.
 */
export function openQuestionKeys(store: Store): QuestionKeys | undefined {
  const state = loadState(store);
  if (!state) return undefined;
  const labels = new Set<string>();
  const askedAt = new Set<number>();
  const openByAsked = new Map<number, string[]>();
  for (const l of state.open) {
    labels.add(l);
    const def = state.defs[l];
    if (def?.logId) {
      askedAt.add(def.logId);
      openByAsked.set(def.logId, [...(openByAsked.get(def.logId) ?? []), l, ...(def.formerly ?? [])]);
    }
    for (const old of def?.formerly ?? []) labels.add(old);
  }
  const closed = new Map<string, ClosedQuestion>();
  const closedByAsked = new Map<number, Array<ClosedQuestion & { label: string }>>();
  for (const [l, c] of Object.entries(keepClosed(state.closed, state.open, -Infinity))) {
    // The label it had when closed counts over an earlier label another question may have had.
    for (const old of c.formerly ?? []) if (!closed.has(old)) closed.set(old, c);
    closed.set(l, c);
    if (c.logId) closedByAsked.set(c.logId, [...(closedByAsked.get(c.logId) ?? []), { ...c, label: l }]);
  }
  return { labels, closed, openCount: state.open.length, askedAt, closedByAsked, openByAsked };
}

/**
 * A "question answered" condition kept by the row that asked the question (the user's call, 2026-11-18): a label
 * ("B") is relabelled in the next session and may then name another question, the asking row never changes. A label the
 * open list knows (open now, or closed lately, by its label then or an earlier one) becomes "<row>:<label>" (one row may
 * ask several); one it does not know stays as given. Other conditions come back as they are.
 */
export function resolveQuestionCondition<C extends { kind: string; value: string }>(store: Store, c: C): C {
  if (c.kind !== 'question_answered' || /^\d+/.test(c.value)) return c;
  const state = loadState(store);
  const label = c.value.toUpperCase();
  const open = state && (state.open.find((l) => l === label) ?? state.open.find((l) => state.defs[l]?.formerly?.includes(label)));
  if (open && state!.defs[open]?.logId) return { ...c, value: `${state!.defs[open].logId}:${open}` };
  const keys = openQuestionKeys(store);
  const closed = keys?.closed.get(label);
  const at = closed?.logId && keys!.closedByAsked.get(closed.logId)?.find((r) => r.label === label || r.formerly?.includes(label));
  return closed?.logId ? { ...c, value: `${closed.logId}:${at ? at.label : label}` } : c;
}

/**
 * Whether the user answered the question a condition names (undefined: the list cannot tell). "<row>:<label>" (or a
 * bare row id, every question it asked): answered by label, not just gone from the list (expired, left out of the
 * closing list, deleted are no answer). A bare label the list does not know any more: by its closed record, if kept.
 */
export function questionAnswered(store: Store, value: string): boolean | undefined {
  const keys = openQuestionKeys(store);
  if (!keys) return undefined;
  const m = /^(\d+)(?::([A-Z]{1,2}))?$/.exec(value);
  if (!m) return keys.labels.has(value) ? false : keys.closed.get(value)?.reason === 'answered';
  const row = Number(m[1]);
  const named = (labels: string[]) => !m[2] || labels.includes(m[2]);
  if ((keys.openByAsked.get(row) ?? []).some((l) => named([l]))) return false;
  const closed = (keys.closedByAsked.get(row) ?? []).filter((r) => named([r.label, ...(r.formerly ?? [])]));
  return closed.length > 0 && closed.every((r) => r.reason === 'answered');
}

/**
 * Open questions with the text after their label, their short name if the closing step gave one, and the row that asked
 * them (the to-do summary, todo-summary/todo-summary.ts; the answer tool's open-question judgments, answer-compose/).
 */
export function openQuestionItems(store: Store): Array<{ label: string; text: string; name?: string; logId?: number; dependsOn?: QuestionCondition }> {
  const state = readState(store);
  return state.open.map((l) => ({
    label: l,
    name: state.defs[l]?.name,
    text: (state.defs[l]?.text ?? '').replace(/^\s*(?:[-*]\s*)?[A-Z]{1,2}(?:\s?\([^()\n]{1,60}\))?\.\s*/, ''),
    ...(state.defs[l]?.logId ? { logId: state.defs[l].logId } : {}),
    ...(state.defs[l]?.shape?.dependsOn ? { dependsOn: state.defs[l].shape!.dependsOn } : {}),
  }));
}

/**
 * The open conditional questions that go with the ones an answer closes without the user's answer (the answer tool's
 * open_questions close or defer, the user's call 2026-12-04): each leans on one of `closing` or on one gone with them
 * (gone over until nothing more goes), in the order found, with the question it leans on. The answer tool leaves them out
 * of the remaining step and tells them; the Stop hook then closes them as 'condition-unmet' (updateInTx), as it does for
 * one the answer still listed.
 */
export function goneWithClosed(open: ReadonlyArray<{ label: string; dependsOn?: QuestionCondition }>, closing: ReadonlySet<string>): Array<{ label: string; on: string }> {
  const gone = new Set(closing);
  const out: Array<{ label: string; on: string }> = [];
  for (let changed = true; changed; ) {
    changed = false;
    for (const q of open) {
      if (gone.has(q.label) || !q.dependsOn || !gone.has(q.dependsOn.label)) continue;
      gone.add(q.label);
      out.push({ label: q.label, on: q.dependsOn.label });
      changed = true;
    }
  }
  return out;
}

/** An open question's sentence alone: its text up to the first question mark (the options and basis lines after it left out). */
export const questionSentenceOf = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  const q = flat.search(/[?？]/);
  return q >= 0 ? flat.slice(0, q + 1) : flat;
};

/** "B(#1234에서 물음) 색을 바꿀까요?": an open question as the turn's notice and the answer tool's refusal name it. */
export function openQuestionLine(q: { label: string; text: string; logId?: number }): string {
  const s = questionSentenceOf(q.text);
  return `${q.label}${q.logId ? `(#${q.logId}에서 물음)` : ''} ${s.length > 80 ? `${s.slice(0, 80)}…` : s}`;
}

/** Open questions as "- A. …?" lines, as they are (the situation board shown without relabelling). */
export function openQuestionLines(store: Store): string[] {
  const state = readState(store);
  return state.open.map((l) => (state.defs[l] ? `- ${state.defs[l].text}` : `- ${l}. (내용 기록 없음)`));
}

/**
 * A new session relabels the carried questions A, B, … (keeping each one's asking log id and old
 * label) so labels stay short; its own new questions continue after them (with its id, the next label is counted from
 * there: nextLabel below). After a compaction (keepLabels) the session goes on and its labels with it: the
 * questions are listed as they are, nothing relabelled (relabelling would give A, B … again to labels this session may
 * already have used for other questions), and not shown again with their options: the earlier talk stays on the user's
 * screen after a compaction (checked by the user 2026-11-12), so they only go on in the closing "남은 질문" step.
 */
export function carryOverQuestions(store: Store, sessionId?: string, keepLabels = false): string[] {
  return atomic(store.db, () => carryInTx(store, sessionId, keepLabels));
}

function carryInTx(store: Store, sessionId: string | undefined, keepLabels: boolean): string[] {
  const state = readState(store);
  if (state.open.length === 0) return [];
  if (keepLabels) {
    return [
      '남은 질문(압축 뒤에도 이 세션이 이어지므로 질문 알파벳은 그대로다. 앞 대화는 사용자 화면에 그대로 남아 있으니(선택지도 화면에 있다), "다음 행동 및 순서:"의 번호 단계 하나로 "N. 남은 질문에 답해 주세요: G(뜻), H(뜻)"처럼 이 알파벳 그대로 이어 둔다. 처음 물은 대화는 search_log(log_id)로 조회한다):',
      ...state.open.map((l) => {
        const def = state.defs[l];
        const body = def ? def.text.replace(/^\s*(?:[-*]\s*)?[A-Z]{1,2}(?:\s?\([^()\n]{1,60}\))?\.\s*/, '') : '(내용 기록 없음)';
        return `- ${l}${def?.logId ? ` (#${def.logId})` : ''}. ${body}`;
      }),
    ];
  }
  if (sessionId) startLabelsAfter(store, sessionId, state.open.length);
  const defs: Record<string, QuestionDef> = {};
  const lines: string[] = [];
  // A conditional question's condition names the question it leans on by its label: relabelled with it.
  const renamed = new Map(state.open.map((old, i) => [old, labelAt(i)]));
  // One whose question is no longer open (answered in words, left for the secretary to judge) loses its condition: its
  // old label may now be another carried question's, which the program would then read the condition by.
  const relabel = (def: QuestionDef | undefined): QuestionDef | undefined => {
    const dep = def?.shape?.dependsOn;
    if (!dep) return def;
    if (renamed.has(dep.label)) return { ...def!, shape: { ...def!.shape!, dependsOn: { ...dep, label: renamed.get(dep.label)! } } };
    const { dependsOn: _, ...shape } = def!.shape!;
    return { ...def!, shape };
  };
  state.open.forEach((old, i) => {
    const label = labelAt(i);
    const def = relabel(state.defs[old]);
    const origin = [old !== label ? `옛 ${old}` : '', def?.logId ? `#${def.logId}` : ''].filter(Boolean).join(', ');
    const body = def ? def.text.replace(/^\s*(?:[-*]\s*)?[A-Z]{1,2}(?:\s?\([^()\n]{1,60}\))?\.\s*/, '') : '(내용 기록 없음)';
    lines.push(`- ${label}${origin ? ` (${origin})` : ''}. ${body}`);
    if (def) defs[label] = { ...def, text: `${label}. ${body}`, formerly: old !== label ? [...(def.formerly ?? []), old] : def.formerly };
  });
  const open = state.open.map((_, i) => labelAt(i));
  writeState(store, { ...state, open, defs });
  if (sessionId) noteCarried(store, sessionId, open.flatMap((l) => (defs[l]?.logId ? [{ label: l, logId: defs[l].logId!, formerly: defs[l].formerly ?? [], text: defs[l].text }] : [])));
  return [
    `남은 질문(이 세션에서 질문 알파벳을 A부터 다시 붙였다. 처음 물은 대화는 search_log(log_id)로 조회한다. 이 세션의 새 질문은 ${labelAt(open.length)}부터. 첫 답변 마지막("다음 행동" 위)에 이 질문들을 "A(옛 G, #1234). 질문?" 형식으로 선택지까지 한 줄에 하나씩 다시 보여 주고, "다음 행동 및 순서:"의 번호 단계 하나로 "N. 남은 질문에 답해 주세요: A(뜻), B(뜻)"를 쓴다):`,
    ...lines,
  ];
}

// Question labels per session.

export const LABELS_PREFIX = 'question_labels:';

interface LabelState {
  /** Index of the next free label (A=0). */
  next: number;
}

const read = (store: Store, sessionId: string): LabelState => store.getJson<LabelState>(LABELS_PREFIX + sessionId) ?? { next: 0 };

/** The next free label of a session ('A' for one with none used). */
export function nextLabel(store: Store, sessionId: string): string {
  return labelAt(read(store, sessionId).next);
}

/** A new session's carried questions took A … up to `count` - 1: its own start after them. */
export function startLabelsAfter(store: Store, sessionId: string, count: number): void {
  const s = read(store, sessionId);
  store.setJson(LABELS_PREFIX + sessionId, { next: Math.max(s.next, count) } satisfies LabelState);
}

/**
 * Every label a turn's text asked a question with: the question lines ("X. …?", "X(note). …?", a carried one shown again as
 * "A(옛 G, #1234). …?"). The remaining-questions list (the closing step "N. 남은 질문에 답해 주세요: …", before
 * 2026-11-12 a "남은 질문:" line) is not read here: its labels were asked on question lines before (or carried
 * over, startLabelsAfter), and words on it ("F(새PC 단계)") once moved the next label far past them.
 */
export function usedLabels(text: string): string[] {
  return Object.keys(parseQuestions(text));
}

/** Stop hook: the labels a turn used move the next one past them (never back). */
export function noteAnswerLabels(store: Store, sessionId: string, answer: string): void {
  const used = usedLabels(answer).map(labelIndex);
  if (!used.length) return;
  const s = read(store, sessionId);
  const next = Math.max(s.next, Math.max(...used) + 1);
  if (next !== s.next) store.setJson(LABELS_PREFIX + sessionId, { next } satisfies LabelState);
}

/** Prompt hook: one line with the next label. */
export function labelNotice(store: Store, sessionId: string): string {
  return `<${TAG.questionLabel}>이 세션의 다음 질문 알파벳: ${nextLabel(store, sessionId)} (훅이 센다. 새로 묻는 질문은 이 알파벳부터 붙인다)</${TAG.questionLabel}>`;
}
