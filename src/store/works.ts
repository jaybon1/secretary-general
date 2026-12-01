/**
 * 업무(works)와 그 이력(work_events)을 읽고 쓰는 함수들. 누가 하든(비서, 서브에이전트, run-job, 업무 세션, 외부 프로그램) 업무 하나가
 * 한 행이고, 계획의 단계는 그 아래 행(parent_id, 깊이 제한 없음)이다. 형제 순서는 position(1부터). 주요 현안은 main_agenda 표시 칸이다.
 * 미룸은 조건, 완료·취소는 근거가 있어야 하고, 하위가 모두 완료·취소여야 상위를 완료로 바꾼다(DB 트리거가 막고, 여기서 먼저 알아보기 쉬운
 * 말로 거절한다). 묶음 행(executor가 빈 행)은 사용자 차례가 되지 않는다(GROUP_USER_TURN). Store(store/store.ts)가 이 함수들을 묶어 메서드로 내놓는다.
 */
import type { DatabaseSync } from 'node:sqlite';
import { atomic } from './schema.ts';
import { assertNoThreat } from './injection-screen.ts';
import { userWords } from './user-title.ts';
import { formatLocal, nowIso } from '../core/kst-time.ts';
import { TOOL } from '../core/names.ts';
import type { WorkspaceKind } from './workspaces.ts';

export const WORK_STATUSES = ['할 일', '진행', '사용자 차례', '미룸', '운영 중', '완료', '취소'] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];
const CLOSED: ReadonlySet<string> = new Set(['완료', '취소']);
export const isClosed = (s: string): boolean => CLOSED.has(s);
/** The statuses of a work not finished yet. */
export const OPEN_STATUSES = WORK_STATUSES.filter((s) => !CLOSED.has(s));

/** Who does a work; none (null) is a group of works. */
export const WORK_EXECUTORS = ['비서', '서브에이전트', 'run-job', '업무 세션', '외부 프로그램'] as const;
export type WorkExecutor = (typeof WORK_EXECUTORS)[number];

/**
 * What a history row records: a status change, a report that came in, a failure, a repeated work's run, the main agenda
 * turned on or off, and outside work allowed or its rules changed (store/outward.ts).
 */
export const WORK_EVENT_KINDS = ['상태', '보고', '실패', '회차', '주요 현안', '바깥 일'] as const;
export type WorkEventKind = (typeof WORK_EVENT_KINDS)[number];
/** The kinds a caller records itself (update_work's event); 상태 and 주요 현안 are written with the change they stand for. */
export const REPORTED_EVENT_KINDS = ['보고', '실패', '회차'] as const;

/** Who writes rows: the secretary, or a program for it (a watcher). What the secretary writes is handled as it is written. */
export const SECRETARY = '비서';

export interface Work {
  id: number;
  parent_id: number | null;
  position: number;
  title: string;
  goal: string;
  status: WorkStatus;
  executor: WorkExecutor | null;
  workspace_id: number | null;
  /** A work session's work: the slug its folder is named by. */
  name: string | null;
  /** A work session's work: its folder, relative to the workspace folder. */
  output_dir: string | null;
  session_ref: string | null;
  result: string | null;
  /** Why it was closed (완료·취소): the report or conversation it rests on. */
  evidence: string | null;
  /** What brings a deferred (미룸) work back. */
  defer_condition: string | null;
  main_agenda: 0 | 1;
  /** JSON: what the run needs besides (provider, model, usage, a short note). */
  meta: string | null;
  source_log_id: number | null;
  created_at: string;
  updated_at: string;
}

export type WorkWithWorkspace = Work & { workspace_title: string | null; workspace_kind: WorkspaceKind | null; folder: string | null };

export interface WorkEvent {
  id: number;
  work_id: number;
  kind: WorkEventKind;
  status: WorkStatus | null;
  text: string;
  actor: string;
  source_log_id: number | null;
  handled_at: string | null;
  created_at: string;
}

export interface NewWork {
  title: string;
  goal?: string;
  status?: WorkStatus;
  executor?: WorkExecutor | null;
  parentId?: number | null;
  /** Where among its siblings, from 1; left out, after the last. */
  position?: number;
  workspaceId?: number | null;
  name?: string | null;
  outputDir?: string | null;
  sessionRef?: string | null;
  result?: string;
  evidence?: string;
  condition?: string;
  mainAgenda?: boolean;
  meta?: Record<string, unknown>;
  sourceLogId?: number;
}

