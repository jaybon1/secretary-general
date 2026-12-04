/**
 * The secretary's turns as the answer tool knows them (feature answer-compose). The prompt hook gives each turn an id and
 * says it in a `<secretary-turn>` block with the turn's kind; the answer tool is called with that id and so learns the
 * session, the transcript and what to put in by itself (the MCP server knows its session only from the Claude process that started it, and not in another CLI). A prompt
 * that comes while the turn still runs (the user typing during it) keeps the turn's id. The Stop hook closes the turn when
 * it really ends.
 */
import { randomUUID } from 'node:crypto';
import type { Store } from '../store/store.ts';
import { personText, promptSource } from '../core/prompt-sender.ts';
import { openQuestionItems, openQuestionLine, parseAnswers, settleConditions, takeCascadeNotes, type CloseReason, type ConditionOutcome, type QuestionShape } from '../store/open-questions.ts';
import { questionsToJudge } from './checks.ts';
import { getStructuredMessage } from '../store/structured-messages.ts';
import { conditionOf, type ComposeInput } from './schema.ts';
import { conditionNote, objectParticle, subjectParticle } from '../mistake-guards/answer-rules.ts';
import { PROJECT_ROOT } from '../core/config.ts';
import { featureEnabled } from '../core/features.ts';
import { FEATURE, TAG, TOOL } from '../core/names.ts';
import { dateWords, directiveWords } from './user-words.ts';
import type { TurnItemDraft } from '../core/turn-items.ts';
import { itemsBlock, mergeItems, userAnswerItems, type TurnItem } from './turn-items.ts';
import { laterKeys } from '../store/turn-later.ts';
import type { AnswerReasonKind } from '../store/store.ts';
import { QUEUED_PREFIX } from '../store/conversation-log.ts';
import { pendingLinks, type ActionRecord } from './memory-actions.ts';
import { linkMemoryRow } from '../store/memories.ts';
import { quoteLine, saveQuote } from '../memory/source-quote.ts';
import { answerFilePath } from './answer-file.ts';

export type TurnKind = 'user' | 'voice' | 'notification' | 'peer' | 'machine';

/** What the answer tool may add by itself, as values the notices the prompt hook ran this turn handed over (hooks/prompt-notices.ts). */
export interface TurnAttach {
  /** The context-size lines: for an answer with nothing next, and for one with things to do. */
  contextSize?: { none: string[]; steps: string[] };
  /** The memory-consolidation line (only for an answer with nothing next). */
  consolidate?: string;
  /** The to-do summary as the to-do notice showed it this turn (its feature on): an answer with nothing next ends with it. */
  todoSummary?: string;
}

