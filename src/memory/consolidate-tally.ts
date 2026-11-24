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
import { actionNote, type LiveAction, type Store } from '../store/store.ts';
import { formatLocal } from '../core/kst-time.ts';

const TALLY_KEY = 'consolidate_tally';

export interface ConsolidateTally {
  /** New memories (topic summaries apart). */
  memories: number[];
  summaries: number[];
  /** Old memories a new one replaced (supersedes). */
  superseded: number[];
  /** Memories marked untrue (forget). */
  forgotten: number[];
  /** Main agenda lines changed, by name. */
  agenda: string[];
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
  /** Memories whose tags were set again (the boundaries migration 21 could not tell). */
  retagged: number[];
  /** The run's judgements of the open to-dos with a condition in words (judge_text_todo), the last per to-do counting. */
  textTodos: TextTodoVerdict[];
}

export const TEXT_TODO_VERDICTS = ['met', 'waiting', 'useless'] as const;
export type TextTodoVerdictKind = (typeof TEXT_TODO_VERDICTS)[number];
const TEXT_TODO_WORDS: Record<TextTodoVerdictKind, string> = { met: '채워졌을 듯', waiting: '그대로', useless: '쓸모없을 듯' };

export interface TextTodoVerdict {
  id: number;
  verdict: TextTodoVerdictKind;
  reason: string;
}

const empty = (): ConsolidateTally => ({
  memories: [],
  summaries: [],
  superseded: [],
  forgotten: [],
  agenda: [],
  profile: [],
  rests: [],
  withdrawn: [],
  refused: 0,
  halted: [],
  pairs: [],
  retagged: [],
  textTodos: [],
});

/** The open to-dos whose condition is only words (no code checks it), oldest first. */
export function textTodos(store: Store): LiveAction[] {
  return store.liveActions().filter((a) => a.action?.cond_kind === 'text');
}

/** One line per such to-do, as get_text_todos hands them to the run. */
export function textTodoLines(list: LiveAction[]): string[] {
  return list.map((a) => `- #${a.id} [${actionNote(a.action!)} · 만든 날 ${formatLocal(a.created_at, true)}] ${a.content}`);
}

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
  const agenda = new Set(t.agenda).size;
  const rests = t.rests.length ? `(그중 대체된 기억의 바뀌지 않은 나머지 ${t.rests.length}개)` : '';
  const counts =
    `[프로그램이 센 이번 정리 결과] 새 기억 ${t.memories.length}개${rests} · 대체 ${new Set(t.superseded).size}개 · 무효 ${new Set(t.forgotten).size}개 · ` +
    `판정 없이 버린 후보 ${t.withdrawn.length}개 · 주제 요약 ${t.summaries.length}개 · 주요 현안 고친 줄 ${agenda}개 · ` +
    `프로필 ${t.profile.length ? `갱신함(v${t.profile.at(-1)})` : '갱신 안 함'}`;
  const lines = [counts];
  if (t.memories.length) lines.push(`새 기억 번호: ${t.memories.map((id) => `#${id}`).join(', ')}`);
  // Why each candidate went without a verdict (C10), and why the run stopped early (C9).
  if (t.withdrawn.length) lines.push(`버린 후보: ${t.withdrawn.join(' / ')}`);
  if (t.pairs.length || t.retagged.length) lines.push(`가까운 기억 짝 다시 판정 ${t.pairs.length}개(대체한 짝 ${t.pairs.filter((p) => !p.endsWith('unrelated')).length}개) · 태그 경계 고친 기억 ${new Set(t.retagged).size}개`);
  for (const h of new Set(t.halted)) lines.push(`정리 멈춤: ${h}`);
  return lines.join('\n');
}

/**
 * The to-do lines under the report, counted from the DB (the user's calls, 2026-11-24):
 * - to-dos this run made of a replaced to-do's remainder: a late run can bring back work the secretary closed meanwhile,
 *   so the secretary checks each;
 * - the run's judgements of the open to-dos with a condition in words (judge_text_todo), and the ones it left unjudged.
 * '' when there is nothing to say.
 */
export function todoSection(store: Store, t: ConsolidateTally): string {
  const lines: string[] = [];
  const restTodos = [...new Set(t.rests)].map((id) => store.getMemory(id)).filter((m) => m?.kind === 'action');
  if (restTodos.length) {
    lines.push(`나머지로 새로 생긴 할 일 ${restTodos.length}개(대체된 할 일의 바뀌지 않은 나머지, 그사이 비서가 같은 일을 닫았는지 확인):`);
    for (const m of restTodos) lines.push(`- #${m!.id} ${m!.content.replace(/\s+/g, ' ').slice(0, 100)}${m!.valid_to ? ' (이미 닫힘)' : ''}`);
  }
  const open = textTodos(store);
  const last = new Map<number, TextTodoVerdict>();
  for (const v of t.textTodos) last.set(v.id, v);
  const judged = [...last.values()].filter((v) => open.some((a) => a.id === v.id));
  const unjudged = open.filter((a) => !last.has(a.id));
  if (judged.length || unjudged.length) {
    const count = (k: TextTodoVerdictKind) => judged.filter((v) => v.verdict === k).length;
    lines.push(`글 조건 할 일 훑기(정리 담당 판단, 닫지 않음): ${TEXT_TODO_VERDICTS.map((k) => `${TEXT_TODO_WORDS[k]} ${count(k)}`).join(' · ')}${unjudged.length ? ` · 판단 안 함 ${unjudged.length}` : ''}`);
    for (const v of judged.filter((x) => x.verdict !== 'waiting')) {
      const a = open.find((x) => x.id === v.id)!;
      lines.push(`- #${v.id} ${TEXT_TODO_WORDS[v.verdict]}: ${a.content.replace(/\s+/g, ' ').slice(0, 60)} — ${v.reason}`);
    }
    const waiting = judged.filter((v) => v.verdict === 'waiting');
    if (waiting.length) lines.push(`- 그대로: ${waiting.map((v) => `#${v.id}`).join(' ')}`);
    if (unjudged.length) lines.push(`- 판단 안 함: ${unjudged.map((a) => `#${a.id}`).join(' ')}`);
  }
  return lines.join('\n');
}
