/**
 * Duplicate check for remember. The chat secretary, the background consolidation and work
 * sessions may all save the same fact; a unique key cannot catch two wordings of it, so the new
 * memory is compared by meaning with recent active memories before it is written.
 *
 * Measured 2026-11-05 on pairs saved within a day of each other: real duplicates scored down to
 * 0.85, while distinct memories scored up to 0.885, so no score separates them cleanly. A hit
 * therefore only stops the first attempt and shows the similar memories; the writer then skips,
 * supersedes, or saves anyway with allow_similar.
 *
 * Race: the check and the insert are separate steps (the meaning search runs in the server
 * process). The caller passes the highest memory id it checked against as expectMaxId; the
 * insert transaction refuses if a newer memory exists, and the caller checks again.
 */
import type { SemanticSearch } from '../semantic-search/client.ts';
import { MemoryRaceError, normalizeTags, type Memory, type NewMemory, type Store } from '../store/store.ts';

export const DUP_MIN_SIM = 0.85;
/**
 * A new to-do against the to-dos still open (any age: an open one is live however old): a lower bar (the user's call,
 * 2026-11-24). Two wordings of one to-do, saved by the board and by the secretary within the hour, both stayed open,
 * likely below 0.85 because one was much longer. Distinct memories scored up to 0.885 in the 2026-11-05 measurement, so
 * 0.80 stops more distinct to-dos too; a stop is no loss: the writer sees the similar ones (the board's go to the secretary's
 * notice) and saves anyway when it is another to-do.
 */
export const DUP_MIN_SIM_OPEN_ACTION = 0.8;
/** Background consolidation reads conversation up to a day or two old; three days covers its lag. */
export const DUP_WINDOW_MS = 3 * 24 * 3600 * 1000;
const SEARCH_LIMIT = 10;

export interface DuplicateCheck {
  /** Highest memory id when the check started: the expectMaxId for the insert. */
  maxId: number;
  similar: Array<{ memory: Memory; sim: number }>;
  /** The semantic-search server did not answer; nothing was compared. */
  skipped: boolean;
}

export async function checkDuplicates(
  store: Store,
  search: SemanticSearch,
  input: { content: string; tags?: string[]; supersedes?: number[]; kind?: string },
  now = Date.now(),
): Promise<DuplicateCheck> {
  // Read before the search: the server backfills vectors for everything saved up to that moment.
  const maxId = store.maxMemoryId();
  const tags = normalizeTags(input.tags);
  // Same text the server embeds memories with (content, then tags on the next line).
  const hits = await search(tags ? `${input.content.trim()}\n${tags}` : input.content.trim(), { limit: SEARCH_LIMIT });
  if (!hits) return { maxId, similar: [], skipped: true };
  const replaced = new Set(input.supersedes ?? []);
  const sims = new Map(hits.hits.filter((h) => h.sim >= DUP_MIN_SIM && !replaced.has(h.id)).map((h) => [h.id, h.sim]));
  const since = new Date(now - DUP_WINDOW_MS).toISOString();
  const found = store.recentMemories([...sims.keys()], since).map((memory) => ({ memory, sim: sims.get(memory.id)! }));
  // A new to-do: open to-dos close in meaning count from the lower bar, whenever they were saved.
  if (input.kind === 'action') {
    const open = new Set(store.liveActions().map((a) => a.id));
    const near = hits.hits.filter((h) => h.sim >= DUP_MIN_SIM_OPEN_ACTION && open.has(h.id) && !replaced.has(h.id) && !found.some((f) => f.memory.id === h.id));
    for (const h of near) {
      const memory = store.getMemory(h.id);
      if (memory) found.push({ memory, sim: h.sim });
    }
  }
  const similar = found.sort((a, b) => b.sim - a.sim);
  return { maxId, similar, skipped: false };
}

/** What rememberChecked did: stopped at similar memories, or saved (`skipped` when the search server did not answer). */
export type CheckedRemember = { similar: DuplicateCheck['similar'] } | { saved: { id: number; superseded: number[] }; skipped: boolean };

/**
 * remember with the duplicate check, shared by the remember tool and the board's new to-dos (session-continuity/board-todos.ts).
 * `search` null saves without the check. A newer memory saved between the check and the insert (the race above) makes it
 * check again; after two races in a row it saves anyway rather than loop.
 */
export async function rememberChecked(store: Store, search: SemanticSearch | null, input: NewMemory): Promise<CheckedRemember> {
  for (let attempt = 1; ; attempt++) {
    const dup = search ? await checkDuplicates(store, search, { content: input.content, tags: input.tags, supersedes: input.supersedes, kind: input.kind }) : null;
    if (dup?.similar.length) return { similar: dup.similar };
    try {
      const saved = store.remember({ ...input, expectMaxId: dup && !dup.skipped && attempt < 3 ? dup.maxId : undefined });
      return { saved, skipped: !!dup?.skipped };
    } catch (err) {
      if (!(err instanceof MemoryRaceError)) throw err;
    }
  }
}

export function duplicateMessage(similar: DuplicateCheck['similar'], formatDate: (iso: string) => string): string {
  return [
    `비슷한 기억이 최근 ${DUP_WINDOW_MS / 86_400_000}일 안에 있거나(뜻 점수 ${DUP_MIN_SIM} 이상) 비슷한 열린 할 일이 있어(할 일끼리는 ${DUP_MIN_SIM_OPEN_ACTION} 이상) 저장하지 않았어요:`,
    ...similar.map(({ memory: m, sim }) => `#${m.id} ${m.kind} ${formatDate(m.created_at)} (점수 ${sim.toFixed(3)}): ${m.content}`),
    '같은 내용이면 그대로 두세요(이미 저장돼 있어요). 내용이 바뀌었으면 supersedes에 그 번호를 넣어 다시 저장하고, 정말 다른 사실이면 allow_similar: true로 다시 저장하세요.',
  ].join('\n');
}
