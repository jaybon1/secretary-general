/**
 * Items of the turn's list the secretary put off with a reason (the answer tool's handled "later", answer-compose/): within
 * the same context (until the next /clear or compaction, usage_log context_reset) the same item is not listed again, and
 * the to-do notice's "미처리" line leaves it out (todo-summary/todo-summary.ts), so an item put off with a reason does not
 * come back on every prompt. Here, below both, so neither leans on the other.
 */
import type { Store } from './store.ts';

const LATER_PREFIX = 'turn_later:';
/** The per-session key of this file, for the idle tick's housekeeping. */
export const LATER_SESSION_PREFIXES = [LATER_PREFIX];

interface Later {
  reset: number;
  keys: string[];
}

/** The item keys put off in this session's present context. */
export function laterKeys(store: Store, sessionId: string, reset = store.lastContextReset(sessionId)): Set<string> {
  const saved = store.getJson<Later>(LATER_PREFIX + sessionId);
  return new Set(saved && saved.reset === reset ? saved.keys : []);
}

export function addLaterKeys(store: Store, sessionId: string, keys: string[], reset = store.lastContextReset(sessionId)): void {
  if (!keys.length) return;
  const kept = laterKeys(store, sessionId, reset);
  for (const k of keys) kept.add(k);
  store.setJson(LATER_PREFIX + sessionId, { reset, keys: [...kept].slice(-200) } satisfies Later);
}
