/**
 * What one memory consolidation run wrote, counted by the program, not by the model (decided 2026-11-12: a Haiku
 * report said 33 new memories where the DB got 37, and the secretary passes the report on to the user).
 *
 * Only the consolidation's own memory server counts: run-job -Staff starts it with `--staff memory-consolidation`
 * (scripts/lib/memory-mcp.ps1), and its write tools add here (mcp/server.ts). The secretary's own server, writing at
 * the same time in a chat, is started without it, so its memories stay out. The launcher empties the tally before a
 * run and puts its line under the report (memory/consolidate-run.ts); only one consolidation runs at a time.
 */
import { transaction } from '../store/schema.ts';
import type { Store } from '../store/store.ts';
import { TALK_TODO_VERDICTS, TALK_TODO_WORDS, type TalkTodoVerdictKind } from './talk-todos.ts';

const TALLY_KEY = 'consolidate_tally';

export interface ConsolidateTally {
  /** New memories (topic summaries apart). */
  memories: number[];
  summaries: number[];
  /** Topics whose summary was kept as it was (keep_topic_summary: nothing to change). */
  summariesKept: string[];
  /** Old memories a new one replaced (supersedes). */
  superseded: number[];
  /** Memories marked untrue (forget). */
  forgotten: number[];
  /** Profile versions saved. */
  profile: number[];
  /** New memories that keep what still held in a replaced one (also in `memories`). */
  rests: number[];
  /** Candidates dropped without a verdict (judge_memory withdraw_reason), "C3: 이유" (fix C10 of the 2026-11-13 source review). */
  withdrawn: string[];
  /** judge_memory answers refused (a verdict missing, twice, outside the list): the cost of the fixed verdicts. */
  refused: number;
  /** Why the run stopped before its end (the semantic-search server did not answer, C9). */
  halted: string[];
  /** Close pairs judged again (memory/memory-pairs.ts), "P1 repeats". */
  pairs: string[];
  /** The to-dos the talk named that get_talk_todos handed the run (memory/talk-todos.ts). */
  talkTodosHanded: number[];
  /** The run's judgements of them (judge_talk_todo), the last per to-do counting. */
  talkTodos: TalkTodoVerdict[];
  /** The review rounds (memory/consolidate-review.ts): what another Haiku looked at and the problems it found. */
  reviews: ReviewRecord[];
  /** How the run answered each problem the review found: "R1 fixed" or "R2 not: <why>". */
  reviewAnswers: string[];
  /** Memories the run made live again after the review (review_fix restore). */
  restored: number[];
  /** How the run filled each to-do close cell: "#1234 닫음(done)" or "#1234 남김: <why>" (the evaluation reads it). */
  todoCells: string[];
}

/** One review round: its scope, how many items, the problems as "R1 [M2843] 문제: …", its cost and time, or why it failed. */
export interface ReviewRecord {
  scope: string;
  items: number;
  problems: string[];
  costUsd: number | null;
  ms: number;
  error?: string;
}

export interface TalkTodoVerdict {
  id: number;
  verdict: TalkTodoVerdictKind;
  reason: string;
  /** The row a done or met verdict rests on (the mark carries it). */
  logId?: number;
}

const empty = (): ConsolidateTally => ({
  memories: [],
  summaries: [],
  summariesKept: [],
  superseded: [],
  forgotten: [],
  profile: [],
  rests: [],
  withdrawn: [],
  refused: 0,
  halted: [],
  pairs: [],
  talkTodosHanded: [],
  talkTodos: [],
  reviews: [],
  reviewAnswers: [],
  restored: [],
  todoCells: [],
});

/** Before a run: nothing counted yet. */
export function startTally(store: Store): void {
  store.setJson(TALLY_KEY, empty());
}

export function readTally(store: Store): ConsolidateTally {
  return { ...empty(), ...store.getJson<Partial<ConsolidateTally>>(TALLY_KEY) };
}

/** A write the consolidation's server made (read and saved in one transaction). */
export function addToTally(store: Store, part: Partial<ConsolidateTally>): void {
  transaction(store.db, () => {
    const t = readTally(store);
    for (const k of Object.keys(part) as Array<keyof ConsolidateTally>) {
      const v = part[k];
      if (typeof v === 'number') (t[k] as number) += v;
      else (t[k] as unknown[]).push(...((v as unknown[]) ?? []));
    }
    store.setJson(TALLY_KEY, t);
  });
}

/**
 * The lines under the report: the counts, then the new memories' ids when there are any, so the secretary can find a
 * memory the model left out of its list (the 2026-11-12 model comparison: a report said 33 where 37 were saved).
 */
