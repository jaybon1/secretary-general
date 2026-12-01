/**
 * The turn's list (feature answer-compose, the user's calls 2026-11-28/29): what the prompt notices ask the secretary to
 * deal with this turn (a finding of the last answer's checks, its own to-dos come due, a row of its notices, missing install items, a watcher off, the memory consolidation's report to show, a work's history
 * row a program wrote: handled other than "later", the row is marked handled; a work whose last open row closed this turn,
 * added by the answer tool itself: workspace/children-done.ts) and the user's
 * answers to open questions, numbered in the `<secretary-turn>` block. The answer tool asks what was done with each item
 * (handled, schema.ts) and holds it against the turn where it can (checks.ts handledProblems): the secretary passed over
 * such notices and answers before, each in its own tag.
 *
 * A prompt that comes while the turn runs adds its items to the same list (the same thing told again is not added twice).
 * An item put off with a reason ("later") is not listed again within the context (store/turn-later.ts).
 *
 * The user's answers: a pick ("b1", parseAnswers' form), words after a label ("a - …", parseLabelReplies), or a short
 * go-ahead after an answer that recommended or asked (memory/missed-answers.ts spokenAnswer). A pick is said with its
 * option's words, read from the kept fields of the answer that asked it (structured_messages), else from the question as
 * the open list keeps it, else from the row that first asked it (a question carried into a new session got a new label;
 * the row it was asked in keeps the old one).
 */
import type { TurnItemDraft, TurnItemKind } from '../core/turn-items.ts';
import type { Store } from '../store/store.ts';
import { parseLabelReplies, parseQuestions, readOpenQuestionState, type QuestionDef } from '../store/open-questions.ts';
import { spokenAnswer } from '../memory/missed-answers.ts';
import { squash } from './evidence.ts';

/** What may be done with an item (each kind allows some: ITEM_DOS). */
export const HANDLED_DOS = ['correct', 'dismiss', 'close', 'review', 'unmark', 'later', 'keep', 'told', 'ask', 'ack', 'relaunch', 'finish', 'shown', 'update'] as const;
export type HandledDo = (typeof HANDLED_DOS)[number];

/** The ways each kind may be dealt with; a user answer is answered with saved / not_saved instead. */
export const ITEM_DOS: Record<TurnItemKind, readonly HandledDo[]> = {
  'answer-check': ['correct', 'dismiss'],
  'todo-due': ['close', 'review', 'unmark', 'later'],
  notice: ['told', 'ask', 'ack', 'later'],
  setup: ['told', 'later'],
  watch: ['relaunch', 'finish', 'later'],
  'consolidate-report': ['shown'],
  'work-event': ['told', 'ask', 'update', 'later'],
  // Its status is decided now (the user's call: a closed last step left the work above it stale when this was put off).
  'work-parent': ['update', 'keep'],
  'user-answer': [],
};

/** The ways that need a reason: found right, put off, left as it is. */
export const WHY_NEEDED: ReadonlySet<HandledDo> = new Set(['dismiss', 'later', 'keep']);

export const DO_TEXT: Record<HandledDo, string> = {
  correct: 'correct 바로잡음(corrections에 그 분류로)',
  dismiss: 'dismiss 다시 보니 맞음(why)',
  close: 'close 닫음(memory의 forget이나 remember의 supersedes, close_as)',
  review: 'review 다시 볼 날 새로(memory의 todo_review)',
  unmark: 'unmark 표시 되돌림(memory의 todo_unmark)',
  later: 'later 나중(why, 이 맥락에서 다시 안 알림)',
  keep: 'keep 그대로 둠(why)',
  told: 'told 이 답에서 알림',
  ask: 'ask 질문으로 물음(questions)',
  ack: 'ack 닫음(memory의 notice_ack)',
  relaunch: 'relaunch 모니터링 다시 띄움',
  finish: 'finish 업무 마무리(memory의 task)',
  shown: 'shown 보고를 sections로 보여 줌',
  update: 'update 업무 고침(memory의 task, key)',
};

export const KIND_TEXT: Record<TurnItemKind, string> = {
  'answer-check': '지난 답 검사',
  'todo-due': '비서 할 일',
  notice: '비서 알림',
  setup: '설치 점검',
  watch: '모니터링',
  'consolidate-report': '기억 정리 보고',
  'work-event': '업무 이력',
  'work-parent': '상위 업무',
  'user-answer': '사용자 답',
};

