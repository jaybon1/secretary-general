/**
 * The answer tool's fields (feature answer-compose): what the secretary decides goes in as fields, the program checks them
 * (checks.ts) and keeps them with the Markdown made of them (render.ts). What the program can make itself is not asked for: the other PC's path
 * and the phone link of a result, question labels, "기타 (직접 입력)", the remaining-questions step, the
 * context-size, memory-consolidation and to-do summary lines. Field names are English, their descriptions Korean.
 *
 * The secretary fills the fields once its work for the turn is done; the program checks them (checks.ts) and hands back
 * its findings and the review items, never a draft: the secretary looks at the fields again and writes the Markdown answer
 * itself (the user's call 2026-11-28). Evidence goes in fields the program holds against the turn's transcript: a basis's
 * and a claim's sources, a relayed report's checked places, what was done with the user's words.
 *
 * A source is a number, not a text (the user's call 2026-11-28): the program numbers what the conversation opened since its
 * last compaction ("[t3] Read src/x.ts 190-210", seen-list.ts), tells each tool result its number as it comes back
 * (seen-number-hook.ts) and hands the turn's list back with a refusal about sources; a source names one of them
 * ({ seen: "t3" }), a memory or a conversation row by its id, or the user's words. A text matched against the transcript
 * matched the tool's own call too and let anything through.
 *
 * Every claim says how it is known: checked with sources, unchecked with what could not be opened and why, a guess with why
 * there is nothing to check (the user's call 2026-11-28: "확인이 필요한 거면 확인하고 말하라").
 *
 * The handled list answers each item of the turn's list (turn-items.ts: what the notices asked and the user's answers) by
 * its number; what each way says was done is held against the turn's tools and the database (checks.ts).
 *
 * The memory actions do the turn's memory work in the same call (the user's call 2026-11-29): save, end, the main agenda,
 * a mistake, a to-do's review date or mark, a notice's "seen", a work's status or main agenda, each in the shape its own MCP tool takes and
 * through the same checks (memory-actions.ts). Each has a key; called again, the same key with the same fields is skipped,
 * with changed fields rewrites what that key did, and a key left out takes back what it did.
 *
 * A wrong shape is said with the field's name and a right shape (each schema's `error`): the default zod message named
 * neither, and the call was made again by guess.
 *
 * The pieces used in many fields (Source, What, Why, Unable, Text, Basis) carry a `.meta({ id })`: the tool's JSON
 * schema then has each once under definitions and `$ref`s it, instead of writing it out in every field (about half the
 * schema's size, loaded with the tool at every session start and after every compaction). The checks are the same zod
 * schemas either way.
 */
import { z } from 'zod';
import { HANDLED_DOS } from './turn-items.ts';
import { REMEMBER_SHAPE } from '../memory/memory-calls.ts';
import { RECORD_MISTAKE_SHAPE } from '../mistake-guards/record-mistake.ts';
import { MAIN_AGENDA_RULE, UPDATE_WORK_SHAPE } from '../workspace/work-update.ts';
import { ANSWER_REASON_KINDS, CLOSE_KINDS } from '../store/store.ts';
import type { Condition } from '../mistake-guards/answer-rules.ts';

/**
 * Bumped when a field changes meaning: structured_messages.schema_version keeps which shape a stored draft has.
 * 3 (2026-11-28): sources are numbers ({ seen }), unchecked claims carry `unable`, guesses `no_source`, a judgment its
 * sources, relay `reported` and `unchecked` items, `support` for the conclusion; the cells and details are claims.
 * 4 (2026-11-29): `handled`, one entry per item of the turn's list.
 * 5 (2026-11-29): `memory`, the turn's memory actions; saved ids may be a memory action's key, a handled item names the key it was done by.
 * 6 (2026-11-30): a next step's wait names a work by its id ({ work }), a step may name the work it carries on (`work`,
 *   kind continue), a relay names its report's work (`work`).
 * 7 (2026-12-01): the kept fields carry `shown` beside them, what the program added as the answer shows it (store/structured-messages.ts ShownValues).
 * 8 (2026-12-01): `open_questions`, a judgment for each question open at the turn's start (keep, close, defer); `settled` is read as close.
 *   (2026-12-04: `settled` is no field any more; an answer file that still has it is read with it as open_questions' close: parseComposeInput.)
 * 9 (2026-12-04): a question's `depends_on` is a condition { label, option } (a conditional question, asked in the same
 *   answer as the one it leans on); before, a bare label, refused for a question of the same answer (conditionOf).
 * 10 (2026-12-04): depends_on's option may be a list of options ({ label, option: [1, 2] }: asked when any of them is picked).
 */
export const SCHEMA_VERSION = 10;

/** A message with the field's right shape, for a schema's own issues. */
const shape = (example: string) => ({ error: () => `바른 모양: ${example}` });

export const SEEN_ID = /^t\d+$/;
const LINES = /^\d+(?:-\d+)?$/;