export interface TurnInfo {
  id: string;
  sessionId: string;
  transcriptPath?: string;
  kind: TurnKind;
  /** The user's words another session passed on (the answer's first line quotes them). */
  voice?: string;
  /** Question labels the user's words this turn answered ("a1 b2"): they leave the remaining step. */
  answered: string[];
  attach: TurnAttach;
  /** The user's own words of the turn (its prompt and any said during it; none for a notification or another session's message). */
  said?: string[];
  /** How many times the answer tool refused this turn's fields (kept in the turn record only, not the mistakes record). */
  refused?: number;
  /** Where each refusal sent the secretary back to (checks.ts Back), one list per refused call: the turn record keeps them. */
  backs?: string[][];
  /** How many calls in a row each problem was refused for (compose.ts: three in a row stops the fixing). */
  streak?: Record<string, number>;
  /**
   * The last call that passed: its stored row, its question labels, the remaining step's items and the to-do summary it
   * handed back for an answer with nothing next (the Stop hook compares the answer with them), the questions its
   * handled closed with the user's words that answered each (the Stop hook closes them as answered on those words' row),
   * and the questions whose answer it handled as asked back (the Stop hook does not close them as answered by the pick).
   * `shown`: what its text handed back (the program's values, the warnings, the report line), for a later pass of the turn
   * to hand back only what changed (compose.ts laterPassText).
   */
  passed?: {
    id: number;
    labels: string[];
    remaining: string[];
    todoSummary?: string;
    answeredWords?: Record<string, string>;
    askedBack?: string[];
    shown?: { values: string[]; warns: string[]; reports: string };
  };
  /** What the notices asked the secretary to deal with this turn and the user's answers, numbered (turn-items.ts). */
  items?: TurnItem[];
  /** Lines only told with the list (instruction-like words: never refused). */
  notes?: string[];
  /**
   * Why a user answer of the turn left no memory, as the last pass said (handled not_saved): the Stop hook writes each to
   * the missed-decision check's reasons once the answer's row is logged (flushAnswerReasons).
   */
  answerReasons?: Array<{ words: string; reason: AnswerReasonKind; memoryId: number | null }>;
  /** What each memory action's key did this turn (memory-actions.ts): a call made again is matched to it by key. */
  memory?: Record<string, ActionRecord>;
  /** Every call that passed this turn, in order: its stored row and its question labels (a later pass replaces `passed`, not these). */
  passes?: Array<{ id: number; labels: string[] }>;
  /** The claims a pass of this turn quoted their sources' words beside (source-quotes.ts sig): a later pass leaves them out. */
  quoted?: string[];
  /** When the prompt hook made it (ISO). */
  at: string;
}

const TURN_PREFIX = 'answer_turn:';
const OPEN_PREFIX = 'answer_turn_open:';
/** The per-session keys of this file ("<prefix><session id>"): the idle tick drops those of sessions quiet for a week. */
export const TURN_SESSION_PREFIXES = [OPEN_PREFIX];
/** The turns whose memories or answer reasons still wait for their conversation rows (flushLeftTurns). */
const PENDING_KEY = 'answer_turn_pending';
/** A turn left open this long (its Stop hook never ran: a crash, a kill) is not taken up again by a new prompt. */
const OPEN_KEEP_MS = 2 * 3600 * 1000;
/** Turns kept this long for the answer tool to look up; older ones are dropped when a new one is made. */
const KEEP_MS = 7 * 24 * 3600 * 1000;

export function turnKind(prompt: string): TurnKind {
  const source = promptSource(prompt);
  if (source !== 'machine') return source;
  if (/<task-notification[\s>]/.test(prompt)) return 'notification';
  if (/^\s*(?:Another Claude session sent a message:|<(?:agent|cross-session)-message\b)/.test(prompt)) return 'peer';
  return 'machine';
}

export const TURN_KIND_TEXT: Record<TurnKind, string> = {
  user: '사용자 질문',
  voice: '다른 세션이 전한 사용자 말',
  notification: '뒤에서 돈 일의 알림',
  peer: '다른 세션 메시지',
  machine: '프로그램 메시지',
};

/**
 * The prompt hook: the turn this prompt belongs to. A turn of the session still open (no Stop since, made lately) takes
 * the prompt in (its answered labels added); otherwise a new turn starts.
 */
export function startTurn(store: Store, sessionId: string, prompt: string, transcriptPath?: string, now = Date.now()): TurnInfo {
  const answered = parseAnswers(personText(prompt)).map((l) => l.toUpperCase());
  // The user's own words: a prompt they typed or another session passed on, not a notification or a peer's report.
  const words = promptSource(prompt) !== 'machine' ? personText(prompt).trim() : '';
  const open = store.getJson<{ id: string; at: string }>(OPEN_PREFIX + sessionId);
  const kept = open && now - Date.parse(open.at) < OPEN_KEEP_MS ? readTurn(store, open.id) : undefined;
  if (kept) {
    const merged = { ...kept, answered: [...new Set([...kept.answered, ...answered])], ...(words ? { said: [...(kept.said ?? []), words] } : {}) };
    store.setJson(TURN_PREFIX + kept.id, merged);
    return merged;
  }
  const kind = turnKind(prompt);
  const info: TurnInfo = {
    id: `t-${randomUUID().slice(0, 8)}`,
    sessionId,
    ...(transcriptPath ? { transcriptPath } : {}),
    kind,
    ...(kind === 'voice' ? { voice: personText(prompt).trim() } : {}),
    answered,
    ...(words ? { said: [words] } : {}),
    attach: {},
    at: new Date(now).toISOString(),
  };
  dropOldTurns(store, now);
  store.setJson(TURN_PREFIX + info.id, info);
  store.setJson(OPEN_PREFIX + sessionId, { id: info.id, at: info.at });
  return info;
}