export interface TurnItem extends TurnItemDraft {
  /** Its number in the turn's list, from 1; it stays when a later prompt of the turn adds items. */
  n: number;
}

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** What the secretary writes for an item, as the list says it. */
export function itemWays(i: Pick<TurnItem, 'kind'>): string {
  if (i.kind === 'user-answer') return 'saved(이 턴에 저장한 기억 번호나 memory의 key) / not_saved(까닭: question_back·one_off·already_saved·changed_later)';
  return ITEM_DOS[i.kind].map((d) => d).join(' / ');
}

/** One line of the list: "2. [비서 할 일] #1234 … → close / review / unmark / later". */
export function itemLine(i: TurnItem): string {
  const kind = i.kind === 'user-answer' && !i.label ? '사용자 말' : KIND_TEXT[i.kind];
  return `${i.n}. [${kind}] ${i.text} → ${itemWays(i)}`;
}

/** The list's head line and its items ('' for none). */
export function itemsBlock(items: TurnItem[]): string {
  if (!items.length) return '';
  const ways = [...new Set(items.flatMap((i) => (i.kind === 'user-answer' ? [] : ITEM_DOS[i.kind])))];
  return [
    `처리할 것(${items.length}개, compose_answer의 handled에 번호마다 { "item": N, "do": "…" }(나중·맞음·그대로는 "why"도, memory 처리로 했으면 "key"도), 사용자 답은 { "item": N, "saved": ["memory의 key" 또는 기억 번호] } 또는 { "item": N, "not_saved": { "kind": "…", "why": "…" } }로 적는다. 프로그램이 이 턴 도구 기록·DB와 대조한다):`,
    ...items.map(itemLine),
    ...(ways.length ? [`(뜻: ${ways.map((w) => DO_TEXT[w]).join(' · ')})`] : []),
  ].join('\n');
}

/**
 * The turn's list with new items added: one with a key already there, or another notice of the same to-do (its pending
 * line after its full one), is not added again; one put off in this context (`later`) is left out. Numbers go on from the
 * last one.
 */
export function mergeItems(have: TurnItem[], drafts: TurnItemDraft[], later: ReadonlySet<string>): TurnItem[] {
  const out = [...have];
  let n = have.reduce((m, i) => Math.max(m, i.n), 0);
  for (const d of drafts) {
    if (later.has(d.key) || (d.kind === 'todo-due' && d.ref !== undefined && later.has(`todo:${d.ref}`))) continue;
    if (out.some((i) => i.key === d.key || (d.kind === 'todo-due' && i.kind === 'todo-due' && i.ref === d.ref))) continue;
    out.push({ ...d, n: ++n });
  }
  return out;
}

/** The keys a "later" puts off: the item's own, and for a to-do every notice of it (store/turn-later.ts). */
export const laterKeysOf = (i: TurnItem): string[] => [i.key, ...(i.kind === 'todo-due' && i.ref !== undefined ? [`todo:${i.ref}`] : [])];

// ---- the user's answers -----------------------------------------------------------------------------------------------

/**
 * The options of a question as a kept question block has them (parseQuestions joins the block's lines with spaces):
 * "B. 무엇으로 할까요? 1. 노트 (추천) > 근거: … 2. 기억 3. 기타 (직접 입력)" → ["노트", "기억", "기타 (직접 입력)"].
 * Each number is looked for after the one before, so a number inside an option's words does not start one.
 */
