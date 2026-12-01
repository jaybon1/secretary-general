/**
 * What remember takes and checks (feature memory-core), apart from the MCP tool, so the answer tool's memory actions
 * (answer-compose/memory-actions.ts: the turn's memory work done in the same call, the user's call 2026-11-29) run the same
 * checks as the remember tool: a to-do's owner, due date, condition and review date, how a closed to-do ended, a decision's
 * quote and origin, the meaning-search duplicate check and another topic's old decisions. The tool (mcp/memory-tools.ts)
 * adds what only it does: the consolidation's own server taking topic summaries only, and the summary checks.
 */
import { z } from 'zod';
import {
  ACTION_COND_KINDS,
  ACTION_OWNERS,
  CLOSE_KINDS,
  guessOrigin,
  isClosed,
  MEMORY_KINDS,
  MEMORY_ORIGINS,
  REVIEW_DAYS,
  reviewTarget,
  checkCondition,
  normalizeDue,
  normalizeReview,
  type ActionCondition,
  type ActionOwner,
  type CloseKind,
  type MemoryKind,
  type MemoryOrigin,
  type NewMemory,
  type Store,
} from '../store/store.ts';
import { formatLocal } from '../core/kst-time.ts';
import { CLI } from '../core/names.ts';
import { openQuestionKeys, resolveQuestionCondition } from '../store/open-questions.ts';
import { missLogFile, SEARCH_TIMEOUT_MS, semanticClient, START_WAIT_MS, type SemanticSearch } from '../semantic-search/client.ts';
import { crossTopicMessage, CrossTopicSeen, duplicateMessage, rememberChecked } from './duplicate-check.ts';
import { findQuote, QUOTE_DESCRIBE, QUOTE_MISSING, quoteFormProblem, saveQuote } from './source-quote.ts';
import { NOT_LABELS, taskNumbers } from './todo-cells.ts';
import type { ConsolidateTally } from './consolidate-tally.ts';

/**
 * An action memory's own values (store/memory-actions.ts) as remember and propose_memory take them: who is to do it,
 * when, and after what. The to-do summary reads them (todo-summary/); an action without an owner is not in it.
 */
export const ACTION_FIELDS = {
  owner: z.enum(ACTION_OWNERS).optional().describe('kind=action일 때 꼭 넣는다: 누가 할 일인지. user 사용자 · secretary 비서'),
  due: z.string().optional().describe('kind=action: 기한. YYYY-MM-DD, 시각까지면 YYYY-MM-DDTHH:MM+09:00. 없으면 비운다'),
  condition: z
    .object({ kind: z.enum(ACTION_COND_KINDS), value: z.string().min(1) })
    .optional()
    .describe(
      'kind=action: 무엇이 된 뒤에 할 일인지. date(그 날짜가 됨, value YYYY-MM-DD) · task_done(업무가 완료·취소됨, value 업무 번호(works id)) · commit_in_main(커밋이 main에 들어감, value 커밋 해시) · question_answered(질문에 답을 받음, value 질문 알파벳이나 물은 대화 번호) · text(프로그램이 확인 못 하는 조건, value 그 조건 글). 없으면 비운다',
    ),
};

/** The review date remember takes (the secretary sets it per to-do; the consolidation leaves it to the default). */
export const REVIEW_FIELD = {
  review: z
    .string()
    .optional()
    .describe(
      `kind=action, owner=secretary이고 due가 없으며 condition이 text이거나 없을 때: 그 할 일을 다시 볼 날(YYYY-MM-DD, 내일 이후). 그 일이 언제쯤 채워지거나 쓸모없어질지 보고 건마다 정한다. 비우면 프로그램이 만든 날부터 ${REVIEW_DAYS}일 뒤로 붙인다. 그날 되면 점검 알림이 온다`,
    ),
};

/** How a closed to-do ended (forget's and remember's supersedes): kept so the ways to-dos end can be counted. */
export const CLOSE_FIELD = {
  close_as: z.enum(CLOSE_KINDS).optional().describe('할 일(action) 기억을 닫을 때 꼭 넣는다: done 완료 · dropped 중단(안 하기로 함) · merged 다른 기억에 합침 · wrong 잘못 넣음. 할 일이 아닌 기억에는 쓰이지 않는다'),
};

/** The line a close of to-dos without close_as adds to the answer, '' when every to-do closed had one (or none was a to-do). */
export function closeKindMissing(store: Store, ids: number[], given: CloseKind | undefined): string {
  if (given) return '';
  const actions = ids.filter((id) => store.getMemory(id)?.kind === 'action');
  if (!actions.length) return '';
  return ` · 닫은 할 일 ${actions.map((i) => `#${i}`).join(' ')}의 갈래가 빠짐: \`node src/cli.ts ${CLI.actionSet} <번호> --closed-as done|dropped|merged|wrong\`으로 남긴다(다음부터는 close_as에 넣는다)`;
}

