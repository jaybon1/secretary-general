/**
 * 비서 MCP 서버의 기억 도구: 기억 저장·검색·무효 처리·목록·주제, 핵심 프로필(registerMemoryTools)과
 * 대화 기록 검색·기억 정리용 대화 읽기(registerLogTools). 도구 이름·설명·입력 형식이 MCP로 그대로 나간다.
 */
import { z } from 'zod';
import { BUDGET } from '../core/config.ts';
import { clip, CLOSE_FIELD, closeKindMissing, fail, formatLog, logHead, ok, type ToolContext } from './tool-common.ts';
import { crossSeenFor, rememberCall, REMEMBER_SHAPE } from '../memory/memory-calls.ts';
import { formatMemory, recall } from '../memory/recall.ts';
import { quoteNote } from '../memory/source-quote.ts';
import { missLogFile, SEARCH_TIMEOUT_MS, semanticClient, START_WAIT_MS } from '../semantic-search/client.ts';
import { CLOSE_WORDS, evidenceOf, MEMORY_KINDS, SUMMARY_MIN_MEMORIES, SUMMARY_SPLIT_TOPICS, TOPIC_SPLIT, type Store } from '../store/store.ts';
import { estimateTokens } from '../core/token-estimate.ts';
import { formatLocal } from '../core/kst-time.ts';
import { rememberedText } from '../log/turn-memories.ts';
import { PAIR_VERDICTS, PairBook, PAIRS_PER_RUN } from '../memory/memory-pairs.ts';
import { labelAnswers, uncomposedUserRows } from '../memory/missed-answers.ts';
import { CELL_REASONS, DecisionCells } from '../memory/decision-cells.ts';
import { TODO_CELLS_TEXT, TODO_CLOSE_KINDS, TodoCells } from '../memory/todo-cells.ts';

import { laterInOtherTopics, NEW_SUMMARIES_PER_RUN, otherTopicSection, topicLines, topicMark, TOPIC_MARKS_KEY, type TopicMarks } from '../memory/topic-summary.ts';
import { labelProblem } from '../memory/label-words.ts';
import { reviewInstructions, summaryReviewInstructions } from '../memory/consolidate-review.ts';
import { withoutBoilerplate } from '../memory/boilerplate.ts';
import { BATCH_TOKENS_DEFAULT, batchEndText, consolidateBatchTokens, consolidateCompact, consolidateTrimSaved } from '../memory/consolidate-settings.ts';
import { trimmedTurns } from '../memory/saved-turns.ts';
export { NEW_SUMMARIES_PER_RUN, topicLines };

/** /consolidate reads every message whole; one longer than this is handed out alone, a part per call. */
const LOG_PART_CHARS = 20_000;

/**
 * About how much of the talk already consolidated a run's first batch starts with (context only): the end of the user's
 * turn and of the assistant's answer before it. A batch starting on "그걸로 하자" or "a1" had no idea what was picked.
 */
const CONTEXT_TOKENS = { user: 100, assistant: 200 };
export const CONTEXT_HEAD = '(문맥 전용, 이미 정리됨 — 여기서 후보를 내지 않는다)';
/**
 * Said again at each batch's end: a rule said only at the top was also applied to the context rows, and the end of a
 * long batch is far from the procedure's own words.
 */
export const BATCH_REMINDER = "알림: 후보 글에는 '1번'·'그걸로'·질문 알파벳(A, AU2…) 대신 고른 것의 이름과 정한 내용을 쓴다.";
/** Said at each batch's end on the consolidation's server (memory/decision-cells.ts). */
/** How much talk one get_unconsolidated_log answer holds at most: a longer tool answer is saved to a file the run cannot read. */
export const PAGE_TOKENS = 15_000;
/** Said under a page of a batch that goes on. */
export const PAGE_ON = '이 배치는 다음 쪽으로 이어진다: get_unconsolidated_log를 다시 불러 다음 쪽을 받고, 배치를 끝까지 읽은 뒤 결정 칸을 채우고 mark_consolidated한다.';
/** How many row numbers the reminder names before "외 N개". */
const LIST_ROWS_SHOWN = 30;
/**
 * The batch's end on the consolidation's server (memory/decision-cells.ts): which user words the decision cells are for,
 * those the answer tool did not deal with in their turn; none, and the batch goes without them.
 */
export function listFirst(rows: number[], users: number): string {
  if (!rows.length) return users ? '이 배치의 사용자 말은 모두 비서가 그 턴에 마감 도구로 기억 처리했다: 결정 칸(list_decisions) 없이 후보만 내고 mark_consolidated한다.' : '이 배치에는 사용자 말이 없다: 결정 칸(list_decisions) 없이 후보만 내고 mark_consolidated한다.';
  const which = rows.length === users ? '이 배치의 사용자 말' : `이 배치에서 마감 도구 기록이 없는 사용자 말(${rows.slice(0, LIST_ROWS_SHOWN).map((i) => `#${i}`).join(', ')}${rows.length > LIST_ROWS_SHOWN ? ` 외 ${rows.length - LIST_ROWS_SHOWN}개` : ''})`;
  return `${which}에서 알파벳 질문이 아닌 결정을 먼저 list_decisions에 적고, 받은 칸을 모두 fill_decision_cells로 채운 뒤 mark_consolidated한다.`;
}

/** The last part of `text` within about `tokens` (estimateTokens' count), "…" in front when cut. */
function tailWithin(text: string, tokens: number): string {
  let cost = 0;
  let at = text.length;
  while (at > 0) {
    const c = text.charCodeAt(at - 1) < 128 ? 0.25 : 1;
    if (cost + c > tokens) break;
    cost += c;
    at--;
  }
  return at > 0 ? `…${text.slice(at).trimStart()}` : text;
}

/**
 * The talk just before `first` (the first row not yet consolidated) in its session, already consolidated: the assistant's
 * last answer and the user's turn next to it, each cut to its end. '' when the session has nothing before it.
 */
