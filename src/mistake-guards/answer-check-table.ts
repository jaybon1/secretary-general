/**
 * Every answer check the Stop hook runs (feature 'mistake-guards'), one row each: the one place to add, change or take out
 * a check. The checks themselves are in answer-checks.ts (checkAnswer runs them); everything else about a check is read
 * from here:
 *   level   its default level (block | warn; this PC may change it: mistake-guard-settings.ts levels). Neither sends the
 *           turn back (the user's call 2026-11-28): both are told on the next prompt; a block-level catch goes into the
 *           mistakes record right away, a warn-level one only once the next answer sets it right
 *   name    what it is about, for the mistakes record (stop-guard.ts recordGuardMistakes)
 *   rule    the rule it stands for, for the mistakes record
 *   group   the mistakes-record group when it is not the check's id (where people already recorded the same slip)
 *   format  .agents/hook-notices/answer-format.md has a `## <check id>` piece for it, said after its reason (the text
 *           stays in that file, which every CLI reads: core/hook-notice-text.ts)
 *   covered what the answer tool's pass already holds of it (feature answer-compose): an answer written from passed fields
 *           skips the check (the user's call 2026-12-04: the Stop hook ran every check again on such an answer). Left
 *           out for a check the fields cannot see (the answer's language, how its paths are written) and for one in doubt.
 *
 * Levels (decided 2026-11-07): English and the answer's form block; a path in a sentence only warns (that check can be
 * wrong about a path: a rule quoted, a settings file). The checks for two PCs' paths in one code block, a missing closing
 * "다음 행동 및 순서:" line and a missing "남은 질문" were taken out (2026-11-12, the user's call); the rules stay in AGENTS.md.
 * The checks that a basis's source and a relayed report's paths were opened were taken out (2026-11-27, the user's call:
 * few of their catches were right).
 */
/**
 * A check's level. `block` keeps its old name though the Stop hook no longer sends a turn back: it is stored in the turn
 * record (turn_tools.guard) and in this PC's levels setting, and now means "into the mistakes record right away".
 */
export type Level = 'block' | 'warn' | 'off';

/**
 * One group for a recommendation made without checking its source (2026-11-13 user's call): the records had
 * it under four names ("근거 없는 추천", "확인 없이 추천", "추천 근거 안 봄", "basis-unopened"), so a repeat went uncounted.
 * Migration 18 (store/schema.ts) moved the old records.
 */
export const RECOMMEND_UNCHECKED = '확인 없이 추천';
/**
 * The groups people already wrote the English and path slips under (2026-11-18 user's call: the checks' ids 'english',
 * 'path-prose', 'path-pair', 'path-link' were counted apart from them; the three path checks are one group).
 */
export const ENGLISH_ANSWER = '영어 답';
export const PATH_FORM = '경로 표기';

export interface AnswerCheck {
  level: Exclude<Level, 'off'>;
  name: string;
  rule: string;
  group?: string;
  format?: true;
  /** Why an answer written from the answer tool's passed fields needs it no more (what the pass checked instead). */
  covered?: string;
}

