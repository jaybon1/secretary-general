/**
 * The answer tool's checks (feature answer-compose), run on the fields. Two levels:
 *   refuse: the fields do not pass; the tool is called again once each problem is dealt with.
 *   warn:   they pass; the warnings come back for the secretary's review.
 * Each problem says where to go back to (Back, the user's call 2026-11-28): the fields only, a look at a file or a record,
 * a real action with a tool, or the start of the turn (reading the question again).
 *
 * The form rules the fields hold (a recommendation's basis, a report question's judgment) are read off the fields, never
 * guessed from words. What the answer says was done or opened (a commit, a push, a test, a memory saved, a source) is held against the conversation's numbered list (seen-list.ts, evidence.ts), which leaves the answer tool's own
 * calls out. The things the program cannot see are the secretary's review items (schema.ts REVIEW_ITEMS): which a turn
 * needs and where a false one goes back is here.
 *
 * Every claim says how it is known (the user's call 2026-11-28): a checked one names sources that were opened; an
 * unchecked one names what could not be opened and why, and is refused when that can be opened (a file on this PC, a
 * commit in the repository, a live memory, a row) unless the reason is one the conversation shows (a tool's error, a
 * hand-over to a subagent or a run-job) or the rules forbid opening it; a guess says why there is nothing to check. A
 * refusal says to open and fill again: it offers no way around the opening.
 */
import fs from 'node:fs';
import { blockRef, conditionOf, REVIEW_ITEMS, SUPPORT_REF, type ComposeInput, type Question, type ReviewItem, type Source, type Text, type Unable } from './schema.ts';
import { checkEnglish, checkPaths, inventedWordsInLine } from '../mistake-guards/answer-checks.ts';
import { conditionNote, conditionOptions, decidingTexts, judgmentNeeded, leaningOn, leansOn } from '../mistake-guards/answer-rules.ts';
import { LABEL_LINE, labelAt, labelIndex, openQuestionLine } from '../store/open-questions.ts';
import type { ResultPaths } from '../core/result-paths.ts';
import { squash, type EvidenceIndex } from './evidence.ts';
import { fullResult, type SeenEntry } from './seen-list.ts';
import { dateWords } from './user-words.ts';
import { judgmentText, whatShort } from './render.ts';
import { ANSWER_REASON_KINDS, isClosed } from '../store/store.ts';
import { CLI } from '../core/names.ts';
import { DO_TEXT, ITEM_DOS, itemLine, itemWays, KIND_TEXT, WHY_NEEDED, type TurnItem } from './turn-items.ts';
import type { ActionRecord } from './memory-actions.ts';
import { clipFlat } from '../core/text.ts';

/** Where a problem sends the secretary back to. */
export type Back = 'json' | 'check' | 'act' | 'restart';
export const BACK_NAME: Record<Back, string> = { json: 'JSON', check: '확인', act: '실행', restart: '턴 처음' };
export const BACK_HOW: Record<Back, string> = {
  json: '항목만 고침',
  check: '파일·기록을 열어 보고 다시 채움',
  act: '도구로 실제 처리하고 다시 채움',
  restart: '질문을 다시 읽음',
};

export interface Problem {
  /** Which problem it is, the same on the next call (a repeat is counted by it: compose.ts). */
  key: string;
  back: Back;
  text: string;
}

export interface CheckResult {
  refuse: Problem[];
  warn: Problem[];
}

/** A memory as the checks need it. */
export type MemoryLookup = (id: number) => { valid_to: string | null; superseded_by?: number | null } | undefined;

export interface CheckDeps {
  /** What the conversation opened, numbered (evidence.ts); null when there is no transcript to read (no turn id, a CLI without hooks). */
  evidence: EvidenceIndex | null;
  /** Labels this answer's questions get, in order. */
  labels: string[];
  inventedWords: readonly string[];
  roots: ResultPaths;
  /** Whether the turn received a report (seen-sources.ts isReport); null when unknown. */
  reportReceived: boolean | null;
  /** The user's words this turn ([] none); null when unknown (no turn id). */
  said: string[] | null;
  memory: MemoryLookup;
  /** The open questions' labels; null when unknown. */
  openLabels?: string[] | null;
  /** The labels the user's words this turn answered. */
  answered?: string[];
  /** The session's next free label (a new question's label must be it or after it in order). */
  firstFree?: string;
  /** Whether a conversation row exists (an unchecked row could be looked up). */
  logExists?: (id: number) => boolean;
  /** Whether a commit is in the secretary's repository. */
  commitExists?: (hash: string) => boolean;
  /** The turn's list (turn-items.ts); null when there is no turn (a CLI without hooks). */
  items?: TurnItem[] | null;
  /** Instruction-like words in the user's words this turn (only warned about). */
  directive?: boolean;
  /** What the handled ways are held against: a to-do's values, a notice's state, a task's status, today (local date). */
  action?: (id: number) => { state: string; done_at: string | null; review_at: string | null } | undefined;
  notice?: (id: number) => { status: string } | undefined;
  /** A work of the works table (a wait's, a step's, a relay's, a handled item's). */
  task?: (id: number) => { status: string; title: string; executor: string | null } | undefined;
  today?: string;
  /**
   * What the turn's memory actions did (memory-actions.ts), by key: a saved id may be a key, a handled item names the key
   * it was done by, and a memory they saved counts as saved this turn as one the remember tool saved does.
   */
  records?: Record<string, ActionRecord>;
  /** Whether a work's status changed in this turn by any path (update_work too), its first row left out. */
  workStatusChanged?: (id: number) => boolean;
  /**
   * The questions open when the turn started, with their sentence and the row that asked them (null when unknown: no turn):
   * each one the answer neither asks again nor had answered by the user this turn needs a judgment (openQuestionProblems).
   */
  openQuestions?: Array<{ label: string; text: string; logId?: number }> | null;
  /**
   * Earlier questions' labels the answer may name, each with its short name ('' when none): the open questions and those
   * the user answered this turn. This answer's own questions are added from the fields.
   */
  labelNames?: Record<string, string>;
}

/** The memories the turn's memory actions saved. */
const madeBy = (d: Pick<CheckDeps, 'records'>) => Object.values(d.records ?? {}).flatMap((r) => (r.kind === 'remember' && r.made !== undefined ? [r.made] : []));
/** Whether a memory was saved this turn: by the remember tool (the transcript) or by a memory action. */
const savedNow = (d: CheckDeps, id: number) => !d.evidence || d.evidence.list.remembered.includes(id) || madeBy(d).includes(id);

/**
 * Saved ids as given (a memory's number, or a memory action's key) made numbers; a key that saved nothing is a problem
 * (it is not among the memory actions, or it failed, or it was not a remember).
 */
function savedIds(given: Array<number | string>, d: CheckDeps, at: string, key: string, out: Problem[]): number[] {
  const ids: number[] = [];
  for (const s of given) {
    if (typeof s === 'number') {
      ids.push(s);
      continue;
    }
    const r = d.records?.[s];
    if (r?.kind === 'remember' && r.made !== undefined) ids.push(r.made);
    else out.push({ key: `${key}-key:${s}`, back: 'json', text: `${at}: key "${s}"로 저장한 기억이 없다(${r ? `그 key는 ${r.kind} 처리다` : 'memory에 그 key의 remember가 없거나 실패했다'}). memory에 그 key로 remember를 넣거나 기억 번호를 적는다.` });
  }
  return ids;
}

const plain = (t: Text) => (typeof t === 'string' ? t : t.text);
const SHELL = /^(Bash|PowerShell)$/;

