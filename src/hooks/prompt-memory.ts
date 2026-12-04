/**
 * The memories auto-injected on every prompt (prompt hook notice 'memory'): recall on the question, helped by the
 * previous answer (memory/prev-answer-search.ts), under the auto-recall budget; how many were cut for budget is said at
 * the end, so the model searches again with recall when it needs more.
 */
import fs from 'node:fs';
import { BUDGET } from '../core/config.ts';
import { estimateTokens } from '../core/token-estimate.ts';
import { compress, lastAnswer, prevAnswerSearch, promptClients } from '../memory/prev-answer-search.ts';
import { AUTO_RECALL_RULE, recall } from '../memory/recall.ts';
import { missNotice, outageNotice, readDown, type MissInfo, type SemanticSearch } from '../semantic-search/client.ts';
import { wordOnly } from '../semantic-search/word-only.ts';
import { hookNoticeText } from '../core/hook-notice-text.ts';
import type { Store } from '../store/store.ts';
import { TAG, mcpToolName } from '../core/names.ts';
import { blocks, parseLine, type Block, type TranscriptRecord } from '../core/transcript.ts';
import { linesSinceCompaction } from '../mistake-guards/last-turn.ts';
import { promptSource } from '../core/prompt-sender.ts';

const RECALL_TOOL = mcpToolName('recall');
/** A memory line as recall prints it (memory/recall.ts formatMemory): `#<id> <kind>` at a line start. */
const RECALLED_LINE = /(?:^|\n)#(\d+) (?:fact|preference|decision|event|action|person|note|summary)\b/g;

/**
 * Memories the secretary's own recall calls showed in this conversation since the last compaction: they are in context
 * already, so injecting them again would only pay for them twice. Read from the main transcript (a subagent's recall
 * goes to its own file and stays out of the secretary's context); empty when the transcript can't be read.
 */
export function recalledInContext(transcriptPath: string | undefined): Set<number> {
  const ids = new Set<number>();
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return ids;
  try {
    const recallCalls = new Set<string>();
    for (const line of linesSinceCompaction(transcriptPath)) {
      if (!line.includes(RECALL_TOOL) && recallCalls.size === 0) continue;
      const o = parseLine(line) as (TranscriptRecord & { isSidechain?: boolean }) | null;
      if (!o || o.isSidechain) continue;
      for (const b of blocks(o.message?.content) as Array<Block & { tool_use_id?: string; content?: unknown }>) {
        if (b?.type === 'tool_use' && b.name === RECALL_TOOL && b.id) recallCalls.add(b.id);
        else if (b?.type === 'tool_result' && recallCalls.has(b.tool_use_id ?? '')) {
          const text = typeof b.content === 'string' ? b.content : blocks(b.content).map((c) => c.text ?? '').join('\n');
          for (const m of text.matchAll(RECALLED_LINE)) ids.add(Number(m[1]));
        }
      }
    }
  } catch {
    // An unreadable transcript only means memories may come twice, as before.
  }
  return ids;
}

/** The memory block when the search found nothing new for this question. */
export const EMPTY_MEMORY_BLOCK = `<${TAG.memory}>새로 붙일 관련 기억 없음(자동 검색, 이 대화에 이미 붙인 기억은 빼고 찾음)</${TAG.memory}>`;

/**
 * The memory block for a message no person sent (a background task's end, another session's message): no search is made
 * for it (the user's call 2026-12-04: such turns took about a quarter of the injections). The block still comes, so the
 * secretary does not read a missing block as a failed hook; it recalls what such a turn needs itself.
 */
export const MACHINE_MEMORY_BLOCK = `<${TAG.memory}>사람이 보내지 않은 메시지(백그라운드 끝 알림·다른 세션 메시지)라 자동 검색을 하지 않음. 이 턴에 필요한 기억은 recall로 찾는다</${TAG.memory}>`;

/** The previous answer, compressed for search; '' at a session's first prompt or if the transcript can't be read. */
function prevAnswerContext(transcriptPath: string | undefined, prompt: string): string {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return '';
  try {
    const answer = lastAnswer(transcriptPath, prompt);
    return answer ? compress(answer) : '';
  } catch {
    // An odd transcript must not cost the injection: the question alone then.
    return '';
  }
}

