/**
 * What the Stop hook needs of the answer tool (feature answer-compose): whether the turn called it, its last call that
 * passed, and what of that call the answer the secretary wrote leaves out (mistake-guards/stop-guard.ts tells it on the next
 * prompt and records it; the turn is never sent back). The secretary writes the answer itself from the fields (the user's
 * call 2026-11-28), so the answer is held against the fields, not against a text: each question's label line, its options,
 * its recommendation's basis line, a report question's judgment line and a conditional question's condition after its
 * label (the line forms are the shared rules', mistake-guards/answer-rules.ts), the closing list, each next step and the
 * remaining-questions step, the to-do summary the pass handed back for an answer with nothing next, and the quoted line
 * of the user's words another session passed on (a turn of that kind). The first-line check skips the head quotes (that
 * line, "> 이어서:", "> 바로잡음"): the conclusion comes after them. Wording is free: options and next steps are counted
 * (numbered lines), not matched by their words, so rewording that keeps the sense is never caught. What the answer
 * adds is read too (addedToAnswer): a first line that is not the conclusion, a label the fields lack, more "(확인 안 됨)"
 * or "(짐작)" marks than the kept Markdown. A draft kept in an older schema is read the same way: these pieces kept their
 * meaning.
 */
import type { Store } from '../store/store.ts';
import { lastStructuredMessage } from '../store/structured-messages.ts';
import { LABEL_LINE } from '../store/open-questions.ts';
import type { Turn } from '../mistake-guards/last-turn.ts';
import { splitFences } from '../mistake-guards/fences.ts';
import type { ComposeView } from '../mistake-guards/stop-guard.ts';
import { mcpToolName, TOOL } from '../core/names.ts';
import { openTurn } from './turns.ts';
import { squash } from './evidence.ts';
import { conditionOf, type ComposeInput } from './schema.ts';
import { BASIS_MENTION, conditionNote, JUDGMENT_WORD, judgmentNeeded, noteSays, NUMBERED_LINE, RECOMMENDED_MARK } from '../mistake-guards/answer-rules.ts';

export const COMPOSE_TOOL = mcpToolName(TOOL.composeAnswer);

const NEXT = /다음\s*행동\s*및\s*순서/;
/** An option or a next step: a numbered line ("1. …"), as the shared rules count them. */
const NUMBERED = NUMBERED_LINE;
const has = (hay: string, text: string, n: number) => {
  const k = squash(text).slice(0, n);
  return !k || hay.includes(k);
};

/** The pieces of the passed fields the answer leaves out, in words for the notice ([] when none). */
export function missingFromAnswer(answer: string, input: ComposeInput, labels: string[], remaining: string[], todoSummary?: string, voice?: string): string[] {
  const lines = splitFences(answer).prose;
  const out: string[] = [];
  // The to-do summary the pass handed back for an answer with nothing next: its heading and every item.
  if (todoSummary) {
    const hay = squash(lines.join('\n'));
    const [head, ...items] = todoSummary.split('\n').filter((l) => l.trim());
    if (!has(hay, head, 8)) out.push('할 일 요약 블록');
    else {
      const gone = items.filter((l) => !has(hay, l.replace(/^\s*-\s*/, ''), 10));
      if (gone.length) out.push(`할 일 요약의 ${gone.slice(0, 3).map((l) => `"${l.replace(/^\s*-\s*/, '').slice(0, 15)}"`).join(', ')}${gone.length > 3 ? ` 외 ${gone.length - 3}줄` : ''}`);
    }
  }
  // A question's line is the one with its label and a question mark: a section heading may start with the same letter
  // ("**D. 무엇이 남았는지**") above the question, and taking it hid the question's options and basis below. A question
  // written without its mark is still found when no line has one.
  const labelAt = (l: string) => {
    const at = lines.findIndex((x) => LABEL_LINE.exec(x)?.[1] === l && /[?？]/.test(x));
    return at >= 0 ? at : lines.findIndex((x) => LABEL_LINE.exec(x)?.[1] === l);
  };
  const starts = lines.map((x, i) => (LABEL_LINE.test(x) || NEXT.test(x) ? i : -1)).filter((i) => i >= 0);
  (input.questions ?? []).forEach((q, qi) => {
    const label = labels[qi];
    const at = labelAt(label);
    if (at < 0) {
      out.push(`질문 ${label}(${q.short}) 줄`);
      return;
    }
    const end = starts.find((i) => i > at) ?? lines.length;
    const block = lines.slice(at, end);
    const hay = squash(block.join('\n'));
    // The options are counted, not matched by their words: rewording that keeps the sense is not caught (the user's call,
    // 2026-12-01: every option the word match caught over a month was reworded with its sense kept).
    const numbered = block.filter((l) => NUMBERED.test(l)).length;
    if (numbered < q.options.length) out.push(`${label}의 선택지(${q.options.length}개 중 ${numbered}개만 있음)`);
    if (q.options.some((o) => o.recommended) && !hay.includes(squash(RECOMMENDED_MARK))) out.push(`${label}의 추천 표시`);
    if (q.options.some((o) => o.recommended && o.basis) && !block.some((l) => BASIS_MENTION.test(l))) out.push(`${label}의 추천 근거 줄`);
    if (judgmentNeeded(q, null) && !block.some((l) => JUDGMENT_WORD.test(l))) out.push(`${label}의 비서 판단 줄`);
    // A conditional question's line says its condition after the label ("B(A가 1일 때만). …?"): without it the user reads
    // the question as one to answer whatever the other's answer. An older draft's depends_on (a bare label) has none.
    const cond = conditionOf(q);
    if (cond && !noteSays(lines[at], cond)) out.push(`${label}의 조건 표시("${label}(${conditionNote(cond)})")`);
  });
  const nextAt = lines.findIndex((l) => NEXT.test(l));
  if (nextAt < 0) out.push('"다음 행동 및 순서" 줄');
  else {
    const tail = squash(lines.slice(nextAt).join('\n'));
    if (remaining.length && !tail.includes(squash('남은 질문'))) out.push('남은 질문 단계');
    // The steps are counted, not matched by their words (as the options above).
    if (input.next !== 'none') {
      const want = input.next.steps.length + (remaining.length ? 1 : 0);
      const got = lines.slice(nextAt + 1).filter((l) => NUMBERED.test(l)).length;
      if (got < want) out.push(`다음 행동 단계(${want}개 중 ${got}개만 있음)`);
    }
  }
  return out;
}

