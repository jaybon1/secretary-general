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
import { SUMMARY_SPLIT_TOPICS, SUMMARY_TAG, tagList, topicKey } from '../store/tag-names.ts';

export const DUP_MIN_SIM = 0.85;
/**
 * A new to-do against the to-dos still open (any age: an open one is live however old): a lower bar (the user's call,
 * 2026-11-24). Two wordings of one to-do, saved by two writers within the hour, both stayed open,
 * likely below 0.85 because one was much longer. Distinct memories scored up to 0.885 in the 2026-11-05 measurement, so
 * 0.80 stops more distinct to-dos too; a stop is no loss: the writer sees the similar ones and saves anyway when it is another
 * to-do.
 */
export const DUP_MIN_SIM_OPEN_ACTION = 0.8;
/** Background consolidation reads conversation up to a day or two old; three days covers its lag. */
export const DUP_WINDOW_MS = 3 * 24 * 3600 * 1000;
const SEARCH_LIMIT = 10;
/** How many hits the one search hands back: the duplicates are taken from the first SEARCH_LIMIT, the other topics' old memories from all. */
const CROSS_SEARCH_LIMIT = 30;

export interface DuplicateCheck {
  /** Highest memory id when the check started: the expectMaxId for the insert. */
  maxId: number;
  similar: Array<{ memory: Memory; sim: number }>;
  /** The semantic-search server did not answer; nothing was compared. */
  skipped: boolean;
  /** The search's hits (for crossTopicOld). */
  hits?: Array<{ id: number; sim: number }>;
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
  const found0 = await search(tags ? `${input.content.trim()}\n${tags}` : input.content.trim(), { limit: CROSS_SEARCH_LIMIT });
  if (!found0) return { maxId, similar: [], skipped: true };
  const hits = { ...found0, hits: found0.hits.slice(0, SEARCH_LIMIT) };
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
  return { maxId, similar, skipped: false, hits: found0.hits };
}

/**
 * Old decisions, facts and preferences of another topic that a new memory may change. A decision saved under one topic
 * (tags [비서, 할 일, 요약, 상황판]) changed what a memory of another topic said (the board's section list under
 * "비서/상황판"); nothing linked them, so the old one stayed live and the other topic's summary kept the old state.
 * The duplicate check looks at the last three days only and at a bar (0.85) for the same fact; a change of an older
 * decision is less alike and may be any age. So from the same search: live memories of another topic, at least
 * CROSS_MIN_SIM alike and sharing a tag word (the topic's own tag and the summary tag apart), or CROSS_MIN_SIM_ALONE
 * alike without one. An event is left out (true for its day, nothing to replace), as are memories the new one supersedes.
 */
export const CROSS_TOPIC_KINDS: readonly string[] = ['decision', 'fact', 'preference'];
// 0.70 at first; a week of stops showed the real replacements at 0.78 and above and nearly all needless stops below it.
export const CROSS_MIN_SIM = 0.78;
export const CROSS_MIN_SIM_ALONE = 0.8;
export const CROSS_MAX = 3;

/** The words two memories' tags are compared by: every tag but the topic one, the summary tag and the split topics. */
const detailWords = (tags: readonly string[]) => tags.slice(1).filter((t) => t !== SUMMARY_TAG && !SUMMARY_SPLIT_TOPICS.has(t));