const SOURCE = z.union(
  [
    z.object({ seen: z.string().regex(SEEN_ID).describe('번호 목록의 번호 "t3"'), lines: z.string().regex(LINES).optional().describe('줄 범위 "20-31"(그 번호가 실제로 보여 준 줄 안)') }).strict(),
    z.object({ memory: z.number().int() }).strict(),
    z.object({ log: z.number().int() }).strict(),
    z.object({ user: z.string().min(1).describe('사용자 말 그대로') }).strict(),
  ],
  shape('{ "seen": "t3" } 또는 { "seen": "t3", "lines": "20-31" } · { "memory": 1234 } · { "log": 1234 } · { "user": "사용자 말 그대로" }. t 번호는 도구 결과마다 붙는 [출처 t3]에서 고른다'),
).meta({ id: 'Source' });
export type Source = z.infer<typeof SOURCE>;

/** What could not be opened, as a source's shape: the program refuses one that can be opened (a file on this PC, a commit, a live memory, a row). */
const WHAT = z.union(
  [
    z.object({ file: z.string().min(1) }).strict(),
    z.object({ commit: z.string().min(4) }).strict(),
    z.object({ memory: z.number().int() }).strict(),
    z.object({ log: z.number().int() }).strict(),
    z.object({ web: z.string().min(1).describe('주소') }).strict(),
    z.object({ screen: z.string().min(1).describe('화면·소리처럼 비서가 볼 수 없는 것') }).strict(),
    z.object({ thing: z.string().min(1).describe('그 밖의 자료: 다른 PC의 것, 바깥 서비스, 아직 없는 결과') }).strict(),
  ],
  shape('{ "file": "경로" } · { "commit": "해시" } · { "memory": 1234 } · { "log": 1234 } · { "web": "주소" } · { "screen": "화면·소리" } · { "thing": "그 밖의 자료" }'),
).meta({ id: 'What' });
export type What = z.infer<typeof WHAT>;

/** Why it could not be opened: the kinds the program can hold against something (checks.ts unableProblems). */
export const UNABLE_KINDS = ['tool_failed', 'not_found', 'user_must_see', 'site_blocked', 'handed_off', 'try_to_know', 'rule_forbidden'] as const;
export type UnableKind = (typeof UNABLE_KINDS)[number];
export const UNABLE_KIND_TEXT: Record<UnableKind, string> = {
  tool_failed: '도구 거부·오류',
  not_found: '자료 없음',
  user_must_see: '사용자가 봐야 함',
  site_blocked: '사이트 막힘',
  handed_off: '양이 많아 run-job·서브에이전트로 넘김',
  try_to_know: '해 봐야 아는 일',
  rule_forbidden: '규칙상 열지 않는 자료',
};

const WHY = z
  .object({
    kind: z
      .enum(UNABLE_KINDS)
      .describe('tool_failed 도구 거부·오류(seen에 그 오류가 난 이 턴 번호) · not_found 자료 없음 · user_must_see 사용자가 봐야 함(화면·소리) · site_blocked 사이트 막힘(seen에 막힌 이 턴 번호) · handed_off 양이 많아 run-job·서브에이전트로 넘김(seen에 넘긴 이 턴 번호) · try_to_know 해 봐야 아는 일 · rule_forbidden 규칙상 열지 않는 자료(backups/error)'),
    detail: z.string().min(1).describe('한 줄 설명'),
    seen: z.string().regex(SEEN_ID).optional().describe('tool_failed·site_blocked·handed_off면 필수: 그 일이 난 이 턴 번호'),
  })
  .strict()
  .meta({ id: 'Why', description: '못 연 이유' });

const UNABLE = z.strictObject({ what: WHAT.describe('못 본 자료'), why: WHY }, shape('{ "what": { "file": "경로" }, "why": { "kind": "tool_failed", "detail": "…", "seen": "t3" } }')).meta({ id: 'Unable' });
export type Unable = z.infer<typeof UNABLE>;

const TEXT = z.union(
  [
    z.string().min(1),
    z
      .object({
        text: z.string().min(1),
        sure: z.enum(['checked', 'guess', 'unchecked']).describe('checked 확인함 · guess 짐작 · unchecked 확인 안 됨'),
        sources: z.array(SOURCE).optional().describe('sure=checked면 필수(1개 이상): 번호 목록의 번호나 기억·대화 번호(프로그램이 대조한다)'),
        unable: UNABLE.optional().describe('sure=unchecked면 필수: 못 본 자료와 못 연 이유(열 수 있는 자료면 거절된다: 열어 보고 checked로 쓴다)'),
        no_source: z.string().min(1).optional().describe('sure=guess면 필수: 확인할 자료가 원래 없는 까닭(겪어 봐야 아는 일, 취향 등)'),
      })
      .strict(),
  ],
  shape('글 한 줄("설명") 또는 { "text": "…", "sure": "checked", "sources": [{ "seen": "t3" }] } · { "text": "…", "sure": "unchecked", "unable": { "what": …, "why": … } } · { "text": "…", "sure": "guess", "no_source": "…" }'),
).meta({ id: 'Text' });
export type Text = z.infer<typeof TEXT>;