export function readTurn(store: Store, id: string): TurnInfo | undefined {
  return store.getJson<TurnInfo>(TURN_PREFIX + id);
}

/** The turn still open in a session (made by the prompt hook, not closed by a Stop since). */
export function openTurn(store: Store, sessionId: string): TurnInfo | undefined {
  const open = store.getJson<{ id: string }>(OPEN_PREFIX + sessionId);
  return open ? readTurn(store, open.id) : undefined;
}

export function setTurnAttach(store: Store, id: string, attach: TurnAttach): void {
  const t = readTurn(store, id);
  if (t) store.setJson(TURN_PREFIX + id, { ...t, attach: { ...t.attach, ...attach } });
}

/** A refused call: counted, where it sent back to, and the problems' streaks. */
export function noteRefusal(store: Store, id: string, backs: string[], streak: Record<string, number>): void {
  const t = readTurn(store, id);
  if (t) store.setJson(TURN_PREFIX + id, { ...t, refused: (t.refused ?? 0) + 1, backs: [...(t.backs ?? []), backs], streak });
}

/** The turn the prompt hook left open in a session lately (as startTurn takes one up: not one a crash left hours ago). */
export function liveOpenTurn(store: Store, sessionId: string, now = Date.now()): TurnInfo | undefined {
  const open = store.getJson<{ id: string; at: string }>(OPEN_PREFIX + sessionId);
  return open && now - Date.parse(open.at) < OPEN_KEEP_MS ? readTurn(store, open.id) : undefined;
}

/**
 * A call that passed: the streaks start again, the Stop hook compares the answer with this call, its labels join the
 * turn's passes, and its user answers' reasons replace those of an earlier pass.
 */
export function notePassed(store: Store, id: string, passed: NonNullable<TurnInfo['passed']>, answerReasons: NonNullable<TurnInfo['answerReasons']> = []): void {
  const t = readTurn(store, id);
  if (t) store.setJson(TURN_PREFIX + id, { ...t, streak: {}, passed, passes: [...(t.passes ?? []), { id: passed.id, labels: passed.labels }], answerReasons });
  if (t && answerReasons.length) markPending(store, id);
}

/** The claims a pass quoted the sources of (compose.ts): added to the turn's. */
export function noteQuoted(store: Store, id: string, quoted: string[]): void {
  const t = readTurn(store, id);
  if (t) store.setJson(TURN_PREFIX + id, { ...t, quoted: [...new Set([...(t.quoted ?? []), ...quoted])] });
}

function markPending(store: Store, id: string): void {
  const list = store.getJson<string[]>(PENDING_KEY) ?? [];
  if (!list.includes(id)) store.setJson(PENDING_KEY, [...list, id]);
}

/** What the turn's memory actions did, kept after each one (a memory saved waits for its row: the turn is marked pending). */
export function setTurnMemory(store: Store, id: string, records: Record<string, ActionRecord>): void {
  const t = readTurn(store, id);
  if (!t) return;
  store.setJson(TURN_PREFIX + id, { ...t, memory: records });
  if (pendingLinks(records).length) markPending(store, id);
}