export const ANSWER_CHECKS = {
  // The answer is written in English (Korean is the rule; code, commands and names aside).
  english: {
    level: 'block',
    name: '영어로 쓴 답',
    rule: 'AGENTS.md 답 쓰는 법 > 기본(한국어로 답)',
    group: ENGLISH_ANSWER,
    format: true,
  },
  // A results-folder path inside a sentence (paths go on their own line in a code block; web addresses, like the phone
  // address's tap-to-open link under the path's code block, are not paths).
  'path-prose': {
    level: 'warn',
    name: '문장 속 경로',
    rule: 'AGENTS.md 답 쓰는 법 > 경로(경로는 코드 블록에 한 줄씩)',
    group: PATH_FORM,
    format: true,
  },
  // A code line with a result path on this PC (under an output folder, a report, a note; not the secretary's own folder,
  // code or settings files) lacks its other-PC code line.
  'path-pair': {
    level: 'block',
    name: '경로 짝 빠짐',
    rule: 'AGENTS.md 답 쓰는 법 > 경로(결과물 경로 줄)',
    group: PATH_FORM,
    format: true,
  },
  // Such a result path lacks its tap-to-open link to the phone address ([주소](주소), outside the code blocks; only when
  // the dashboard gives a phone address), or its link is named other than the address (no phone address code line since
  // 2026-11-07).
  'path-link': {
    // Warn (2026-11-15, the user's call): the answer is already on the user's screen, and one missing link line is not
    // worth a mistake record unless the next answer sets it right.
    level: 'warn',
    name: '경로 링크 줄 빠짐·이름이 주소 아님',
    rule: 'AGENTS.md 답 쓰는 법 > 경로(경로 아래 누르면 열리는 링크 줄)',
    group: PATH_FORM,
    format: true,
  },
  // An option marked "(추천)" has no "근거:" line right under it or its indented details (short answers aside; decided
  // 2026-11-07, after a pick recommended unchecked). Fixed by writing the question's block again (its basis line has to
  // sit right under the pick, which lines added at the end cannot do); the check reads a label asked twice by its last
  // block.
  'recommend-basis': {
    level: 'block',
    name: '근거 없는 추천',
    rule: 'AGENTS.md 답 쓰는 법 > 추천 근거(추천 선택지 아래 추천 근거)',
    group: RECOMMEND_UNCHECKED,
    covered: '통과에는 추천마다 basis가 있고(없으면 거절), 답에 근거 줄이 빠지면 compose-mismatch가 잡는다',
  },
  // A "근거:" line names something one could open (a file, a line number, a report, a command) and says it was not looked
  // at ("확인 안 함", "안 봄"; decided 2026-11-10), or writes "자료 있음, 못 봄(<무엇>)" without the reason it could not be
  // opened ("이유: <못 연 이유>", decided 2026-11-12). Only told, since what can be opened is read off the words and may be
  // wrong.
  'basis-unopened': {
    level: 'warn',
    name: '근거 자료 안 봄·못 연 이유 없음',
    rule: 'AGENTS.md 답 쓰는 법 > 추천 근거(근거 자료가 있으면 열어 보고 쓴다)',
    group: RECOMMEND_UNCHECKED,
    covered: '통과한 basis는 checked면 이 대화에서 연 출처 번호를, unable이면 못 연 이유를 대화 기록과 대조받았다',
  },
  // A "근거:" line says it was not looked at ("확인 안 함(짐작)", "자료 있음, 안 봄(…)" and the like) and names nothing to
  // open: written now as "자료 있음, 못 봄(<무엇>, 이유: <못 연 이유>)" or "확인할 자료 없음(짐작)" (with something to open
  // it is basis-unopened's, never both; quoted words are not the basis's own). Warn, so the two forms take its place
  // without a mistake record for each old one.
  'basis-old-form': {
    level: 'warn',
    name: '옛 형식 근거',
    rule: 'AGENTS.md 답 쓰는 법 > 추천 근거(추천 근거 두 형식)',
    covered: '통과한 basis는 프로그램이 정해진 형식(checked·unable·guess)으로만 그려 옛 형식 줄이 나올 수 없다',
  },
  // The turn received a report (a subagent's, a work session's, a run-job's) and the answer asks "A. …?" questions, some
  // with no "비서 판단:" line of the secretary's own (the user's call 2026-11-18: a question a report raised is not passed
  // on bare). Blocks (2026-11-27, the user's call): told only on the next turn, the slip kept coming back after the user
  // had already chosen.
  'report-judgment': {
    level: 'block',
    name: '보고에서 온 질문에 비서 판단 없음',
    rule: 'AGENTS.md 답 쓰는 법 > 질문(보고에서 나온 질문마다 질문 줄 바로 아래 "> 비서 판단:" 줄)',
    group: '보고 질문에 비서 판단 없음',
    covered: '보고 질문(origin=report)은 judgment 없이 통과하지 못하고(보고를 받은 턴에 그런 질문이 없으면 알림), 답에 판단 줄이 빠지면 compose-mismatch가 잡는다',
  },
  // A word from the list of words the secretary made up (invented-words.json, and those record_mistake added) stands in a
  // question, an option or a basis line without an explanation in parentheses right after it (P3). Only told.
  'invented-word': {
    level: 'warn',
    name: '풀이 없는 지어낸 말',
    rule: 'AGENTS.md 답 쓰는 법 > 말투(지어낸 말은 보통 쓰는 말로)',
    group: '지어낸 말',
    covered: '통과 때 같은 목록으로 질문·선택지·근거 칸을 봐 알렸다',
  },
  // A question or its options lean on the answer to another question asked in the same answer ("SF1이면") with no
  // condition on its line: asked together without one, the second is read before the first is settled (P6, the user's
  // call 2026-11-13). Since 2026-12-04 (the user's call) such a question is asked as conditional ("B(A가 1일 때만). …?",
  // answer-rules.ts conditionNote), and the program closes it when the answer it leans on does not meet it. Only told.
  'dependent-question': {
    level: 'warn',
    name: '다른 질문의 답에 딸린 질문을 조건 없이 같이 물음',
    rule: 'AGENTS.md 답 쓰는 법 > 질문(다른 질문의 답에 기대는 질문은 조건부 질문으로)',
    group: '딸린 질문',
    covered: '통과에는 같은 답의 질문에 글로만 기대는 질문이 없다(depends_on 조건 없이 기대면 거절)',
  },
  // The answer tool (feature answer-compose) was not called in the turn: told on the next prompt and recorded.
  'compose-missing': {
    level: 'block',
    name: '마감 도구를 거치지 않은 답',
    rule: 'AGENTS.md 답 쓰는 법(답은 compose_answer의 검사를 통과한 JSON을 보고 쓴다)',
    group: '마감 도구 안 거친 답',
  },
  // The answer the secretary wrote from the passed fields leaves out a question's label line, an option, a recommendation's
  // basis line, a report question's judgment line or a next step (the user's call 2026-11-28: told and recorded, never sent
  // back; the wording is free).
  'compose-mismatch': {
    level: 'block',
    name: '마감 JSON과 어긋난 답',
    rule: 'AGENTS.md 답 쓰는 법(통과한 JSON을 보고 답을 쓴다)',
    group: '마감 JSON과 다른 답',
  },
  // The answer adds to or changes the passed fields: its first line (the phone's) is not the conclusion, it asks a label
  // the fields do not have, or it has more "(확인 안 됨)"/"(짐작)" marks than they do (the user's call 2026-11-28). Warn:
  // rewording can trip it, so it is recorded only once the next answer sets it right.
  'compose-added': {
    level: 'warn',
    name: '마감 JSON에 없는 것을 더한 답',
    rule: 'AGENTS.md 답 쓰는 법(통과한 JSON을 보고 답을 쓴다)',
    group: '마감 JSON과 다른 답',
  },
  // The turn called the answer tool, but no call passed with the turn's own id (every call refused, an earlier turn's id,
  // no id): the answer went out unchecked (the user's call 2026-11-28). Warn: a tool server down looks the same.
  'compose-unpassed': {
    level: 'warn',
    name: '마감 도구를 통과하지 못한 답',
    rule: 'AGENTS.md 답 쓰는 법(답은 compose_answer의 검사를 통과한 JSON을 보고 쓴다)',
    group: '마감 도구 안 거친 답',
  },
} as const satisfies Record<string, AnswerCheck>;

/** A check's id: a finding (answer-checks.ts Finding.check) can name no other, so the type checker keeps the table whole. */
export type CheckId = keyof typeof ANSWER_CHECKS;

/** The row of a check id read back from a record (a check taken out since: undefined). */
export function answerCheck(id: string): AnswerCheck | undefined {
  return Object.hasOwn(ANSWER_CHECKS, id) ? (ANSWER_CHECKS as Record<string, AnswerCheck>)[id] : undefined;
}

/** The checks an answer written from the answer tool's passed fields skips (`covered`): checkAnswer's skip list for it. */
export const COVERED_CHECKS: ReadonlySet<CheckId> = new Set(
  (Object.entries(ANSWER_CHECKS as Record<string, AnswerCheck>).filter(([, c]) => c.covered).map(([id]) => id) as CheckId[]),
);

/** The checks with a piece in .agents/hook-notices/answer-format.md, one `## <check id>` heading each (test/prompt-notices.test.ts looks each up). */
export const FORMAT_NOTICE_KEYS: string[] = Object.entries(ANSWER_CHECKS as Record<string, AnswerCheck>)
  .filter(([, c]) => c.format)
  .map(([id]) => id);
