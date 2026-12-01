/**
 * Topic summaries of the memory consolidation: which topics are due one (list_topics), and since when a topic's memories
 * are new to its summary. The summaries are written in a step of their own after the main run (memory/consolidate-run.ts).
 */
import { SUMMARY_MIN_MEMORIES, type Memory, type Store } from '../store/store.ts';
import { cleanTag, SUMMARY_SPLIT_TOPICS, SUMMARY_TAG, TOPIC_SPLIT, TOPIC_SQL } from '../store/tag-names.ts';

/** Topic summaries list_topics asks one consolidation run to write new at most (a topic without one; rewrites are not counted). */
export const NEW_SUMMARIES_PER_RUN = 5;
/**
 * list_topics' lines: the topics due a summary and what to do with each. A run writes NEW_SUMMARIES_PER_RUN new summaries at
 * most: splitting the secretary's topic made 25 topics without one at once, past what one run does in its time limit.
 */
export function topicLines(store: Pick<Store, 'topics' | 'newerInTopic' | 'endedInTopic' | 'getJson'>): string[] {
  let fresh = 0;
  const marks = store.getJson<TopicMarks>(TOPIC_MARKS_KEY) ?? {};
  return store
    .topics()
    .filter((t) => t.count >= SUMMARY_MIN_MEMORIES)
    .map((t) => {
      if (!t.summaryId) return `${t.topic}: 기억 ${t.count}개 · ${fresh++ < NEW_SUMMARIES_PER_RUN ? '요약 없음 → 새로 만듦' : '요약 없음 → 다음 정리에 만듦(이번 정리 몫을 넘음)'}`;
      const since = topicMark(marks, t.topic, t.summaryAt ?? '');
      const newer = store.newerInTopic(t.topic, since, SUMMARY_REWRITE_MIN).length;
      const ended = store.endedInTopic(t.topic, since, 1).length;
      const state =
        ended || newer >= SUMMARY_REWRITE_MIN
          ? `요약 #${t.summaryId} 뒤 ${ended ? '무효가 된 기억 있음' : `새 기억 ${newer}개 이상`} → 다시 씀`
          : newer
            ? `요약 #${t.summaryId} 뒤 새 기억 ${newer}개(${SUMMARY_REWRITE_MIN}개 아래) → 이번엔 둠`
            : `요약 #${t.summaryId} 최신`;
      return `${t.topic}: 기억 ${t.count}개 · ${state}`;
    });
}

/**
 * A topic summary is written again only when it has fallen behind enough (2026-11-26, the user's plan; Graphiti's saga
 * summaries, outside review S7): this many memories saved since it, or one that stopped holding since. Before, one new
 * memory rewrote the whole summary from every memory of its topic, about half of a consolidation's cost; between
 * rewrites the injection lists what came after the summary (memory/recall.ts newerNote).
 */
export const SUMMARY_REWRITE_MIN = 5;
/** Where the time each topic's summary was last brought up to date is kept (meta): written again, or kept as it was. */
export const TOPIC_MARKS_KEY = 'topic_summary_marks';
export type TopicMarks = Record<string, string>;
/** Since when a topic's memories are new to its summary: the later of the summary's time and its last "kept as it was". */
export const topicMark = (marks: TopicMarks, topic: string, summaryAt: string) => ((marks[topic] ?? '') > summaryAt ? marks[topic] : summaryAt);

/**
 * Memories of other topics that carry the topic's name as a tag: the summary step reads them beside its own topic's
 * memories. A decision saved under another topic (tags [비서, 할 일, 요약, 상황판] while the topic is "비서/상황판") changed
 * what the topic's own memories said, and the summary step saw it only when its own recall happened to hit it; the
 * summary then wrote the old state as the current one. At most this many, newest first.
 */
export const OTHER_TOPIC_MAX = 8;
/** The words a topic is found by in other topics' tags: its name, a split topic's second part only ("비서/상황판" → 상황판). */
export function topicWords(topic: string): string[] {
  const parts = topic.split(TOPIC_SPLIT).map(cleanTag).filter(Boolean);
  const words = parts.length > 1 && SUMMARY_SPLIT_TOPICS.has(parts[0]) ? parts.slice(1) : parts;
  return words.filter((w) => w !== SUMMARY_TAG && !SUMMARY_SPLIT_TOPICS.has(w));
}
/** Live memories (summaries apart) of other topics made after `after`, a tag of theirs being one of the topic's words; newest first. */
export function laterInOtherTopics(store: Store, topic: string, after: string, limit = OTHER_TOPIC_MAX): Memory[] {
  const words = topicWords(topic);
  if (!words.length) return [];
  const rows = store.db
    .prepare(
      `SELECT DISTINCT m.id, m.created_at FROM memories m JOIN memory_tags mt ON mt.memory_id = m.id JOIN tags t ON t.id = mt.tag_id
       WHERE m.valid_to IS NULL AND m.kind != 'summary' AND m.created_at > ? AND t.name IN (SELECT value FROM json_each(?))
         AND ${TOPIC_SQL('m')} != ? ORDER BY m.created_at DESC, m.id DESC LIMIT ?`,
    )
    .all(after, JSON.stringify(words), cleanTag(topic), limit) as Array<{ id: number }>;
  return rows.map((r) => store.getMemory(r.id)).filter((m): m is Memory => !!m);
}
/** The summary step's section of them: a heading saying what they are and that the later memory wins, then the lines. */
export function otherTopicSection(memories: Memory[], topic: string, topicLatestAt: string, format: (m: Memory) => string): string {
  if (!memories.length) return '';
  const words = topicWords(topic).map((w) => `'${w}'`).join('·');
  return [
    `\n다른 주제의 나중 기억 ${memories.length}개(태그에 ${words}이 든 다른 주제의 살아 있는 기억, 새것부터 최대 ${OTHER_TOPIC_MAX}개). 이 주제의 기억과 어긋나면 나중 기억이 지금 상태다. 나중 기억이 바꾼 옛 값(목록·이름·개수 등)은 요약의 현재 상태·핵심 결정에 지금 값처럼 쓰지 않고, 쓸 때는 "…였다가 …로 바뀜"으로 바뀐 것과 함께 쓴다:`,
    ...memories.map((m) => `${format(m)}${m.created_at > topicLatestAt ? ' (이 주제의 마지막 기억보다 나중)' : ''}`),
  ].join('\n');
}