const BASIS = z.union(
  [
    z.object({ kind: z.literal('checked'), text: z.string().min(1), sources: z.array(SOURCE).min(1).describe('번호 목록의 번호나 기억·대화 번호, 1개 이상') }).strict(),
    z.object({ kind: z.literal('unable'), what: WHAT.describe('못 본 자료'), why: WHY }).strict(),
    z
      .object({
        kind: z.literal('guess'),
        text: z.string().optional(),
        no_source: z.string().min(1).optional().describe('필수: 확인할 자료가 원래 없는 까닭'),
      })
      .strict(),
  ],
  shape('{ "kind": "checked", "text": "…", "sources": [{ "seen": "t3" }] } · { "kind": "unable", "what": { "file": "경로" }, "why": { "kind": "…", "detail": "…" } } · { "kind": "guess", "no_source": "…" }(짐작은 추천 없는 선택지에만)'),
).meta({ id: 'Basis' });
export type Basis = z.infer<typeof BASIS>;

const BLOCK = z.union(
  [
    z.object({ p: TEXT }).strict(),
    z.object({ list: z.array(TEXT).min(1), ordered: z.boolean().optional(), sub: z.array(z.array(TEXT)).optional().describe('list의 같은 자리 항목 아래 들여쓴 항목') }).strict(),
    z.object({ table: z.object({ head: z.array(z.string()).min(1), rows: z.array(z.array(TEXT)).min(1).describe('칸은 글 한 줄이거나 문단과 같은 { text, sure, … }') }).strict() }).strict(),
    z.object({ compare: z.object({ items: z.array(z.string()).min(2), rows: z.array(z.object({ attr: z.string(), values: z.array(TEXT) }).strict()).min(1) }).strict() }).strict(),
    z.object({ code: z.string(), lang: z.string().optional() }).strict(),
  ],
  shape('{ "p": 글 } · { "list": [글…] } · { "table": { "head": ["…"], "rows": [[글…]] } } · { "compare": { "items": ["…","…"], "rows": [{ "attr": "…", "values": [글…] }] } } · { "code": "…" }. 글은 한 줄이거나 { text, sure, … }'),
);
export type Block = z.infer<typeof BLOCK>;

const OPTION = z
  .object({
    text: z.string().min(1),
    recommended: z.literal(true).optional(),
    basis: BASIS.optional().describe('추천이면 필수(checked나 unable: 짐작뿐이면 추천을 붙이지 않는다). 추천이 아니어도 단점을 보여 줄 근거가 중요하면 넣는다'),
    details: z.array(TEXT).optional().describe('글 한 줄이거나 문단과 같은 { text, sure, … }'),
  })
  .strict();

const JUDGMENT = z.strictObject({ text: z.string().min(1), sources: z.array(SOURCE).min(1).describe('비서가 본 자리: 번호 목록의 번호나 기억·대화 번호') }, shape('{ "text": "담당자 추천과 같음: …", "sources": [{ "seen": "t3" }] }'));

const QUESTION = z
  .object({
    label: z.string().regex(/^[A-Z]{1,2}$/).optional().describe('비우면 프로그램이 다음 알파벳부터 붙인다. 주면 다음 빈 알파벳이나 이 턴에 다시 묻는 열린 질문의 알파벳. 넘어온 질문(carried)은 상황판·남은 질문 안내의 알파벳'),
    short: z.string().min(1).max(20).describe('뜻 이름(15자 안): "알림 시각". 남은 질문 단계에 쓰인다'),
    carried: z.object({ old: z.string().min(1), log: z.number().int() }).strict().optional().describe('새 세션에서 다시 묻는 질문: 옛 알파벳과 처음 물은 대화 번호'),
    background: TEXT.optional().describe('carried면 필수: 앞 대화를 몰라도 읽히는 두세 줄 배경(문단과 같은 검사)'),
    text: z.string().min(1).describe('질문 글(물음표는 프로그램이 붙인다)'),
    origin: z.enum(['secretary', 'user', 'report']).describe('누가 낸 질문인지. report(보고에서 온 질문)면 judgment 필수'),
    judgment: JUDGMENT.optional().describe('origin=report면 필수: 담당자 추천과 같은지(다르면 왜), 비서가 무엇을 봤는지와 그 출처'),
    depends_on: z
      .strictObject(
        {
          label: z.string().regex(/^[A-Z]{1,2}$/).describe('기대는 질문의 알파벳(같은 답의 질문이나 열린 질문)'),
          option: z
            .union([z.number().int().min(1), z.array(z.number().int().min(1)).min(1)])
            .describe('그 질문의 선택지 번호(1부터) 하나나 여럿([1, 2]): 그 선택지(가운데 하나)일 때만 묻는다'),
        },
        shape('{ "label": "A", "option": 1 } 또는 { "label": "A", "option": [1, 2] }(A가 1(이나 2)일 때만 묻는 조건부 질문. 옛 글자 하나 모양은 받지 않는다: 조건 선택지 번호까지 적는다)'),
      )
      .optional()
      .describe('조건부 질문: 다른 질문이 그 선택지로 답해질 때만 묻는 질문(같은 답에서 함께 묻는다). 질문 줄 모양은 프로그램이 "B(A가 1일 때만). …?"·"B(A가 1이나 2일 때만). …?"로 정해 준다. 앞 질문이 다른 선택지로 답해지거나 답 없이 닫히면 프로그램이 이 질문을 닫는다'),
    after_section: z.number().int().min(1).optional().describe('몇 번째 섹션(1부터) 뒤에 둘지. 비우면 답 끝(다음 행동 위)'),
    options: z.array(OPTION).min(1).describe('1개 이상(승인을 받는 질문은 하나여도 된다). "기타 (직접 입력)"은 프로그램이 붙인다'),
  })
  .strict();
