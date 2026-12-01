/**
 * To-do close cells of the memory consolidation: a to-do stayed open after the batch saved that it was done (the
 * consolidation judged the to-do unrelated, or never saw it among the five closest memories). So before a batch is marked
 * consolidated, the program pairs each memory of the batch that may say something was done (an event, fact, note or
 * decision whose row is in the batch: the run's own or the secretary's from the chat) with the open to-dos close in
 * meaning, one cell per to-do (T1, T2…), and the consolidation fills each: closed (how: done, dropped, merged) or still
 * open (why). mark_consolidated refuses while a cell is empty (mcp/memory-tools.ts).
 *
 * Close in meaning: the meaning vectors' dot product at TODO_MIN_SIM or more (the same vectors as the close pairs,
 * memory/memory-pairs.ts). Without vectors (semantic search off), a to-do among the word search's first TODO_WORD_TOP
 * results that shares a tag word with it (the secretary's own topic and the to-do tag apart). TODO_MIN_SIM was set on a copy of the real database: the memories made
 * over two weeks gave about two cells a day at 0.70, half again as many at 0.68, three times as many at 0.65.
 *
 * A done memory whose text names an open to-do by its number ("원인(할 일 #1234)은 고쳤다") gets a cell for it whatever
 * the score: such a to-do stayed open at a score of 0.61 on a real run.
 *
 * Two more ties by words the program can match (the user's call, 2026-11-26; to-dos that stayed open on a real run):
 * - a work number: the to-do names a work by its number ("업무 N") and a done memory of the batch says that same work finished;
 * - question labels: the to-do waits for answers to its labels ("K·L·M에 답한다") and the user's rows of the batch, in the
 *   session that asked them and after the to-do, answer every one (missed-answers.ts labelAnswers). The cell rests on a
 *   memory of the answer's turn when there is one, else on the answer row itself (closing it then forgets the to-do).
 *
 * And by the to-do's own condition (the user's call, 2026-11-27: to-dos whose text named no number stayed open while
 * their condition said what they waited for): a "question answered" condition kept as "<row>:<label>" (the row that
 * asked it, store/open-questions.ts resolveQuestionCondition) is met by a user row of the batch answering that question,
 * matched by the asking row (missed-answers.ts LabelAnswer.asked), never by the label alone: labels are given again each
 * session, so the same letter may be another question; a "task done" condition by a done memory saying that work finished.
 */
import { VECTOR_KEY } from '../semantic-search/config.ts';
import { CLOSE_KINDS, type CloseKind, type Memory, type Store } from '../store/store.ts';
import { recall } from './recall.ts';
import { statedAt } from './consolidate-verdicts.ts';
import { labelAnswers } from './missed-answers.ts';

export const TODO_DONE_KINDS = ['event', 'fact', 'note', 'decision'] as const;
export const TODO_MIN_SIM = 0.7;
export const TODO_WORD_TOP = 5;
/** The kinds a cell may be closed as: wrong (should not have been saved) is the secretary's call, not the run's. */
export const TODO_CLOSE_KINDS = CLOSE_KINDS.filter((k) => k !== 'wrong') as Exclude<CloseKind, 'wrong'>[];

export interface TodoCell {
  key: string;
  action: number;
  /** The memory of the batch that may say it was done; null for an answer row with no memory on its turn. */
  done: number | null;
  /** The vectors' dot product, or null when matched by words or by number. */
  sim: number | null;
  /** The done memory's text names the to-do by its number ("할 일 #1234"). */
  byNumber?: boolean;
  /** The to-do and the done memory name the same work number, and the memory says it finished. */
  byTask?: number;
  /** The user's row that answered every label the to-do waits for. */
  byAnswer?: { logId: number; labels: string[] };
  /** The to-do's condition met in the batch: the question (its answer row) or the work. */
  byCondition?: { kind: 'question_answered' | 'task_done'; value: string; logId?: number };
  fill?: { close: CloseKind } | { keep: string };
}

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
/** Tag words too common to tie two memories (the secretary's own topic, the to-do tag). */
const COMMON_TAG_WORDS = new Set(['비서', '할', '일', '할 일']);
const tagWords = (m: Memory) => new Set(m.tags.split(/\s+/).filter((w) => w && !COMMON_TAG_WORDS.has(w)));
/** Whether two memories share a tag word other than the common ones. */
function sharesTag(a: Memory, b: Memory): boolean {
  const words = tagWords(b);
  return [...tagWords(a)].some((w) => words.has(w));
}
const dot = (x: Float32Array, y: Float32Array) => {
  let s = 0;
  for (let k = 0; k < x.length; k++) s += x[k] * y[k];
  return s;
};

