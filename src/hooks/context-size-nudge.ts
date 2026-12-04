/**
 * How big this session's context has grown, for the prompt hook: once it passes NUDGE_START tokens,
 * and again every NUDGE_STEP after, the secretary suggests /compact to go on with the same talk or /clear for another
 * (the conversation stays in the DB either way); only /compact when the answer leaves things to do.
 */
import type { Store } from '../store/store.ts';
import { TAG } from '../core/names.ts';

// Starts at 250k: a new session already holds about 70k and a compacted one about 90k, and rewriting that cache costs
// more than a few turns save below about 200k (counted from this secretary's own transcripts, the user's call 2026-11-26).
export const NUDGE_START = 250_000;
export const NUDGE_STEP = 50_000;
export const NUDGED_PREFIX = 'context_nudged:';
// The size itself is read by core/transcript.ts lastContextTokens (the prompt hook, and work-session scripts through
// `cli worker-transcript context` with a bigger tail: a worker's transcript can end in lines of several MB).

/** After a compaction the context is small again: the session's nudge step is forgotten, so the nudges start over at NUDGE_START (session-start.ts). */
export function forgetContextNudge(store: Store, sessionId: string): void {
  store.deleteMeta(NUDGED_PREFIX + sessionId);
}

/** The lines an answer ends with once the context crossed a step: for an answer with nothing next, and for one with things to do. */
export interface NudgeLines {
  /** The context size in units of 10,000 tokens, rounded down. */
  man: number;
  none: string[];
  steps: string[];
}

/**
 * The nudge's lines when the context crossed a new step since the last nudge in this session, else null. The answer tool
 * takes them as values (hooks/prompt-notices.ts); contextNudgeText is the block for a turn without the tool.
 */
export function contextNudgeLines(store: Store, sessionId: string, tokens: number): NudgeLines | null {
  if (tokens < NUDGE_START) return null;
  const step = Math.floor((tokens - NUDGE_START) / NUDGE_STEP);
  if (!store.markOnce(NUDGED_PREFIX + sessionId, String(step), (last) => Number(last) >= step)) return null;
  // Rounded down, so the line never says more than the context holds: "N만 토큰 이상" (the user's wording, 2026-11-26).
  const man = Math.floor(tokens / 10_000);
  // With things still to do the talk goes on, so only /compact is offered (the user's call, 2026-11-14).
  // The commands are the user's choice, offered and not asked for: a heading line and one line per command (the user's wording, 2026-11-14).
  const head = `대화가 ${man}만 토큰 이상 쌓였어요. 필요한 경우 아래 명령어를 사용하세요.`;
  const compact = '/compact(같은 이야기를 이어 갈 때: 앞 대화를 요약해 남겨요)';
  const clear = '/clear(다른 이야기로 넘어갈 때: 앞 대화를 비워요)';
  return { man, none: [head, compact, clear], steps: [head, compact] };
}

/** The block that tells a turn without the answer tool where to put the lines. */
export function contextNudgeText(n: NudgeLines): string {
  return [
    `<${TAG.contextSize}>이 세션 컨텍스트가 ${n.man}만 토큰을 넘었다. 답변 마지막("다음 행동" 위)에 아래 글을 앞뒤 빈 줄로 띄운 따로 된 문단으로, 줄마다 따로(그냥 줄바꿈) 그대로 붙인다.`,
    `"다음 행동 및 순서"가 "없음"이면:`,
    ...n.none,
    '할 일이 있으면:',
    ...n.steps,
    `</${TAG.contextSize}>`,
  ].join('\n');
}

/** The nudge block when the context crossed a new step since the last nudge in this session, else ''. */
export function contextNudge(store: Store, sessionId: string, tokens: number): string {
  const n = contextNudgeLines(store, sessionId, tokens);
  return n ? contextNudgeText(n) : '';
}