interface TurnRow {
  id: number;
  /** Its text without the front a word typed during the turn carries. */
  content: string;
  /** The person's words as the prompt hook kept them (TurnInfo.said). */
  said: string;
  queued: boolean;
}

/**
 * The session's user rows a turn may have said, newest first. A turn flushed late (its Stop never ran) takes only rows
 * logged since it began, a minute's slack for the clocks: an older row with the same words ("b1") is another turn's.
 */
function turnRows(store: Store, t: TurnInfo, late: boolean): TurnRow[] {
  const since = Date.parse(t.at) - 60_000;
  return store
    .sessionTail(t.sessionId, 30, 'user')
    .filter((r) => !late || Date.parse(r.created_at) >= since)
    .reverse()
    .map((r) => {
      const queued = r.content.startsWith(QUEUED_PREFIX);
      const content = queued ? r.content.slice(QUEUED_PREFIX.length) : r.content;
      return { id: r.id, content, said: personText(content).trim(), queued };
    });
}

/**
 * Once a turn's rows are logged: what waited for them is written on them. A memory a memory action saved gets its
 * conversation row (the user's call 2026-11-29: a decision on the row of the words it came from, not the turn's last
 * prompt): the row its quote stands in (a word typed during the turn too), else the row of the user answer it was saved
 * for, else the turn's prompt; a decision's quote found there is kept with its line. Each reason a pass gave for a user
 * answer that left no memory goes to the missed-decision check's table (memory/missed-answers.ts) on the row that said it,
 * so the consolidation does not ask about it again (one reason per row: a row that answered several questions gets its
 * first answer's). `late`: the turn's Stop never ran (flushLeftTurns): only rows logged since the turn began count, and
 * what finds no row waits for a later try. Returns how many memories and reasons got a row, and whether any still waits.
 */
export function flushTurn(store: Store, t: TurnInfo, late = false): { links: number; reasons: number; waiting: boolean } {
  const rows = turnRows(store, t, late);
  const records = { ...(t.memory ?? {}) };
  let links = 0;
  let waiting = false;
  for (const [key, rec] of Object.entries(records)) {
    if (rec.kind !== 'remember' || rec.made === undefined || !rec.link) continue;
    const m = store.getMemory(rec.made);
    if (m && m.source_log_id === null) {
      let row: TurnRow | undefined;
      let line: number | null = null;
      if (rec.quote)
        for (const r of rows) {
          line = quoteLine(r.content, rec.quote);
          if (line !== null) {
            row = r;
            break;
          }
        }
      if (!row && rec.words) row = rows.find((r) => r.said === rec.words!.trim());
      if (!row) row = rows.find((r) => !r.queued);
      if (!row) {
        waiting = true;
        continue;
      }
      if (linkMemoryRow(store.db, rec.made, row.id, t.sessionId)) links++;
      if (rec.quote && line !== null) saveQuote(store, rec.made, rec.quote, { logId: row.id, line });
    }
    records[key] = { ...rec, link: false };
  }
  const reasons = t.answerReasons ?? [];
  const done = new Set<number>();
  const left: typeof reasons = [];
  for (const r of reasons) {
    const row = rows.find((x) => x.said === r.words.trim());
    if (!row) {
      if (late) left.push(r);
      continue;
    }
    if (done.has(row.id)) continue;
    store.setAnswerReason(row.id, r.reason, r.memoryId);
    done.add(row.id);
  }
  const now = readTurn(store, t.id) ?? t;
  store.setJson(TURN_PREFIX + t.id, { ...now, ...(t.memory ? { memory: records } : {}), answerReasons: left });
  return { links, reasons: done.size, waiting: waiting || left.length > 0 };
}

/** Stop hook, once the turn's rows are logged: flushTurn on the session's open turn. Returns how many reasons got a row. */
export function flushAnswerReasons(store: Store, sessionId: string): number {
  const t = openTurn(store, sessionId);
  return t ? flushTurn(store, t).reasons : 0;
}