export function crossTopicOld(
  store: Pick<Store, 'getMemory' | 'tagsOf'>,
  input: { kind?: string; tags?: string[]; supersedes?: number[] },
  hits: Array<{ id: number; sim: number }>,
  max = CROSS_MAX,
): Array<{ memory: Memory; sim: number; shared: string[] }> {
  if (!input.kind || !CROSS_TOPIC_KINDS.includes(input.kind)) return [];
  const tags = tagList(input.tags);
  const topic = topicKey(tags);
  if (!topic) return [];
  // The new memory's own topic name counts as a word too: "상황판" in another topic's tags is about this one.
  const words = new Set([...detailWords(tags), ...topic.split('/').filter((w) => !SUMMARY_SPLIT_TOPICS.has(w))]);
  const replaced = new Set(input.supersedes ?? []);
  const out: Array<{ memory: Memory; sim: number; shared: string[] }> = [];
  for (const h of [...hits].sort((a, b) => b.sim - a.sim)) {
    if (h.sim < CROSS_MIN_SIM || replaced.has(h.id)) continue;
    const m = store.getMemory(h.id);
    if (!m || m.valid_to !== null || !CROSS_TOPIC_KINDS.includes(m.kind) || !m.topic || m.topic === topic) continue;
    const theirs = store.tagsOf(m.id);
    const shared = theirs.filter((t) => words.has(t) && t !== SUMMARY_TAG && !SUMMARY_SPLIT_TOPICS.has(t));
    if (!shared.length && h.sim < CROSS_MIN_SIM_ALONE) continue;
    out.push({ memory: m, sim: h.sim, shared });
    if (out.length >= max) break;
  }
  return out;
}

export function crossTopicMessage(old: ReturnType<typeof crossTopicOld>, formatDate: (iso: string) => string): string {
  return [
    '다른 주제에 이 기억이 바꿨을 수 있는 옛 결정·사실이 있어 아직 저장하지 않았어요(한 번만 묻습니다):',
    ...old.map(({ memory: m, sim, shared }) => `#${m.id} ${m.kind} [주제 ${m.topic}] ${formatDate(m.created_at)} (점수 ${sim.toFixed(3)}${shared.length ? `, 같은 태그 ${shared.join('·')}` : ''}): ${m.content}`),
    '새 기억이 그 내용을 바꾸면 supersedes에 그 번호를 넣어 다시 저장하세요(옛 기억은 이력으로 남아요). 같은 대상을 다루지만 바뀐 것이 아니면 tags에 그 주제 이름을 더해 다시 저장하고(그 주제 요약이 이 기억을 함께 봐요), 상관없으면 같은 글로 그대로 다시 저장하세요(이 확인은 같은 글에 한 번만 해요).',
  ].join('\n');
}

/** What rememberChecked did: stopped at similar memories, stopped once at another topic's old memories, or saved (`skipped` when the search server did not answer). */
export type CheckedRemember =
  | { similar: DuplicateCheck['similar'] }
  | { crossTopic: ReturnType<typeof crossTopicOld> }
  | { saved: { id: number; superseded: number[] }; skipped: boolean };

/**
 * The texts a cross-topic stop was already shown for (one server process: a chat session): saving the same text again
 * goes through, so a stop on an unrelated memory costs one call, never a lost memory.
 */
export class CrossTopicSeen {
  private seen = new Set<string>();
  private key = (content: string) => content.replace(/\s+/g, ' ').trim();
  has(content: string): boolean {
    return this.seen.has(this.key(content));
  }
  add(content: string): void {
    this.seen.add(this.key(content));
  }
}

/**
 * remember with the duplicate check, as the remember tool and the answer tool's memory actions save.
 * `search` null saves without the check. A newer memory saved between the check and the insert (the race above) makes it
 * check again; after two races in a row it saves anyway rather than loop.
 */
export async function rememberChecked(store: Store, search: SemanticSearch | null, input: NewMemory, crossSeen?: CrossTopicSeen): Promise<CheckedRemember> {
  for (let attempt = 1; ; attempt++) {
    const dup = search ? await checkDuplicates(store, search, { content: input.content, tags: input.tags, supersedes: input.supersedes, kind: input.kind }) : null;
    if (dup?.similar.length) return { similar: dup.similar };
    // Another topic's old decision it may change: shown once per text (crossSeen given: the secretary's remember).
    if (crossSeen && dup?.hits && attempt === 1 && !crossSeen.has(input.content)) {
      const cross = crossTopicOld(store, input, dup.hits);
      if (cross.length) {
        crossSeen.add(input.content);
        return { crossTopic: cross };
      }
    }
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