/** Every free-text field, each with where it is (for the reasons). */
export function textFields(input: ComposeInput): Array<{ at: string; text: string }> {
  const out: Array<{ at: string; text: string }> = [];
  const add = (at: string, text: string | undefined) => text && out.push({ at, text });
  const addT = (at: string, t: Text | undefined) => {
    if (t === undefined) return;
    add(at, plain(t));
    if (typeof t !== 'string') {
      add(at, t.no_source);
      if (t.unable) add(at, `${whatShort(t.unable.what)} ${t.unable.why.detail}`);
    }
  };
  add('conclusion', input.conclusion);
  addT('continuing', input.continuing);
  input.corrections?.forEach((c, i) => add(`corrections[${i}]`, c.text));
  input.sections?.forEach((s, si) => {
    add(`s${si + 1} title`, s.title);
    s.blocks.forEach((b, bi) => {
      const at = blockRef(si, bi);
      if ('p' in b) addT(at, b.p);
      else if ('list' in b) [...b.list, ...(b.sub ?? []).flat()].forEach((t) => addT(at, t));
      else if ('table' in b) {
        b.table.head.forEach((t) => add(at, t));
        b.table.rows.flat().forEach((t) => addT(at, t));
      } else if ('compare' in b) {
        [...b.compare.items, ...b.compare.rows.map((r) => r.attr)].forEach((t) => add(at, t));
        b.compare.rows.flatMap((r) => r.values).forEach((t) => addT(at, t));
      }
    });
  });
  input.questions?.forEach((q, qi) => {
    const at = `questions[${qi}]`;
    add(at, q.text);
    addT(at, q.background);
    add(at, judgmentText(q.judgment));
    q.options.forEach((o) => {
      add(at, o.text);
      o.details?.forEach((d) => addT(at, d));
      if (o.basis?.kind === 'checked') add(at, o.basis.text);
      if (o.basis?.kind === 'unable') add(at, `${whatShort(o.basis.what)} ${o.basis.why.detail}`);
      if (o.basis?.kind === 'guess') add(at, [o.basis.no_source, o.basis.text].filter(Boolean).join(' '));
    });
  });
  input.relay?.forEach((r, ri) => {
    const at = `relay[${ri}]`;
    r.checked.forEach((t) => addT(at, t));
    (r.reported ?? []).forEach((t) => add(at, t));
    (r.unchecked ?? []).forEach((u) => add(at, `${u.text} ${whatShort(u.unable.what)} ${u.unable.why.detail}`));
    (r.improvements ?? []).forEach((i) => add(at, i.text));
    (r.long_term ?? []).forEach((t) => addT(at, t));
  });
  input.done?.forEach((d, i) => add(`done[${i}]`, d.text));
  input.next !== 'none' && input.next.steps.forEach((s, i) => add(`next.steps[${i}]`, s.text));
  return out;
}

/** Two-letter labels a Korean sentence uses as English abbreviations far more often than as a question's label. */
const ENGLISH_ABBR = new Set(['AI', 'AM', 'PM', 'PC', 'OS', 'UI', 'UX', 'DB', 'ID', 'IP', 'IT', 'OK', 'QA', 'PR', 'CI', 'CD', 'TV', 'HD', 'ML', 'VS', 'MP', 'GB', 'MB', 'KB', 'TB', 'CS', 'BI', 'HR', 'PD', 'PT']);

/**
 * A question's label named in a text field without its meaning ("F로 정하셨어요", "AU2대로"): the reader of a later answer
 * no longer has the question in view, so the label goes with its meaning right after it, "F(알림 시각)". Only the labels
 * given (open questions, the user's answers this turn, this answer's questions) are looked for, so a capital word ("API",
 * "PC") is no label. A pick ("A1", the user's way of answering) names the label too and goes with its meaning the same
 * way ("A1(그대로 둠)"). Once a label has its meaning in the answer, later mentions are free (as an abbreviation spelled
 * out once). Not looked at: code in backticks, quoted words (the user's own), a path or a word joined to the label
 * ("C:\", "A/B", "B안"), a carried question's old label ("옛 G"), a label inside an English phrase ("Plan B", "AI model"),
 * and a two-letter label that is also a common English abbreviation ("AI로", "PC에서": ENGLISH_ABBR) when no pick number follows.
 */
