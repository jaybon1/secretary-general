/**
 * A work whose rows under it have all closed (완료·취소) while it is still open (the user's call: a group row stayed at
 * 사용자 차례 after every step under it was done, and the line "the rows under it are all done" update_work printed was
 * passed over). All closed is not "the work is done": a goal may be left (미룸, 운영 중), so the program never sets its
 * status; it makes the secretary decide.
 *
 *   - In a turn: a work whose last open row closed in this turn (by update_work or by the answer tool's task: both write
 *     the same status row) goes into the turn's list (answer-compose/turn-items.ts, kind work-parent), dealt with by
 *     "update" (the same call's task changes its status, or update_work did in the turn) or "keep" (with why). Not listed when the work is closed already or
 *     its status was changed in this turn.
 *   - In the idle jobs (idle/work-checks.ts): every work going or waiting on the user with rows under it all closed is told
 *     once per state; one a turn already decided on (update or keep) in the same state is not.
 */
import type { TurnItemDraft } from '../core/turn-items.ts';
import { isClosed, workNote, type Store, type Work } from '../store/store.ts';

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

export interface ChildrenDone {
  work: Work;
  done: number;
  cancelled: number;
  /** The state the finding is about: the newest status row of the work and its rows under it. */
  state: number;
}

/** The work with every row under it closed ({done, cancelled}), or undefined: closed itself, no rows under it, one still open. */
export function childrenDone(store: Store, id: number): ChildrenDone | undefined {
  const work = store.getWork(id);
  if (!work || isClosed(work.status)) return undefined;
  const kids = store.childWorks(id);
  if (!kids.length || kids.some((k) => !isClosed(k.status))) return undefined;
  const { state } = store.db
    .prepare("SELECT coalesce(max(e.id), 0) AS state FROM work_events e JOIN works w ON w.id = e.work_id WHERE e.kind = '상태' AND (w.id = ? OR w.parent_id = ?)")
    .get(id, id) as { state: number };
  return { work, done: kids.filter((k) => k.status === '완료').length, cancelled: kids.filter((k) => k.status === '취소').length, state };
}

/** Whether the work's status was changed since `since` (ISO), its own first row (made) left out. */
export function statusChangedSince(store: Store, id: number, since: string): boolean {
  return !!store.db
    .prepare(
      `SELECT 1 FROM work_events WHERE work_id = ? AND kind = '상태' AND created_at >= ?
         AND id > (SELECT min(id) FROM work_events WHERE work_id = ?) LIMIT 1`,
    )
    .get(id, since, id);
}

/** One finding as an item line: "업무N(제목) [사용자 차례 · S 답 기다림] 하위 3개가 모두 끝났다(완료 2 · 취소 1)". */
export function childrenDoneText(c: ChildrenDone): string {
  const note = workNote(c.work);
  const counts = [c.done ? `완료 ${c.done}` : '', c.cancelled ? `취소 ${c.cancelled}` : ''].filter(Boolean).join(' · ');
  return `업무${c.work.id}(${clip(c.work.title, 20)}) [${c.work.status}${note ? ` · ${clip(note, 20)}` : ''}] 하위 ${c.done + c.cancelled}개가 모두 끝났다(${counts}). 상위 상태를 정한다(끝났으면 완료, 목표가 남았으면 미룸·운영 중 등, 그대로면 까닭)`;
}

/**
 * The turn's items: each open work a row under which closed since the turn began (`since`, ISO) and whose rows are now
 * all closed, unless its own status was changed in the turn.
 */
export function childrenDoneItems(store: Store, since: string, sink?: (item: TurnItemDraft) => void): TurnItemDraft[] {
  const parents = store.db
    .prepare(
      `SELECT DISTINCT w.parent_id AS id FROM work_events e JOIN works w ON w.id = e.work_id
        WHERE e.kind = '상태' AND e.status IN ('완료', '취소') AND e.created_at >= ? AND w.parent_id IS NOT NULL ORDER BY w.parent_id`,
    )
    .all(since) as Array<{ id: number }>;
  const out: TurnItemDraft[] = [];
  for (const { id } of parents) {
    const c = childrenDone(store, id);
    if (!c || statusChangedSince(store, id, since)) continue;
    const item: TurnItemDraft = { kind: 'work-parent', key: `work-parent:${id}`, ref: id, text: childrenDoneText(c) };
    out.push(item);
    sink?.(item);
  }
  return out;
}

/** Where the decisions a turn made on such works are kept: work id → the state decided on. */
const DECIDED_KEY = 'work_children_done_decided';

/** A turn dealt with the work's item (update or keep): its state now is decided, so the idle jobs do not tell it. */
export function noteChildrenDoneDecided(store: Store, ids: number[]): void {
  if (!ids.length) return;
  const was = store.getJson<Record<string, number>>(DECIDED_KEY) ?? {};
  const next: Record<string, number> = {};
  // Only works still in that finding are kept, so the map does not grow.
  for (const [k, v] of Object.entries(was)) if (childrenDone(store, Number(k))?.state === v) next[k] = v;
  for (const id of ids) {
    const c = childrenDone(store, id);
    if (c) next[String(id)] = c.state;
  }
  store.setJson(DECIDED_KEY, next);
}

/** Whether a turn decided on the work in the state it is in now. */
export function childrenDoneDecided(store: Store, c: ChildrenDone): boolean {
  return (store.getJson<Record<string, number>>(DECIDED_KEY) ?? {})[String(c.work.id)] === c.state;
}
