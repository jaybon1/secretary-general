/**
 * The rules an answer is held to, written once for both who hold it (feature 'mistake-guards'): the answer tool
 * (answer-compose/checks.ts, on the fields; render.ts writes the lines from them) and the Stop hook (answer-checks.ts and
 * answer-compose/stop-compare.ts, on the answer's text). The user's call 2026-12-04: the two read the same things with code
 * of their own, and a change made on one side left the other behind. Here:
 *   - the lines an answer is written in: an option, the "(추천)" mark, a basis line, a report question's judgment line, the
 *     "기타 (직접 입력)" option, a conditional question's note (render.ts writes them, the Stop hook reads them back);
 *   - the basis line's forms when nothing was seen (what render.ts writes passes what readBases reads);
 *   - which questions need the secretary's judgment (a report's);
 *   - which lines and fields the made-up words are looked for in;
 *   - a question that leans on another question's answer, and how its condition is said.
 * Some lines are read in two strengths on purpose (a strict line form where a check catches a line, a loose mention where
 * compose-mismatch only looks for a piece it expects): both are here, each with where it is read, so the results stay as
 * they were.
 */
import { BASIS_GUESS, BASIS_UNABLE } from '../core/basis-forms.ts';
import { conditionOptions, LABEL_LINE, type QuestionCondition } from '../store/open-questions.ts';

export { BASIS_GUESS, BASIS_UNABLE, LABEL_LINE };

// ---- the lines an answer is written in ----------------------------------------------------------------------------

/** An option line as the checks read it: "1. …", "2) …", "- 1. …", "**1.** …" (answer-checks.ts). */
export const OPTION_LINE = /^\s*(?:[-*]\s*)?\**\d{1,2}[.)]\**\s+\S/;
/** An option or a next step as compose-mismatch counts them: a plain numbered line (stop-compare.ts). */
export const NUMBERED_LINE = /^\s*\d+[.)]\s/;

/** The mark of a recommended option, as render.ts writes it after the option's words. */
export const RECOMMENDED_MARK = '(추천)';
export const RECOMMENDED = /\(추천\)/;

/** The option the program adds to every question. */
export const OTHER_OPTION = '기타 (직접 입력)';

/** How render.ts starts a basis line (indented under its option) and a judgment line (right under the question line). */
export const BASIS_HEAD = '> 근거:';
export const JUDGMENT_HEAD = '> 비서 판단:';

/** "근거: …" as a line of its own (indented or not, quoted with ">", as a list item or in bold): the recommendation checks. */
export const BASIS_LINE = /^\s*(?:>\s*)?(?:[-*]\s*)?\**\s*근거\s*\**\s*[:：]/;
/** "근거:" anywhere in a line: compose-mismatch looks for a basis line in a question's block. */
export const BASIS_MENTION = /근거\s*[:：]/;

/**
 * The secretary's judgment on a question a report raised, right under the question line (above the options): "> 비서
 * 판단: …" (AGENTS.md 질문; quoted, since a space-indented line right after a paragraph joins it on screen). It stays in
 * the question's block like a basis line, so the options after it are still that question's.
 */
export const JUDGMENT_ROW = /^\s*(?:>\s*)?(?:[-*]\s*)?\**\s*비서\s*판단\s*\**\s*[:：]/;
/** "비서 판단:" anywhere in the lines of a question's part (report-judgment). */
export const JUDGMENT_MENTION = /비서\s*판단\s*[:：]/;
/** "비서 판단" anywhere in a question's block (compose-mismatch). */
export const JUDGMENT_WORD = /비서\s*판단/;

/** A line that belongs to the question above it besides its options: a basis or a judgment line, or an indented line. */
export const inQuestion = (l: string) => BASIS_LINE.test(l) || JUDGMENT_ROW.test(l) || /^\s+\S/.test(l);

// ---- the basis line's forms when nothing was seen ------------------------------------------------------------------

/** "자료 있음, 못 봄(<무엇>, 이유: <못 연 이유>)" as render.ts writes it (BASIS_UNABLE's form, read back by UNABLE below). */
export const unableBasis = (what: string, reason: string) => `자료 있음, 못 봄(${what}, 이유: ${reason})`;
/**
 * The form for something there that could not be opened this turn, as the Stop hook reads it (answer-checks.ts readBases):
 * only with a reason after "이유:" (UNABLE_REASON). Group 1: what is in the parentheses.
 */
export const UNABLE = /자료\s*있음\s*[,，·]?\s*못\s*봄\s*(?:\(((?:[^()\n]|\([^()\n]*\))*)\))?/dg;
/** The reason in the form's parentheses: "이유:" with something after it. */
export const UNABLE_REASON = /이유\s*[:：]\s*[^\s,，.。)]/;

// ---- which questions need the secretary's judgment ------------------------------------------------------------------

/**
 * Whether a question needs a "비서 판단" (the user's call 2026-11-18: a question a report raised is not passed on bare).
 * The fields say who raised it (origin): a report's does. The answer's text does not say it: every question of a turn
 * that received a report does (the Stop hook's report-judgment).
 */
export function judgmentNeeded(q: { origin?: string }, reportReceived: boolean | null | undefined): boolean {
  return q.origin !== undefined ? q.origin === 'report' : !!reportReceived;
}