export function tallyLine(t: ConsolidateTally): string {
  const rests = t.rests.length ? `(그중 대체된 기억의 바뀌지 않은 나머지 ${t.rests.length}개)` : '';
  const counts =
    `[프로그램이 센 이번 정리 결과] 새 기억 ${t.memories.length}개${rests} · 대체 ${new Set(t.superseded).size}개 · 무효 ${new Set(t.forgotten).size}개 · ` +
    `판정 없이 버린 후보 ${t.withdrawn.length}개 · 주제 요약 ${t.summaries.length}개${t.summariesKept.length ? `(그대로 둔 요약 ${t.summariesKept.length}개)` : ''} · ` +
    `프로필 ${t.profile.length ? `갱신함(v${t.profile.at(-1)})` : '갱신 안 함'}`;
  const lines = [counts];
  if (t.memories.length) lines.push(`새 기억 번호: ${t.memories.map((id) => `#${id}`).join(', ')}`);
  // Why each candidate went without a verdict (C10), and why the run stopped early (C9).
  if (t.withdrawn.length) lines.push(`버린 후보: ${t.withdrawn.join(' / ')}`);
  if (t.pairs.length) lines.push(`가까운 기억 짝 다시 판정 ${t.pairs.length}개(대체한 짝 ${t.pairs.filter((p) => !p.endsWith('unrelated')).length}개)`);
  for (const h of new Set(t.halted)) lines.push(`정리 멈춤: ${h}`);
  return lines.join('\n');
}

/**
 * The to-do lines under the report, counted from the DB (the user's calls, 2026-11-24):
 * - to-dos this run made of a replaced to-do's remainder: a late run can bring back work the secretary closed meanwhile,
 *   so the secretary checks each;
 * - the run's judgements of the to-dos its talk named (judge_talk_todo), and the ones it left unjudged; a done or met one
 *   was marked on the to-do, so the secretary's to-do notice brings it up too.
 * '' when there is nothing to say.
 */
export function todoSection(store: Store, t: ConsolidateTally): string {
  const lines: string[] = [];
  const restTodos = [...new Set(t.rests)].map((id) => store.getMemory(id)).filter((m) => m?.kind === 'action');
  if (restTodos.length) {
    lines.push(`나머지로 새로 생긴 할 일 ${restTodos.length}개(대체된 할 일의 바뀌지 않은 나머지, 그사이 비서가 같은 일을 닫았는지 확인):`);
    for (const m of restTodos) lines.push(`- #${m!.id} ${m!.content.replace(/\s+/g, ' ').slice(0, 100)}${m!.valid_to ? ' (이미 닫힘)' : ''}`);
  }
  const handed = [...new Set(t.talkTodosHanded)].map((id) => store.getMemory(id)).filter((m): m is NonNullable<typeof m> => !!m && m.valid_to === null);
  const last = new Map<number, TalkTodoVerdict>();
  for (const v of t.talkTodos) last.set(v.id, v);
  const judged = [...last.values()].filter((v) => handed.some((a) => a.id === v.id));
  const unjudged = handed.filter((a) => !last.has(a.id));
  if (judged.length || unjudged.length) {
    const count = (k: TalkTodoVerdictKind) => judged.filter((v) => v.verdict === k).length;
    lines.push(`대화에 나온 할 일 판단(정리 담당, 닫지 않음. 끝났을 듯·조건 채워졌을 듯은 할 일에 표시해 비서 할 일 알림으로도 간다): ${TALK_TODO_VERDICTS.map((k) => `${TALK_TODO_WORDS[k]} ${count(k)}`).join(' · ')}${unjudged.length ? ` · 판단 안 함 ${unjudged.length}` : ''}`);
    for (const v of judged.filter((x) => x.verdict !== 'waiting')) {
      const a = handed.find((x) => x.id === v.id)!;
      lines.push(`- #${v.id} ${TALK_TODO_WORDS[v.verdict]}${v.logId ? `(대화 #${v.logId})` : ''}: ${a.content.replace(/\s+/g, ' ').slice(0, 60)} — ${v.reason}`);
    }
    const waiting = judged.filter((v) => v.verdict === 'waiting');
    if (waiting.length) lines.push(`- 그대로: ${waiting.map((v) => `#${v.id}`).join(' ')}`);
    if (unjudged.length) lines.push(`- 판단 안 함: ${unjudged.map((a) => `#${a.id}`).join(' ')}`);
  }
  return lines.join('\n');
}
