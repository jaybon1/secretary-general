/**
 * 작업 공간(workspaces)을 DB에 읽고 쓰는 함수들. 공간에 맡긴 업무는 works(store/works.ts)의 행이다.
 * Store(store/store.ts)가 이 함수들을 묶어 메서드로 내놓는다.
 */
import type { DatabaseSync } from 'node:sqlite';
import { nowIso } from '../core/kst-time.ts';

export const WORKSPACE_KINDS = ['quick', 'solo', 'team'] as const;
export type WorkspaceKind = (typeof WORKSPACE_KINDS)[number];

/** A reusable folder the secretary hands work to: the shared quick folder, a solo worker, or a team. */
export interface Workspace {
  id: number;
  kind: WorkspaceKind;
  name: string;
  title: string;
  purpose: string;
  folder: string;
  /** Comma-separated role names; empty unless kind is 'team'. */
  agents: string;
  created_at: string;
  updated_at: string;
  /** Set once the workspace is retired (folder moved aside); null while it takes work. */
  archived_at: string | null;
  /** The workspace's default outside-work rules, a JSON list (store/outward.ts); null when none. */
  outward_rules: string | null;
}

export function createWorkspace(
  db: DatabaseSync,
  w: { kind: WorkspaceKind; name: string; title: string; purpose: string; folder: string; agents: string[] },
): Workspace {
  const now = nowIso();
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO workspaces (kind, name, title, purpose, folder, agents, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(w.kind, w.name, w.title, w.purpose, w.folder, w.agents.join(','), now, now);
  return getWorkspace(db, Number(lastInsertRowid)) as Workspace;
}

export function getWorkspace(db: DatabaseSync, id: number): Workspace | undefined {
  return db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as Workspace | undefined;
}

/** Points a workspace at its folder's new location (the secretary was moved). */
export function moveWorkspace(db: DatabaseSync, id: number, folder: string): Workspace {
  db.prepare('UPDATE workspaces SET folder = ?, updated_at = ? WHERE id = ?').run(folder, nowIso(), id);
  return getWorkspace(db, id) as Workspace;
}

/** Retires a workspace whose folder was moved aside to `folder`; its works keep pointing at it. */
export function archiveWorkspace(db: DatabaseSync, id: number, folder: string): Workspace {
  const now = nowIso();
  const { changes } = db
    .prepare('UPDATE workspaces SET folder = ?, archived_at = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL')
    .run(folder, now, now, id);
  if (!changes) throw new Error(`공간 #${id}이 없거나 이미 보관됨`);
  return getWorkspace(db, id) as Workspace;
}

export function quickWorkspace(db: DatabaseSync): Workspace | undefined {
  return db
    .prepare("SELECT * FROM workspaces WHERE kind = 'quick' AND archived_at IS NULL ORDER BY id LIMIT 1")
    .get() as Workspace | undefined;
}

/** Workspaces still taking work, most recently used first, with how many works each has handled. */
export function listWorkspaces(db: DatabaseSync): Array<Workspace & { work_count: number }> {
  return db
    .prepare(
      `SELECT w.*, (SELECT count(*) FROM works t WHERE t.workspace_id = w.id) AS work_count
       FROM workspaces w WHERE w.archived_at IS NULL ORDER BY w.updated_at DESC, w.id DESC`,
    )
    .all() as unknown as Array<Workspace & { work_count: number }>;
}