export type Question = z.infer<typeof QUESTION>;

/**
 * A question's condition (schema 9's depends_on), or undefined: a draft kept before has depends_on as a bare label, which
 * named no option (such a question was refused when it leaned on the same answer), so it is read as none.
 */
export const conditionOf = (q: { depends_on?: unknown }): Condition | undefined => {
  const d = q.depends_on as Partial<Condition> | string | undefined;
  if (!d || typeof d !== 'object' || typeof d.label !== 'string') return undefined;
  if (typeof d.option === 'number') return { label: d.label, option: d.option };
  // A list of one is the number itself, so the line and the kept shape read the same either way.
  const list = Array.isArray(d.option) ? [...new Set(d.option.filter((n): n is number => typeof n === 'number'))] : [];
  return list.length > 1 ? { label: d.label, option: list } : list.length === 1 ? { label: d.label, option: list[0] } : undefined;
};

const RELAY = z
  .object({
    from: z.enum(['subagent', 'run-job', 'work-session', 'peer']),
    name: z.string().min(1),
    work: z
      .number()
      .int()
      .optional()
      .describe('subagent·run-job·work-session이면 필수: 그 보고의 업무 번호(works id). 같은 호출의 memory에 그 업무의 task(보고 이력 event나 상태)를 넣는다. 완료는 이 relay와 함께일 때만 받는다'),
    report_path: z.string().optional().describe('work-session·run-job이면 필수: 보고서 경로'),
    checked: z
      .array(TEXT)
      .min(1)
      .describe('비서가 직접 열어 본 자리(1개 이상). 자리마다 { text, sure: "checked", sources }로. 출처가 보고·사용자 말·안내뿐이면 거절된다(보고가 가리키는 파일·커밋·기록을 연 번호를 단다)'),
    reported: z.array(z.string().min(1)).optional().describe('담당자 말: 보고만 근거인 사실(담당자가 돌린 테스트 결과처럼 비서가 다시 돌리지 않는 것). 답에는 "보고에 따르면 …"으로 쓴다'),
    unchecked: z
      .array(z.strictObject({ text: z.string().min(1), unable: UNABLE }, shape('{ "text": "…", "unable": { "what": { "file": "경로" }, "why": { "kind": "…", "detail": "…" } } }')))
      .optional()
      .describe('"확인 안 됨"으로 붙일 것: 못 본 자료와 못 연 이유와 함께(열 수 있는 자료면 거절된다)'),
    improvements: z.array(z.object({ text: z.string().min(1), question: z.string().min(1).describe('이 후보를 묻는 같은 답의 질문 알파벳') }).strict()).optional(),
    long_term: z.array(TEXT).optional(),
  })
  .strict();
export type Relay = z.infer<typeof RELAY>;

const DONE = z
  .object({
    kind: z.enum(['commit', 'push', 'test', 'calendar', 'file', 'delegated', 'other']),
    text: z.string().min(1),
    ref: z.string().optional().describe('commit이면 해시, calendar면 일정 id'),
  })
  .strict();
export type Done = z.infer<typeof DONE>;

const STEP = z.strictObject({
    text: z.string().min(1),
    wait: z
      .object({ work: z.number().int().describe('기다리는 업무의 works id(열린 업무). 장부에 없으면 create_work로 먼저 적는다') })
      .strict()
      .optional()
      .describe('뒤에서 도는 일(서브에이전트·run-job·업무 세션·백그라운드 명령)의 결과를 기다리는 단계. 단계 글은 프로그램이 "업무N(이름) 결과 기다리기 …"로 정한다'),
    work: z.number().int().optional().describe('이 단계가 이어 가는 업무의 works id(열린 업무). kind가 continue면 필수'),
    eta: z.string().optional().describe('"15분", 모르면 범위'),
    kind: z
      .enum(['new_session', 'continue'])
      .optional()
      .describe('new_session 비서 MCP 코드가 바뀌어 새 비서 세션을 열어야 할 때 · continue 사용자의 답·행동 뒤 비서가 다음 턴에 이어서 할 업무(work 필수)'),
  }, shape('{ "text": "…" } · { "text": "…", "wait": { "work": 1234 }, "eta": "15분" } · { "text": "…", "kind": "continue", "work": 1234 }'));
