/**
 * How the memory consolidation reads its talk and keeps its context (the user's plan, 2026-11-26): a run is one session
 * whose context grew with every batch it read, and each turn read all of it again (most of a run's cost). Two settings,
 * each in src/staff/memory-consolidation.json and, for a measurement, in the environment (env first):
 *
 * - batchTokens: how much talk get_unconsolidated_log hands out at once (about, estimateTokens' count). Bigger batches
 *   mean fewer rounds of cells, marks and reviews.
 * - compact: after each batch is marked, the run ends its turn and the program compacts the session before it goes on
 *   (scripts/run-job/run-job.ps1 runs it through src/staff/compact-turns.ts): none · plain (Claude Code's own summary)
 *   · focused (with the lines of the consolidate skill's references/compact.md telling what to keep). The decisions are
 *   still taken from the talk and the tools (quotes, refusals); only what was read and done before is summed up.
 *
 * Both are read by the memory server of the run (mcp/memory-tools.ts) and by run-job.ps1 (the same keys and variables).
 */
import { PROJECT_ROOT } from '../core/config.ts';
import { STAFF } from '../core/names.ts';
import { readStaff } from '../staff/staff.ts';
import { BATCH_END } from '../staff/compact-turns.ts';

export const COMPACT_MODES = ['none', 'plain', 'focused'] as const;
export type CompactMode = (typeof COMPACT_MODES)[number];
/** The batch size when the staff file says none: what the tool handed out before it was a setting. */
export const BATCH_TOKENS_DEFAULT = 6000;
export const BATCH_TOKENS_ENV = 'SECRETARY_CONSOLIDATE_BATCH_TOKENS';
export const COMPACT_ENV = 'SECRETARY_CONSOLIDATE_COMPACT';
/**
 * trimSavedTurns (memory/saved-turns.ts): a turn the secretary saved memories from during the chat is handed as the
 * user's words and those memories, its long answer left out. Off unless the staff file or the environment (on|off) says so.
 */
export const TRIM_SAVED_ENV = 'SECRETARY_CONSOLIDATE_TRIM_SAVED';
export function consolidateTrimSaved(root = PROJECT_ROOT, env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[TRIM_SAVED_ENV] ?? '').toLowerCase();
  if (v === 'on') return true;
  if (v === 'off') return false;
  return readStaff(STAFF.memoryConsolidation, root).trimSavedTurns ?? false;
}

export function consolidateBatchTokens(root = PROJECT_ROOT, env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env[BATCH_TOKENS_ENV]);
  if (Number.isInteger(v) && v >= 500) return v;
  return readStaff(STAFF.memoryConsolidation, root).batchTokens ?? BATCH_TOKENS_DEFAULT;
}

export function consolidateCompact(root = PROJECT_ROOT, env: NodeJS.ProcessEnv = process.env): CompactMode {
  const v = (env[COMPACT_ENV] ?? '').toLowerCase();
  if ((COMPACT_MODES as readonly string[]).includes(v)) return v as CompactMode;
  return readStaff(STAFF.memoryConsolidation, root).compact ?? 'none';
}

/** mark_consolidated's answer in a compacting run: the turn ends here and the program goes on after the compact. */
export const batchEndText = (left: number) =>
  `여기서 턴을 끝낸다: 답에 "${BATCH_END}" 한 줄만 쓴다(프로그램이 앞 내용을 줄인 뒤 절차를 다시 주고 ${left ? '다음 배치를' : '4-1부터'} 이어서 시킨다).`;