/**
 * The turns whose Stop never ran (a crash, a kill, a turn cut off and left past its keep): once a later hook's catch-up
 * logged their rows, what waited is written on them (flushTurn, late). A turn still open in its session is left to its
 * own Stop. Returns how many turns were done with.
 */
export function flushLeftTurns(store: Store, now = Date.now()): number {
  const list = store.getJson<string[]>(PENDING_KEY) ?? [];
  if (!list.length) return 0;
  const keep: string[] = [];
  let done = 0;
  for (const id of list) {
    const t = readTurn(store, id);
    if (!t) continue;
    if (liveOpenTurn(store, t.sessionId, now)?.id === t.id) {
      keep.push(id);
      continue;
    }
    if (flushTurn(store, t, true).waiting) keep.push(id);
    else done++;
  }
  store.setJson(PENDING_KEY, keep);
  return done;
}

/**
 * The prompt hook: items for the turn's list (the notices' and the user's answers) added to the turn; the same thing
 * told again is not added twice, one put off in this context is left out (turn-items.ts mergeItems).
 */
export function addTurnItems(store: Store, id: string, drafts: TurnItemDraft[], notes: string[] = []): TurnInfo | undefined {
  const t = readTurn(store, id);
  if (!t) return undefined;
  const items = mergeItems(t.items ?? [], drafts, laterKeys(store, t.sessionId));
  const allNotes = [...new Set([...(t.notes ?? []), ...notes])];
  const next = { ...t, ...(items.length ? { items } : {}), ...(allNotes.length ? { notes: allNotes } : {}) };
  store.setJson(TURN_PREFIX + id, next);
  return next;
}

/**
 * Stop hook: the questions of the turn's last pass, by the label each got (alphabet, short name, sentence, options,
 * recommended option, who asked), for the open-question list to keep with the question (store/open-questions.ts
 * updateOpenQuestions). {} when the turn passed none.
 */
export function questionShapes(store: Store, sessionId: string): Record<string, QuestionShape> {
  const t = openTurn(store, sessionId);
  const row = t?.passed ? getStructuredMessage(store.db, t.passed.id) : undefined;
  if (!t?.passed || !row) return {};
  let input: ComposeInput;
  try {
    input = JSON.parse(row.json) as ComposeInput;
  } catch {
    return {};
  }
  const out: Record<string, QuestionShape> = {};
  (input.questions ?? []).forEach((q, i) => {
    const label = t.passed!.labels[i];
    if (!label) return;
    const rec = q.options.findIndex((o) => o.recommended);
    const cond = conditionOf(q);
    out[label] = { label, short: q.short, text: q.text, options: q.options.map((o) => o.text), recommended: rec >= 0 ? rec + 1 : null, origin: q.origin, ...(cond ? { dependsOn: cond } : {}) };
  });
  return out;
}

/**
 * Stop hook, once the turn's rows are logged: the questions the turn's last pass closed through handled (an answer in
 * words included), each with the user row whose words answered it, for the open-question list to close them as answered
 * there (store/open-questions.ts updateOpenQuestions). A label whose words match no row of the turn is left out (it then
 * closes as before, without an answer row). {} when the turn passed none.
 */
export function handledAnswerRows(store: Store, sessionId: string): Record<string, number> {
  const t = openTurn(store, sessionId);
  const words = t?.passed?.answeredWords;
  if (!t || !words || !Object.keys(words).length) return {};
  const rows = turnRows(store, t, false);
  const out: Record<string, number> = {};
  for (const [label, said] of Object.entries(words)) {
    const row = said.trim() ? rows.find((r) => r.said === said.trim()) : undefined;
    if (row) out[label] = row.id;
  }
  return out;
}

/** Stop hook: the labels the turn's last pass handled as asked back (question_back), [] when it passed none. */
export function askedBackOfTurn(store: Store, sessionId: string): string[] {
  return openTurn(store, sessionId)?.passed?.askedBack ?? [];
}

