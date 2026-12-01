/**
 * What a prompt notice asks the secretary to deal with in this turn, as one item of the turn's list (feature
 * answer-compose: the `<secretary-turn>` block numbers them, the answer tool asks what was done with each, answer-compose/
 * turn-items.ts). A notice that tells such things hands each to the sink it is given along with its own text; the text
 * stays as it is (the notices' own tags are trimmed in a later step), so a notice turned off in features.json gives no item.
 */

/** The kinds of items, each with the ways it may be dealt with (answer-compose/turn-items.ts ITEM_DOS). */
export type TurnItemKind =
  /** A finding of the last answer's checks (`<secretary-answer-check>`). */
  | 'answer-check'
  /** One of the secretary's own to-dos come due, met, seen done or to review (`<secretary-todo-due>`). */
  | 'todo-due'
  /** A row of the secretary's notices shown or waiting for the user's "seen" (`<secretary-notice>`). */
  | 'notice'
  /** Missing install items (`<secretary-setup>`). */
  | 'setup'
  /** A running task whose watcher is off (`<secretary-watch>`). */
  | 'watch'
  /** The memory consolidation's report the user asked to see (`<secretary-consolidate-report>`). */
  | 'consolidate-report'
  /** A work's history row a program wrote (a watcher, the idle jobs) that waits for the secretary (work_events.handled_at empty). */
  | 'work-event'
  /** An open work whose last open row under it closed this turn: its own status is the secretary's to decide (workspace/children-done.ts). */
  | 'work-parent'
  /** The user's answer to an open question (a pick, words after a label, a short go-ahead after a recommendation). */
  | 'user-answer';

export interface TurnItemDraft {
  kind: TurnItemKind;
  /** The same thing told again (a kept turn's second prompt, the next turn) has the same key. */
  key: string;
  /** One line for the list. */
  text: string;
  /** The memory, notice or task it is about. */
  ref?: number;
  /** A label it carries: an answer check's "[분류]", a user answer's question label. */
  label?: string;
  /** A word the answer tool holds the turn's tools against (a watcher's background id; a work history row's id). */
  arg?: string;
  /** A user answer's words as said (the Stop hook finds their conversation row by them). */
  words?: string;
}

/** Where a notice hands its items (undefined: nobody collects them, as outside the prompt hook). */
export type ItemSink = ((item: TurnItemDraft) => void) | undefined;