export type Step = z.infer<typeof STEP>;

/**
 * Why the user's words this turn left no memory (the memory consolidation's four, and nothing to keep): user_words only.
 * A user-answer item of handled takes the four alone (ANSWER_REASON_KINDS): its reason goes to the missed-decision
 * check's table, which has no "nothing to keep" (checks.ts refuses it there too).
 */
export const NOT_SAVED_KINDS = ['question_back', 'one_off', 'already_saved', 'changed_later', 'nothing_to_keep'] as const;

/** A memory saved this turn: its number, or the key of the memory action that saved it. */
const SAVED = z.array(z.union([z.number().int(), z.string().min(1)]));

/** The memory actions' key: a name within the turn (a call made again with the same key is the same action). */
const KEY = z.string().min(1).max(40).describe('이 턴 안의 이름(다시 부를 때 같은 key면 같은 처리: 같은 내용은 건너뛰고, 바뀐 내용은 고쳐 쓰고, 빠진 key는 무른다)');

const MEMORY_ACTION = z.union(
  [
    z.strictObject({ key: KEY, remember: z.strictObject(REMEMBER_SHAPE).describe('remember 도구와 같은 입력. 사용자 답 항목에서 온 결정은 quote를 비우면 프로그램이 그 항목의 사용자 말 줄로 채운다') }),
    z.strictObject({ key: KEY, forget: z.strictObject({ id: z.number().int(), reason: z.string().min(1).describe('무효 처리 이유'), close_as: z.enum(CLOSE_KINDS).optional().describe('할 일을 닫을 때 갈래: done · dropped · merged · wrong') }) }),
    z.strictObject({ key: KEY, agenda: z.strictObject({ id: z.number().int().describe('업무 번호(works id)'), on: z.boolean().describe('true 올림 · false 내림') }).describe(`주요 현안 표시를 바꾼다(update_work의 main_agenda와 같다). ${MAIN_AGENDA_RULE}`) }),
    z.strictObject({ key: KEY, mistake: z.strictObject(RECORD_MISTAKE_SHAPE).describe('record_mistake 도구와 같은 입력') }),
    z.strictObject({ key: KEY, todo_review: z.strictObject({ id: z.number().int(), review: z.string().min(1).describe('다시 볼 날 YYYY-MM-DD(오늘 뒤)') }) }),
    z.strictObject({ key: KEY, todo_unmark: z.strictObject({ id: z.number().int() }).describe('할 일의 끝난 듯·조건 채워진 듯 표시를 되돌림(waiting으로)') }),
    z.strictObject({ key: KEY, notice_ack: z.strictObject({ id: z.number().int() }).describe('비서 알림을 사용자가 확인함으로 닫음') }),
    z.strictObject({ key: KEY, task: z.strictObject(UPDATE_WORK_SHAPE).describe('update_work 도구와 같은 입력(상태·이력 event·상위 업무 확인을 한 번에). 맡긴 업무(서브에이전트·run-job·업무 세션·외부 프로그램)의 완료는 같은 work의 relay와 함께일 때만 받는다') }),
  ],
  shape('{ "key": "k1", "remember": { "kind": "decision", "content": "…", "tags": ["…"] } } · { "key": "k2", "forget": { "id": 1234, "reason": "…", "close_as": "done" } } · { "key": "k3", "task": { "id": 1234, "status": "완료", "evidence": "…" } } · { "key": "k4", "todo_review": { "id": 1234, "review": "2026-12-01" } } · notice_ack · todo_unmark · mistake · agenda'),
);
export type MemoryActionInput = z.infer<typeof MEMORY_ACTION>;

const USER_WORDS = z.strictObject({
    saved: SAVED.optional().describe('이 턴에 저장한 기억 번호나 memory 처리의 key(프로그램이 살아 있는지, 이 턴에 저장됐는지 본다)'),
    not_saved: z
      .object({
        kind: z.enum(NOT_SAVED_KINDS).describe('question_back 되물음 · one_off 한 번뿐인 승인·진행 · already_saved 이미 기억에 있음 · changed_later 뒤에 바뀜 · nothing_to_keep 기억할 결정·사실·선호·할 일·사람이 없음(질문, 확인 요청 등)'),
        why: z.string().min(1),
        memory_id: z.number().int().optional().describe('already_saved·changed_later면 필수: 그 살아 있는 기억 번호'),
      })
      .strict()
      .optional()
      .describe('저장하지 않은 말이 있으면'),
    calendar: z
      .union([z.object({ event_id: z.string().min(1) }).strict(), z.object({ not_event: z.string().min(1).describe('일정이 아닌 까닭') }).strict()], shape('{ "event_id": "…" } 또는 { "not_event": "까닭" }'))
      .optional()
      .describe('사용자 말에 날짜 표현이 있으면 필수: 넣은 Google Calendar 일정 id, 아니면 일정이 아닌 까닭'),
  }, shape('{ "saved": [1234] } 또는 { "not_saved": { "kind": "nothing_to_keep", "why": "…" } }(날짜 표현이 있으면 "calendar"도)'));