/**
 * The question's semantic search got nothing even after the wait (stopped, out of memory, never up, gone): the prompt is
 * not blocked (no model would answer), but the secretary is told to ask first, before answering, whether to start the
 * server again or go on with word search in this conversation (.agents/hook-notices/semantic-search-misses.md `ask`,
 * 2026-11-13 the user's call).
 */
export function semanticFailedNotice(why: string, serverUp = false): string {
  // The server was still up when the hook's own time ran out (its line or a slow search, 2026-11-24 and 2026-12-04): it
  // works, so the secretary searches again with recall, which waits for the answer, instead of asking about the server.
  const text = hookNoticeText('semantic-search-misses', serverUp ? 'queue' : 'ask').replaceAll('{reason}', why);
  return text ? `<${TAG.semanticSearchServer}>${text}</${TAG.semanticSearchServer}>` : '';
}

export async function promptContext(
  store: Store,
  prompt: string,
  sessionId?: string,
  transcriptPath?: string,
  clients?: (onQuestionMiss: (why: string, info: MissInfo) => void) => [SemanticSearch, SemanticSearch],
): Promise<string> {
  // A message no person sent gets no search (prompt-sender.ts 'machine'; the person's own words are searched).
  if (promptSource(prompt) === 'machine') {
    store.logUsage('auto_recall', 0, { session: sessionId, skipped: 'machine' });
    return MACHINE_MEMORY_BLOCK;
  }
  // "단어 검색으로 답해" after such a question: this conversation goes on without the server (semantic-search/word-only.ts).
  const wordSearchOnly = wordOnly(store, sessionId, prompt);
  let failed = '';
  let serverUp = false;
  const onQuestionMiss = (why: string, info?: MissInfo) => {
    if (failed) return;
    failed = why;
    serverUp = !!(info?.queue || info?.alive);
  };
  const result = await recall(store, prompt, {
    budgetTokens: BUDGET.autoRecall,
    // The score floor and the word-needs-meaning check (recall.ts AUTO_RECALL_RULE).
    ...AUTO_RECALL_RULE,
    excludeIds: sessionId ? new Set([...store.injectedIds(sessionId), ...recalledInContext(transcriptPath)]) : undefined,
    semantic: wordSearchOnly ? null : prevAnswerSearch(prevAnswerContext(transcriptPath, prompt), (clients ?? promptClients)(onQuestionMiss)),
  });
  // A search that failed this time comes first: the secretary asks before answering. Otherwise, told once per session per
  // outage, ahead of the memories so the reply can open with it; searches the server has not answered for a while are
  // told the same way, with where they are recorded (semantic-search/misses.ts).
  const notice = [
    failed ? semanticFailedNotice(failed, serverUp) : '',
    sessionId && !wordSearchOnly ? outageNotice(sessionId) || (failed ? '' : missNotice(sessionId, !!readDown())) : '',
  ]
    .filter(Boolean)
    .join('\n');
  // Nothing to inject still comes as an empty block: a block with no memories means none is relevant, while no block at all
  // means the hook did not run here (another CLI, or a failure), and the secretary calls recall itself (AGENTS.md).
  if (result.items.length === 0) return [notice, EMPTY_MEMORY_BLOCK].filter(Boolean).join('\n');
  // Memories cut for budget are only counted (the user's call, 2026-12-04): a list of their ids was rarely opened.
  const text = [
    `<${TAG.memory}>`,
    '이 질문과 관련 있을 수 있는 기억이에요(자동 검색).',
    result.text,
    ...(result.droppedForBudget > 0 ? [`${result.droppedForBudget}개 생략, recall로 더 찾음`] : []),
    `</${TAG.memory}>`,
  ].join('\n');
  store.logUsage('auto_recall', estimateTokens(text), { session: sessionId, ids: result.items.map((i) => i.memory.id) });
  return notice ? `${notice}\n${text}` : text;
}
