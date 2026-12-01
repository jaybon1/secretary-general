/**
 * The list-first check of the memory consolidation (the user's call, 2026-11-26): the same talk read twice loses different
 * decisions, and a list the program shows first reads as the whole list. Since 2026-12-01 (the user's call) it is the
 * consolidation's one look for missed decisions, and only at the user's words the answer tool did not deal with in their
 * turn (store/structured-messages.ts composedUserRows: the secretary said there what each one left). So for each batch
 * with such words:
 *
 * 1. the consolidation first lists, by itself, the decisions in those words that answer no labelled question (said in
 *    words, taken by the secretary on its own, to-dos): own cells D1, D2…;
 * 2. only then the program adds a cell per labelled question each answer row picked ("#1234: V, W, X…"), and a cell per
 *    short go-ahead said in words after a recommendation (memory/missed-answers.ts labelAnswers): cells L1, L2…;
 * 3. every cell is filled with the candidate it was saved as (C3), or why no memory (asked back, a one-off go-ahead,
 *    already in a live memory, changed by a later decision), or "the same as" another cell;
 * 4. the batch cannot be marked consolidated while a cell is empty (mcp/memory-tools.ts mark_consolidated).
 *
 * All within the same session and its tool calls: no model call more.
 */
import { REASON_WORDS, reasonProblem, SPOKEN_KEY, type LabelAnswer } from './missed-answers.ts';
import { ANSWER_REASON_KINDS, type AnswerReasonKind, type Store } from '../store/store.ts';

export const CELL_REASONS = [...ANSWER_REASON_KINDS, 'same_as'] as const;
export type CellReason = (typeof CELL_REASONS)[number];

export interface CellFill {
  candidate?: string;
  reason?: CellReason;
  memoryId?: number;
  sameAs?: string;
}

export interface Cell {
  key: string;
  /** own: listed by the consolidation; label: a labelled question an answer picked; spoken: a go-ahead in words. */
  kind: 'own' | 'label' | 'spoken';
  text: string;
  /** label/spoken: the answer it comes from. */
  answer?: LabelAnswer;
  label?: string;
  fill?: CellFill;
}

const CELL_KEY = /^[DL]\d+$/;
const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** One batch's cells: the batch's range (after, through], the consolidation's own list, then the program's. */
export class DecisionCells {
  readonly after: number;
  readonly through: number;
  /** The batch's user rows the answer tool did not deal with: the cells are theirs. */
  readonly rows: number[];
  private cells = new Map<string, Cell>();
  private own = 0;
  /** Whether the program's cells were added (after the first own list). */
  listed = false;

  constructor(after: number, through: number, rows: number[] = []) {
    this.after = after;
    this.through = through;
    this.rows = rows;
  }

  /** Whether the batch needs its cells listed and filled before it is marked: it has user words the answer tool did not deal with. */
  get required(): boolean {
    return this.rows.length > 0;
  }

  /** Adds the consolidation's own decisions; the first call also adds the program's cells from `answers`. */
  list(decisions: string[], answers: () => LabelAnswer[]): Cell[] {
    for (const d of decisions.map((x) => x.trim()).filter(Boolean)) {
      const key = `D${++this.own}`;
      this.cells.set(key, { key, kind: 'own', text: d });
    }
    if (!this.listed) {
      this.listed = true;
      let n = 0;
      const mine = new Set(this.rows);
      for (const a of answers().filter((x) => mine.has(x.logId))) {
        if (a.spoken) {
          const key = `L${++n}`;
          this.cells.set(key, { key, kind: 'spoken', text: clip(a.questions[SPOKEN_KEY] ?? '', 200), answer: a });
          continue;
        }
        for (const l of a.labels) {
          const key = `L${++n}`;
          this.cells.set(key, { key, kind: 'label', label: l, text: a.questions[l] ? clip(a.questions[l], 160) : '(질문 글을 이 세션에서 못 찾음: search_log(log_id)로 본다)', answer: a });
        }
      }
    }
    return [...this.cells.values()];
  }

  all(): Cell[] {
    return [...this.cells.values()];
  }

