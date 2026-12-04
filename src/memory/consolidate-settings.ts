/**
 * How the memory consolidation reads its talk and keeps its context (the user's plan, 2026-11-26): a run is one session
 * whose context grew with every batch it read, and each turn read all of it again (most of a run's cost). Its settings
 * are in src/staff/memory-consolidation.json and, for a measurement, in the environment (env first):
 *
 * - batchTokens: how much talk get_unconsolidated_log hands out at once (about, estimateTokens' count). Bigger batches
 *   mean fewer rounds of cells, marks and reviews. Read by the memory server of the run (mcp/memory-tools.ts) and by
 *   run-job.ps1 (the same key and variable).
 *
 * Compacting the session after each batch was tried too and left off: it cost about a third as much but failed more.
 */
import { PROJECT_ROOT } from '../core/config.ts';
import { STAFF } from '../core/names.ts';
import { readStaff } from '../staff/staff.ts';
/** The batch size when the staff file says none: what the tool handed out before it was a setting. */
export const BATCH_TOKENS_DEFAULT = 6000;
export const BATCH_TOKENS_ENV = 'SECRETARY_CONSOLIDATE_BATCH_TOKENS';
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