export type UserWords = z.infer<typeof USER_WORDS>;

const HANDLED = z.strictObject(
  {
    item: z.number().int().min(1).describe('턴 안내 "처리할 것"의 번호'),
    do: z
      .enum(HANDLED_DOS)
      .optional()
      .describe('사용자 답이 아닌 항목: 목록이 그 항목에 적은 것 가운데 하나(correct 바로잡음 · dismiss 맞음 · close 닫음 · review 다시 볼 날 · unmark 표시 되돌림 · later 나중 · keep 그대로 · told 알림 · ask 질문 · ack 닫음 · relaunch 모니터링 다시 · finish 마무리 · shown 보여 줌 · update 업무 고침)'),
    why: z.string().min(1).optional().describe('dismiss·later·keep이면 필수: 한 줄 까닭'),
    saved: SAVED.optional().describe('사용자 답 항목: 이 턴에 저장한 기억 번호나 memory 처리의 key'),
    key: z.string().min(1).optional().describe('이 항목을 memory 처리로 했으면 그 key(close는 forget이나 supersedes, review는 todo_review, unmark는 todo_unmark, ack는 notice_ack, finish·update는 task)'),
    not_saved: z
      .strictObject({
        kind: z.enum(ANSWER_REASON_KINDS).describe('사용자 답 항목은 question_back 되물음 · one_off 한 번뿐인 승인·진행 · already_saved 이미 기억에 있음 · changed_later 뒤에 바뀜 가운데 하나'),
        why: z.string().min(1),
        memory_id: z.number().int().optional().describe('already_saved·changed_later면 필수: 그 살아 있는 기억 번호'),
      })
      .optional()
      .describe('사용자 답 항목을 기억하지 않을 때'),
  },
  shape('{ "item": 1, "do": "close", "key": "k2" } · { "item": 2, "do": "later", "why": "…" } · { "item": 3, "saved": ["k1"] } · { "item": 4, "not_saved": { "kind": "one_off", "why": "…" } }'),
);
export type Handled = z.infer<typeof HANDLED>;

/**
 * What the secretary does with a question still open from an earlier answer (the user's call 2026-12-01: every turn, each
 * open question judged, a missing one refused): keep it waiting, close it, or defer it (closed now, asked again once its
 * condition is met: the program saves a to-do of the secretary's for it, compose.ts deferActions).
 */
export const OPEN_QUESTION_DOS = ['keep', 'close', 'defer'] as const;
export type OpenQuestionDo = (typeof OPEN_QUESTION_DOS)[number];

const OPEN_QUESTION = z.strictObject(
  {
    label: z.string().regex(/^[A-Z]{1,2}$/).describe('열린 질문의 알파벳'),
    do: z.enum(OPEN_QUESTION_DOS).describe('keep 아직 답을 기다림 · close 필요 없어짐·말로 답을 받음(닫음) · defer 지금 일과 이어지지 않아 나중에 다시 물음(닫고 비서 할 일로 남김)'),
    why: z.string().min(1).describe('한 줄 까닭(keep이면 왜 아직 필요한지)'),
    condition: z.string().min(1).optional().describe('defer면 필수: 다시 물을 조건 글(할 일의 condition text가 된다)'),
    tags: z.array(z.string().min(1)).max(3).optional().describe('defer일 때 그 할 일의 태그(주제 1개 + 세부). 비우면 "보류 질문"'),
  },
  shape('{ "label": "B", "do": "keep", "why": "답을 기다림" } · { "label": "C", "do": "close", "why": "말로 답을 받음" } · { "label": "D", "do": "defer", "why": "지금 일과 안 이어짐", "condition": "알림 작업을 다시 시작할 때" }'),
);
export type OpenQuestionJudgment = z.infer<typeof OPEN_QUESTION>;

const VERDICT = z.strictObject({ ok: z.boolean(), why: z.string().min(1).describe('한 줄 이유') }, shape('{ "ok": true, "why": "한 줄 이유" }'));