  /**
   * Fills cells; refuses the whole call (nothing filled) on a cell not in the batch, a fill with neither or both of a
   * candidate and a reason, a candidate this run never handed out, a reason whose memory is not live (or not later for
   * changed_later), a same_as pointing at no cell or itself.
   */
  fill(fills: Array<{ cell: string } & CellFill>, store: Store, known: (candidate: string) => boolean, withdrawn: (candidate: string) => boolean = () => false): string {
    const problems: string[] = [];
    for (const f of fills) {
      const key = f.cell.trim().toUpperCase();
      const c = this.cells.get(key);
      if (!CELL_KEY.test(key) || !c) {
        problems.push(`${f.cell}: 이 배치의 칸이 아니다`);
        continue;
      }
      if (!!f.candidate === !!f.reason) {
        problems.push(`${key}: candidate(후보 번호)와 reason(기억 안 함 이유) 가운데 하나만 넣는다`);
        continue;
      }
      if (f.candidate && !known(f.candidate.trim().toUpperCase())) problems.push(`${key}: 후보 ${f.candidate}는 이번 정리가 낸 적 없다(propose_memory가 준 번호를 넣는다)`);
      else if (f.candidate && withdrawn(f.candidate.trim().toUpperCase())) problems.push(`${key}: 후보 ${f.candidate}는 버린 후보다. 결정이면 저장하고, 기억하지 않을 까닭이 되묻기·한 번뿐인 승인·이미 있음·나중에 바뀜이면 그 reason을 넣는다`);
      if (f.reason === 'same_as') {
        const to = f.sameAs?.trim().toUpperCase();
        if (!to || to === key || !this.cells.has(to)) problems.push(`${key}: same_as에는 이 배치의 다른 칸 번호를 넣는다`);
      } else if (f.reason) {
        // A label cell's reason is checked against its answer row (a later decision comes after it); an own cell's against the batch's end.
        const at = c.answer ?? { logId: this.through, createdAt: store.logAround(this.through, 0, 0)[0]?.created_at ?? new Date().toISOString() };
        const p = reasonProblem(store, at, f.reason as AnswerReasonKind, f.memoryId ?? null);
        if (p) problems.push(`${key}: ${p}`);
      }
    }
    if (problems.length) return problems.join(' · ');
    for (const f of fills) {
      const key = f.cell.trim().toUpperCase();
      this.cells.get(key)!.fill = f.candidate ? { candidate: f.candidate.trim().toUpperCase() } : { reason: f.reason, memoryId: f.memoryId, sameAs: f.sameAs?.trim().toUpperCase() };
    }
    return '';
  }

  /**
   * The cells still empty, those naming a candidate dropped since (withdraw_reason: no memory, and none of the reasons
   * said why), and those whose same_as chain ends on no filled cell (a loop or an empty cell).
   */
  open(withdrawn: (candidate: string) => boolean = () => false): string[] {
    const out: string[] = [];
    for (const c of this.cells.values()) {
      if (!c.fill || (c.fill.candidate && withdrawn(c.fill.candidate))) {
        out.push(c.key);
        continue;
      }
      const seen = new Set<string>([c.key]);
      let at: Cell | undefined = c;
      while (at?.fill?.reason === 'same_as') {
        at = this.cells.get(at.fill.sameAs!);
        if (!at || seen.has(at.key)) break;
        seen.add(at.key);
      }
      if (!at?.fill || at.fill.reason === 'same_as' || (at.fill.candidate && withdrawn(at.fill.candidate))) out.push(c.key);
    }
    return out;
  }

  /**
   * The reasons to keep per answer row (store missed_answer_reasons): a row all of whose cells were left with a reason
   * (no candidate, no same_as), the first such reason, so the look back over the run does not show it again.
   */
  rowReasons(): Array<{ logId: number; reason: AnswerReasonKind; memoryId: number | null }> {
    const byRow = new Map<number, Cell[]>();
    for (const c of this.cells.values()) if (c.answer) byRow.set(c.answer.logId, [...(byRow.get(c.answer.logId) ?? []), c]);
    const out: Array<{ logId: number; reason: AnswerReasonKind; memoryId: number | null }> = [];
    for (const [logId, cells] of byRow) {
      if (!cells.every((c) => c.fill?.reason && c.fill.reason !== 'same_as')) continue;
      const f = cells[0].fill!;
      out.push({ logId, reason: f.reason as AnswerReasonKind, memoryId: f.memoryId ?? null });
    }
    return out;
  }

  /** The cells as the tool shows them. */
  lines(): string[] {
    return this.all().map((c) => {
      const where = c.answer ? `[log #${c.answer.logId}] ` : '';
      const head = c.kind === 'own' ? c.key : c.kind === 'spoken' ? `${c.key} ${where}(말로 한 답 "${clip(c.answer!.text, 60)}")` : `${c.key} ${where}${c.label}`;
      const fill = c.fill ? ` → ${c.fill.candidate ?? (c.fill.reason === 'same_as' ? `${c.fill.sameAs}과 같음` : `${REASON_WORDS[c.fill.reason as AnswerReasonKind]}${c.fill.memoryId ? ` #${c.fill.memoryId}` : ''}`)}` : '';
      return `- ${head}: ${c.text}${fill}`;
    });
  }
}
