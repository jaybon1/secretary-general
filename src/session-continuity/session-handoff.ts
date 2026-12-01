/**
 * Handing the conversation to a new secretary session (the session-handoff skill): the new session opens with
 * HANDOFF_MARK, archives the old one, then runs `cli session-handoff-wake`, which logs the old session's last turn and
 * hands back the board made from it to read.
 */
import fs from 'node:fs';
import path from 'node:path';
import { transcriptDirs } from '../log/catch-up.ts';
import { ingestTranscript } from '../log/ingest-transcript.ts';
import type { Store } from '../store/store.ts';
import { boardBlock } from './situation-board.ts';

export { HANDOFF_MARK } from './situation-board-notice.ts';

/**
 * cli session-handoff-wake: the new session, after archiving the old one, logs the old session's last turn and gets the
 * board back with that session's last talk (archiving happens before this call and is in no transcript: the new session
 * already knows it).
 */
export function sessionHandoffWake(store: Store, oldSessionId: string): string {
  const files = transcriptDirs().map((d) => path.join(d, `${oldSessionId}.jsonl`)).filter((f) => fs.existsSync(f));
  if (files.length === 0) return `옛 세션 ${oldSessionId}의 대화 기록 파일을 찾지 못했다.`;
  const added = files.reduce((n, f) => n + ingestTranscript(store, f).added, 0);
  return `(옛 세션 대화 ${added}개를 새로 저장함)\n${boardBlock(store, { lastSessionId: oldSessionId })}`;
}