export interface WorkPatch {
  status?: WorkStatus;
  title?: string;
  goal?: string;
  executor?: WorkExecutor | null;
  parentId?: number | null;
  position?: number;
  workspaceId?: number | null;
  name?: string | null;
  outputDir?: string | null;
  sessionRef?: string;
  result?: string;
  evidence?: string;
  condition?: string;
  mainAgenda?: boolean;
  /** Merged into meta; a key set to null is taken out. */
  meta?: Record<string, unknown>;
  sourceLogId?: number;
  /** A report, a failure or a run recorded with the change. */
  event?: { kind: (typeof REPORTED_EVENT_KINDS)[number]; text: string };
}

const SELECT = `SELECT t.*, w.title AS workspace_title, w.kind AS workspace_kind, w.folder
  FROM works t LEFT JOIN workspaces w ON w.id = t.workspace_id`;

const clean = (s: string | undefined | null) => (s ?? '').replace(/\s+/g, ' ').trim();

function screen(db: DatabaseSync, texts: Array<string | undefined | null>): void {
  const text = texts.filter(Boolean).join(' ');
  if (text) assertNoThreat(text, '업무', userWords(db));
}

/**
 * The meta keys of the outside-work rules and one-time allowances (store/outward.ts): only that file writes them, after the
 * user's words were checked; a meta patch of create_work, update_work or the answer tool that names one is refused.
 */
export const OUTWARD_META_PREFIX = 'outward_';

function mergeMeta(old: string | null, patch: Record<string, unknown> | undefined): string | null {
  if (!patch) return old;
  const guarded = Object.keys(patch).filter((k) => k.startsWith(OUTWARD_META_PREFIX));
  if (guarded.length) throw new Error(`meta의 ${guarded.join(', ')}는 바깥 일 규칙 자리라 ${TOOL.outwardGate} 도구로만 고쳐요(사용자 말을 확인한 뒤에만 바뀌게).`);
  const out: Record<string, unknown> = old ? JSON.parse(old) : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined) delete out[k];
    else out[k] = v;
  }
  return Object.keys(out).length ? JSON.stringify(out) : null;
}

