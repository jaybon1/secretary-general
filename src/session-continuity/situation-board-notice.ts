/**
 * When a session is given the situation board (situation-board.ts): on the first prompt of a new conversation, after
 * /clear and after a compaction (session start marks it, markBoardPending), once. The board is made then from the DB,
 * after the other sessions' transcripts are caught up, so nothing waits for a model.
 */
import { estimateTokens } from '../core/token-estimate.ts';
import { catchUpTranscripts } from '../log/catch-up.ts';
import type { Store } from '../store/store.ts';
import { boardBlock, PENDING_PREFIX, readPending } from './situation-board.ts';

/** First words of the prompt the session-handoff skill opens a new session with. */
export const HANDOFF_MARK = '[이전 비서 세션에서 넘긴 맥락]';

/**
 * UserPromptSubmit: on the first prompt of a session marked at its start, the board. '' for every later prompt, and for a
 * handoff prompt: that session runs sessionHandoffWake itself once the old session is archived.
 */
export function boardContext(
  store: Store,
  sessionId: string,
  prompt = '',
  { transcriptPath, catchUp = catchUpTranscripts }: { transcriptPath?: string; catchUp?: typeof catchUpTranscripts } = {},
): string {
  const pendingKey = PENDING_PREFIX + sessionId;
  const pending = store.getMeta(pendingKey);
  if (!pending) return '';
  store.deleteMeta(pendingKey);
  // After a compaction the session goes on: its questions keep their labels, its own talk is the one before.
  const { compact } = readPending(pending);
  if (prompt.trimStart().startsWith(HANDOFF_MARK)) return '';
  // Another server's turns logged first: the board's last talk is the newest one.
  catchUp(store, transcriptPath);
  const text = boardBlock(store, { sessionId, compact });
  store.logUsage('board', estimateTokens(text), { session: sessionId, compact });
  return text;
}