/** The Stop hook, when the turn really ended: a later prompt starts a new turn. */
export function closeTurn(store: Store, sessionId: string): void {
  store.deleteMeta(OPEN_PREFIX + sessionId);
}

function dropOldTurns(store: Store, now: number): void {
  const rows = store.db.prepare('SELECT key, value FROM meta WHERE key LIKE ?').all(`${TURN_PREFIX}%`) as Array<{ key: string; value: string }>;
  for (const r of rows) {
    try {
      if (now - Date.parse((JSON.parse(r.value) as TurnInfo).at) > KEEP_MS) store.deleteMeta(r.key);
    } catch {
      store.deleteMeta(r.key);
    }
  }
}

/** Whether the answer tool's feature is on in this copy's features.json (on without the file, like every feature). */
export function composeOn(root = PROJECT_ROOT): boolean {
  return featureEnabled(FEATURE.answerCompose, root);
}

/**
 * The prompt hook's block: the turn's id and kind, what the tool will ask of the user's words, and the steps only this
 * turn can say (its answer file, the call, the edit on a refusal, how a source is named). The rest of the flow (when to
 * fill, reviewing the pass, writing the answer) is the tool's description and AGENTS.md's (the user's call 2026-12-04: said
 * again here on every prompt, it was the same words a third time).
 */
export function turnNotice(store: Store, sessionId: string, prompt: string, transcriptPath?: string, notices: TurnItemDraft[] = []): string {
  const first = !liveOpenTurn(store, sessionId);
  const started = startTurn(store, sessionId, prompt, transcriptPath);
  const words = promptSource(prompt) !== 'machine' ? personText(prompt).trim() : '';
  // The conditional questions the user's words settle (store/open-questions.ts): one whose condition the answer it leans on
  // does not meet is closed before the turn's lists are made, and each outcome is told with the list.
  // Those closed since the last turn because the question they lean on left without an answer are told here too.
  const conditions = conditionLines([...takeCascadeNotes(store), ...(words ? settleConditions(store, words) : [])]);
  const answers = words ? userAnswerItems(store, words, { first, ...(first ? { lastAnswer: store.lastAnswer(sessionId)?.content ?? '' } : {}) }) : [];
  const directive = directiveWords(words);
  const notes = [...conditions, ...(directive.length ? [`[사용자 말] 지시·선호 같은 말("${directive.slice(0, 3).join('", "')}"): 기억할 지시·선호면 저장한다(낱말로 고른 것이라 틀릴 수 있어 알림만 한다)`] : [])];
  const t = addTurnItems(store, started.id, [...notices, ...answers], notes) ?? started;
  const said = (t.said ?? []).join('\n');
  const dates = dateWords(said);
  const hasAnswers = (t.items ?? []).some((i) => i.kind === 'user-answer');
  const wordsNeed = hasAnswers ? ' · 사용자 답은 처리할 것의 항목마다 saved/not_saved(그 밖의 말은 user_words에 적어도 된다)' : ' · 사용자 말 처리(user_words) 필수';
  const needs = said ? `${wordsNeed}${dates.length ? ` · 날짜 표현 "${dates.slice(0, 3).join(', ')}": user_words.calendar 필수` : ''}` : '';
  const list = [itemsBlock(t.items ?? []), openQuestionsBlock(store, t), ...(t.notes ?? [])].filter(Boolean);
  return `<${TAG.turn} id="${t.id}">이번 턴: ${TURN_KIND_TEXT[t.kind]}${needs}. 답 JSON: ${answerFilePath(t.id)}에 Write → ${TOOL.composeAnswer}(file=그 경로) → 거절되면 걸린 항목만 Edit 뒤 다시 부름. 출처: [출처 t3] → { "seen": "t3" }.${list.length ? `\n${list.join('\n')}\n` : ''}</${TAG.turn}>`;
}