/** A review date the secretary gives: a real date after today (today or earlier would bring the check back at once). */
export function reviewProblem(review: string | undefined, today: string): string {
  if (review === undefined) return '';
  try {
    if (normalizeReview(review) <= today) return `다시 볼 날(review)은 오늘(${today}) 뒤의 날로 준다: ${review}`;
  } catch (err) {
    return (err as Error).message;
  }
  return '';
}

/** The values checked for an action: an owner is needed; a due date or condition in the wrong form is said. */
export function actionValues(v: { owner?: ActionOwner; due?: string; condition?: ActionCondition }): { owner: ActionOwner; due: string | null; condition: ActionCondition | null } | { error: string } {
  if (!v.owner) return { error: 'kind=action(할 일)에는 owner(user 사용자 · secretary 비서)를 넣는다. 할 일 요약이 주인으로 사용자 할 일을 고른다.' };
  try {
    return { owner: v.owner, due: v.due ? normalizeDue(v.due) : null, condition: v.condition ? checkCondition(v.condition) : null };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

/**
 * Why a to-do's condition needs asking before it is saved (the user's call, 2026-11-27), '' when it is fine:
 * - its text names an open question by its label or a work still going ("업무 N") and no condition was given: the
 *   consolidation's to-do cells and the to-do summary read the condition, not the text, so the to-do would stay open;
 * - a "question answered" condition by a label the open-question list does not know: the label alone is kept as it is,
 *   and in a later session the same letter is another question. The row that asked it ("<row>" or "<row>:<label>") is taken.
 */
export function actionConditionProblem(store: Store, content: string, condition: { kind: string; value: string } | null): string {
  if (!condition) {
    const keys = openQuestionKeys(store);
    const labels = keys ? [...new Set([...content.matchAll(/(?<![A-Za-z0-9])([A-Z]{1,2})(?![A-Za-z0-9])/gu)].map((m) => m[1]))].filter((l) => !NOT_LABELS.has(l) && keys.labels.has(l)) : [];
    const tasks = taskNumbers(content).filter((n) => { const w = store.getWork(n); return !!w && !isClosed(w.status); });
    if (!labels.length && !tasks.length) return '';
    const what = [labels.length ? `남은 질문 ${labels.join('·')}` : '', tasks.length ? `진행 중인 업무 ${tasks.join('·')}` : ''].filter(Boolean).join(', ');
    return `할 일 글에 ${what}이(가) 있는데 condition이 비어 있어 저장하지 않았다. 그 할 일이 기다리는 것을 condition에 넣어 다시 부른다: 질문 답이면 {kind: question_answered, value: 질문 알파벳}(그 질문을 물은 대화 번호로 바뀌어 저장된다), 업무 끝이면 {kind: task_done, value: 업무 번호}. 기다리는 것이 아니면(그 질문·업무를 이름으로만 든 것) 프로그램이 확인 못 하는 조건을 {kind: text, value: 그 조건 글}로 넣는다.`;
  }
  if (condition.kind !== 'question_answered') return '';
  const row = /^(\d+)(?::[A-Z]{1,2})?$/i.exec(condition.value.trim());
  if (row) {
    const asked = store.logAround(Number(row[1]), 0, 0).find((r) => r.id === Number(row[1]));
    return asked ? '' : `condition의 대화 #${row[1]}이 없어 저장하지 않았다. 그 질문을 물은 비서 답의 대화 번호를 넣는다.`;
  }
  if (resolveQuestionCondition(store, condition).value !== condition.value) return '';
  return `질문 알파벳 ${condition.value}을(를) 남은 질문 목록(지금 열린 것과 최근 닫힌 것)에서 찾지 못해 저장하지 않았다. 알파벳은 세션마다 다시 붙어 글자만 두면 다른 질문을 가리킬 수 있다. 그 질문을 물은 비서 답의 대화 번호를 search_log로 찾아 value에 "<대화 번호>"(그 답의 질문 모두) 또는 "<대화 번호>:<알파벳>"으로 넣어 다시 부른다.`;
}


/** remember's input as the MCP tool takes it (a raw shape: the answer tool's memory action takes the same). */
export const REMEMBER_SHAPE = {
  kind: z.enum(MEMORY_KINDS).describe('fact 사실 · preference 선호 · decision 결정 · event 일어난 일 · action 할 일(약속·해야 할 일) · person 인물 · note 기타 · summary 주제 요약(/consolidate 전용)'),
  content: z.string().min(1).describe('기억할 내용 (한두 문장)'),
  importance: z.number().int().min(1).max(5).optional().describe('1 사소함 ~ 5 매우 중요 (기본 3)'),
  tags: z.array(z.string()).optional().describe('검색용 키워드: 주제 1개(프로젝트명, 사람 이름 등) + 세부 1~2개. 넓은 단어는 피하고, 태그는 이 칸에만 넣는다'),
  supersedes: z.array(z.number().int()).optional().describe('이 기억으로 대체되는 옛 기억 id 목록'),
  valid_from: z.string().optional().describe('사실이 유효해진 시점. 한국시간이면 오프셋 포함 (예: 2026-10-16T20:05+09:00). 기본: 지금'),
  source_log_id: z.number().int().optional().describe('근거가 된 대화 로그 id (/consolidate에서 넣는다). 대화 중 저장은 비워 두면 그 턴에 자동 연결된다'),
  allow_similar: z.boolean().optional().describe('최근 기억과 뜻이 비슷해 저장이 멈춘 뒤 정말 다른 사실일 때만 true로 다시 저장한다'),
  quote: z.string().optional().describe(QUOTE_DESCRIBE),
  origin: z.enum(MEMORY_ORIGINS).optional().describe('누가 정했나: user_said 사용자가 말함 · user_chose 사용자가 고름 · assistant_proposed 비서가 권함 · assistant_did 비서가 스스로 함. 비우면 종류·글로 짐작한다(decision은 사용자 쪽)'),
  ...ACTION_FIELDS,
  work_id: z.number().int().optional().describe('kind=action: 이 할 일이 딸린 업무 번호(works id). 업무의 한 부분이면 넣는다. 그 업무가 끝나기를 기다리는 것은 condition task_done이다'),
  ...REVIEW_FIELD,
  ...CLOSE_FIELD,
};

export interface RememberArgs {
  kind: MemoryKind;
  content: string;
  importance?: number;
  tags?: string[];
  supersedes?: number[];
  valid_from?: string;
  source_log_id?: number;
  allow_similar?: boolean;
  quote?: string;
  origin?: MemoryOrigin;
  owner?: ActionOwner;
  due?: string;
  condition?: ActionCondition;
  review?: string;
  work_id?: number;
  close_as?: CloseKind;
}

export interface RememberOptions {
  /** The consolidation's own server: a to-do's condition is not asked about, another topic's old decisions are not shown. */
  staff?: boolean;
  /** The texts another topic's old memories were already shown for (one stop per text). */
  crossSeen?: CrossTopicSeen;
  tally?: (part: Partial<ConsolidateTally>) => void;
  /** The duplicate check's search: left out, the semantic-search client waiting as the tool does; null, no check. */
  search?: SemanticSearch | null;
}

type ActionValues = { owner: ActionOwner; due: string | null; condition: ActionCondition | null };

/** The checks a memory passes before it is saved, with the values they leave: remember's, and the answer tool's rewrite of one. */
export function rememberProblem(store: Store, a: RememberArgs, opts: Pick<RememberOptions, 'staff'> = {}): { error: string } | { action: ActionValues | null; found: { logId: number; line: number } | null | 'pending' } {
  // An action carries who is to do it, and when or after what (store/memory-actions.ts): the to-do summary reads them.
  const action = a.kind === 'action' ? actionValues({ owner: a.owner, due: a.due, condition: a.condition }) : null;
  if (action && 'error' in action) return { error: action.error };
  if (a.kind !== 'action' && (a.owner || a.due || a.condition || a.review || a.work_id !== undefined)) return { error: 'owner·due·condition·review·work_id는 kind=action(할 일)에만 넣는다.' };
  if (a.work_id !== undefined && !store.getWork(a.work_id)) return { error: `work_id의 업무 #${a.work_id}이 없다. list_works로 번호를 확인한다.` };
  // A to-do names a question or work but waits on nothing the program can check, or waits on a label it cannot place.
  if (action && !opts.staff) {
    const problem = actionConditionProblem(store, a.content, action.condition);
    if (problem) return { error: problem };
  }
  // The review date only for a to-do nothing else brings back (store/memory-actions.ts reviewTarget), after today.
  if (action && a.review !== undefined) {
    const problem = reviewProblem(a.review, formatLocal(Date.now(), true));
    if (problem) return { error: problem };
    if (!reviewTarget({ owner: action.owner, due_at: action.due, cond_kind: action.condition?.kind ?? null })) {
      return { error: 'review(다시 볼 날)는 owner=secretary, due 없음, condition이 text이거나 없는 할 일에만 넣는다(나머지는 기한·조건이 알림을 띄운다).' };
    }
  }
  // A decision carries the user's own words (memory/source-quote.ts). With its row given they are looked up now and
  // refused when missing; saved during a chat, the Stop hook checks them once the turn is logged and linked.
  let found: { logId: number; line: number } | null | 'pending' = 'pending';
  if (a.kind === 'decision') {
    const problem = quoteFormProblem(a.quote);
    if (problem) return { error: problem };
    if (a.source_log_id !== undefined) {
      found = findQuote(store, a.source_log_id, a.quote!);
      if (!found) return { error: QUOTE_MISSING(a.quote!, `대화 #${a.source_log_id}와 그 앞`) };
    }
  }
  if (a.kind === 'decision' && (a.origin === 'assistant_proposed' || a.origin === 'assistant_did')) return { error: '비서가 권하거나 스스로 한 것은 decision이 아니라 note로 적는다("비서가 ~를 권함").' };
  return { action, found };
}

/** What remember writes for these arguments (the memories table's input). */
export const rememberInput = (a: RememberArgs): NewMemory => ({
  kind: a.kind,
  content: a.content,
  importance: a.importance,
  tags: a.tags,
  supersedes: a.supersedes,
  validFrom: a.valid_from,
  sourceLogId: a.source_log_id,
  origin: a.kind === 'summary' ? null : (a.origin ?? guessOrigin(a.kind, a.content, a.quote)),
  ...(a.close_as ? { closeAs: { kind: a.close_as, by: 'secretary' } } : {}),
});

/** A to-do's values written for a saved memory (a question's label kept as the row that asked it: labels are given again in a new session). */
export function writeActionValues(store: Store, id: number, action: ActionValues, a: Pick<RememberArgs, 'review' | 'source_log_id' | 'work_id'>): ReturnType<Store['setAction']> {
  return store.setAction(id, { ...action, review: a.review, ...(a.work_id !== undefined ? { workId: a.work_id } : {}), condition: action.condition && resolveQuestionCondition(store, action.condition), by: 'secretary', logId: a.source_log_id ?? null });
}

/**
 * remember past the checks: the duplicate check, the save, the quote and the to-do values. A refusal comes back as text
 * (the tool's own words); a save as its id, what it replaced and the notes the tool adds to its answer.
 */
export async function rememberCall(store: Store, a: RememberArgs, opts: RememberOptions = {}): Promise<{ ok: false; text: string } | { ok: true; id: number; superseded: number[]; tail: string }> {
  const checked = rememberProblem(store, a, opts);
  if ('error' in checked) return { ok: false, text: checked.error };
  const { action, found } = checked;
  // Summaries replace the topic's old summary and are left out of the check; allow_similar skips it.
  const check = a.kind !== 'summary' && !a.allow_similar;
  let missed = '';
  const search = !check ? null : opts.search !== undefined ? opts.search : semanticClient(SEARCH_TIMEOUT_MS, 'remember 중복 확인', (why) => (missed = why), { waitMs: START_WAIT_MS });
  // The secretary's own saves also see, once per text, another topic's old decisions this may change (memory/duplicate-check.ts crossTopicOld).
  const res = await rememberChecked(store, search, rememberInput(a), opts.staff ? undefined : opts.crossSeen);
  if ('similar' in res) return { ok: false, text: duplicateMessage(res.similar, (iso) => formatLocal(iso, true)) };
  if ('crossTopic' in res) return { ok: false, text: crossTopicMessage(res.crossTopic, (iso) => formatLocal(iso, true)) };
  const r = res.saved;
  opts.tally?.({ [a.kind === 'summary' ? 'summaries' : 'memories']: [r.id], superseded: r.superseded });
  if (a.kind === 'decision') saveQuote(store, r.id, a.quote!, found);
  const set = action ? writeActionValues(store, r.id, action, a) : null;
  const note = res.skipped ? ` (의미 검색 서버가 응답하지 않아 중복 확인은 못 함: ${missed || '이유 모름'}, 기록 ${missLogFile()})` : '';
  // A review date the program gave (none was passed) is said, so the secretary sees it and can set one that fits.
  const reviewNote = set?.review_at && a.review === undefined ? ` · 다시 볼 날 ${set.review_at}(프로그램이 붙인 ${REVIEW_DAYS}일 뒤, 바꾸려면 action-set --review)` : '';
  return { ok: true, id: r.id, superseded: r.superseded, tail: `${reviewNote}${closeKindMissing(store, r.superseded, a.close_as)}${note}` };
}

const crossSeenByStore = new WeakMap<Store, CrossTopicSeen>();
/** One server's record of the texts another topic's old memories were shown for: the remember tool and the answer tool's memory actions share it. */
export function crossSeenFor(store: Store): CrossTopicSeen {
  let seen = crossSeenByStore.get(store);
  if (!seen) crossSeenByStore.set(store, (seen = new CrossTopicSeen()));
  return seen;
}