export function optionTexts(block: string): string[] {
  const q = block.search(/[?？]/);
  const rest = q >= 0 ? block.slice(q + 1) : block;
  const at: number[] = [];
  let from = 0;
  for (let k = 1; k < 30; k++) {
    const m = new RegExp(`(?:^|\\s)${k}[.)]\\s`).exec(rest.slice(from));
    if (!m) break;
    at.push(from + m.index + m[0].length);
    from = from + m.index + m[0].length;
  }
  return at.map((s, i) => {
    const end = i + 1 < at.length ? rest.lastIndexOf(`${i + 2}`, at[i + 1]) : rest.length;
    return rest
      .slice(s, end)
      .replace(/\s>\s.*$/, '')
      .replace(/\s*\(추천\)\s*/, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  });
}

/** The question sentence of a kept block, without its label. */
const sentenceOf = (block: string) => {
  const flat = block.replace(/^\s*(?:[-*]\s*)?[A-Z]{1,2}(?:\s?\([^()\n]{1,60}\))?\.\s*/, '');
  const q = flat.search(/[?？]/);
  return q >= 0 ? flat.slice(0, q + 1) : flat;
};

/**
 * The options of an open question: from the question's shape the Stop hook kept with it (session_questions.options), else
 * from the kept fields of the answer that asked it (the answer tool keeps them, structured_messages), else from its kept
 * block, else from the row that first asked it (under the label it had there).
 */
export function optionsFor(store: Store, label: string, def: QuestionDef): string[] {
  // The question's fields as the Stop hook kept them from the pass (session_questions.options): read first.
  if (def.shape?.options.length) return [...def.shape.options, '기타 (직접 입력)'];
  const sentence = squash(sentenceOf(def.text));
  if (sentence.length >= 6) {
    const rows = store.db.prepare("SELECT json FROM structured_messages WHERE kind = 'secretary_answer' AND session_id IS ? ORDER BY id DESC LIMIT 60").all(def.session || null) as Array<{ json: string }>;
    for (const r of rows) {
      try {
        const qs = (JSON.parse(r.json) as { questions?: Array<{ text: string; options: Array<{ text: string }> }> }).questions ?? [];
        const hit = qs.find((q) => {
          const s = squash(q.text);
          return s.length >= 6 && (sentence.includes(s) || s.includes(sentence));
        });
        if (hit) return [...hit.options.map((o) => o.text), '기타 (직접 입력)'];
      } catch {
        // a row not readable as fields
      }
    }
  }
  const kept = optionTexts(def.text);
  if (kept.length) return kept;
  if (def.logId) {
    const row = store.logAround(def.logId, 0, 0).find((r) => r.id === def.logId);
    const asked = row ? parseQuestions(row.content) : {};
    const block = asked[def.formerly?.at(-1) ?? label] ?? asked[label];
    if (block) return optionTexts(block);
  }
  return [];
}

/** "B1", "zz2": a pick of an option, with the label and the option's number. */
const PICK = /(?<![A-Za-z])([A-Za-z]{1,2})(\d{1,2})(?![\dA-Za-z])/g;

export interface AnswerContext {
  /** The prompt is the turn's first (a short go-ahead counts only there: one said later in the turn is a talk of its own). */
  first: boolean;
  /** The answer before this turn (the go-ahead's recommendation or question). */
  lastAnswer?: string;
}

/** The user's answers in their words as items of the turn's list. */
export function userAnswerItems(store: Store, words: string, ctx: AnswerContext): TurnItemDraft[] {
  const said = words.trim();
  if (!said) return [];
  const state = readOpenQuestionState(store);
  const open = new Set(state?.open ?? []);
  const out: TurnItemDraft[] = [];
  const shortOf = (l: string) => {
    const d = state?.defs[l];
    return d?.name ?? clip(d ? sentenceOf(d.text).replace(/[?？]$/, '') : '', 20);
  };
  const picked = new Set<string>();
  for (const m of said.matchAll(PICK)) {
    const label = m[1].toUpperCase();
    const n = Number(m[2]);
    if (!open.has(label) || picked.has(`${label}${n}`)) continue;
    picked.add(`${label}${n}`);
    const options = state?.defs[label] ? optionsFor(store, label, state.defs[label]) : [];
    const option = options[n - 1];
    const what = option ? `"${clip(option, 60)}"` : '(선택지 글을 찾지 못함)';
    out.push({ kind: 'user-answer', key: `answer:${label}${n}`, label, words: said, text: `${label}${n} → ${what} (질문 ${label}: ${shortOf(label)})` });
  }
  const pickedLabels = new Set([...picked].map((p) => p.replace(/\d+$/, '')));
  for (const label of new Set(parseLabelReplies(said))) {
    if (!open.has(label) || pickedLabels.has(label)) continue;
    out.push({ kind: 'user-answer', key: `answer:${label}:words`, label, words: said, text: `${label} → 기타(직접 입력): "${clip(said, 80)}" (질문 ${label}: ${shortOf(label)})` });
  }
  if (!out.length && ctx.first && ctx.lastAnswer && spokenAnswer(ctx.lastAnswer, said))
    out.push({ kind: 'user-answer', key: 'answer:spoken', words: said, text: `앞 답의 추천·물음을 받은 듯: "${clip(said, 60)}"` });
  return out;
}