// ---- where the made-up words are looked for --------------------------------------------------------------------------

/** The lines a reader decides on, in an answer's text: a labelled question, an option, a basis (the Stop hook). */
export const decidingLine = (l: string) => LABEL_LINE.test(l) || OPTION_LINE.test(l) || BASIS_LINE.test(l);

/** A question's fields as far as the rules here read them (answer-compose/schema.ts Question). */
export interface QuestionFields {
  text: string;
  options: Array<{ text: string; basis?: { kind: string; text?: string; no_source?: string; what?: object; why?: { detail?: string } } }>;
}

/**
 * The same as decidingLine, in the fields (the answer tool): each question's sentence, its options' words and their bases'
 * words, whatever the basis's kind (a basis line is one of the lines the Stop hook reads, whatever it says: what could not
 * be opened and why too).
 */
export function decidingTexts(questions: readonly QuestionFields[]): string[] {
  const basisWords = (b: NonNullable<QuestionFields['options'][number]['basis']>): string[] => [
    b.text ?? '',
    b.no_source ?? '',
    ...Object.values(b.what ?? {}).filter((v): v is string => typeof v === 'string'),
    b.why?.detail ?? '',
  ];
  return questions.flatMap((q) => [q.text, ...q.options.flatMap((o) => [o.text, ...(o.basis ? basisWords(o.basis) : [])])]).filter((t) => t.trim());
}

// ---- a question that leans on another question's answer ----------------------------------------------------------------

/** "SF1이면", "A를 고르면", "B2로 정하면", "C에 따라", "D의 답": a condition on another question's answer, in words. */
export const leansOn = (label: string) =>
  new RegExp(`(?<![A-Za-z])${label}(?:\\s?\\d{1,2})?(?:번)?\\s*(?:(?:을|를|으로|로)\\s*(?:고르|정하|하)[가-힣]*면|이면|면|이라면|라면|일\\s*때|일\\s*경우|에\\s*따라|의\\s*답|답에\\s*따라)`);

/** The first of `labels` a text leans on in words (inline code aside), or undefined. */
export function leaningOn(text: string, labels: Iterable<string>): string | undefined {
  const bare = text.replace(/`[^`\n]*`/g, (m) => ' '.repeat(m.length));
  for (const l of labels) if (leansOn(l).test(bare)) return l;
  return undefined;
}

/**
 * A conditional question's condition: asked only when question `label` gets option `option`, or one of them (the answer
 * tool's depends_on: a number or a list of numbers, store/open-questions.ts conditionOptions).
 */
export type Condition = QuestionCondition;
export { conditionOptions };

/** The particle a label takes as a subject, by how its last letter is read in Korean ("L이" el, "A가" ei). */
export const subjectParticle = (label: string) => (/[LMNR]$/.test(label) ? '이' : '가');
/** The same as an object ("A를", "L을"). */
export const objectParticle = (label: string) => (/[LMNR]$/.test(label) ? '을' : '를');
/** "or" after a number as it is read in Korean: "1이나" (일), "2나" (이); 10, 20 … end in 십. */
const orParticle = (n: number) => (/[2459]$/.test(String(n)) ? '나' : '이나');

/** A condition's options as said: "1", "1이나 2", "1이나 2나 3". */
export const optionsSaid = (c: Pick<Condition, 'option'>) => {
  const all = conditionOptions(c);
  return all.map((n, i) => (i < all.length - 1 ? `${n}${orParticle(n)}` : String(n))).join(' ');
};

/** The note a conditional question's line carries after its label, as render.ts writes it: "A가 1일 때만" (B(A가 1일 때만). …?), "A가 1이나 2일 때만". */
export const conditionNote = (c: Condition) => `${c.label}${subjectParticle(c.label)} ${optionsSaid(c)}일 때만`;

/** The note in brackets after a question line's label ("B(A가 1일 때만). …" → "A가 1일 때만"), or undefined. */
export const labelNote = (line: string): string | undefined => /^\s*(?:[-*]\s*)?\**[A-Z]{1,2}\s?\(([^()\n]{1,60})\)/.exec(line)?.[1];

/**
 * Whether a question line's note says the condition (its label, then its option's number within a few marks: "A가 1일
 * 때만", "A=1일 때", "A 1번일 때"), and with several options each of them in order after it ("A가 1이나 2일 때만", "A=1, 2일 때").
 * The wording around it is free, as everywhere compose-mismatch reads.
 */
export function noteSays(line: string, c: Condition): boolean {
  const note = labelNote(line);
  const [first, ...rest] = conditionOptions(c);
  return !!note && new RegExp(`(?<![A-Za-z])${c.label}[^A-Za-z0-9()]{0,4}${first}(?!\\d)${rest.map((n) => `[^A-Za-z0-9()]{1,8}${n}(?!\\d)`).join('')}`).test(note);
}

/** The label a question line's note makes it conditional on, or undefined (a carried line's "옛 G, #1234" is none). */
export function noteCondition(line: string): string | undefined {
  const note = labelNote(line);
  return note ? /(?<![A-Za-z])([A-Z]{1,2})[^A-Za-z0-9()]{0,4}\d{1,2}(?!\d)[^()]*때/.exec(note)?.[1] : undefined;
}