/** A work's meta as an object ({} without). */
export function metaOf(w: Pick<Work, 'meta'>): Record<string, unknown> {
  try {
    return w.meta ? (JSON.parse(w.meta) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function getWork(db: DatabaseSync, id: number): WorkWithWorkspace | undefined {
  return db.prepare(`${SELECT} WHERE t.id = ?`).get(id) as WorkWithWorkspace | undefined;
}

/** The rows right under `id`, in order. */
export function childWorks(db: DatabaseSync, id: number): WorkWithWorkspace[] {
  return db.prepare(`${SELECT} WHERE t.parent_id = ? ORDER BY t.position, t.id`).all(id) as unknown as WorkWithWorkspace[];
}

/** The latest updated_at of a work and every work below it (any depth, any status); undefined when there is no such work. */
export function treeUpdatedAt(db: DatabaseSync, id: number): string | undefined {
  const row = db
    .prepare(
      `WITH RECURSIVE tree(id) AS (SELECT id FROM works WHERE id = ? UNION SELECT w.id FROM works w JOIN tree ON w.parent_id = tree.id)
       SELECT max(w.updated_at) AS at FROM works w JOIN tree ON w.id = tree.id`,
    )
    .get(id) as { at: string | null } | undefined;
  return row?.at ?? undefined;
}

/** The works a work sits under, nearest first. */
export function ancestorWorks(db: DatabaseSync, id: number): Work[] {
  const out: Work[] = [];
  const seen = new Set<number>([id]);
  let w = db.prepare('SELECT * FROM works WHERE id = ?').get(id) as Work | undefined;
  while (w?.parent_id != null && !seen.has(w.parent_id)) {
    seen.add(w.parent_id);
    w = db.prepare('SELECT * FROM works WHERE id = ?').get(w.parent_id) as Work | undefined;
    if (w) out.push(w);
  }
  return out;
}

function openChildren(db: DatabaseSync, id: number): Work[] {
  return db.prepare("SELECT * FROM works WHERE parent_id = ? AND status NOT IN ('완료', '취소') ORDER BY position, id").all(id) as unknown as Work[];
}

/** Room for one at `position` (from 1; past the end or left out: last) among `parent`'s rows, leaving `self` out; returns the place. */
function makeRoom(db: DatabaseSync, parent: number | null, position: number | undefined, self?: number): number {
  const { n } = db.prepare('SELECT coalesce(max(position), 0) AS n FROM works WHERE parent_id IS ? AND id IS NOT ?').get(parent, self ?? null) as { n: number };
  const at = position === undefined ? n + 1 : Math.min(Math.max(1, Math.trunc(position)), n + 1);
  db.prepare('UPDATE works SET position = position + 1 WHERE parent_id IS ? AND position >= ? AND id IS NOT ?').run(parent, at, self ?? null);
  return at;
}

function checkParent(db: DatabaseSync, parent: number | null | undefined, self?: number): void {
  if (parent === null || parent === undefined) return;
  const p = db.prepare('SELECT id, status FROM works WHERE id = ?').get(parent) as { id: number; status: string } | undefined;
  if (!p) throw new Error(`상위 업무 #${parent}이 없어요.`);
  if (self !== undefined && (parent === self || ancestorWorks(db, parent).some((a) => a.id === self))) throw new Error(`업무 #${self}을 자기 아래(#${parent})로 옮길 수 없어요.`);
}

/**
 * One history row. What the secretary writes is handled as it is written; a program's waits for the secretary, unless it
 * says `handled` (a regular job's run: what it has to tell goes to the secretary another way, idle/regular-jobs.ts).
 */
export function addWorkEvent(
  db: DatabaseSync,
  e: { workId: number; kind: WorkEventKind; status?: WorkStatus | null; text?: string; actor?: string; sourceLogId?: number | null; at?: string; handled?: boolean },
): WorkEvent {
  const at = e.at ?? nowIso();
  const actor = e.actor ?? SECRETARY;
  const { lastInsertRowid } = db
    .prepare('INSERT INTO work_events (work_id, kind, status, text, actor, source_log_id, handled_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(e.workId, e.kind, e.status ?? null, e.text ?? '', actor, e.sourceLogId ?? null, actor === SECRETARY || e.handled ? at : null, at);
  return db.prepare('SELECT * FROM work_events WHERE id = ?').get(Number(lastInsertRowid)) as unknown as WorkEvent;
}

/** A work's history, oldest first (the last `limit` rows when given). */
export function workEvents(db: DatabaseSync, workId: number, limit?: number): WorkEvent[] {
  const rows = db.prepare('SELECT * FROM work_events WHERE work_id = ? ORDER BY id DESC LIMIT ?').all(workId, limit ?? -1) as unknown as WorkEvent[];
  return rows.reverse();
}

/** The history rows a program wrote that still wait for the secretary (handled_at empty), oldest first, with the work's title and status. */
export function unhandledWorkEvents(db: DatabaseSync, limit = 20): Array<WorkEvent & { title: string; work_status: WorkStatus }> {
  return db
    .prepare(
      `SELECT e.*, w.title, w.status AS work_status FROM work_events e JOIN works w ON w.id = e.work_id
        WHERE e.handled_at IS NULL ORDER BY e.id LIMIT ?`,
    )
    .all(limit) as unknown as Array<WorkEvent & { title: string; work_status: WorkStatus }>;
}

/** History rows marked handled now (rows already handled keep their time); returns how many changed. */
export function handleWorkEvents(db: DatabaseSync, ids: number[], at = nowIso()): number {
  let n = 0;
  const mark = db.prepare('UPDATE work_events SET handled_at = ? WHERE id = ? AND handled_at IS NULL');
  for (const id of ids) n += Number(mark.run(at, id).changes);
  return n;
}

/** The newest history row of a work (undefined: none). */
export function lastWorkEvent(db: DatabaseSync, workId: number): WorkEvent | undefined {
  return db.prepare('SELECT * FROM work_events WHERE work_id = ? ORDER BY id DESC LIMIT 1').get(workId) as WorkEvent | undefined;
}

/**
 * A group row (no executor) does not wait on the user (the user's call): what it waits for is a row under it, and that row
 * is the one at the user's turn. A group row left at 사용자 차례 stayed stale after every step under it was done.
 */
export const GROUP_USER_TURN = '묶음 행(담당자가 빈 행)에는 사용자 차례를 쓰지 않아요. 기다리는 답이나 일은 하위 업무로 두고 그 하위를 사용자 차례로 해요.';

function problemOf(status: WorkStatus, condition: string | null, evidence: string | null): string {
  if (status === '미룸' && !clean(condition)) return '미룸은 다시 꺼낼 조건(condition)을 함께 적어요.';
  if (isClosed(status) && !clean(evidence)) return `${status}는 근거(evidence: 확인한 보고·대화 번호)를 함께 적어요.`;
  return '';
}

function insertWork(db: DatabaseSync, w: NewWork, actor: string, now: string): number {
  const title = clean(w.title);
  if (!title) throw new Error('업무 제목이 비어 있어요.');
  const status = w.status ?? '할 일';
  const problem = problemOf(status, w.condition ?? null, w.evidence ?? null);
  if (problem) throw new Error(problem);
  if (status === '사용자 차례' && (w.executor ?? null) === null) throw new Error(GROUP_USER_TURN);
  screen(db, [title, w.condition, typeof w.meta?.note === 'string' ? w.meta.note : '']);
  checkParent(db, w.parentId);
  const position = makeRoom(db, w.parentId ?? null, w.position);
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO works (parent_id, position, title, goal, status, executor, workspace_id, name, output_dir, session_ref, result, evidence,
         defer_condition, main_agenda, meta, source_log_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      w.parentId ?? null, position, title, w.goal ?? '', status, w.executor ?? null, w.workspaceId ?? null, w.name ?? null, w.outputDir ?? null,
      w.sessionRef ?? null, w.result ?? null, w.evidence ?? null, status === '미룸' ? clean(w.condition) : null, w.mainAgenda ? 1 : 0,
      mergeMeta(null, w.meta), w.sourceLogId ?? null, now, now,
    );
  const id = Number(lastInsertRowid);
  addWorkEvent(db, { workId: id, kind: '상태', status, text: '만듦', actor, sourceLogId: w.sourceLogId, at: now });
  if (w.mainAgenda) addWorkEvent(db, { workId: id, kind: '주요 현안', text: '올림', actor, sourceLogId: w.sourceLogId, at: now });
  return id;
}

/**
 * A new work, and its steps (rows under it, in the order given) in the same transaction. A work session's work also
 * touches its workspace (most recently used first).
 */
export function createWork(db: DatabaseSync, w: NewWork, opts: { steps?: Array<Omit<NewWork, 'parentId' | 'position'>>; actor?: string } = {}): { work: WorkWithWorkspace; steps: WorkWithWorkspace[] } {
  const actor = opts.actor ?? SECRETARY;
  return atomic(db, () => {
    const now = nowIso();
    const id = insertWork(db, w, actor, now);
    const steps = (opts.steps ?? []).map((s) => insertWork(db, { ...s, parentId: id }, actor, now));
    if (w.workspaceId != null) db.prepare('UPDATE workspaces SET updated_at = ? WHERE id = ?').run(now, w.workspaceId);
    return { work: getWork(db, id)!, steps: steps.map((s) => getWork(db, s)!) };
  });
}

/**
 * Only the given fields change; undefined when there is no such work. A status change, the main agenda turned on or off
 * and a reported event each leave a history row. Leaving 미룸 clears its condition and reopening clears the evidence (both
 * stay in the history); closing (완료·취소) needs evidence in the same call.
 */
export function updateWork(db: DatabaseSync, id: number, patch: WorkPatch, actor: string = SECRETARY): WorkWithWorkspace | undefined {
  return atomic(db, () => {
    const cur = db.prepare('SELECT * FROM works WHERE id = ?').get(id) as Work | undefined;
    if (!cur) return undefined;
    const now = nowIso();
    const status = patch.status ?? cur.status;
    const statusChanged = status !== cur.status;
    if (statusChanged && isClosed(status) && !clean(patch.evidence)) throw new Error(`${status}로 바꿀 때는 근거(evidence: 확인한 보고·대화 번호)를 함께 적어요.`);
    if (status === '완료') {
      const open = openChildren(db, id);
      if (open.length) throw new Error(`하위 업무가 아직 열려 있어요: ${open.map((c) => `#${c.id}(${c.title}) ${c.status}`).join(', ')}. 모두 완료·취소한 뒤 완료로 바꿔요.`);
    }
    const condition = status === '미룸' ? (patch.condition !== undefined ? clean(patch.condition) : cur.defer_condition) : null;
    const evidence = isClosed(status) ? (patch.evidence !== undefined ? patch.evidence : cur.evidence) : null;
    const problem = problemOf(status, condition, evidence);
    if (problem) throw new Error(problem);
    // Set to the user's turn, or made a group row while at it; a group row already there (made before this rule) may still
    // be changed otherwise, so the secretary can move it on.
    const executor = patch.executor !== undefined ? patch.executor : cur.executor;
    if (status === '사용자 차례' && executor === null && (statusChanged || cur.executor !== null)) throw new Error(GROUP_USER_TURN);
    const title = patch.title !== undefined ? clean(patch.title) : cur.title;
    if (!title) throw new Error('업무 제목이 비어 있어요.');
    const meta = mergeMeta(cur.meta, patch.meta);
    const metaNote = patch.meta && typeof patch.meta.note === 'string' ? patch.meta.note : '';
    screen(db, [patch.title, patch.condition, metaNote]);

    // Moving: the gap it leaves closes, room is made where it goes (positions of the others shift in this transaction).
    let parent = cur.parent_id;
    let position = cur.position;
    if (patch.parentId !== undefined || patch.position !== undefined) {
      const to = patch.parentId !== undefined ? patch.parentId : cur.parent_id;
      checkParent(db, to, id);
      db.prepare('UPDATE works SET position = position - 1 WHERE parent_id IS ? AND position > ? AND id != ?').run(cur.parent_id, cur.position, id);
      position = makeRoom(db, to, patch.position, id);
      parent = to;
    }
    // A finished or cancelled work leaves the main agenda in the same change (the user's rule, 2026-12-01: the agenda holds
    // what is still going; a closed line stayed up until the secretary asked the user and took it down).
    const closedOff = isClosed(status) && (cur.main_agenda === 1 || !!patch.mainAgenda);
    const mainAgenda = closedOff ? 0 : patch.mainAgenda === undefined ? cur.main_agenda : patch.mainAgenda ? 1 : 0;
    db.prepare(
      `UPDATE works SET parent_id = ?, position = ?, title = ?, goal = ?, status = ?, executor = ?, workspace_id = ?, name = ?, output_dir = ?,
         session_ref = ?, result = ?, evidence = ?, defer_condition = ?, main_agenda = ?, meta = ?, updated_at = ? WHERE id = ?`,
    ).run(
      parent, position, title, patch.goal ?? cur.goal, status, executor,
      patch.workspaceId !== undefined ? patch.workspaceId : cur.workspace_id, patch.name !== undefined ? patch.name : cur.name,
      patch.outputDir !== undefined ? patch.outputDir : cur.output_dir, patch.sessionRef ?? cur.session_ref, patch.result ?? cur.result,
      evidence, condition, mainAgenda, meta, now, id,
    );
    if (statusChanged) {
      const why = status === '미룸' ? condition : isClosed(status) ? evidence : '';
      addWorkEvent(db, { workId: id, kind: '상태', status, text: clean(why), actor, sourceLogId: patch.sourceLogId, at: now });
    }
    if (mainAgenda !== cur.main_agenda)
      addWorkEvent(db, { workId: id, kind: '주요 현안', text: mainAgenda ? '올림' : closedOff ? '내림(완료·취소)' : '내림', actor, sourceLogId: patch.sourceLogId, at: now });
    if (patch.event) addWorkEvent(db, { workId: id, kind: patch.event.kind, text: patch.event.text, actor, sourceLogId: patch.sourceLogId, at: now });
    if (patch.workspaceId != null) db.prepare('UPDATE workspaces SET updated_at = ? WHERE id = ?').run(now, patch.workspaceId);
    return getWork(db, id);
  });
}

/** What restoreWork puts back. */
export type WorkState = Pick<Work, 'status' | 'title' | 'goal' | 'executor' | 'session_ref' | 'result' | 'evidence' | 'defer_condition' | 'main_agenda' | 'meta'>;
export const workState = (w: Work): WorkState => ({
  status: w.status, title: w.title, goal: w.goal, executor: w.executor, session_ref: w.session_ref, result: w.result,
  evidence: w.evidence, defer_condition: w.defer_condition, main_agenda: w.main_agenda, meta: w.meta,
});

/** The fields of `before` that differ in `after`, as they were: what one change did, so taking it back leaves the rest. */
export function changedState(before: Work, after: Work): Partial<WorkState> {
  const a = workState(before);
  const b = workState(after);
  return Object.fromEntries((Object.keys(a) as Array<keyof WorkState>).filter((k) => a[k] !== b[k]).map((k) => [k, a[k]])) as Partial<WorkState>;
}

/**
 * A work's fields put back as they were (the answer tool's work action taken back: answer-compose/memory-actions.ts); only
 * the fields given change, so taking back one key leaves what another key did. The change is in the history.
 */
export function restoreWork(db: DatabaseSync, id: number, was: Partial<WorkState>, actor: string = SECRETARY): void {
  atomic(db, () => {
    const cur = db.prepare('SELECT * FROM works WHERE id = ?').get(id) as Work | undefined;
    if (!cur) return;
    const keys = (Object.keys(was) as Array<keyof WorkState>).filter((k) => k in workState(cur));
    if (!keys.length) return;
    const now = nowIso();
    db.prepare(`UPDATE works SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => was[k] ?? null), now, id);
    if (was.status !== undefined && cur.status !== was.status) addWorkEvent(db, { workId: id, kind: '상태', status: was.status, text: '마감 도구 처리 무름', actor, at: now });
    if (was.main_agenda !== undefined && cur.main_agenda !== was.main_agenda) addWorkEvent(db, { workId: id, kind: '주요 현안', text: was.main_agenda ? '올림(무름)' : '내림(무름)', actor, at: now });
  });
}

export interface WorkFilter {
  status?: WorkStatus | readonly WorkStatus[];
  /** Only works not finished (true) or only finished ones (false). */
  open?: boolean;
  mainAgenda?: boolean;
  workspaceId?: number;
  /** The rows right under a work; null: the works under none. */
  parentId?: number | null;
  executor?: WorkExecutor | null;
  limit?: number;
}

/** Most recently updated first. */
export function listWorks(db: DatabaseSync, f: WorkFilter = {}): WorkWithWorkspace[] {
  const where: string[] = [];
  const params: Array<string | number | null> = [];
  const statuses = f.status === undefined ? [] : typeof f.status === 'string' ? [f.status] : [...f.status];
  if (statuses.length) {
    where.push(`t.status IN (${statuses.map(() => '?').join(', ')})`);
    params.push(...statuses);
  }
  if (f.open !== undefined) where.push(f.open ? "t.status NOT IN ('완료', '취소')" : "t.status IN ('완료', '취소')");
  if (f.mainAgenda !== undefined) where.push(`t.main_agenda = ${f.mainAgenda ? 1 : 0}`);
  if (f.workspaceId !== undefined) {
    where.push('t.workspace_id = ?');
    params.push(f.workspaceId);
  }
  if (f.parentId !== undefined) {
    where.push('t.parent_id IS ?');
    params.push(f.parentId);
  }
  if (f.executor !== undefined) {
    where.push('t.executor IS ?');
    params.push(f.executor);
  }
  return db
    .prepare(`${SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY t.updated_at DESC, t.id DESC LIMIT ?`)
    .all(...params, f.limit ?? 20) as unknown as WorkWithWorkspace[];
}

/** The main agenda: the works it is turned on for, oldest first. */
export function mainAgendaWorks(db: DatabaseSync): WorkWithWorkspace[] {
  return db.prepare(`${SELECT} WHERE t.main_agenda = 1 ORDER BY t.id`).all() as unknown as WorkWithWorkspace[];
}

/** What a line says in brackets: a deferred work's condition, else its short note (meta.note). */
export function workNote(w: Pick<Work, 'status' | 'defer_condition' | 'meta'>): string {
  if (w.status === '미룸') return w.defer_condition ?? '';
  const note = metaOf(w).note;
  return typeof note === 'string' ? note : '';
}

/** One line per work: `- [#<id>] <제목> — <상태> (<조건·메모>) · <MM-DD> 갱신`. The date lets a reader doubt an old line. */
export function renderMainAgenda(rows: Work[]): string {
  return rows
    .map((r) => {
      const note = workNote(r);
      return `- [#${r.id}] ${r.title} — ${r.status}${note ? ` (${note})` : ''} · ${formatLocal(r.updated_at, true).slice(5)} 갱신`;
    })
    .join('\n');
}