/** "(확인 안 됨…)" and "(짐작…)" outside quoted words (a user's words quoted may hold them). */
export function markCounts(text: string): { unchecked: number; guess: number } {
  const bare = splitFences(text).prose.join('\n').replace(/"[^"\n]*"|“[^”\n]*”|「[^」\n]*」/g, '');
  return { unchecked: (bare.match(/\(\s*확인\s*안\s*됨/g) ?? []).length, guess: (bare.match(/\(\s*짐작/g) ?? []).length };
}

/** Two-letter pieces of a text, spaces and marks aside. */
const bigrams = (s: string): Set<string> => {
  const q = squash(s);
  return new Set(Array.from({ length: Math.max(0, q.length - 1) }, (_, i) => q.slice(i, i + 2)));
};
/** How much of `a` (its two-letter pieces) is in `b`: 1 when all of it. */
export function overlap(a: string, b: string): number {
  const x = bigrams(a);
  if (!x.size) return 1;
  const y = bigrams(b);
  let n = 0;
  for (const g of x) if (y.has(g)) n++;
  return n / x.size;
}
/**
 * A first line this close to the conclusion says the same (rewording kept: in the passes of 2026-11-28 the secretary
 * reworded nine conclusions of ten, keeping their sense, and a first-letters match caught them all).
 */
export const SAME_CONCLUSION = 0.5;

/**
 * What the answer adds to or changes from the passed fields (the user's call 2026-11-28: the Stop hook also reads what was
 * added, not only what was left out): a first line (the one the phone gets) that is not the conclusion, a question label
 * neither this answer's nor a remaining one, more "(확인 안 됨)" or "(짐작)" marks than the kept Markdown has.
 */
export function addedToAnswer(answer: string, input: ComposeInput, labels: string[], remaining: string[], markdown: string): string[] {
  const lines = splitFences(answer).prose.filter((l) => l.trim());
  const out: string[] = [];
  const first = lines.find((l) => !/^\s*>/.test(l)) ?? '';
  if (overlap(input.conclusion, first) < SAME_CONCLUSION) out.push(`첫 줄("${first.replace(/\*+/g, '').trim().slice(0, 30)}")이 결론("${input.conclusion.slice(0, 30)}")과 다름`);
  const allowed = new Set([...labels, ...remaining.map((r) => /^([A-Z]{1,2})/.exec(r)?.[1] ?? '')]);
  const extra = [...new Set(lines.map((l) => (/[?？]/.test(l) ? LABEL_LINE.exec(l)?.[1] : undefined)).filter((l): l is string => !!l && !allowed.has(l)))];
  if (extra.length) out.push(`통과한 JSON에 없는 질문 ${extra.join(', ')}`);
  if (markdown) {
    const a = markCounts(answer);
    const m = markCounts(markdown);
    if (a.unchecked > m.unchecked) out.push(`"(확인 안 됨)" ${a.unchecked}개(JSON ${m.unchecked}개)`);
    if (a.guess > m.guess) out.push(`"(짐작)" ${a.guess}개(JSON ${m.guess}개)`);
  }
  return out;
}

/** The turn's view for the Stop hook: undefined when the session has no turn the prompt hook made (nothing to say). */
export function composeView(store: Store, sessionId: string, turn: Turn): ComposeView | undefined {
  const open = openTurn(store, sessionId);
  const called = turn.tools.includes(COMPOSE_TOOL);
  if (!open) return called ? { called, refused: 0 } : undefined;
  const draft = lastStructuredMessage(store.db, 'secretary_answer', sessionId, [open.id], turn.startAt ?? '');
  const passed = draft && open.passed?.id === draft.id ? open.passed : undefined;
  let missing: string[] | undefined;
  let added: string[] | undefined;
  if (draft && passed) {
    try {
      const input = JSON.parse(draft.json) as ComposeInput;
      missing = missingFromAnswer(turn.answer, input, passed.labels, passed.remaining, passed.todoSummary, open.voice);
      added = addedToAnswer(turn.answer, input, passed.labels, passed.remaining, draft.markdown ?? '');
    } catch {
      missing = undefined;
    }
  }
  return {
    called,
    turnId: open.id,
    refused: open.refused ?? 0,
    ...(open.backs?.length ? { backs: open.backs } : {}),
    ...(draft ? { draft: { id: draft.id, markdown: draft.markdown ?? '' } } : {}),
    ...(missing?.length ? { missing } : {}),
    ...(added?.length ? { added } : {}),
  };
}
