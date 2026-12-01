/**
 * Open to-dos close in meaning to a memory this turn saved (feature answer-compose, the user's call 2026-11-29): told with
 * a pass, never refused, so a to-do the turn's work finished is closed in the same turn rather than left for the memory
 * consolidation's to-do close cells (memory/todo-cells.ts, which stay as the safety net). The same bar as those cells
 * (TODO_MIN_SIM, the same meaning vectors: the semantic-search server embeds content and tags the way it embeds memories).
 *
 * Only when the semantic-search server is up already (semanticReady), and within NEAR_BUDGET_MS in all: the answer tool is
 * not made to wait for a server starting or a long queue.
 */
import { TODO_MIN_SIM } from '../memory/todo-cells.ts';
import type { SemanticSearch } from '../semantic-search/client.ts';
import type { Store } from '../store/store.ts';

/** How long the look-up may take in all. */
export const NEAR_BUDGET_MS = 4000;
/** One search's time limit. */
export const NEAR_SEARCH_MS = 3000;
const PER_MEMORY = 10;
const MAX_LINES = 5;

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** The lines to tell ([] when none, or when the search did not answer in time). */
export async function nearTodoLines(store: Store, saved: number[], search: SemanticSearch | null, budgetMs = NEAR_BUDGET_MS): Promise<string[]> {
  if (!search || !saved.length) return [];
  const work = (async () => {
    const open = new Map(store.liveActions().map((a) => [a.id, a]));
    const savedSet = new Set(saved);
    const best = new Map<number, { from: number; sim: number }>();
    for (const id of saved) {
      const m = store.getMemory(id);
      // A to-do saved this turn is no news about another to-do's end.
      if (!m || m.valid_to !== null || m.kind === 'action') continue;
      const hits = await search(m.tags ? `${m.content.trim()}\n${m.tags}` : m.content.trim(), { limit: PER_MEMORY });
      if (!hits) return null;
      for (const h of hits.hits) {
        if (h.sim < TODO_MIN_SIM || savedSet.has(h.id) || !open.has(h.id)) continue;
        if ((best.get(h.id)?.sim ?? -1) < h.sim) best.set(h.id, { from: id, sim: h.sim });
      }
    }
    return [...best.entries()]
      .sort((a, b) => b[1].sim - a[1].sim)
      .slice(0, MAX_LINES)
      .map(([id, b]) => `- 할 일 #${id} "${clip(open.get(id)!.content, 50)}" ↔ 이번에 저장한 기억 #${b.from} (뜻 가까움 ${b.sim.toFixed(2)})`);
  })();
  const timer = new Promise<null>((r) => setTimeout(() => r(null), budgetMs).unref());
  const lines = await Promise.race([work, timer]).catch(() => null);
  return lines ?? [];
}

/** The block a pass carries when there are such to-dos ('' for none). */
export const nearTodoBlock = (lines: string[]): string =>
  lines.length ? ['알림(가까운 할 일, 거절 아님): 이번 턴에 저장한 기억과 뜻이 가까운 열린 할 일이다. 이 턴 일로 끝났으면 forget(close_as)이나 supersedes로 닫고, 아니면 그대로 둔다.', ...lines].join('\n') : '';