/** What the program cannot see, judged by the secretary (checks.ts says which a turn needs and where a false one goes back). */
export const REVIEW_ITEMS = {
  answers_question: '결론 한 줄이 이번 턴을 시작한 말(사용자 질문·받은 보고)에 바로 답하는가',
  report_cross_checked: '전하는 보고의 주장(숫자·사실·됐다는 말)을 보고 밖의 자료(파일·설정·기록)로도 봤는가',
  already_decided: '묻는 것이 이미 정해졌거나 기억·상황판에 답이 있지 않은지 찾아봤는가',
} as const;
export type ReviewItem = keyof typeof REVIEW_ITEMS;

const REVIEW = z
  .object({
    answers_question: VERDICT.optional().describe(REVIEW_ITEMS.answers_question + '(늘 필수)'),
    report_cross_checked: VERDICT.optional().describe(REVIEW_ITEMS.report_cross_checked + '(보고를 받았거나 relay가 있으면 필수)'),
    already_decided: VERDICT.optional().describe(REVIEW_ITEMS.already_decided + '(questions가 있으면 필수)'),
  })
  .strict();

/** "s1.2" a section's block (a list's: every item of it with sure), "s1.2.3" a list's item, "r1.c2" / "r1.p2" / "r1.u2" a relay's checked / reported / unchecked item, "d1" a done item (all from 1). */
export const SUPPORT_REF = /^(?:s(\d+)\.(\d+)(?:\.(\d+))?|r(\d+)\.([cpu])(\d+)|d(\d+))$/;

/** The tool's input as the MCP server takes it (a raw shape: mcp/compose-tools.ts). */
export const COMPOSE_SHAPE = {
  turn: z.string().optional().describe('<secretary-turn id="…">의 id(이번 턴 것). 훅이 없는 CLI에서만 비운다'),
  conclusion: z.string().min(1).describe('결론 한 줄(줄바꿈 없이). 이 줄만 읽어도 알 수 있게. 굵게는 프로그램이 씌운다'),
  support: z
    .array(z.string().regex(SUPPORT_REF, '바른 모양: "s1.2"(섹션 1의 2번째 블록, 목록이면 sure를 단 항목 전체) · "s1.2.3"(그 목록의 3번째 항목) · "r1.c2"(relay 1의 checked 2) · "r1.p2"(reported) · "r1.u2"(unchecked) · "d1"(done 1)'))
    .optional()
    .describe('결론이 기대는 항목의 번호: "s1.2"(섹션 1의 2번째 블록, 목록이면 sure를 단 항목 전체) · "s1.2.3"(그 목록의 3번째 항목) · "r1.c2"(relay 1의 checked 2) · "r1.p2"·"r1.u2" · "d1"(done 1). 가리킬 항목(sure를 단 문단·relay·done)이 없는 답(질문만 하는 답 등)만 비운다'),
  continuing: TEXT.optional().describe('새 세션·/clear·압축 뒤 첫 답: 읽은 상황 한 줄("> 이어서:" 표시 없이 내용만, 문단과 같은 검사)'),
  corrections: z.array(z.object({ label: z.string().min(1), text: z.string().min(1) }).strict()).optional().describe('지난 답변 검사에서 걸린 것을 바로잡을 때: 분류와 무엇이 틀렸고 바른 것이 무엇인지'),
  sections: z.array(z.strictObject({ title: z.string().optional(), blocks: z.array(BLOCK).min(1) }, shape('{ "title": "…", "blocks": [{ "p": "…" }] }'))).optional(),
  questions: z.array(QUESTION).optional(),
  relay: z.array(RELAY).optional().describe('서브에이전트·run-job·업무 세션·다른 세션의 보고를 전할 때(보고를 받은 턴이면 필수)'),
  done: z.array(DONE).optional().describe('이번 턴에 다른 도구로 한 일(커밋·push·테스트는 이 턴 도구 출력에 있어야 한다)'),
  paths: z.array(z.object({ name: z.string().min(1), path: z.string().min(1).describe('이 PC 경로 하나. 다른 PC 경로·폰 링크는 프로그램이 정해 돌려준다') }).strict()).optional(),
  open_questions: z
    .array(OPEN_QUESTION)
    .optional()
    .describe('턴 안내 "열린 질문" 목록이 있으면 필수: 이 답에서 같은 알파벳으로 다시 묻지 않는 열린 질문마다 keep(남김)·close(닫음)·defer(보류: condition 필수, 프로그램이 닫고 다시 물을 조건을 붙인 비서 할 일로 남긴다). keep한 것만 남은 질문 단계에 오른다(닫거나 보류한 질문에 기댄 조건부 질문은 keep이어도 프로그램이 함께 닫는다)'),
  next: z
    .union([z.literal('none'), z.object({ steps: z.array(STEP).min(1) }).strict()], shape('"none" 또는 { "steps": [{ "text": "…" }] }'))
    .describe('사용자가 지금 할 일. 없으면 "none". "남은 질문에 답해 주세요" 단계는 넣지 않는다(프로그램이 정해 돌려준다)'),
  user_words: USER_WORDS.optional().describe('이번 턴에 사용자 말이 있으면 필수(사용자 답 항목이 있는 턴은 그 항목의 handled로 갈음): 기억 처리(saved 또는 not_saved)와, 날짜 표현이 있으면 calendar'),
  memory: z
    .array(MEMORY_ACTION)
    .optional()
    .describe('이 턴의 기억 처리: 부를 때 바로 실행한다(remember·forget·agenda·mistake·todo_review·todo_unmark·notice_ack·task, 입력은 그 도구와 같다). 처리마다 key를 붙인다. 하나가 실패하면 그것만 거절되고 나머지는 실행된다. 다시 부를 때 같은 key·같은 내용은 건너뛰고, 바뀐 내용은 그 key가 한 것만 고쳐 쓰고, 빠진 key는 무른다. 캘린더는 따로 부르고 done·user_words.calendar로 적는다'),
  handled: z.array(HANDLED).optional().describe('턴 안내에 "처리할 것" 목록이 있으면 필수: 번호마다 한 줄(프로그램이 이 턴 도구 기록·DB와 대조한다)'),
  review: REVIEW.optional().describe('프로그램이 볼 수 없는 것의 재검토: 항목마다 참/거짓과 한 줄 이유'),
};