export function contextBefore(store: Pick<Store, 'logAround'>, first: { id: number }): string {
  const earlier = store.logAround(first.id, 8, 0).filter((r) => r.id < first.id);
  const u = earlier.findLastIndex((r) => r.role === 'user');
  if (!earlier.length) return '';
  // Ends on the user's turn (the batch starts with the reply to it): the answer before that turn and the turn.
  const prevUser = u === earlier.length - 1 ? earlier.slice(0, u).findLastIndex((r) => r.role === 'user') : -1;
  const answer = u === earlier.length - 1 ? earlier.slice(prevUser + 1, u) : earlier.slice(u + 1);
  const user = u >= 0 ? earlier[u] : null;
  const block = (rows: typeof earlier, tokens: number) =>
    rows.length ? `[문맥 #${rows.at(-1)!.id} ${formatLocal(rows[0].created_at)} ${rows[0].role}]\n${tailWithin(rows.map((r) => r.content).join('\n'), tokens)}` : '';
  const parts = u === earlier.length - 1 ? [block(answer, CONTEXT_TOKENS.assistant), block(user ? [user] : [], CONTEXT_TOKENS.user)] : [block(user ? [user] : [], CONTEXT_TOKENS.user), block(answer, CONTEXT_TOKENS.assistant)];
  const body = parts.filter(Boolean);
  return body.length ? `${CONTEXT_HEAD}\n${body.join('\n')}\n(문맥 끝, 아래부터 이번 배치)` : '';
}
/** Which part of a long message the next get_unconsolidated_log call should hand out. */
let logPart: { id: number; next: number } | null = null;

export { actionConditionProblem } from '../memory/memory-calls.ts';

/** remember, recall, forget, list_memories, list_topics, get_profile, update_profile. */
/** The consolidation's own server (ToolContext.candidates): memories other than topic summaries go through propose_memory → judge_memory. */
const STAFF_REMEMBER = '정리 담당 서버에서는 kind=summary(주제 요약)만 받는다. 다른 기억은 propose_memory → judge_memory로 저장한다(가까운 기억마다 판정을 받아 코드가 저장·대체한다).';