export function bareLabels(fields: Array<{ at: string; text: string }>, names: Record<string, string>): Array<{ at: string; label: string; near: string }> {
  const out: Array<{ at: string; label: string; near: string }> = [];
  const meant = new Set<string>();
  const token = /(?<![A-Za-z0-9_\\/.\-#@$&])([A-Z]{1,2})(\d{1,2})?(?![A-Za-z0-9_])/g;
  for (const f of fields) {
    const text = f.text.replace(/`[^`\n]*`|"[^"\n]*"|“[^”\n]*”|'[^'\n]*'/g, (m) => ' '.repeat(m.length));
    for (const m of text.matchAll(token)) {
      const label = m[1];
      if (!Object.hasOwn(names, label)) continue;
      if (!m[2] && ENGLISH_ABBR.has(label)) continue;
      const before = text.slice(0, m.index);
      const after = text.slice(m.index + m[0].length);
      if (/^\s?[(（]/.test(after)) {
        meant.add(label);
        continue;
      }
      // A path, "A/B", "B안", "옛 G" (a carried question's old label), an English phrase.
      if (/^(?:[:/\\&+]|안)/.test(after) || /(?:[A-Za-z]{2,}|옛)\s?$/.test(before) || /^\s[A-Za-z]{2,}/.test(after)) continue;
      if (meant.has(label)) continue;
      const start = Math.max(0, m.index - 8);
      out.push({ at: f.at, label: m[0], near: `${start ? '…' : ''}${f.text.slice(start, m.index + m[0].length + 10).replace(/\s+/g, ' ').trim()}…` });
    }
  }
  return out;
}

/** A line in a text field that would make its own form: a code fence, a "A. …?" question line, the closing line. */
const FENCE = /^\s*(```|~~~)/m;
const NEXT_LINE = /다음\s*행동\s*및\s*순서/;

/**
 * A sentence about how things are now (installed, on, left, already, still …): such a text says how it knows
 * (sure and sources) since a state said without checking it is a slip that keeps coming back. Read off the words, so a
 * plain text that only explains is let be; "할 수 있어요" is no state. A claim in any field the answer shows (a table's
 * cell, an option's detail, a question's background, the continuing line, a report's long-term proposal) goes through the
 * same check as a paragraph (the user's call 2026-11-28: the check by structure, not a longer list of words).
 */
const STATE = /(?:지금|현재|이미|아직)[^.?!\n]{0,24}?(?:있|없|켜|꺼|돌고|남아|들어|됐|돼|되어)|[돼져혀려워와아어]\s?있(?:어요|다|습니다|음|고|는데|으니)|(?:설치|저장|등록|연결|적용|반영)(?:돼|되어|된|됨)/;

/** Where a claim stands: a field the answer shows (a plain text gets the state check), or a relayed report's checked place. */
export type Claim = { at: string; t: Text; relay: boolean };

/** Every claim a source can stand behind. */
export function claims(input: ComposeInput): Claim[] {
  const out: Claim[] = [];
  const add = (at: string, t: Text | undefined, relay = false) => t !== undefined && out.push({ at, t, relay });
  add('continuing', input.continuing);
  input.sections?.forEach((s, si) =>
    s.blocks.forEach((b, bi) => {
      // Named as support names them, from 1 (s1.2, s1.2.3): the user's call 2026-12-04, one way of counting.
      const at = blockRef(si, bi);
      if ('p' in b) add(at, b.p);
      else if ('list' in b) {
        b.list.forEach((t, i) => add(blockRef(si, bi, i), t));
        (b.sub ?? []).forEach((sub, i) => sub.forEach((t, j) => add(`${blockRef(si, bi, i)} 아래 ${j + 1}`, t)));
      } else if ('table' in b) b.table.rows.forEach((r, ri) => r.forEach((t, ci) => add(`${at} 표 ${ri + 1}행 ${ci + 1}칸`, t)));
      else if ('compare' in b) b.compare.rows.forEach((r, ri) => r.values.forEach((t, ci) => add(`${at} 비교 ${ri + 1}행 ${ci + 1}칸`, t)));
    }),
  );
  input.questions?.forEach((q, qi) => {
    add(`questions[${qi}].background`, q.background);
    q.options.forEach((o, oi) => (o.details ?? []).forEach((t, di) => add(`questions[${qi}].options[${oi}].details[${di}]`, t)));
  });
  input.relay?.forEach((r, ri) => {
    r.checked.forEach((t, ci) => add(`relay[${ri}].checked[${ci}]`, t, true));
    (r.long_term ?? []).forEach((t, li) => add(`relay[${ri}].long_term[${li}]`, t));
  });
  return out;
}

/** The review items the turn needs: the conclusion always, a report's when one came, the questions' when there are some. */
export function reviewItemsFor(input: ComposeInput, reportReceived: boolean | null): ReviewItem[] {
  return [
    'answers_question' as const,
    ...(reportReceived || input.relay?.length ? (['report_cross_checked'] as const) : []),
    ...(input.questions?.length ? (['already_decided'] as const) : []),
  ];
}

/** Where a review item judged false sends the secretary back to. */
const REVIEW_BACK: Record<ReviewItem, Back> = { answers_question: 'restart', report_cross_checked: 'check', already_decided: 'check' };

/** A result that says it failed: the tool's error flag, or the words of a failure. */
const ERROR_WORDS = /error|denied|거부|실패|failed|exception|not found|찾을 수 없|없습니다|403|404|429|50[0-9]|timed? ?out|시간 초과|blocked|차단|permission|권한|refused|cannot|can't|unable/i;
export const looksFailed = (e: SeenEntry) => e.error || ERROR_WORDS.test(fullResult(e).slice(0, 4000));

/** A hash-looking word (7 to 40 lower hex characters with a letter and a digit): a commit the answer names. */
const HASH = /(?<![0-9a-z])(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}(?![0-9a-z])/g;
/** Saying a push was done ("push했어요", "푸시함", "git push 완료"); "push는 안 했어요" is not. */
const PUSH_SAID = /(?:git\s*push|push|푸시)\s*(?:를|을)?\s*(?:했|함|됐|됨|완료|마쳤|해\s*(?:뒀|두었|놨|놓았))/i;
const PUSH_RUN = /\bgit\b[^\n]*\bpush\b/;
const TEST_RUN = /\btest\b|typecheck|--test/;

export function checkFields(input: ComposeInput, d: CheckDeps): CheckResult {
  const refuse: Problem[] = [];
  const warn: Problem[] = [];
  const no = (key: string, back: Back, text: string) => refuse.push({ key, back, text });
  const fields = textFields(input);
  const ev = d.evidence;

  if (/\r?\n/.test(input.conclusion.trim())) no('conclusion-lines', 'json', 'conclusion은 한 줄로 쓴다(줄바꿈 없이). 설명은 sections에 둔다.');
  for (const f of fields) {
    if (FENCE.test(f.text)) no(`fence:${f.at}`, 'json', `${f.at}: 글 칸 안에 코드 울타리(\`\`\`)가 있다. 코드는 sections의 { code } 블록에, 경로는 paths에 넣는다.`);
    if (f.text.split(/\r?\n/).some((l) => LABEL_LINE.test(l) && /[?？]/.test(l))) no(`question-line:${f.at}`, 'json', `${f.at}: 글 칸 안에 "A. …?" 질문 줄이 있다. 질문은 questions에 넣는다(그래야 알파벳과 남은 질문이 맞게 이어진다).`);
    if (NEXT_LINE.test(f.text)) no(`next-line:${f.at}`, 'json', `${f.at}: 글 칸 안에 "다음 행동 및 순서" 줄이 있다. 다음 행동은 next에 넣는다.`);
  }

  // The language: every text field together, as the Stop hook's check reads an answer.
  if (checkEnglish(fields.map((f) => f.text).join('\n'))) no('english', 'json', '글 칸이 영어로 쓰였다. 한국어로 다시 쓴다(코드·명령·고유명사는 그대로).');

  /** Sources: each stands (evidence.ts), and a relayed claim leans on something the secretary opened, not on the report alone. */
  const sourceProblems = (key: string, at: string, sources: Source[], relay = false) => {
    if (!ev) return;
    const bad = sources.map((s) => ev.problem(s)).filter(Boolean);
    if (bad.length) no(key, 'check', `${at}: 출처가 맞지 않는다(${bad.join('; ')}). 그 자료를 열어 보고, 연 번호(아래 목록)로 다시 채운다.`);
    else if (relay && sources.every((s) => ['report', 'notice', 'user', 'launch'].includes(ev.kindOf(s))))
      no(`${key}:report-only`, 'check', `${at}: 출처가 보고·안내·사용자 말뿐이다. 보고가 가리키는 자리(파일·커밋·기록)를 열어 그 번호를 단다(담당자가 돌린 테스트 결과처럼 비서가 다시 돌리지 않는 것만 relay.reported에 둔다).`);
  };
  const unable = (key: string, at: string, u: Unable) => unableProblems(u, d).forEach((t) => no(key, 'check', `${at}: ${t}`));

  const labels = new Set(d.labels);
  const open = d.openLabels ? new Set(d.openLabels.map((l) => l.toUpperCase())) : null;
  const firstFree = labelIndex(d.firstFree ?? 'A');
  const fresh = (input.questions ?? []).map((_, i) => labelAt(firstFree + i));
  const given = new Map<string, number>();
  (input.questions ?? []).forEach((q, qi) => {
    const at = `questions[${qi}](${d.labels[qi]})`;
    if (q.label) {
      const l = q.label.toUpperCase();
      if (given.has(l)) no(`label-twice:${l}`, 'json', `${at}: label ${l}을 두 질문에 줬다.`);
      given.set(l, qi);
      if (!q.carried && open && !open.has(l) && !fresh.includes(l))
        no(`label:${qi}`, 'json', `${at}: label ${l}은 다음 빈 알파벳(${fresh[0]}부터)도, 이 턴에 다시 묻는 열린 질문의 알파벳도 아니다. 새 질문이면 label을 비운다(프로그램이 붙인다).`);
    }
    if (judgmentNeeded(q, d.reportReceived)) {
      if (!q.judgment) no(`judgment:${qi}`, 'check', `${at}: 보고에서 온 질문(origin=report)에는 judgment(비서 판단: text와 sources)를 넣는다. 보고가 가리키는 자리를 열어 보고 담당자 추천과 같은지 판단한다.`);
      else sourceProblems(`judgment-source:${qi}`, `${at} judgment`, q.judgment.sources);
    }
    if (q.carried && !q.background) no(`background:${qi}`, 'json', `${at}: 넘어온 질문(carried)에는 앞 대화를 몰라도 읽히는 background를 넣는다.`);
    conditionProblems(input, qi, d.labels, open).forEach((p) => refuse.push({ ...p, text: `${at}: ${p.text}` }));
    if (q.after_section && q.after_section > (input.sections?.length ?? 0)) no(`after:${qi}`, 'json', `${at}: after_section ${q.after_section}번 섹션이 없다.`);
    q.options.forEach((o, oi) => {
      const oat = `${at} 선택지 ${oi + 1}`;
      if (o.recommended && !o.basis) no(`basis:${qi}.${oi}`, 'check', `${oat}: 추천에는 basis(근거)를 넣는다. 확인할 자료를 열어 보고 checked와 출처 번호로 쓴다(확인할 자료가 원래 없는 짐작이면 guess).`);
      const b = o.basis;
      if (b?.kind === 'checked') sourceProblems(`source:${qi}.${oi}`, `${oat} 근거`, b.sources);
      if (b?.kind === 'unable') unable(`unable:${qi}.${oi}`, `${oat} 근거`, b);
      if (b?.kind === 'guess') {
        if (!b.no_source?.trim()) no(`no-source:${qi}.${oi}`, 'json', `${oat}: 짐작 근거(guess)에는 no_source(확인할 자료가 원래 없는 까닭)를 넣는다. 확인할 자료가 있으면 열어 보고 checked로 쓴다.`);
        // A guess is no ground to recommend on (the user's call 2026-12-04): the user weighs a guess as well as the secretary.
        if (o.recommended) no(`guess-recommended:${qi}.${oi}`, 'check', `${oat}: 짐작 근거(guess)뿐인 선택지에는 추천을 붙이지 않는다. 확인할 자료가 있으면 열어 보고 checked로 쓰고, 없으면 recommended를 뺀다.`);
      }
    });
  });

  openQuestionProblems(input, d, given).forEach((p) => refuse.push(p));

  for (const [ri, r] of (input.relay ?? []).entries()) {
    if ((r.from === 'run-job' || r.from === 'work-session') && !r.report_path) no(`report-path:${ri}`, 'json', `relay[${ri}]: ${r.from} 보고에는 report_path(보고서 경로)를 넣는다.`);
    for (const i of r.improvements ?? []) if (!labels.has(i.question.toUpperCase())) no(`improvement:${ri}:${i.question}`, 'json', `relay[${ri}]: 개선 후보 "${clipFlat(i.text, 30)}"의 질문 ${i.question}이 이 답의 questions에 없다(후보 하나에 질문 하나).`);
    (r.unchecked ?? []).forEach((u, ui) => unable(`relay-unable:${ri}.${ui}`, `relay[${ri}].unchecked[${ui}]("${clipFlat(u.text, 24)}")`, u.unable));
  }
  // A report received is relayed (its checks run on relay only): a background command's end is no report.
  if (d.reportReceived && !input.relay?.length)
    no('relay-missing', 'json', '이 턴에 보고를 받았는데 relay가 비었다. 보고를 relay에 넣는다(보고가 가리키는 자리를 열어 본 것은 checked에 출처 번호와, 보고만 근거인 것은 reported에).');

  // Claims: each says how it is known.
  for (const c of claims(input)) {
    if (typeof c.t === 'string') {
      if (c.relay) no(`relay-checked:${c.at}`, 'check', `${c.at}: 보고에서 비서가 직접 연 자리는 { text, sure: "checked", sources }로 쓴다(연 파일·명령·기록의 번호를 sources에).`);
      else if (STATE.test(c.t)) no(`state:${c.at}`, 'check', `${c.at}: 지금 상태를 말하는 글이다("${clipFlat(c.t, 30)}"). 그 자료를 열어 보고 { text, sure: "checked", sources }로 다시 채운다.`);
      continue;
    }
    const t = c.t;
    if (c.relay && t.sure !== 'checked') {
      no(`relay-sure:${c.at}`, 'check', `${c.at}("${clipFlat(t.text, 24)}"): relay.checked에는 비서가 열어 본 자리만 sure: "checked"와 출처 번호로 넣는다. 보고가 가리키는 자리를 열어 보고 다시 채운다.`);
      continue;
    }
    if (t.sure === 'checked') {
      if (!t.sources?.length) no(`claim-sources:${c.at}`, 'check', `${c.at}("${clipFlat(t.text, 24)}"): sure가 checked면 sources에 연 자료의 번호(아래 목록의 { "seen": "t3" })나 기억·대화 번호를 단다.`);
      else sourceProblems(`claim-source:${c.at}`, `${c.at}("${clipFlat(t.text, 24)}")`, t.sources, c.relay);
    } else if (t.sure === 'unchecked') {
      if (!t.unable) no(`claim-unable:${c.at}`, 'check', `${c.at}("${clipFlat(t.text, 24)}"): 확인 안 됨에는 unable(못 본 자료 what과 못 연 이유 why)을 적는다. 열 수 있는 자료면 열어 보고 checked로 다시 채운다.`);
      else unable(`claim-unable:${c.at}`, `${c.at}("${clipFlat(t.text, 24)}")`, t.unable);
    } else if (!t.no_source?.trim()) no(`claim-guess:${c.at}`, 'json', `${c.at}("${clipFlat(t.text, 24)}"): 짐작(guess)에는 no_source(확인할 자료가 원래 없는 까닭)를 적는다. 확인할 자료가 있으면 열어 보고 checked로 다시 채운다.`);
  }

  supportProblems(input).forEach((p) => refuse.push(p));

  // What the answer says this turn did, against the turn's numbered list (the answer tool's own calls left out).
  if (ev) {
    const turn = ev.turn;
    const inTurn = (needle: string) => turn.some((e) => e.input.toLowerCase().includes(needle) || fullResult(e).toLowerCase().includes(needle));
    for (const [i, x] of (input.done ?? []).entries()) {
      if (x.kind === 'commit' && !(x.ref && x.ref.length >= 7 && inTurn(x.ref.toLowerCase().slice(0, 7)))) no(`done:${i}`, 'check', `done[${i}]: 커밋 ${x.ref ?? '(해시 없음)'}이 이 턴 도구 출력에 없다. git log로 확인한 해시를 ref에 넣는다.`);
      if (x.kind === 'push' && !turn.some((e) => SHELL.test(e.tool) && PUSH_RUN.test(e.command ?? '') && !e.error)) no(`done:${i}`, 'act', `done[${i}]: 이 턴에 git push를 돌린 기록이 없다. push했으면 git status·git log로 확인하고, 안 했으면 done에서 뺀다.`);
      if (x.kind === 'test' && !turn.some((e) => TEST_RUN.test(e.command ?? ''))) no(`done:${i}`, 'act', `done[${i}]: 이 턴에 테스트를 돌린 기록이 없다(뒤에서 돈 테스트면 그 끝 알림이 이 턴에 있어야 한다). 테스트를 돌린다.`);
    }
    // A commit hash anywhere in the answer is one a tool showed; a push said done is one run (the user's call 2026-11-28).
    const hashes = [...new Set(fields.flatMap((f) => f.text.match(HASH) ?? []))];
    for (const h of hashes) if (!ev.anywhere(h)) no(`hash:${h}`, 'check', `커밋 해시로 보이는 ${h}가 이 대화의 도구 출력에 없다. git log 등으로 확인한 해시를 쓴다.`);
    const pushSaid = fields.find((f) => PUSH_SAID.test(f.text));
    if (pushSaid && !ev.list.entries.some((e) => SHELL.test(e.tool) && PUSH_RUN.test(e.command ?? '') && !e.error))
      no('push-said', 'act', `${pushSaid.at}: push했다고 쓰여 있는데("${clipFlat(PUSH_SAID.exec(pushSaid.text)?.[0] ?? '', 20)}") 이 대화에 git push를 돌린 기록이 없다. git status·git log로 확인한다.`);
  }

  userWordsProblems(input, d).forEach((p) => refuse.push(p));
  handledProblems(input, d, warn).forEach((p) => refuse.push(p));
  workProblems(input, d, warn).forEach((p) => refuse.push(p));

  // The review items: each the turn needs is judged; one judged false sends back to where it points.
  for (const item of reviewItemsFor(input, d.reportReceived)) {
    const v = input.review?.[item];
    if (!v) no(`review:${item}`, 'json', `review.${item}가 없다: ${REVIEW_ITEMS[item]}? 참/거짓과 한 줄 이유를 적는다.`);
    else if (!v.ok) no(`review-false:${item}`, REVIEW_BACK[item], `review.${item}가 거짓이다(${clipFlat(v.why, 60)}). 그 자리를 고친 뒤 다시 판단해 적는다.`);
  }

  // Warnings. The made-up words are looked for in the fields the Stop hook's deciding lines come from (answer-rules.ts).
  const deciding = decidingTexts(input.questions ?? []);
  const invented = [...new Set(deciding.flatMap((t) => inventedWordsInLine(t, d.inventedWords)))];
  if (invented.length) warn.push({ key: 'invented', back: 'json', text: `질문·선택지·근거에 풀이 없는 지어낸 말이 있다: ${invented.join(', ')}. 사람이 말로 할 법한 말로 바꾸거나 바로 뒤 괄호에 풀어 쓴다.` });
  if (d.reportReceived && (input.questions ?? []).length && !(input.questions ?? []).some((q) => q.origin === 'report'))
    warn.push({ key: 'report-origin', back: 'check', text: '이 턴에 보고를 받았는데 질문이 모두 origin≠report다. 보고에서 온 질문이면 origin=report와 judgment(비서 판단)를 넣는다.' });
  for (const p of input.paths ?? []) if (!fs.existsSync(p.path)) warn.push({ key: `path:${p.path}`, back: 'check', text: `paths "${p.name}"의 경로가 이 PC에 없다: ${p.path}` });
  const prosePaths = checkPaths(fields.map((f) => f.text).join('\n'), { ...d.roots, otherPcRoot: null, phoneRoot: null }).filter((f) => f.check === 'path-prose');
  if (prosePaths.length) warn.push({ key: 'prose-path', back: 'json', text: '글 칸 안에 결과물 폴더 경로가 있다. 경로는 paths에 넣는다(다른 PC 경로·폰 링크를 프로그램이 정해 준다).' });
  if (ev) waitWarnings(input, ev).forEach((w) => warn.push(w));
  const names: Record<string, string> = { ...(d.labelNames ?? {}) };
  (input.questions ?? []).forEach((q, i) => d.labels[i] && (names[d.labels[i]] = q.short));
  const bare = bareLabels(fields, names);
  if (bare.length)
    warn.push({
      key: 'bare-label',
      back: 'json',
      text: `글 칸에 질문 알파벳을 뜻 없이 썼다: ${bare.slice(0, 5).map((b) => `${b.at} "${b.near}"`).join(' · ')}${bare.length > 5 ? ` 외 ${bare.length - 5}곳` : ''}. 알파벳 바로 뒤 괄호에 뜻을 붙인다: ${[...new Set(bare.map((b) => b.label))].slice(0, 3).map((l) => `"${l}(${/\d$/.test(l) ? '고른 선택지' : names[l] || '뜻'})"`).join(', ')}(한 답에서 처음 꺼낼 때 한 번이면 된다).`,
    });
  const seenKeys = new Set<string>();
  return { refuse: refuse.filter((p) => !seenKeys.has(p.key) && seenKeys.add(p.key)), warn };
}

/** A question's words as the Stop hook reads its block for a leaning one: its sentence, judgment, options, details and bases. */
function questionWords(q: Question): string[] {
  const b = (o: Question['options'][number]) => (o.basis?.kind === 'checked' ? [o.basis.text] : o.basis?.kind === 'guess' ? [o.basis.no_source ?? '', o.basis.text ?? ''] : o.basis ? [o.basis.why.detail] : []);
  return [q.text, judgmentText(q.judgment), ...q.options.flatMap((o) => [o.text, ...(o.details ?? []).map(plain), ...b(o)])].filter(Boolean);
}

/**
 * A conditional question (the user's call 2026-12-04: a question that leans on another's answer is asked in the same answer,
 * with its condition): depends_on names a question of this answer (or one still open) and one of its options, never the
 * question itself or the program's "기타 (직접 입력)"; a question whose words lean on another question of this answer
 * ("A1이면", answer-rules.ts leansOn: the Stop hook's dependent-question reading, moved here) without that condition is
 * refused, to write the condition. `labels`: this answer's questions' labels; `open`: the open labels (null when unknown).
 */
export function conditionProblems(input: ComposeInput, qi: number, labels: string[], open: ReadonlySet<string> | null): Problem[] {
  const out: Problem[] = [];
  const q = (input.questions ?? [])[qi];
  if (!q) return out;
  const own = labels[qi];
  const cond = conditionOf(q);
  if (cond) {
    const at = labels.indexOf(cond.label);
    if (cond.label === own) out.push({ key: `depends:${qi}`, back: 'json', text: `depends_on이 이 질문 자신(${own})을 가리킨다. 기대는 앞 질문의 알파벳을 적는다.` });
    else if (at >= 0) {
      const n = (input.questions ?? [])[at].options.length;
      const missing = conditionOptions(cond).filter((o) => o > n);
      if (missing.length) out.push({ key: `depends-option:${qi}`, back: 'json', text: `depends_on의 선택지 ${missing.join(', ')}번이 질문 ${cond.label}에 없다(선택지 1~${n}번. "기타 (직접 입력)"은 조건으로 쓰지 않는다).` });
    } else if (open && !open.has(cond.label))
      out.push({ key: `depends:${qi}`, back: 'json', text: `depends_on의 ${cond.label}은 이 답의 질문(${labels.join(', ') || '없음'})도 열린 질문도 아니다. 기대는 질문의 알파벳을 적는다.` });
  }
  const leaned = leaningOn(questionWords(q).join('\n'), labels.filter((l) => l !== own));
  if (leaned && cond?.label !== leaned)
    out.push({
      key: `depends-text:${qi}`,
      back: 'json',
      text: `글이 같은 답의 질문 ${leaned}의 답에 기댄다("${clipFlat(questionWords(q).find((t) => leansOn(leaned).test(t)) ?? '', 30)}"). ${leaned}의 어느 선택지일 때만 묻는 질문이면 depends_on에 { "label": "${leaned}", "option": 선택지 번호(여럿이면 [1, 2]) }를 적는다(질문 줄은 프로그램이 "${own}(${conditionNote({ label: leaned, option: 1 })}). …?" 모양으로 정해 준다). 기대지 않으면 글을 고친다.`,
    });
  return out;
}

/**
 * Why what could not be opened does not stand (none when it does). Something that can be opened (a file on this PC, a
 * commit in the repository or shown in the conversation, a live memory, a conversation row) stands only for a reason the
 * conversation shows: a tool's error on it this turn, a hand-over this turn, or the rule that keeps backups/error closed.
 * The reasons that need an entry (a tool's error, a blocked site, a hand-over) name it in why.seen.
 */
export function unableProblems(u: Unable, d: Pick<CheckDeps, 'evidence' | 'memory' | 'logExists' | 'commitExists'>): string[] {
  const out: string[] = [];
  const w = u.what;
  const kind = u.why.kind;
  const ev = d.evidence;
  const openable =
    'file' in w
      ? fs.existsSync(w.file)
      : 'commit' in w
        ? !!(d.commitExists?.(w.commit) || ev?.anywhere(w.commit.toLowerCase()))
        : 'memory' in w
          ? d.memory(w.memory)?.valid_to === null
          : 'log' in w
            ? !!d.logExists?.(w.log)
            : false;
  const name = whatShort(w);
  const needsEntry = kind === 'tool_failed' || kind === 'site_blocked' || kind === 'handed_off';
  if (needsEntry && ev) {
    const e = u.why.seen ? ev.entry(u.why.seen) : undefined;
    if (!u.why.seen) out.push(`못 연 이유가 ${kind}면 why.seen에 그 일이 난 이 턴 번호를 단다`);
    else if (!e) out.push(`why.seen ${u.why.seen}는 이 대화의 번호 목록에 없다`);
    else if (!e.inTurn) out.push(`why.seen ${u.why.seen}는 이 턴의 것이 아니다. 이 턴에 다시 열어 본다`);
    else if (kind === 'handed_off' && !(e.kind === 'launch' || e.kind === 'report' || /run-job|start-worker/.test(e.command ?? ''))) out.push(`why.seen ${u.why.seen}(${clipFlat(e.label, 40)})는 서브에이전트·run-job에 넘긴 기록이 아니다`);
    else if (kind !== 'handed_off' && !looksFailed(e)) out.push(`why.seen ${u.why.seen}(${clipFlat(e.label, 40)})의 결과에 오류가 없다. 그 결과를 다시 읽고 열린 내용으로 채운다`);
    else if (kind === 'tool_failed' && 'file' in w && !squash(e.input).includes(squash(name))) out.push(`why.seen ${u.why.seen}(${clipFlat(e.label, 40)})는 ${name}을 연 기록이 아니다`);
  }
  if (kind === 'site_blocked' && !('web' in w)) out.push('사이트 막힘(site_blocked)은 what이 web인 자료에만 쓴다');
  if (kind === 'rule_forbidden' && !('file' in w && /backups[\\/]+error/i.test(w.file))) out.push('규칙상 열지 않는 자료(rule_forbidden)는 backups/error 안의 파일에만 쓴다');
  if (openable && !(kind === 'tool_failed' || kind === 'handed_off' || kind === 'rule_forbidden'))
    out.push(`${name}은 열 수 있는 자료다(${'file' in w ? '이 PC에 있는 파일' : 'commit' in w ? '저장소나 이 대화에 있는 커밋' : 'memory' in w ? '살아 있는 기억: recall' : '있는 대화: search_log'}). 열어 보고 checked와 출처 번호로 다시 채운다`);
  return out;
}

/**
 * The conclusion's support (the user's call 2026-11-28): it names the items it rests on — a claim that says how it is
 * known (a paragraph or a list item with sure), a relayed report's item, a done item. An answer with nothing of the kind
 * (one that only asks) leaves it empty; then the conclusion gets a paragraph's state check. A list's block number alone
 * ("s1.2") names every item of it with sure (the user's call 2026-12-04), so a list with one is pointable as a whole.
 */
function supportProblems(input: ComposeInput): Problem[] {
  const out: Problem[] = [];
  const sections = input.sections ?? [];
  const relay = input.relay ?? [];
  const done = input.done ?? [];
  const pointable: string[] = [];
  sections.forEach((s, si) =>
    s.blocks.forEach((b, bi) => {
      if ('p' in b && typeof b.p !== 'string') pointable.push(blockRef(si, bi));
      if ('list' in b && b.list.some((t) => typeof t !== 'string')) {
        pointable.push(blockRef(si, bi));
        b.list.forEach((t, i) => typeof t !== 'string' && pointable.push(blockRef(si, bi, i)));
      }
    }),
  );
  relay.forEach((r, ri) => {
    r.checked.forEach((_, i) => pointable.push(`r${ri + 1}.c${i + 1}`));
    (r.reported ?? []).forEach((_, i) => pointable.push(`r${ri + 1}.p${i + 1}`));
    (r.unchecked ?? []).forEach((_, i) => pointable.push(`r${ri + 1}.u${i + 1}`));
  });
  done.forEach((_, i) => pointable.push(`d${i + 1}`));
  const given = input.support ?? [];
  if (!given.length) {
    if (pointable.length)
      out.push({ key: 'support', back: 'json', text: `conclusion이 기대는 항목을 support에 번호로 적는다(이 답에서 가리킬 수 있는 것: ${pointable.slice(0, 12).join(', ')}${pointable.length > 12 ? ' …' : ''}).` });
    return out;
  }
  for (const ref of given) {
    const m = SUPPORT_REF.exec(ref);
    if (!m || !pointable.includes(ref)) {
      const block = m?.[1] ? sections[Number(m[1]) - 1]?.blocks[Number(m[2]) - 1] : undefined;
      const why = block && 'list' in block && !m?.[3] ? 'sure를 단 항목이 없는 목록이다' : block ? 'sure를 단 문단·목록 항목이 아니다' : '없는 항목이다';
      out.push({ key: `support:${ref}`, back: 'json', text: `support의 "${ref}": ${why}(가리킬 수 있는 것: ${pointable.slice(0, 12).join(', ') || '없음'}).` });
    }
  }
  return out;
}

/**
 * Started this turn and left running (a subagent in the background, a background command whose end did not come this
 * turn) against the next steps' waits. Only told: a wait for something started in an earlier turn is right.
 */
function waitWarnings(input: ComposeInput, ev: EvidenceIndex): Problem[] {
  const turn = ev.turn;
  const notices = turn.filter((e) => e.tool === '알림').map((e) => e.result);
  // A background sleep is the secretary's own timer, not something the user waits for.
  const timer = (e: SeenEntry) => /^\s*(?:sleep|Start-Sleep|timeout)\b[\s\d.a-z-]*$/i.test(e.command ?? '');
  const running = turn.filter((e) => e.kind === 'launch' && !timer(e) && !(e.toolUseId && notices.some((n) => n.includes(e.toolUseId!))));
  const waits = input.next === 'none' ? [] : input.next.steps.filter((s) => s.wait);
  if (running.length && !waits.length)
    return [{ key: 'wait-missing', back: 'json', text: `이 턴에 띄운 일(${running.map((e) => clipFlat(e.label, 30)).join(', ')})이 아직 도는데 next에 기다리기 단계(wait)가 없다.` }];
  if (!running.length && waits.length && !turn.some((e) => e.kind === 'launch' && !timer(e)))
    return [{ key: 'wait-extra', back: 'json', text: '이 턴에 띄운 일이 없는데 next에 기다리기 단계가 있다. 앞 턴에 띄운 일이 아직 돌면 그대로 둔다.' }];
  return [];
}

/** A next step's words that say the secretary carries a work on in a later turn (a step that does names its work: told only). */
const CONTINUE_WORDS = /이어서\s*(?:하|진행|만들|고치|정리)|이어\s*(?:가|갈|갑)|다음\s*턴에|계속\s*(?:진행|할|하겠)/;

/**
 * The works the answer names (the user's call: every work handed off is in the works table, and the secretary's own goes
 * in once it carries over to a later turn; the answer tool holds the next steps to it so none is dropped):
 *   - a wait step and a step that carries a work on (kind continue) name an open work by its id; one not in the table or
 *     closed is refused with "write it with create_work first";
 *   - a relayed report of a subagent, a run-job or a work session names its work, and the same call deals with it (a
 *     task action on that work with a history event or a status, or an update_work call this turn).
 * A work's completion only with its relay is held where the action runs (memory-actions.ts), before anything changes.
 */
function workProblems(input: ComposeInput, d: CheckDeps, warn: Problem[]): Problem[] {
  const out: Problem[] = [];
  const lookup = d.task;
  if (!lookup) return out;
  const open = (id: number, at: string, key: string): boolean => {
    const w = lookup(id);
    if (!w) out.push({ key, back: 'act', text: `${at}: 업무 #${id}이 업무 장부에 없다. create_work로 먼저 적고 돌려받은 번호를 넣는다.` });
    else if (isClosed(w.status)) out.push({ key, back: 'act', text: `${at}: 업무 #${id}(${clipFlat(w.title, 20)})은 이미 ${w.status}다. 이어 갈 일이면 create_work로 새 업무를 먼저 적고 그 번호를 넣는다.` });
    else return true;
    return false;
  };
  if (input.next !== 'none')
    input.next.steps.forEach((s, i) => {
      const at = `next.steps[${i}]("${clipFlat(s.text, 20)}")`;
      if (s.wait) open(s.wait.work, `${at} wait`, `wait-work:${i}`);
      if (s.kind === 'continue' && s.work === undefined)
        out.push({ key: `continue-work:${i}`, back: 'act', text: `${at}: 비서가 이어서 할 단계(kind continue)에는 그 업무 번호(work)를 넣는다. 장부에 없으면 create_work로 먼저 적는다.` });
      if (s.work !== undefined) open(s.work, `${at} work`, `step-work:${i}`);
      if (!s.wait && s.work === undefined && s.kind !== 'new_session' && CONTINUE_WORDS.test(s.text))
        warn.push({ key: `continue-words:${i}`, back: 'json', text: `${at}: 비서가 다음 턴에 이어서 할 일로 읽힌다. 그렇다면 kind "continue"와 그 업무 번호(work)를 넣는다(장부에 없으면 create_work로 먼저 적는다).` });
    });
  const tasks = (input.memory ?? []).flatMap((a) => ('task' in a && d.records?.[a.key]?.kind === 'task' ? [a.task] : []));
  const calls = (d.evidence?.turn ?? []).filter((e) => /(?:^|__)update_work$/.test(e.tool) && !e.error);
  (input.relay ?? []).forEach((r, ri) => {
    const at = `relay[${ri}]("${clipFlat(r.name, 20)}")`;
    if (r.work === undefined) {
      if (r.from !== 'peer') out.push({ key: `relay-work:${ri}`, back: 'act', text: `${at}: ${r.from} 보고에는 그 업무 번호(work)를 넣는다. 장부에 없으면 create_work로 먼저 적는다.` });
      return;
    }
    const w = lookup(r.work);
    if (!w) {
      out.push({ key: `relay-work:${ri}`, back: 'act', text: `${at}: 업무 #${r.work}이 업무 장부에 없다. create_work로 먼저 적고 그 번호를 넣는다.` });
      return;
    }
    const mine = tasks.filter((t) => t.id === r.work);
    const called = calls.some((e) => new RegExp(`"id"\\s*:\\s*${r.work}(?!\\d)`).test(e.input));
    if (!mine.length && !called)
      out.push({
        key: `relay-work-update:${ri}`,
        back: 'act',
        text: `${at}: 보고의 업무 #${r.work}(${clipFlat(w.title, 20)}) 처리가 없다. memory에 { "key": "…", "task": { "id": ${r.work}, "event": { "kind": "보고", "text": "보고 요지" } } }를 넣는다(확인해서 끝났으면 "status": "완료"와 "evidence"도, 실패면 event 실패).`,
      });
    else if (mine.length && !mine.some((t) => t.event || t.status))
      out.push({ key: `relay-work-update:${ri}`, back: 'json', text: `${at}: 업무 #${r.work}의 task에 보고 이력(event 보고·실패)이나 상태를 넣는다.` });
  });
  return out;
}

/**
 * The user's words this turn: what became of them is written (a memory saved this turn, or why none), and a date in them
 * says what became of it in the calendar. A memory number given is a live memory; one said saved was saved by this
 * turn's remember calls (when the transcript can be read).
 */
function userWordsProblems(input: ComposeInput, d: CheckDeps): Problem[] {
  const out: Problem[] = [];
  const said = (d.said ?? []).join('\n').trim();
  const u = input.user_words;
  const live = (id: number, key: string, what: string) => {
    const m = d.memory(id);
    if (!m) out.push({ key, back: 'check', text: `${what} 기억 #${id}이 없다. recall로 번호를 확인한다.` });
    else if (m.valid_to !== null) out.push({ key, back: 'check', text: `${what} 기억 #${id}은 살아 있는 기억이 아니다(무효·대체됨${m.superseded_by ? `, 지금 기억 #${m.superseded_by}` : ''}).` });
    else return true;
    return false;
  };
  // A turn whose words are answers to open questions says what became of each in its handled item instead.
  const answerItems = (d.items ?? []).some((i) => i.kind === 'user-answer');
  if (said && !answerItems && !(u?.saved?.length || u?.not_saved))
    out.push({ key: 'user-words', back: 'act', text: `이번 턴에 사용자 말이 있다("${clipFlat(said, 40)}"). 기억할 것(결정·사실·선호·할 일·사람)이면 remember로 저장하고 user_words.saved에 번호를, 아니면 user_words.not_saved에 까닭 갈래와 이유를 적는다.` });
  for (const id of savedIds(u?.saved ?? [], d, 'user_words.saved', 'saved', out)) {
    if (!live(id, `saved-live:${id}`, 'user_words.saved의')) continue;
    if (!savedNow(d, id))
      out.push({ key: `saved-turn:${id}`, back: 'act', text: `user_words.saved의 기억 #${id}은 이 턴에 저장한 기억이 아니다. 새로 저장할 것이면 remember로 저장하고, 이미 있던 기억이면 not_saved의 already_saved와 memory_id로 적는다.` });
  }
  const ns = u?.not_saved;
  if (ns && (ns.kind === 'already_saved' || ns.kind === 'changed_later')) {
    if (ns.memory_id === undefined) out.push({ key: 'not-saved-id', back: 'check', text: `user_words.not_saved가 ${ns.kind}면 memory_id(그 살아 있는 기억 번호)를 넣는다.` });
    else live(ns.memory_id, 'not-saved-live', 'user_words.not_saved의');
  }
  const dates = dateWords(said);
  if (dates.length && !u?.calendar)
    out.push({ key: 'calendar', back: 'act', text: `사용자 말에 날짜 표현(${dates.slice(0, 3).join(', ')})이 있다. 일정이면 calendar 스킬로 넣고 user_words.calendar.event_id를, 일정이 아니면 user_words.calendar.not_event에 까닭을 적는다.` });
  const cal = u?.calendar;
  if (cal && 'event_id' in cal && d.evidence && !d.evidence.turn.some((e) => e.input.toLowerCase().includes(cal.event_id.toLowerCase()) || fullResult(e).toLowerCase().includes(cal.event_id.toLowerCase())))
    out.push({ key: 'calendar-id', back: 'check', text: `user_words.calendar.event_id "${cal.event_id}"가 이 턴 도구 출력에 없다. 일정을 넣은 결과의 id를 넣는다.` });
  return out;
}

/**
 * The open questions that need a judgment this turn (the user's call 2026-12-01): those open when the turn started, less
 * the ones the user answered this turn (a pick, or words after a label: a user-answer item handled on its own) and the
 * ones this answer asks again under the same label. `asked`: the labels this answer's questions were given.
 */
export function questionsToJudge(d: Pick<CheckDeps, 'openQuestions' | 'answered' | 'items'>, asked: ReadonlySet<string>): Array<{ label: string; text: string; logId?: number }> {
  const answered = new Set([...(d.answered ?? []), ...(d.items ?? []).flatMap((i) => (i.kind === 'user-answer' && i.label ? [i.label] : []))].map((l) => l.toUpperCase()));
  return (d.openQuestions ?? []).filter((q) => !answered.has(q.label) && !asked.has(q.label));
}

/**
 * Each open question judged (keep, close, defer), and only open ones; a defer names its condition; a question asked again
 * in this answer is not closed or deferred in the same call. `given`: the labels this answer's questions were given.
 */
function openQuestionProblems(input: ComposeInput, d: CheckDeps, given: ReadonlyMap<string, number>): Problem[] {
  const out: Problem[] = [];
  const no = (key: string, text: string) => out.push({ key, back: 'json', text });
  const judged = new Set<string>();
  const openNow = d.openQuestions ? new Set(d.openQuestions.map((q) => q.label)) : null;
  (input.open_questions ?? []).forEach((j, i) => {
    const l = j.label.toUpperCase();
    const at = `open_questions[${i}](${l})`;
    if (judged.has(l)) no(`open-question-twice:${l}`, `${at}: ${l}을 두 번 적었다. 질문마다 한 번만 적는다.`);
    judged.add(l);
    if (openNow && !openNow.has(l)) no(`open-question:${l}`, `${at}: ${l}은 열린 질문이 아니다(열린 질문: ${[...openNow].join(', ') || '없음'}).`);
    if (j.do === 'defer' && !j.condition?.trim()) no(`open-question-condition:${l}`, `${at}: defer(보류)에는 condition(다시 물을 조건 글)을 넣는다.`);
    if (j.do !== 'defer' && (j.condition || j.tags)) no(`open-question-condition:${l}`, `${at}: condition·tags는 defer(보류)에만 넣는다.`);
    if (j.do !== 'keep' && given.has(l)) no(`open-question-asked:${l}`, `${at}: ${l}을 ${j.do === 'close' ? '닫는다' : '보류한다'}면서 같은 답의 questions에서 다시 묻는다. 다시 묻는다면 open_questions에서 뺀다.`);
  });
  if (!d.openQuestions) return out;
  const missing = questionsToJudge(d, new Set(given.keys())).filter((q) => !judged.has(q.label));
  if (missing.length)
    no(
      'open-questions-missing',
      `열린 질문 ${missing.length}개의 판단이 빠졌다: ${missing.map(openQuestionLine).join(' / ')} — 질문마다 open_questions에 { "label": "…", "do": "keep"(아직 답을 기다림) | "close"(필요 없어짐·말로 답을 받음) | "defer"(지금 일과 이어지지 않아 나중에 다시 물음, "condition": 다시 물을 조건 글), "why": "한 줄" }을 넣는다(이 답에서 같은 알파벳으로 다시 묻는 질문은 넣지 않는다).`,
    );
  return out;
}

/**
 * The turn's list (turn-items.ts, the user's calls 2026-11-28/29): every item is answered in handled by its number, with
 * a way its kind allows (a user answer with saved or not_saved), and what the way says was done is held against what the
 * program can see, as the user's words and done items are: a check set right is in corrections under its label; a to-do
 * closed is no longer live, its review date is after today, its mark is turned back; a notice acked is acked; a watcher
 * launched again is a command this turn; a task finished is no longer running; a memory saved was saved this turn and is
 * live; a question asked is in questions; a report shown has sections. A reason not saved for a user answer is one the
 * missed-decision check keeps (store missed_answer_reasons).
 */
function handledProblems(input: ComposeInput, d: CheckDeps, warn: Problem[]): Problem[] {
  const out: Problem[] = [];
  const items = d.items ?? [];
  const given = input.handled ?? [];
  const no = (key: string, back: Back, text: string) => out.push({ key, back, text });
  const savedAny = !!(input.user_words?.saved?.length || given.some((h) => h.saved?.length) || d.evidence?.list.remembered.length || madeBy(d).length);
  if (d.directive && !savedAny)
    warn.push({ key: 'directive', back: 'check', text: '사용자 말에 지시·선호 같은 말이 있는데 이 턴에 저장한 기억이 없다. 기억할 지시·선호면 remember로 저장한다(낱말로 고른 것이라 아니면 그대로 둔다).' });
  if (!items.length) {
    if (given.length && d.items) warn.push({ key: 'handled-unasked', back: 'json', text: '이 턴에는 처리할 것 목록이 없어 handled는 보지 않았다.' });
    return out;
  }
  const byN = new Map(items.map((i) => [i.n, i]));
  const seen = new Set<number>();
  const live = (id: number, key: string, at: string) => {
    const m = d.memory(id);
    if (!m) no(key, 'check', `${at}: 기억 #${id}이 없다. recall로 번호를 확인한다.`);
    else if (m.valid_to !== null) no(key, 'check', `${at}: 기억 #${id}은 살아 있는 기억이 아니다(무효·대체됨${m.superseded_by ? `, 지금 기억 #${m.superseded_by}` : ''}).`);
    else return true;
    return false;
  };
  const savedThisTurn = (given: Array<number | string>, key: string, at: string) => {
    for (const id of savedIds(given, d, at, key, out)) {
      if (!live(id, `${key}:${id}`, at)) continue;
      if (!savedNow(d, id)) no(`${key}-turn:${id}`, 'act', `${at}: 기억 #${id}은 이 턴에 저장한 기억이 아니다. 새로 저장할 것이면 remember로 저장하고, 이미 있던 기억이면 not_saved의 already_saved와 memory_id로 적는다.`);
    }
  };
  for (const h of given) {
    const i = byN.get(h.item);
    const at = `handled 항목 ${h.item}`;
    if (!i) {
      no(`handled-item:${h.item}`, 'json', `${at}: 처리할 것 목록에 ${h.item}번이 없다(목록은 1~${Math.max(...items.map((x) => x.n))}번).`);
      continue;
    }
    if (seen.has(h.item)) {
      no(`handled-twice:${h.item}`, 'json', `${at}: 같은 번호를 두 번 적었다. 한 줄로 합친다.`);
      continue;
    }
    seen.add(h.item);
    const name = `${at}([${KIND_TEXT[i.kind]}] ${clipFlat(i.text, 30)})`;
    if (i.kind === 'user-answer') {
      if (h.do) no(`handled-do:${h.item}`, 'json', `${name}: 사용자 답 항목은 do 대신 saved(이 턴에 저장한 기억 번호)나 not_saved(까닭)를 적는다.`);
      if (!h.saved?.length && !h.not_saved) {
        no(`handled-answer:${h.item}`, 'act', `${name}: 이 답을 기억했으면 saved에 이 턴에 저장한 기억 번호를, 아니면 not_saved에 까닭(question_back·one_off·already_saved·changed_later)과 이유를 적는다. 결정이면 선택지 뜻으로 remember한다(질문 알파벳 대신).`);
        continue;
      }
      if (h.saved?.length) savedThisTurn(h.saved, `handled-saved:${h.item}`, name);
      const ns = h.not_saved;
      if (ns) {
        if (!(ANSWER_REASON_KINDS as readonly string[]).includes(ns.kind))
          no(`handled-reason:${h.item}`, 'json', `${name}: 사용자 답의 not_saved 까닭은 question_back(되물음)·one_off(한 번뿐인 승인·진행)·already_saved(이미 기억에 있음)·changed_later(뒤에 바뀜) 가운데 하나다(빠진 결정 검사가 같은 답을 다시 묻지 않게 그 표에 적는다).`);
        else if (ns.kind === 'already_saved' || ns.kind === 'changed_later') {
          if (ns.memory_id === undefined) no(`handled-reason-id:${h.item}`, 'check', `${name}: not_saved가 ${ns.kind}면 memory_id(그 살아 있는 기억 번호)를 넣는다.`);
          else live(ns.memory_id, `handled-reason-live:${h.item}`, name);
        }
      }
      continue;
    }
    const ways = ITEM_DOS[i.kind];
    if (!h.do || !ways.includes(h.do)) {
      no(`handled-do:${h.item}`, 'json', `${name}: do는 ${itemWays(i)} 가운데 하나다${h.do ? `("${h.do}"는 이 항목에 쓰지 않는다)` : ''}.`);
      continue;
    }
    if (WHY_NEEDED.has(h.do) && !h.why?.trim()) no(`handled-why:${h.item}`, 'json', `${name}: ${DO_TEXT[h.do]}에는 why(한 줄 까닭)를 적는다.`);
    if (h.key !== undefined) {
      const problem = keyProblem(h.key, h.do, i, d.records ?? {});
      if (problem) no(`handled-key:${h.item}`, 'json', `${name}: ${problem}`);
    }
    if (h.saved?.length) no(`handled-saved-where:${h.item}`, 'json', `${name}: saved는 사용자 답 항목에만 적는다.`);
    const ref = i.ref;
    switch (h.do) {
      case 'correct':
        if (!(input.corrections ?? []).some((c) => !i.label || c.label.trim() === i.label.trim()))
          no(`handled-correct:${h.item}`, 'json', `${name}: 바로잡았으면 corrections에 { "label": "${i.label ?? '분류'}", "text": "무엇이 틀렸고 바른 것" }을 넣는다(다시 보니 맞았으면 dismiss와 why).`);
        break;
      case 'close':
        if (ref !== undefined && d.memory(ref)?.valid_to === null)
          no(`handled-close:${h.item}`, 'act', `${name}: 할 일 #${ref}이 아직 열려 있다. forget(close_as)이나 새 기억의 supersedes로 닫고 다시 부른다.`);
        break;
      case 'review': {
        const a = ref !== undefined ? d.action?.(ref) : undefined;
        if (d.action && !(a?.review_at && d.today && a.review_at > d.today))
          no(`handled-review:${h.item}`, 'act', `${name}: 할 일 #${ref}의 다시 볼 날이 오늘 뒤로 정해지지 않았다(지금 ${a?.review_at ?? '없음'}). node src/cli.ts ${CLI.actionSet} ${ref} --review <YYYY-MM-DD>로 정한다.`);
        break;
      }
      case 'unmark': {
        const a = ref !== undefined ? d.action?.(ref) : undefined;
        if (d.action && (!a || a.state === 'maybe_met' || a.done_at))
          no(`handled-unmark:${h.item}`, 'act', `${name}: 할 일 #${ref}의 표시가 그대로다. node src/cli.ts ${CLI.actionSet} ${ref} --state waiting --clear-done으로 되돌린다.`);
        break;
      }
      case 'ask':
        if (!input.questions?.length) no(`handled-ask:${h.item}`, 'json', `${name}: ask인데 questions가 비었다. 그 알림을 묻는 질문을 넣는다.`);
        break;
      case 'ack':
        if (ref !== undefined && d.notice && d.notice(ref)?.status !== 'acked')
          no(`handled-ack:${h.item}`, 'act', `${name}: 알림 #${ref}이 아직 닫히지 않았다. 사용자가 답했으면 node src/cli.ts ${CLI.secretaryNotice} ack ${ref}로 닫는다(아직이면 ask나 later).`);
        break;
      case 'relaunch':
        if (d.evidence && !d.evidence.turn.some((e) => SHELL.test(e.tool) && /watch-worker/i.test(e.command ?? '') && (!i.arg || (e.command ?? '').includes(i.arg))))
          no(`handled-relaunch:${h.item}`, 'act', `${name}: 이 턴에 그 업무의 모니터링(watch-worker${i.arg ? ` -Id ${i.arg}` : ''})을 띄운 기록이 없다.`);
        break;
      case 'finish':
        if (ref !== undefined && d.task && d.task(ref)?.status === '진행')
          no(`handled-finish:${h.item}`, 'act', `${name}: 업무${ref}이 아직 진행이다. delegate 스킬대로 마무리하고 update_work로 상태를 바꾼다.`);
        break;
      case 'update': {
        if (h.key === undefined) {
          // A work above changed with update_work this turn: its status row is there, no key needed.
          if (i.kind === 'work-parent' && ref !== undefined && d.workStatusChanged?.(ref)) break;
          no(`handled-update:${h.item}`, 'json', `${name}: update는 memory의 task(그 업무 번호 #${ref ?? '?'})로 하고 그 key를 적는다.`);
          break;
        }
        // A work above is decided by its status: a task that changed only other fields left it as it was.
        const r = d.records?.[h.key];
        if (i.kind === 'work-parent' && r?.kind === 'task' && r.id === ref && !('status' in ((r.before as object | undefined) ?? {})))
          no(`handled-update-status:${h.item}`, 'json', `${name}: key "${h.key}"의 task가 업무 #${ref}의 상태를 바꾸지 않았다. status를 넣거나(완료·취소면 evidence, 미룸이면 condition도), 그대로 둘 것이면 keep과 why를 적는다.`);
        break;
      }
      case 'shown':
        if (!input.sections?.length) no(`handled-shown:${h.item}`, 'json', `${name}: 보고를 sections에 보여 준다(처리 범위, 새 기억·대체 개수, 줄마다 내용).`);
        break;
      default:
        break;
    }
  }
  const left = items.filter((i) => !seen.has(i.n));
  if (left.length)
    no('handled-missing', 'act', `처리할 것 목록에서 handled에 빠진 번호가 있다. 번호마다 처리하고 적는다: ${left.slice(0, 8).map((i) => itemLine(i)).join(' / ')}${left.length > 8 ? ` 외 ${left.length - 8}개` : ''}`);
  return out;
}

/** The memory action each way may be done by, and whether it is about the item (its memory, notice or task). */
const KEY_KINDS: Partial<Record<string, readonly string[]>> = { close: ['forget', 'remember'], review: ['todo_review'], unmark: ['todo_unmark'], ack: ['notice_ack'], finish: ['task'], update: ['task'] };

/** Why a handled item's key does not stand for its way ('' when it does): the key did nothing, another kind of thing, or another item's. */
export function keyProblem(key: string, way: string, item: TurnItem, records: Record<string, ActionRecord>): string {
  const r = records[key];
  const kinds = KEY_KINDS[way];
  if (!kinds) return `${way}는 memory 처리로 하지 않는다(key를 뺀다).`;
  if (!r) return `key "${key}"가 memory에 없거나 실패했다.`;
  if (!kinds.includes(r.kind)) return `${way}는 ${kinds.join('·')} 처리로 한다(key "${key}"는 ${r.kind}).`;
  const ref = item.ref;
  if (ref === undefined) return '';
  const about = r.kind === 'forget' ? r.forgot === ref : r.kind === 'remember' ? (r.superseded ?? []).includes(ref) : r.id === ref;
  return about ? '' : `key "${key}"의 처리가 이 항목(#${ref})을 다루지 않는다.`;
}

/** Problems about sources (the refusal shows the numbered list then). */
export const SOURCE_KEYS = /^(?:source|claim-source|claim-sources|judgment|judgment-source|unable|claim-unable|relay-unable|relay-sure|relay-checked|state)[:]/;