const INPUT = z.object(COMPOSE_SHAPE).strict();
export type ComposeInput = z.infer<typeof INPUT>;
export const parseComposeInput = (v: unknown) => INPUT.safeParse(settledAsClose(v));

/**
 * The old `settled` field (closed questions, before open_questions): no field of the schema any more, so the tool's shape
 * no longer carries it, but an answer written before (a file kept, a habit) is not refused for it: each label it names
 * and open_questions does not judge is read as a close there, with its why (the checks then hold it as any close).
 */
function settledAsClose(v: unknown): unknown {
  if (!v || typeof v !== 'object' || Array.isArray(v) || !('settled' in v)) return v;
  const { settled, ...rest } = v as Record<string, unknown>;
  const judged: unknown[] = Array.isArray(rest.open_questions) ? rest.open_questions : [];
  const labelOf = (x: unknown) => String((x as { label?: unknown } | null)?.label ?? '').trim().toUpperCase();
  const have = new Set(judged.map(labelOf));
  const close = (Array.isArray(settled) ? settled : [])
    .filter((x) => labelOf(x) && !have.has(labelOf(x)))
    .map((x) => {
      const why = (x as { why?: unknown }).why;
      return { label: labelOf(x), do: 'close', why: typeof why === 'string' && why.trim() ? why : '옛 settled 칸으로 닫음' };
    });
  return close.length ? { ...rest, open_questions: [...judged, ...close] } : rest;
}

/**
 * A section's place, numbered from 1 as support names it: "s1.2" its block, "s1.2.3" a list's item (the refusals, the
 * source quotes and the shape errors name a section's place so too: the user's call 2026-12-04, one way of counting).
 */
export const blockRef = (si: number, bi: number, item?: number): string => `s${si + 1}.${bi + 1}${item === undefined ? '' : `.${item + 1}`}`;

/**
 * A field path inside sections as blockRef names it, the rest in words ("s1.2 표 1행 2칸", "s1.2.3 아래 1", "s1 title");
 * undefined for a path outside sections (it keeps its field path).
 */
export function sectionPlace(p: ReadonlyArray<PropertyKey>): string | undefined {
  if (p[0] !== 'sections' || typeof p[1] !== 'number') return undefined;
  const si = p[1];
  if (p[2] !== 'blocks' || typeof p[3] !== 'number') return [`s${si + 1}`, ...p.slice(2).map(String)].join(' ');
  const bi = p[3];
  const rest = p.slice(4);
  const n = (k: PropertyKey) => (typeof k === 'number' ? k + 1 : String(k));
  const tail = (from: number) => (rest.length > from ? ` ${rest.slice(from).map(String).join('.')}` : '');
  if (rest[0] === 'list' && typeof rest[1] === 'number') return `${blockRef(si, bi, rest[1])}${tail(2)}`;
  if (rest[0] === 'sub' && typeof rest[1] === 'number' && typeof rest[2] === 'number') return `${blockRef(si, bi, rest[1])} 아래 ${rest[2] + 1}${tail(3)}`;
  if (rest[0] === 'table' && rest[1] === 'rows' && typeof rest[2] === 'number' && typeof rest[3] === 'number') return `${blockRef(si, bi)} 표 ${rest[2] + 1}행 ${rest[3] + 1}칸${tail(4)}`;
  if (rest[0] === 'compare' && rest[1] === 'rows' && typeof rest[2] === 'number' && rest[3] === 'values' && typeof rest[4] === 'number') return `${blockRef(si, bi)} 비교 ${rest[2] + 1}행 ${rest[4] + 1}칸${tail(5)}`;
  return `${blockRef(si, bi)}${rest.length ? ` ${rest.map(n).join('.')}` : ''}`;
}
