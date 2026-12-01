/**
 * The memory consolidation's look at the to-dos its talk named (the user's call, 2026-12-01, replacing the situation
 * board's to-do part and the consolidation's sweep over every to-do whose condition is only words): after the batches,
 * the run gets the live to-dos that came up in the talk it read, and says of each whether the talk shows it done, its
 * condition met, still waiting, or of no use any more. The program marks the first two as the board did (a "seems done"
 * mark, the state maybe_met), so the secretary's to-do notice brings them up (todo-summary/todo-summary.ts dueNotice);
 * nothing is closed here. Each judgement goes in the report (memory/consolidate-tally.ts).
 *
 * Came up in the talk: named by its memory number in a row of the run's range (the secretary's answers read without their
 * frame text, so the to-do summary block does not name them all), or saved from a row of it.
 */
import { personText } from '../core/prompt-sender.ts';
import { actionNote, type LiveAction, type Store } from '../store/store.ts';
import { formatLocal } from '../core/kst-time.ts';
import { withoutBoilerplate } from './boilerplate.ts';
import { todoNumbers } from './todo-cells.ts';

export const TALK_TODO_VERDICTS = ['done', 'met', 'waiting', 'useless'] as const;
export type TalkTodoVerdictKind = (typeof TALK_TODO_VERDICTS)[number];
export const TALK_TODO_WORDS: Record<TalkTodoVerdictKind, string> = { done: '끝났을 듯', met: '조건 채워졌을 듯', waiting: '그대로', useless: '쓸모없을 듯' };

/** The live to-dos (with their values) that came up in the rows (afterId, throughId], oldest first. */
export function talkTodos(store: Store, afterId: number, throughId: number): LiveAction[] {
  const rows = store.logRange(afterId, throughId);
  const named = new Set(rows.flatMap((r) => todoNumbers(r.role === 'assistant' ? withoutBoilerplate(r.content) : personText(r.content) || r.content)));
  for (const ids of store.memoriesFromRows(rows.map((r) => r.id)).values()) for (const id of ids) named.add(id);
  return store.liveActions().filter((a) => a.action && named.has(a.id));
}

/** One line per such to-do, as get_talk_todos hands them to the run. */
export function talkTodoLines(list: LiveAction[]): string[] {
  return list.map((a) => `- #${a.id} [${actionNote({ ...a.action!, review_at: null })} · 만든 날 ${formatLocal(a.created_at, true)}${a.action!.done_at ? ' · 이미 끝난 듯 표시' : ''}] ${a.content}`);
}