/** The work numbers a text names ("업무 N", "업무 #N", "업무N", "업무(#N)" with N in digits). */
export function taskNumbers(text: string): number[] {
  return [...new Set([...text.matchAll(/업무\s*\(?\s*#?\s*(\d+)/gu)].map((m) => Number(m[1])))];
}
/** Words that say a work finished ("끝냈다", "끝남", "완료", "마쳤다"). */
const FINISHED = /끝냈|끝났|끝남|끝내|완료|마쳤|마침/u;
/** Upper-case words that are not question labels. */
export const NOT_LABELS = new Set(['AI', 'PC', 'OK', 'DB', 'UI', 'ID', 'PR', 'QA', 'OS', 'TV', 'CI', 'MD', 'IP', 'UX', 'VM', 'PS']);
/** The question labels a to-do waits for answers to ("K(…), L(…), M(…)에 답한다"), or none when it waits for no answer. */
export function todoLabels(text: string): string[] {
  if (!/답(?:한다|하기|하면|을|해|변|이 오)/u.test(text)) return [];
  return [...new Set([...text.matchAll(/(?<![A-Za-z0-9])([A-Z]{1,2})(?![A-Za-z0-9])/gu)].map((m) => m[1]).filter((l) => !NOT_LABELS.has(l)))];
}

/**
 * The memory numbers a text names ("할 일 #1234", "#1234 끝남"), apart from a conversation row, log or commit number
 * written with its word ("대화 #1234"); the caller keeps those that are open to-dos.
 */
export function todoNumbers(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/(대화|로그|log|커밋|업무|질문)?\s*#(\d+)(?![\d.])/giu)) if (!m[1]) out.push(Number(m[2]));
  return [...new Set(out)];
}

export class TodoCells {
  readonly after: number;
  readonly through: number;
  private cells = new Map<string, TodoCell>();

  constructor(after: number, through: number) {
    this.after = after;
    this.through = through;
  }

  all(): TodoCell[] {
    return [...this.cells.values()];
  }

  /** The batch's memories that may say something was done: live, of a done kind, their row in the batch. */
  doneMemories(store: Store): Memory[] {
    const rows = Array.from({ length: Math.max(this.through - this.after, 0) }, (_, i) => this.after + 1 + i);
    const ids = [...store.memoriesFromRows(rows).values()].flat();
    return ids.map((id) => store.getMemory(id)!).filter((m) => m && m.valid_to === null && (TODO_DONE_KINDS as readonly string[]).includes(m.kind));
  }

  /** Adds a cell for each open to-do close to a done memory and said before it (one per to-do, the closest); returns the new ones. */
  async find(store: Store, backfill?: (m: Memory) => Promise<unknown>): Promise<TodoCell[]> {
    const done = this.doneMemories(store);
    const taken = new Set(this.all().map((c) => c.action));
    const open = store.listMemories({ kind: 'action', limit: 100_000 }).filter((a) => a.valid_to === null && !taken.has(a.id));
    if (!open.length) return [];
    const best = new Map<number, Omit<TodoCell, 'key' | 'action'>>();
    this.byConditions(store, open, done, best);
    this.byAnswers(store, open, best);
    if (!done.length) return this.add(best);
    let vectors = new Map(store.vectors(VECTOR_KEY).map((v) => [v.id, v.vector]));
    // The last memories saved may have no vector yet: a search makes the semantic-search server embed them first.
    const missing = done.find((d) => !vectors.has(d.id));
    if (missing && vectors.size && backfill) {
      await backfill(missing);
      vectors = new Map(store.vectors(VECTOR_KEY).map((v) => [v.id, v.vector]));
    }
    // A to-do named by its number in a done memory's text gets its cell whatever the meaning score.
    const openIds = new Set(open.map((a) => a.id));
    for (const d of done) for (const n of todoNumbers(d.content)) if (openIds.has(n) && n !== d.id && !best.has(n)) best.set(n, { done: d.id, sim: null, byNumber: true });
    // A to-do waiting on a work, and a done memory saying that work finished.
    for (const d of done) {
      if (!FINISHED.test(d.content)) continue;
      const said = Date.parse(statedAt(store, d));
      for (const n of taskNumbers(d.content))
        for (const a of open) if (!best.has(a.id) && a.id !== d.id && taskNumbers(a.content).includes(n) && Date.parse(statedAt(store, a)) <= said) best.set(a.id, { done: d.id, sim: null, byTask: n });
    }
    for (const d of done) {
      const said = Date.parse(statedAt(store, d));
      const before = open.filter((a) => a.id !== d.id && Date.parse(statedAt(store, a)) <= said);
      const vd = vectors.get(d.id);
      if (vd) {
        for (const a of before) {
          const va = vectors.get(a.id);
          if (!va) continue;
          const sim = dot(vd, va);
          if (sim >= TODO_MIN_SIM && !best.get(a.id)?.byNumber && (best.get(a.id)?.sim ?? -1) < sim) best.set(a.id, { done: d.id, sim });
        }
        continue;
      }
      // No vector (semantic search off): the to-dos the word search ranks near it, in its topic.
      const r = await recall(store, d.tags ? `${d.content}\n${d.tags}` : d.content, { budgetTokens: 100_000, semantic: null });
      const near = r.items.map((i) => i.memory).filter((m) => m.id !== d.id).slice(0, TODO_WORD_TOP);
      for (const a of before) if (!best.has(a.id) && sharesTag(a, d) && near.some((m) => m.id === a.id)) best.set(a.id, { done: d.id, sim: null });
    }
    return this.add(best);
  }

  /**
   * Cells for to-dos whose condition the batch met: a question kept by its asking row ("<row>:<label>", or "<row>" for
   * every question that row asked) answered by a user row of the batch after the to-do, or a work number a done memory
   * of the batch says finished. A condition still a bare label (not found in the open list when saved) is left out: the
   * letter alone may be another session's question.
   */
  private byConditions(store: Store, open: Memory[], done: Memory[], best: Map<number, Omit<TodoCell, 'key' | 'action'>>): void {
    const waiting = open
      .map((a) => ({ a, c: store.getAction(a.id) }))
      .filter((x): x is { a: Memory; c: NonNullable<ReturnType<Store['getAction']>> } => !!x.c?.cond_value && (x.c.cond_kind === 'question_answered' || x.c.cond_kind === 'task_done'));
    if (!waiting.length) return;
    const answers = waiting.some((x) => x.c.cond_kind === 'question_answered') ? labelAnswers(store, this.after, this.through).filter((x) => !x.spoken && x.labels.length) : [];
    for (const { a, c } of waiting) {
      if (best.has(a.id)) continue;
      if (c.cond_kind === 'question_answered') {
        const m = /^(\d+)(?::([A-Z]{1,2}))?$/.exec(c.cond_value!);
        if (!m) continue;
        const row = Number(m[1]);
        const hit = answers.find((x) => x.logId > (a.source_log_id ?? 0) && x.labels.some((l) => (x.asked[l] ?? []).some((q) => q.row === row && (!m[2] || q.label === m[2]))));
        if (!hit) continue;
        best.set(a.id, { done: this.turnMemory(store, hit.span, a.id), sim: null, byCondition: { kind: 'question_answered', value: c.cond_value!, logId: hit.logId } });
        continue;
      }
      const n = Number(c.cond_value);
      const said = Date.parse(statedAt(store, a));
      const d = done.find((x) => x.id !== a.id && FINISHED.test(x.content) && taskNumbers(x.content).includes(n) && Date.parse(statedAt(store, x)) >= said);
      if (d) best.set(a.id, { done: d.id, sim: null, byCondition: { kind: 'task_done', value: c.cond_value! } });
    }
  }

  /**
   * A memory of an answer's turn that says what came of it: another to-do saved there (asking a deferred label again) is
   * not the end of this one, and replacing by it would bury the other labels under that to-do.
   */
  private turnMemory(store: Store, span: number[], self: number): number | null {
    return (
      [...store.memoriesFromRows(span).values()].flat().find((id) => {
        const m = id === self ? undefined : store.getMemory(id);
        return !!m && m.valid_to === null && (TODO_DONE_KINDS as readonly string[]).includes(m.kind);
      }) ?? null
    );
  }

  /** Cells for to-dos whose question labels the batch's user rows all answered (same session, after the to-do). */
  private byAnswers(store: Store, open: Memory[], best: Map<number, Omit<TodoCell, 'key' | 'action'>>): void {
    const waiting = open.map((a) => ({ a, labels: todoLabels(a.content) })).filter((x) => x.labels.length && x.a.source_log_id);
    if (!waiting.length) return;
    const answers = labelAnswers(store, this.after, this.through).filter((x) => !x.spoken && x.labels.length);
    if (!answers.length) return;
    for (const { a, labels } of waiting) {
      const session = store.logAround(a.source_log_id!, 0, 0).find((r) => r.id === a.source_log_id)?.session_id;
      const mine = answers.filter((x) => x.sessionId === session && x.logId > a.source_log_id!);
      const said = new Set(mine.flatMap((x) => x.labels));
      if (!labels.every((l) => said.has(l))) continue;
      if (best.has(a.id)) continue;
      const last = mine.filter((x) => x.labels.some((l) => labels.includes(l))).at(-1)!;
      best.set(a.id, { done: this.turnMemory(store, last.span, a.id), sim: null, byAnswer: { logId: last.logId, labels } });
    }
  }

  private add(best: Map<number, Omit<TodoCell, 'key' | 'action'>>): TodoCell[] {
    const added: TodoCell[] = [];
    for (const [action, b] of [...best].sort((x, y) => x[0] - y[0])) {
      const key = `T${this.cells.size + 1}`;
      const cell: TodoCell = { key, action, ...b };
      this.cells.set(key, cell);
      added.push(cell);
    }
    return added;
  }

  /** Cells left empty whose to-do is still live (one closed meanwhile, by a verdict or another cell, needs nothing more). */
  open(store: Store): string[] {
    return this.all()
      .filter((c) => !c.fill && store.getMemory(c.action)?.valid_to === null)
      .map((c) => c.key);
  }

  /**
   * Fills cells; refuses the whole call (nothing done) on a cell not in the batch or a fill with neither or both of a
   * close and a keep reason. A close replaces the to-do by the done memory and keeps how it ended; returns what was replaced.
   */
  fill(store: Store, fills: Array<{ cell: string; close?: CloseKind; keep?: string }>): { error: string } | { closed: number[]; forgotten: number[] } {
    const problems: string[] = [];
    for (const f of fills) {
      const key = f.cell.trim().toUpperCase();
      if (!this.cells.has(key)) problems.push(`${f.cell}: 이 배치의 할 일 칸이 아니다`);
      else if (!!f.close === !!f.keep?.trim()) problems.push(`${key}: close_as(닫음)와 keep_reason(아직 열림, 그 까닭) 가운데 하나만 넣는다`);
    }
    if (problems.length) return { error: problems.join(' · ') };
    const closed: number[] = [];
    const forgotten: number[] = [];
    for (const f of fills) {
      const c = this.cells.get(f.cell.trim().toUpperCase())!;
      if (f.close) {
        // An answer with no memory on its turn: the to-do ends by itself, the answer row named as why.
        if (c.done === null) {
          const why = c.byAnswer ? `질문 ${c.byAnswer.labels.join('·')}에 답함(대화 #${c.byAnswer.logId}, 기억 정리의 할 일 칸)` : `조건 질문(${c.byCondition!.value})에 답함(대화 #${c.byCondition!.logId}, 기억 정리의 할 일 칸)`;
          if (store.forget(c.action, why, { kind: f.close, by: 'consolidation' })) forgotten.push(c.action);
        } else if (store.supersedeWith(c.action, c.done)) {
          store.setCloseKind(c.action, f.close, 'consolidation');
          closed.push(c.action);
        }
        c.fill = { close: f.close };
      } else c.fill = { keep: f.keep!.trim() };
    }
    return { closed, forgotten };
  }

  /** How the named cells were filled, a line each: "#1234 닫음(done)" or "#1234 남김: <why>" (the run's tally). */
  filled(keys: string[]): string[] {
    return keys
      .map((k) => this.cells.get(k.trim().toUpperCase()))
      .filter((c): c is TodoCell => !!c?.fill)
      .map((c) => ('close' in c.fill! ? `#${c.action} 닫음(${c.fill.close})` : `#${c.action} 남김: ${clip(c.fill!.keep, 120)}`));
  }

  lines(store: Store): string[] {
    return this.all().map((c) => {
      const a = store.getMemory(c.action);
      const d = c.done === null ? undefined : store.getMemory(c.done);
      const how = c.byNumber
        ? `기억 글에 할 일 번호 #${c.action}`
        : c.byTask !== undefined
          ? `같은 업무 ${c.byTask}가 끝났다는 기억`
          : c.byCondition
            ? c.byCondition.kind === 'question_answered'
              ? `할 일의 조건: 질문(물은 대화 #${c.byCondition.value.split(':')[0]}) 답을 받음`
              : `할 일의 조건: 업무 ${c.byCondition.value} 끝남`
          : c.byAnswer
            ? `질문 ${c.byAnswer.labels.join('·')}에 모두 답함`
            : c.sim === null
              ? '같은 주제, 단어 검색'
              : `뜻 점수 ${c.sim.toFixed(2)}`;
      const fill = c.fill ? ('close' in c.fill ? ` → 닫음(${c.fill.close})` : ` → 아직 열림: ${clip(c.fill.keep, 60)}`) : a?.valid_to ? ' → 그 사이 닫힘' : '';
      const by = d ? `끝난 듯한 기억 #${c.done} "${clip(d.content, 160)}"` : `답한 대화 [log #${c.byAnswer?.logId ?? c.byCondition?.logId}]`;
      return `- ${c.key}: 할 일 #${c.action} "${clip(a?.content ?? '', 160)}" ← ${by} (${how})${fill}`;
    });
  }
}

export const TODO_CELLS_TEXT = (lines: string[]) =>
  [
    '이 배치에서 저장한 기억과 뜻이 가까운 열린 할 일이 있어 정리 위치를 옮기지 않았다(할 일 닫기 칸):',
    ...lines,
    '칸마다 fill_todo_cells로 넣는다: 그 기억으로 할 일이 끝났으면 close_as(done 완료 · dropped 안 하기로 함 · merged 다른 기억에 합쳐짐), 아직 남았으면 keep_reason(무엇이 남았는지). 그 뒤 mark_consolidated를 다시 부른다.',
    '"할 일의 조건"으로 오른 칸은 그 할 일이 기다리던 조건이 이 배치에서 채워졌다는 뜻이다. 조건을 기다리는 것 자체가 할 일이면(답을 받는다, 끝나면 알린다) 닫고, 조건 뒤에 할 일이 따로 있으면(…되면 …한다) 그 일을 이 배치에서 했을 때만 닫는다(아니면 keep_reason에 남은 일을 적는다).',
    '"질문에 답한다" 할 일은 사용자가 질문마다 답했으면 끝난 것이다(골랐든, 되물었든, 나중으로 미뤘든). 되물음이 새 질문(다음 알파벳)으로, 미룸이 다른 할 일로 넘어갔으면 merged로 닫는다. 어디로도 이어지지 않은 질문이 있을 때만 keep_reason에 그 질문을 적는다.',
  ].join('\n');