/**
 * The questions still open that the answer is to judge (the user's call 2026-12-01: each open question kept, closed or
 * deferred every turn), as the turn's block lists them: those the user answered this turn are left out (they are the
 * list's user-answer items, or closed by the pick). '' when there are none.
 */
export function openQuestionsBlock(store: Store, t: Pick<TurnInfo, 'answered' | 'items'>): string {
  const open = questionsToJudge({ openQuestions: openQuestionItems(store), answered: t.answered, items: t.items ?? [] }, new Set());
  if (!open.length) return '';
  // The letters and the three words only (the user's call 2026-12-04): what each does is the tool's description's.
  return [`열린 질문(${open.length}개, 다시 묻지 않는 것마다 open_questions에 keep·close·defer):`, ...open.map((q) => `- ${openQuestionLine(q)}`)].join('\n');
}

/** How the question a conditional one leans on left the list without an answer, as the turn's line says it. */
const BASE_CLOSED_WORDS: Record<Exclude<CloseReason, 'answered' | 'condition-unmet'>, string> = {
  'not-in-list': '비서가 닫거나 보류함',
  expired: '7일 지나 저절로 닫힘',
  purged: '물은 대화를 지움',
};

/**
 * The turn's lines for what the user's words did to the conditional questions (settleConditions), and for those closed
 * since the last turn because the question they lean on left without an answer (takeCascadeNotes), one each.
 */
export function conditionLines(outcomes: ConditionOutcome[]): string[] {
  const cond = (o: ConditionOutcome) => `${o.label}(${conditionNote({ label: o.on, option: o.option })})`;
  return outcomes.map((o) => {
    if (o.kind === 'unmet' && o.baseClosed && o.baseClosed !== 'condition-unmet')
      return `[조건부 질문] ${cond(o)}: 기대는 질문 ${o.on}${subjectParticle(o.on)} 답 없이 닫혀(${BASE_CLOSED_WORDS[o.baseClosed as keyof typeof BASE_CLOSED_WORDS] ?? o.baseClosed}) 조건을 채울 수 없어 프로그램이 함께 닫았다(open_questions에 적지 않는다. 답에서 한 줄로 알린다)`;
    if (o.kind === 'unmet')
      return `[조건부 질문] ${cond(o)}: ${o.cascade ?`기대는 질문 ${o.on}${subjectParticle(o.on)} 조건 안 맞음으로 닫혀` : `${o.on}${objectParticle(o.on)} ${o.picked}번으로 답해`} 조건이 안 맞아 프로그램이 닫았다(open_questions에 적지 않는다. 답에서 한 줄로 알린다)`;
    if (o.kind === 'unclear')
      return `[조건부 질문] ${cond(o)}: ${o.picked === 'other' ? `${o.on}${objectParticle(o.on)} 기타(직접 입력)로 답해` : typeof o.picked === 'number' ? `${o.on}${objectParticle(o.on)} ${o.picked}번으로 답했는데 ${o.label}도 답해` : `${o.on}${objectParticle(o.on)} 말로 답해`} 조건을 프로그램이 가릴 수 없다. 비서가 ${o.on}의 답을 보고 ${o.label}${objectParticle(o.label)} 판단한다(open_questions의 keep·close, ${o.label}의 답이 왔으면 그 처리)`;
    return `[조건부 질문] ${cond(o)}: ${o.on}${subjectParticle(o.on)} 아직 답이 없는데 ${o.label}에 답했다. 답은 받되 ${o.on}의 답이 조건에 맞는지 확인한다(맞지 않으면 그 답은 쓰지 않는다고 알린다)`;
  });
}

/** The turn id in a block turnNotice wrote ('' when there is none). */
export const turnIdIn = (block: string): string => new RegExp(`<${TAG.turn} id="([^"]+)"`).exec(block)?.[1] ?? '';