export function registerMemoryTools({ server, store, readonly: READONLY, tally, candidates, review: reviewBook }: ToolContext): void {
  /** The texts this server already showed another topic's old memories for (one stop per text). */
  const crossSeen = crossSeenFor(store);
  server.registerTool(
    'remember',
    {
      description:
        (candidates ? `${STAFF_REMEMBER} ` : '') +
        '사용자에 대한 오래 남길 정보를 기억에 저장한다. 한 기억에는 하나의 사실만, 나중에 혼자 읽어도 이해되는 완결된 문장으로 쓴다. ' +
        '기존 기억이 바뀐 경우(이사, 취향 변화, 결정 번복)엔 supersedes에 옛 기억 id를 넣는다 — 옛 기억은 삭제되지 않고 무효 처리된다. ' +
        'decision에는 사용자가 고르거나 말한 것만 넣고, 비서의 추천·제안은 "비서가 ~를 권함"으로 적어 note로 둔다(추천을 결정으로 적으면 나중에 사용자가 정한 것으로 읽힌다). ' +
        'action(할 일)에는 owner(누가 할 일인지)를 넣고, 기한이 있으면 due, 무엇이 된 뒤에 할 일이면 condition을 넣는다(할 일 요약과 조건 알림이 이 값을 읽는다). 비서 할 일 가운데 조건이 text이거나 기한·조건이 없는 것은 review(다시 볼 날)를 건마다 정한다. 끝난 할 일은 forget이나 새 기억의 supersedes로 닫고 close_as에 갈래를 넣는다.',
      inputSchema: REMEMBER_SHAPE,
    },
    async ({ kind, content, importance, tags, supersedes, valid_from, source_log_id, allow_similar, quote, origin, owner, due, condition, work_id, review, close_as }) => {
      if (candidates && kind !== 'summary') return fail(STAFF_REMEMBER);
      // A topic summary is found by its tags [topic, "요약"] (list_topics, the injection's summaries first): a topic name
      // written otherwise makes a summary no topic counts as its own, and the topic stays due run after run.
      if (candidates && kind === 'summary') {
        const topic = tags?.[0]?.trim();
        if (!topic || !tags?.slice(1).includes('요약') || !store.topics().some((t) => t.topic === topic))
          return fail(`주제 요약의 tags는 [list_topics의 주제 이름 그대로, "요약"]이다(받은 것: ${JSON.stringify(tags ?? [])}). list_topics의 이름을 그대로 넣어 다시 부른다.`);
        importance ??= 4;
      }
      // A topic summary is read in every later session: a question's label in it ("J·K 답 대기") means nothing there (memory/label-words.ts).
      if (kind === 'summary') {
        const unreadable = labelProblem(content);
        if (unreadable) return fail(unreadable);
      }
      // A summary written again word for word is not saved: kept as it was, so the topic is up to date without a new row.
      const same = kind === 'summary' ? (supersedes ?? []).map((id) => store.getMemory(id)).find((m) => m?.kind === 'summary' && m.valid_to === null && m.content.trim() === content.trim()) : undefined;
      if (same) {
        store.setJson(TOPIC_MARKS_KEY, { ...(store.getJson<TopicMarks>(TOPIC_MARKS_KEY) ?? {}), [same.topic]: new Date().toISOString() });
        tally?.({ summariesKept: [same.topic] });
        return ok(`요약 #${same.id}과 글이 같아 새로 쓰지 않고 그대로 둠`);
      }
      // One live summary per topic: a run once saved five topics' new summaries twice, word for word, and could not take
      // the first back (forget is not the run's), so both stayed live. A topic's summary is written again only over the old one.
      if (candidates && kind === 'summary') {
        const live = store.topics().find((t) => t.topic === tags![0].trim())?.summaryId;
        if (live && !(supersedes ?? []).includes(live)) {
          if (store.getMemory(live)?.content.trim() === content.trim()) return ok(`요약 #${live}이 이미 같은 글로 저장돼 있어 새로 쓰지 않음`);
          return fail(`주제 "${tags![0].trim()}"에는 살아 있는 요약 #${live}이 있다. 고쳐 쓰려면 supersedes에 [${live}]를 넣어 다시 부른다(한 주제에 요약이 둘 살아 남지 않게).`);
        }
        // Another Haiku reads the summary before it is saved, when turned on (memory/consolidate-review.ts gateSummary): a
        // replaced state written as the current one comes back once.
        if (reviewBook?.summaries) {
          const refusal = await reviewBook.gateSummary(tags![0].trim(), content, live ?? null, summaryReviewInstructions());
          if (refusal) return fail(refusal);
        }
      }
      const r = await rememberCall(store, { kind, content, importance, tags, supersedes, valid_from, source_log_id, allow_similar, quote, origin, owner, due, condition, work_id, review, close_as }, { staff: !!candidates, crossSeen: candidates ? undefined : crossSeen, tally });
      if (!r.ok) return fail(r.text);
      // The Stop hook finds this turn's memories by these words in the transcript (log/turn-memories.ts).
      return ok(`${rememberedText(r.id)}${r.superseded.length ? ` · 무효 처리: ${r.superseded.map((i) => `#${i}`).join(', ')}` : ''}${r.tail}`);
    },
  );

  server.registerTool(
    'recall',
    {
      description:
        '기억을 검색한다. 매 프롬프트마다 관련 기억이 일부 자동 주입되지만, 그걸로 부족하거나 특정 주제를 깊게 찾을 때 쓴다. ' +
        '결과는 토큰 예산 안에서 관련도 순으로 잘린다.',
      inputSchema: {
        query: z.string().min(1).optional().describe('찾을 내용 (자연어 또는 키워드)'),
        ids: z.array(z.number().int()).min(1).max(20).optional().describe('번호로 바로 조회할 기억 (자동 주입의 "생략:" 목록 등). query 대신 쓴다'),
        budget_tokens: z.number().int().min(100).max(BUDGET.recallMax).optional().describe(`결과 토큰 예산 (기본 ${BUDGET.recall})`),
        include_invalid: z.boolean().optional().describe('무효 처리된 옛 기억도 포함 (이력 확인용)'),
      },
    },
    async ({ query, ids, budget_tokens, include_invalid }) => {
      if (ids) {
        const found = ids.map((id) => store.getMemory(id)).filter((m) => m !== undefined);
        // Looked up by number: every conversation row it rests on too (its own and those carried from what it replaced).
        const rows = (m: (typeof found)[number]) => (m.evidence_log_ids ? `  근거 대화: ${evidenceOf(m).map((i) => `#${i}`).join(', ')}` : '');
        const text = found.map((m) => [formatMemory(m, store), m.kind === 'decision' ? quoteNote(store, m.id) : '', rows(m)].filter(Boolean).join('\n')).join('\n');
        if (!READONLY) {
          store.touch(found.map((m) => m.id));
          store.logUsage('recall', estimateTokens(text), { ids: found.map((m) => m.id) });
        }
        const missing = ids.filter((id) => !found.some((m) => m.id === id));
        return found.length ? ok(`${text}${missing.length ? `\n(없는 번호: ${missing.join(', ')})` : ''}`) : fail('그 번호의 기억이 없어요.');
      }
      if (!query) return fail('query나 ids 중 하나가 필요해요.');
      const budget = budget_tokens ?? BUDGET.recall;
      // Waits for the semantic-search server like every feature: 30 s for an answer, 90 s for a server coming up.
      let missed = '';
      const r = await recall(store, query, { budgetTokens: budget, includeInvalid: include_invalid, semantic: semanticClient(SEARCH_TIMEOUT_MS, 'recall 도구', (why) => (missed = why), { waitMs: START_WAIT_MS }) });
      // The secretary sees that this answer is word search alone, and why (the record says when and how often).
      const semanticNote = missed ? `\n(의미 검색 안 됨: ${missed}. 단어 검색 결과만이라 뜻이 같고 글자가 다른 기억은 빠졌을 수 있음. 기록: ${missLogFile()})` : '';
      // Only explicit recalls count as use; auto-injection would let a memory keep promoting itself.
      if (!READONLY) {
        store.touch(r.items.map((i) => i.memory.id));
        store.logUsage('recall', r.tokens, { query, ids: r.items.map((i) => i.memory.id) });
      }
      if (r.items.length === 0) return ok(`관련 기억 없음. 원본 대화에서 찾으려면 search_log를 쓰세요.${semanticNote}`);
      const tail = r.droppedForBudget ? `\n(예산 ${budget}토큰 초과로 ${r.droppedForBudget}개 생략)` : '';
      return ok(`${r.text}${tail}${semanticNote}`);
    },
  );

  server.registerTool(
    'forget',
    {
      description: '더 이상 사실이 아닌 기억을 무효 처리한다 (삭제가 아니라 이력으로 남음). 새 사실로 바뀐 경우엔 remember의 supersedes를 쓴다. 할 일(action) 기억을 닫을 때는 close_as에 갈래를 넣는다.',
      inputSchema: {
        id: z.number().int(),
        reason: z.string().min(1).describe('무효 처리 이유'),
        ...CLOSE_FIELD,
      },
    },
    async ({ id, reason, close_as }) => {
      // The consolidation ends an old memory with a judged candidate (judge_memory "ends"), so the reason is a memory.
      if (candidates) return fail('정리 담당 서버에서는 forget을 쓰지 않는다. 옛 기억이 끝났으면 그 일을 후보로 내고(propose_memory) judge_memory에서 ends로 판정한다.');
      if (!store.forget(id, reason, close_as && { kind: close_as, by: 'secretary' })) return fail(`#${id}: 없거나 이미 무효 처리된 기억`);
      tally?.({ forgotten: [id] });
      const closed = close_as && store.getMemory(id)?.kind === 'action' ? ` (할 일 ${CLOSE_WORDS[close_as]})` : '';
      return ok(`#${id} 무효 처리됨${closed}${closeKindMissing(store, [id], close_as)}`);
    },
  );

  server.registerTool(
    'list_memories',
    {
      description: '최근 기억을 종류별·주제별로 나열한다 (정리·점검용).',
      inputSchema: {
        kind: z.enum(MEMORY_KINDS).optional(),
        topic: z.string().optional().describe(`주제(첫 태그)가 이것인 기억만. list_topics의 주제 이름(예: "비서${TOPIC_SPLIT}상황판")도 된다`),
        include_invalid: z.boolean().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
    },
    async ({ kind, topic, include_invalid, limit }) => {
      const rows = store.listMemories({ kind, topic, includeInvalid: include_invalid, limit: limit ?? 30 });
      // The consolidation's summary step reads a topic whole here: memories of other topics tagged with its name come
      // with it (memory/topic-summary.ts laterInOtherTopics), so a later decision saved elsewhere is not missed.
      const t = candidates && topic && !kind && !include_invalid && rows.length ? store.topics().find((x) => x.topic === topic.trim()) : undefined;
      const first = rows.reduce((a, m) => (m.created_at < a ? m.created_at : a), rows[0]?.created_at ?? '');
      const other = t ? otherTopicSection(laterInOtherTopics(store, t.topic, first), t.topic, t.latestAt, (m) => formatMemory(m, store)) : '';
      // First, before the topic's own (up to 200) lines: read at the end of a long list it was passed over.
      const list = rows.map((m) => formatMemory(m, store)).join('\n');
      return ok(rows.length ? (other ? `${other.trimStart()}\n\n이 주제("${t!.topic}")의 기억 ${rows.length}개:\n${list}` : list) : '기억 없음');
    },
  );

  server.registerTool(
    'list_topics',
    {
      description:
        `/consolidate용: 주제(첫 태그)별 활성 기억 수와 요약 상태. 요약이 필요한 주제(${SUMMARY_MIN_MEMORIES}개 이상)만 보여준다. ` +
        `기억이 너무 많은 주제(${[...SUMMARY_SPLIT_TOPICS].join(', ')})는 둘째 태그까지 묶어 "비서${TOPIC_SPLIT}상황판"처럼 보여 준다. 요약을 쓸 때 tags는 [그 주제 이름 그대로, "요약"]이다.`,
    },
    async () => {
      const lines = topicLines(store);
      return ok(lines.length ? lines.join('\n') : '요약이 필요한 주제 없음');
    },
  );

  if (candidates) registerConsolidationUpkeep({ server, store, readonly: READONLY, tally, candidates });

  server.registerTool(
    'get_profile',
    { description: '현재 핵심 프로필 전문을 가져온다 (세션 시작 시 이미 주입되므로 보통은 불필요).' },
    async () => {
      const p = store.getProfile();
      return ok(p ? `v${p.version} (~${p.tokens} tokens, ${formatLocal(p.created_at)} 갱신)\n${p.content}` : '프로필 없음');
    },
  );

  server.registerTool(
    'update_profile',
    {
      description:
        `핵심 프로필을 새 버전으로 교체한다. 매 세션 항상 로드되므로 모든 대화에 필요한 것만 담는다: 사용자가 누구인지, 핵심 선호, 운영 원칙. 업무·안건 상태는 프로필이 아니라 업무 장부(update_work)에 둔다. ` +
        `상한 ~${BUDGET.profileMax} 토큰. 세부 사항은 remember로 기억에 둔다. 전체 내용을 넘겨야 한다 (부분 수정 아님).`,
      inputSchema: {
        content: z.string().min(1).describe('새 프로필 전문 (마크다운)'),
        reason: z.string().min(1).describe('무엇이 왜 바뀌었는지'),
      },
    },
    async ({ content, reason }) => {
      const p = store.updateProfile(content, reason);
      tally?.({ profile: [p.version] });
      return ok(`프로필 v${p.version} 저장 (~${p.tokens}/${BUDGET.profileMax} tokens)`);
    },
  );
}

/**
 * Only on the memory consolidation's own server: the upkeep after the batches (consolidate skill references/procedure.md).
 * get_memory_pairs · judge_memory_pair judge close pairs of memories already saved (memory/memory-pairs.ts).
 */
function registerConsolidationUpkeep({ server, store, tally, candidates }: ToolContext): void {
  const pairs = new PairBook();
  server.registerTool(
    'get_memory_pairs',
    {
      description: `기억 정리 담당 전용: 같은 주제이면서 뜻이 가까운 살아 있는 기억 짝을 받는다(한 번 정리에 ${PAIRS_PER_RUN}쌍까지, 판정한 짝은 다시 나오지 않음). 짝마다 judge_memory_pair로 판정한다. 이번 정리의 배치를 모두 정리한 뒤 부른다.`,
    },
    async () => {
      // The upkeep comes after the batches (registerLogTools runLeft).
      const left = candidates?.runLeft?.() ?? 0;
      if (left) return fail(`이번 정리를 시작할 때 있던 대화가 아직 ${left}건 남았다. get_unconsolidated_log로 다음 배치를 받아 정리하고 mark_consolidated한 뒤 부른다.`);
      return ok(pairs.hand(store));
    },
  );
  server.registerTool(
    'judge_memory_pair',
    {
      description:
        '기억 정리 담당 전용: get_memory_pairs가 준 짝 하나를 판정한다. 먼저 두 기억이 누구·무엇에 관한지 각 글 그대로 베껴 견준다(한 글자만 달라도 다른 대상이면 unrelated). ' +
        '판정: unrelated(다른 대상, 같은 대상의 다른 면, 다른 때 따로 일어난 일 → 둘 다 둠) · repeats(새 기억이 옛 기억과 같은 내용 → 처음 정한 옛 기억을 남기고 새 기억을 무효로 함) · ' +
        'changes(같은 면의 값이 바뀜, 결정을 바꿈, 끝남·꺼짐·해지 → 옛 기억을 새 기억으로 대체). 옛 기억이 지난 사건(event)이면 unrelated다. ' +
        'changes인데 옛 기억에 새 기억과 상관없이 여전히 맞는 다른 내용이 있으면, merged에 새 기억 글에 그 나머지를 합쳐 다시 쓴 한 기억 글을 쓴다(코드가 두 기억을 그 글 하나로 대체한다. 나머지를 따로 떼어 남기지 않는다).',
      inputSchema: {
        pair: z.string().describe('get_memory_pairs가 준 짝 번호 (예: P1)'),
        older_about: z.string().min(1).describe('옛 기억 글이 누구·무엇에 관한지, 그 글에 적힌 그대로'),
        newer_about: z.string().min(1).describe('새 기억 글이 누구·무엇에 관한지, 그 글에 적힌 그대로'),
        verdict: z.enum(PAIR_VERDICTS),
        merged: z.string().optional().describe('changes일 때만: 새 기억 글에 옛 기억의 바뀌지 않은 나머지를 합쳐 다시 쓴 완결된 글. 나머지가 없으면 비움'),
        dropped: z.string().optional().describe('무효가 될 기억(changes면 옛 기억, repeats면 새 기억)의 숫자·날짜·시각·#번호·업무N 가운데 바뀌어서 일부러 버리는 값. 남는 글에 없는 값을 여기 적지 않으면 거절된다'),
      },
    },
    async ({ pair, older_about, newer_about, verdict, merged, dropped }) => {
      const key = pair.trim().toUpperCase();
      const r = pairs.judge(store, key, { verdict, olderAbout: older_about, newerAbout: newer_about, merged, dropped });
      if (!r.ok) return fail(r.text);
      tally?.({ pairs: [`${key} ${verdict}`], superseded: r.superseded ?? [], memories: r.saved ? [r.saved] : [] });
      // A to-do replaced by its close pair is merged into it (action_closes; other kinds are left as they are).
      for (const id of r.superseded ?? []) store.setCloseKind(id, 'merged', 'consolidation');
      return ok(r.text);
    },
  );
  server.registerTool(
    'get_topic_update',
    {
      description: `기억 정리 담당 전용: list_topics가 "다시 씀"이라 한 주제의 옛 요약과, 그 요약 뒤 새로 생긴 기억·무효가 된 기억(무엇으로 바뀌었는지)만 준다. 옛 요약을 이것으로 고쳐 쓰고, 바뀔 것이 없으면 keep_topic_summary로 그대로 둔다.`,
      inputSchema: { topic: z.string().min(1).describe('list_topics의 주제 이름 그대로') },
    },
    async ({ topic }) => {
      const t = store.topics().find((x) => x.topic === topic.trim());
      if (!t?.summaryId) return fail(`"${topic}"에는 요약이 없다. 새로 만들 때는 list_memories(topic, limit 200)로 그 주제의 기억을 모두 읽는다.`);
      const summary = store.getMemory(t.summaryId)!;
      const since = topicMark(store.getJson<TopicMarks>(TOPIC_MARKS_KEY) ?? {}, t.topic, summary.created_at);
      const newer = store.newerInTopic(t.topic, since, 100).map((id) => store.getMemory(id)!);
      const ended = store.endedInTopic(t.topic, since, 100);
      const endedLines = ended.map((e) => {
        const m = store.getMemory(e.id)!;
        const by = e.by ? store.getMemory(e.by) : undefined;
        return `${formatMemory(m, store)}${by ? `\n  → 바뀐 것: ${formatMemory(by, store)}` : ''}`;
      });
      return ok(
        [
          `옛 요약 ${formatMemory(summary, store)}`,
          `\n요약 뒤 새 기억 ${newer.length}개:`,
          ...newer.map((m) => formatMemory(m, store)),
          `\n요약 뒤 무효가 된 기억 ${ended.length}개(요약에 남아 있으면 고친다):`,
          ...endedLines,
          // Later memories of other topics tagged with this one's name (memory/topic-summary.ts laterInOtherTopics).
          ...[otherTopicSection(laterInOtherTopics(store, t.topic, since), t.topic, t.latestAt, (m) => formatMemory(m, store))].filter(Boolean),
          `\n옛 요약에서 바뀔 것만 고쳐 remember(kind=summary, tags [${t.topic}, 요약], supersedes [${t.summaryId}])로 쓴다. 바뀔 것이 없으면 keep_topic_summary.`,
        ].join('\n'),
      );
    },
  );
  server.registerTool(
    'keep_topic_summary',
    {
      description: '기억 정리 담당 전용: get_topic_update를 보니 요약에서 바뀔 것이 없을 때, 요약을 다시 쓰지 않고 그대로 둔다(그 뒤 새 기억이 다시 쌓일 때까지 "다시 씀"에 나오지 않는다).',
      inputSchema: { topic: z.string().min(1).describe('list_topics의 주제 이름 그대로') },
    },
    async ({ topic }) => {
      const t = store.topics().find((x) => x.topic === topic.trim());
      if (!t?.summaryId) return fail(`"${topic}"에는 그대로 둘 요약이 없다.`);
      store.setJson(TOPIC_MARKS_KEY, { ...(store.getJson<TopicMarks>(TOPIC_MARKS_KEY) ?? {}), [t.topic]: new Date().toISOString() });
      tally?.({ summariesKept: [t.topic] });
      return ok(`"${t.topic}" 요약 #${t.summaryId}을 그대로 둠`);
    },
  );
}

/** search_log, get_unconsolidated_log, the decision and to-do cells, mark_consolidated. */
export function registerLogTools({ server, store, candidates, tally, review }: ToolContext): void {
  /**
   * The last through_log_id this server handed out with get_unconsolidated_log (null: none yet). mark_consolidated takes
   * nothing past it: a wrong number would mark messages nobody read as consolidated, and the memories in them would never
   * be made. Kept in this server's memory, not in the database: the consolidation runs its own server (--staff), and the
   * batch it may close is the one this very server handed it (a restarted server hands the batch out again).
   */
  let handedThrough: number | null = null;
  /** A batch bigger than one page (consolidate-settings.ts batchTokens): whether its next page is still to come, and how much it holds so far. */
  let pageOpen = false;
  let batchUsed = 0;
  /**
   * Where this run started (the watermark when this server first handed out talk): get_talk_todos looks at the rows the
   * run has marked since. Kept like handedThrough: the consolidation runs its own server for one run.
   */
  let runFrom: number | null = null;
  /**
   * The last row there was when this run first got talk: the run is to read up to it before the upkeep (get_memory_pairs,
   * get_talk_todos). A run once marked its first batch and went on to them with 13 rows left.
   * Rows the secretary writes meanwhile are a later run's.
   */
  let runTarget: number | null = null;
  const runLeft = () => (runTarget === null ? 0 : store.unconsolidatedLog(500).filter((r) => r.id <= runTarget!).length);
  if (candidates) {
    candidates.runLeft = runLeft;
    // The batch handed out (all its pages so far): from the mark up to the last row handed.
    candidates.batchRows = () => (handedThrough === null ? [] : store.unconsolidatedLog(500).filter((r) => r.id <= handedThrough!).map((r) => r.id));
    candidates.runRange = () => (runFrom === null ? null : [runFrom, store.consolidatedThrough()]);
  }
  /** The handed batch's decision cells (memory/decision-cells.ts): filled before the batch may be marked. */
  let cells: DecisionCells | null = null;
  /** The handed batch's to-do close cells (memory/todo-cells.ts): found and filled when it is marked. */
  let todos: TodoCells | null = null;
  server.registerTool(
    'search_log',
    {
      description:
        '원본 대화 아카이브를 검색한다. 기억에 없는 세부 사항이나 "그때 정확히 뭐라고 했는지" 근거가 필요할 때만 쓴다. ' +
        'memory_id를 주면 그 기억이 나온 대화의 앞뒤를 조회한다 — 기억 문장만으로 모자랄 때만 조회한다.',
      inputSchema: {
        query: z.string().min(1).optional(),
        memory_id: z.number().int().optional().describe('이 기억이 나온 대화 앞뒤를 조회 (query 대신)'),
        log_id: z.number().int().optional().describe('이 대화 번호(상황판의 #1234) 앞뒤를 조회 (query 대신)'),
        full: z.boolean().optional().describe('log_id와 함께: 그 대화 하나는 자르지 않고 전문을 보여 줌(앞뒤 대화는 그대로 잘림). 긴 답의 뒷부분까지 읽어야 할 때'),
        limit: z.number().int().min(1).max(30).optional(),
        session_id: z.string().optional().describe('이 세션(8자리 앞부분도 됨)만. query 없이 주면 그 세션의 마지막 대화를 보여 줌'),
      },
    },
    async ({ query, memory_id, log_id, limit, session_id, full }) => {
      if (log_id !== undefined) {
        const n = limit ?? 4;
        const around = store.logAround(log_id, Math.floor(n / 2), Math.ceil(n / 2));
        if (around.length === 0) return fail(`대화 #${log_id}이 없어요.`);
        // Whole only for the row asked for: a long reply's end was cut, and a verdict read from its first part went wrong.
        if (!full) return ok(formatLog(around, 1500));
        return ok(around.map((r) => `${logHead(r)}\n${r.id === log_id ? r.content : clip(r.content, 1500)}`).join('\n\n'));
      }
      if (memory_id !== undefined) {
        const m = store.getMemory(memory_id);
        if (!m) return fail(`기억 #${memory_id}이 없어요.`);
        if (!m.source_log_id) return ok(`기억 #${memory_id}에는 연결된 원문이 없어요(연결 기능 이전 기억). query로 검색하세요.`);
        const n = limit ?? 6;
        const around = store.logAround(m.source_log_id, Math.floor(n / 2), Math.ceil(n / 2));
        return ok(formatLog(around, 800));
      }
      if (!query && session_id) {
        const tail = store.sessionTail(session_id, limit ?? 8);
        if (tail.length === 0) return ok(`세션 ${session_id}의 대화가 없어요.`);
        return ok(formatLog(tail, 800));
      }
      if (!query) return fail('query, memory_id, log_id, session_id 중 하나가 필요해요.');
      const rows = store.searchLog(query, { limit: limit ?? 8, sessionId: session_id });
      if (rows.length === 0) return ok('일치하는 대화 없음');
      return ok(rows.map((r) => `${logHead(r, ` session=${r.session_id.slice(0, 8)}`)}\n${clip(r.content, 800)}`).join('\n\n'));
    },
  );

  server.registerTool(
    'get_unconsolidated_log',
    {
      description:
        '아직 기억으로 정리되지 않은 대화 로그를 오래된 순으로 가져온다 (/consolidate 용). ' +
        '정리를 마치면 응답 끝의 through_log_id로 mark_consolidated를 호출한다.',
      inputSchema: {
        budget_tokens: z.number().int().min(500).max(20000).optional().describe(candidates ? '한 번에 가져올 양 (비우면 정리 설정의 배치 크기)' : '한 번에 가져올 양 (기본 6000)'),
      },
    },
    async ({ budget_tokens }) => {
      // The consolidation's batch size is a setting (memory/consolidate-settings.ts); the secretary's own server keeps 6000.
      // A batch bigger than one answer may hold (PAGE_TOKENS: Claude Code saves a long tool answer to a file the run
      // cannot read) is handed out in pages, read one after another before the batch's cells and mark.
      const batch = candidates ? consolidateBatchTokens() : BATCH_TOKENS_DEFAULT;
      const budget = budget_tokens ?? Math.min(batch, PAGE_TOKENS);
      const firstBatch = runFrom === null;
      runFrom ??= store.consolidatedThrough();
      const all = store.unconsolidatedLog(500);
      if (all.length === 0) return ok('정리할 대화가 없습니다.');
      runTarget ??= all[all.length - 1].id;
      // The next page of a batch still open goes on after the last row handed; otherwise the batch starts again at the mark.
      const goOn = pageOpen && handedThrough !== null && handedThrough > store.consolidatedThrough();
      if (!goOn) batchUsed = 0;
      const rows = goOn ? all.filter((r) => r.id > handedThrough!) : all;
      if (rows.length === 0) return ok('정리할 대화가 없습니다.');
      // Only the run's first batch: the talk before it was read by an earlier run, the rest of the run reads it here.
      const context = firstBatch && logPart?.id !== rows[0].id ? contextBefore(store, rows[0]) : '';
      const out: string[] = [];
      let used = 0;
      let through = goOn ? handedThrough! : store.consolidatedThrough();
      let pageFull = false;
      let partNote = '';
      let done = 0;
      // What the secretary already saved from a row during the chat (linked by the Stop hook): not to be proposed again.
      const saved = store.memoriesFromRows(rows.map((r) => r.id));
      // The setting on: turns the secretary saved memories from come as its words, those memories and no long answer (memory/saved-turns.ts).
      const trimmed = candidates && consolidateTrimSaved() ? trimmedTurns(store, rows) : null;
      for (const r of rows) {
        const ids = saved.get(r.id);
        const head = `${logHead(r)}${ids ? ` (이 줄에서 이미 저장한 기억: ${ids.map((i) => `#${i}`).join(', ')})` : ''}`;
        // The consolidation reads the secretary's answers without their frame text (memory/boilerplate.ts); the DB keeps them whole.
        const content = trimmed?.get(r.id) ?? (candidates && r.role === 'assistant' ? withoutBoilerplate(r.content) : r.content);
        if (content.length > LOG_PART_CHARS) {
          // A long message goes out alone, one part per call; the watermark moves past it only after the last part.
          if (out.length > 0) break;
          const parts = Math.ceil(content.length / LOG_PART_CHARS);
          const k = logPart?.id === r.id ? logPart.next : 0;
          out.push(`${head} (${k + 1}/${parts} 부분)\n${content.slice(k * LOG_PART_CHARS, (k + 1) * LOG_PART_CHARS)}`);
          if (k + 1 < parts) {
            logPart = { id: r.id, next: k + 1 };
            partNote = `\n로그 #${r.id}의 다음 부분이 남았다. 이 부분을 정리한 뒤 다시 get_unconsolidated_log를 부른다.`;
          } else {
            logPart = null;
            through = r.id;
            done++;
          }
          break;
        }
        const block = `${head}\n${content}`;
        const cost = estimateTokens(block);
        if (out.length > 0 && used + cost > budget) {
          // The page is full; the batch goes on to another page while the row still fits the batch.
          pageFull = batchUsed + used + cost <= batch;
          break;
        }
        out.push(block);
        used += cost;
        through = r.id;
        done++;
      }
      batchUsed += used;
      pageOpen = !!candidates && budget_tokens === undefined && pageFull;
      const remaining = all.filter((r) => r.id > through).length;
      handedThrough = through;
      // A batch with whole rows gets its decision cells (the same batch handed again keeps them): for the user's words the
      // answer tool did not deal with in their turn (memory/missed-answers.ts uncomposedUserRows).
      const from = store.consolidatedThrough();
      if (candidates && through > from && (cells?.after !== from || cells.through !== through)) {
        cells = new DecisionCells(from, through, uncomposedUserRows(store, from, through));
        todos = new TodoCells(from, through);
      }
      const users = store.logRange(from, through).filter((r) => r.role === 'user').length;
      const endNote = candidates && cells && through > from ? ` ${pageOpen ? PAGE_ON : listFirst(cells.rows, users)}` : '';
      // The context goes first and the reminder after the footer: neither is read as a row of the batch (memory-eval/draft-case.ts parseLogBatch).
      const reminder = `\n${BATCH_REMINDER}${context ? ' 맨 위 문맥 전용 대화는 이미 정리됐으니 후보를 내지 않는다.' : ''}${endNote}`;
      return ok(`${context ? `${context}\n\n` : ''}${out.join('\n\n')}\n\nthrough_log_id=${through} · 남은 미정리 ${remaining}건${partNote}${reminder}`);
    },
  );

  if (candidates) {
    server.registerTool(
      'list_decisions',
      {
        description:
          '기억 정리 담당 전용: 받은 배치에서 마감 도구 기록이 없는 사용자 말(배치 끝 안내가 번호를 준다)의 알파벳 질문의 답이 아닌 결정(말로 한 결정, 비서가 스스로 정해 진행한 것, 할 일)을 먼저 스스로 찾아 한 줄씩 적는다(없으면 []). ' +
          '처음 부르면 프로그램이 그 말 가운데 알파벳 답과 말로 한 짧은 승인을 질문 하나에 한 칸씩 붙여 칸 목록(D1…, L1…)을 돌려준다. 모든 칸을 fill_decision_cells로 채워야 mark_consolidated가 받는다. 빠뜨린 결정을 뒤에 찾으면 다시 불러 더한다.',
        inputSchema: {
          decisions: z.array(z.string().min(1)).describe('결정 한 줄씩: 무엇을 누가 정했는지와 근거 [log #N] (예: "백업 시각을 새벽 3시로 바꾸기로 함 [log #1234]")'),
        },
      },
      async ({ decisions }) => {
        if (!cells) return fail('지금 칸을 만들 배치가 없다. get_unconsolidated_log로 배치를 받은 뒤 부른다.');
        if (!cells.required) return ok('이 배치에는 마감 도구 기록이 없는 사용자 말이 없어 결정 칸이 없다(비서가 그 턴에 말마다 기억 처리했다). 후보만 내고 mark_consolidated한다.');
        const c = cells;
        c.list(decisions, () => labelAnswers(store, c.after, c.through));
        return ok(`배치 #${c.after + 1}~#${c.through}의 결정 칸:\n${c.lines().join('\n')}\n\n칸마다 fill_decision_cells로 저장한 후보 번호(candidate)나 기억 안 함 이유(reason)를 넣는다. 같은 결정이 두 칸에 있으면 한 칸은 same_as로 잇는다.`);
      },
    );
    server.registerTool(
      'fill_decision_cells',
      {
        description:
          '기억 정리 담당 전용: list_decisions가 준 칸을 채운다. 칸마다 candidate(그 결정을 낸 propose_memory 후보 번호, 예: C3) 또는 reason 하나: ' +
          'question_back 되묻기·설명 요청 · one_off 그 일을 진행해도 되는지에 대한 한 번뿐인 승인(무엇을 어떻게 할지 고른 답은 결정이라 후보로 저장한다) · already_saved 이미 살아 있는 기억에 있음(memory_id 필수) · changed_later 뒤 대화의 결정으로 바뀜(바꾼 결정의 memory_id 필수) · same_as 다른 칸과 같은 결정(same_as에 그 칸 번호). 하나라도 틀리면 아무것도 채우지 않고 돌려보낸다.',
        inputSchema: {
          fills: z
            .array(
              z.object({
                cell: z.string().describe('칸 번호 (D1, L2…)'),
                candidate: z.string().optional().describe('그 결정을 저장한 후보 번호 (예: C3)'),
                reason: z.enum(CELL_REASONS).optional(),
                memory_id: z.number().int().optional().describe('already_saved·changed_later: 그 결정이 든 살아 있는 기억 번호'),
                same_as: z.string().optional().describe('same_as: 같은 결정의 다른 칸 번호'),
              }),
            )
            .min(1),
        },
      },
      async ({ fills }) => {
        if (!cells?.listed) return fail('먼저 list_decisions로 이 배치의 결정을 적어 칸을 받는다.');
        const problem = cells.fill(
          fills.map((f) => ({ cell: f.cell, candidate: f.candidate, reason: f.reason, memoryId: f.memory_id, sameAs: f.same_as })),
          store,
          (k) => candidates!.known(k),
          (k) => candidates!.withdrawn(k),
        );
        if (problem) return fail(`칸을 채우지 않았다: ${problem}`);
        const left = cells.open((k) => candidates!.withdrawn(k));
        return ok(`${left.length ? `남은 칸 ${left.length}개: ${left.join(', ')}` : '모든 칸이 찼다 → mark_consolidated'}\n${cells.lines().join('\n')}`);
      },
    );
    server.registerTool(
      'fill_todo_cells',
      {
        description:
          '기억 정리 담당 전용: mark_consolidated가 준 할 일 닫기 칸(T1…)을 채운다. 칸마다 close_as 또는 keep_reason 하나: ' +
          'close_as는 그 기억으로 할 일이 끝났을 때(done 완료 · dropped 안 하기로 함 · merged 다른 기억에 합쳐짐, 프로그램이 할 일을 그 기억으로 대체한다) · keep_reason은 아직 남은 일이 있을 때 무엇이 남았는지. 하나라도 틀리면 아무것도 채우지 않고 돌려보낸다.',
        inputSchema: {
          fills: z
            .array(
              z.object({
                cell: z.string().describe('칸 번호 (T1, T2…)'),
                close_as: z.enum(TODO_CLOSE_KINDS as [string, ...string[]]).optional(),
                keep_reason: z.string().optional().describe('아직 열린 할 일이면: 무엇이 남았는지'),
              }),
            )
            .min(1),
        },
      },
      async ({ fills }) => {
        if (!todos?.all().length) return fail('채울 할 일 닫기 칸이 없다. mark_consolidated가 칸을 줄 때만 부른다.');
        const r = todos.fill(store, fills.map((f) => ({ cell: f.cell, close: f.close_as as (typeof TODO_CLOSE_KINDS)[number] | undefined, keep: f.keep_reason })));
        if ('error' in r) return fail(`칸을 채우지 않았다: ${r.error}`);
        if (r.closed.length) tally?.({ superseded: r.closed });
        if (r.forgotten.length) tally?.({ forgotten: r.forgotten });
        tally?.({ todoCells: todos.filled(fills.map((f) => f.cell)) });
        const left = todos.open(store);
        return ok(`${left.length ? `남은 칸 ${left.length}개: ${left.join(', ')}` : '모든 칸이 찼다 → mark_consolidated'}\n${todos.lines(store).join('\n')}`);
      },
    );
  }

  server.registerTool(
    'mark_consolidated',
    {
      description: '지정한 로그 id까지 기억 정리를 마쳤다고 기록한다. 이 서버의 get_unconsolidated_log가 마지막으로 넘겨준 through_log_id까지만 받는다.',
      inputSchema: { through_log_id: z.number().int().min(0) },
    },
    async ({ through_log_id }) => {
      // A proposed candidate never judged would be lost without a word.
      // The run stopped (the semantic-search server never answered): the batch stays for a later run.
      if (candidates?.halted) return fail(`정리를 멈춰 정리 위치를 옮기지 않았다: ${candidates.halted}. 마지막 보고 첫 줄에 이 이유를 쓰고 끝낸다.`);
      const open = candidates?.pending() ?? [];
      if (open.length) return fail(`판정하지 않은 후보가 있어 정리 위치를 옮기지 않았다: ${open.join(', ')}. judge_memory로 판정하거나 withdraw_reason을 넣어 버린 뒤 다시 부른다.`);
      if (handedThrough === null) return fail('이 서버가 아직 대화를 넘겨주지 않아 정리 위치를 옮기지 않았다. get_unconsolidated_log로 배치를 받아 정리한 뒤, 그 응답 끝의 through_log_id로 다시 부른다.');
      // A batch handed in pages is marked once, after its last page: a run marked its first page and went on page by page.
      if (pageOpen) return fail(`이 배치는 다음 쪽이 남아 정리 위치를 옮기지 않았다. ${PAGE_ON}`);
      if (through_log_id > handedThrough) return fail(`through_log_id=${through_log_id}은 마지막으로 넘겨준 배치의 끝(#${handedThrough})보다 뒤라 정리 위치를 옮기지 않았다(읽지 않은 대화가 정리된 것으로 처리된다). 응답 끝의 through_log_id=${handedThrough}로 다시 부른다.`);
      // Every decision cell of the batch filled (memory/decision-cells.ts): a decision is not lost without a word.
      if (cells?.required && through_log_id > cells.after) {
        if (!cells.listed) return fail('이 배치의 결정 칸을 아직 받지 않아 정리 위치를 옮기지 않았다. list_decisions로 알파벳 질문이 아닌 결정을 먼저 적고, 받은 칸을 fill_decision_cells로 모두 채운 뒤 다시 부른다.');
        const empty = cells.open((k) => !!candidates?.withdrawn(k));
        if (empty.length) return fail(`빈 결정 칸(또는 버린 후보를 가리키는 칸)이 있어 정리 위치를 옮기지 않았다: ${empty.join(', ')}. 결정이면 저장한 후보 번호를, 기억하지 않으면 그 까닭(되묻기·한 번뿐인 승인·이미 있음·나중에 바뀜)을 fill_decision_cells로 넣은 뒤 다시 부른다.`);
      }
      // An open to-do close to what the batch saved as done (memory/todo-cells.ts): closed or kept, said for each.
      if (todos && candidates && through_log_id > todos.after) {
        await todos.find(store, (m) => candidates.touch({ content: m.content, tags: m.tags ? m.tags.split(' ') : undefined }));
        if (todos.open(store).length) return fail(TODO_CELLS_TEXT(todos.lines(store)));
      }
      // Another Haiku reads what the batch did before it is marked (memory/consolidate-review.ts): its problems come back once.
      if (review?.batches && cells && through_log_id > cells.after) {
        const c = cells;
        const cellLines = [...c.lines().map((l) => l.replace(/→ (C\d+)/, (_m, k: string) => `→ ${k}(${candidates?.outcome(k) ?? ''})`)), ...(todos?.lines(store) ?? [])];
        const refusal = await review.gate({ label: `배치 #${c.after + 1}~#${through_log_id}`, rows: [c.after, through_log_id], cellLines }, reviewInstructions());
        if (refusal) return fail(refusal);
      }
      const moved = through_log_id > store.consolidatedThrough();
      store.markConsolidated(through_log_id);
      if (cells && through_log_id > cells.after) {
        for (const r of cells.rowReasons()) store.setAnswerReason(r.logId, r.reason, r.memoryId);
        cells = null;
        todos = null;
      }
      // Said here too: a run once took "남은 미정리 13건" at the batch's end for done and went on to the look back.
      const left = runLeft();
      const done = `log #${through_log_id}까지 정리 완료로 기록 · ${left ? `이번 정리에 남은 대화 ${left}건` : '이번 정리에 남은 대화 없음'}`;
      // A compacting run ends its turn after each batch (memory/consolidate-settings.ts): the program compacts the
      // session and gives the procedure again. Not after a part of a long message (the mark did not move).
      if (candidates && moved && consolidateCompact() !== 'none') return ok(`${done} · ${batchEndText(left)}`);
      return ok(`${done} → ${left ? 'get_unconsolidated_log로 다음 배치를 받는다' : '4-1로'}`);
    },
  );
}
