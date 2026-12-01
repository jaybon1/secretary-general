/**
 * 바깥 일(되돌릴 수 없는 일: 보내기·게시·올리기·지우기·결제)의 규칙과 한 번 허용을 DB에 읽고 쓰는 함수들(사용자 결정 2026-12-01).
 * 규칙 하나는 갈래 + 대상(비우면 그 갈래 전체) → 바로/멈춤이다. 업무의 규칙은 그 업무 행 meta의 outward_rules에, 공간의 기본값은
 * workspaces.outward_rules 칸에 둔다(새 테이블 없음). 한 번 허용은 업무 행 meta의 outward_once에 두고, PreToolUse 훅(outward-gate/)이
 * 맞는 다음 한 번에 쓴다. 이 키들은 이 파일만 쓴다: create_work·update_work·마감 도구의 meta로는 바뀌지 않는다(works.ts mergeMeta).
 * 허용과 규칙 바꿈은 work_events에 '바깥 일' 갈래로 남는다. 어느 규칙이 맞는지(대상 맞추기·찾는 순서)는 outward-gate/rules.ts가 정한다.
 */
import type { DatabaseSync } from 'node:sqlite';
import { atomic } from './schema.ts';
import { addWorkEvent, OUTWARD_META_PREFIX, SECRETARY, type Work } from './works.ts';
import { nowIso } from '../core/kst-time.ts';
import type { OutwardKind, OutwardMode } from './outward-kinds.ts';

export { OUTWARD_KINDS, OUTWARD_MODES, type OutwardKind, type OutwardMode } from './outward-kinds.ts';

/** The history kind of what this file writes. */
export const OUTWARD_EVENT = '바깥 일' as const;
/** Who the history says used an allowance: the hook, not the secretary (its row is handled as written: nothing to act on). */
export const GATE_ACTOR = '바깥 일 훅';

const RULES_KEY = `${OUTWARD_META_PREFIX}rules`;
const ONCE_KEY = `${OUTWARD_META_PREFIX}once`;

export interface OutwardRule {
  kind: OutwardKind;
  /** A recipient, a domain, a repository (host/owner/repo)…; absent: the whole kind. Kept as rules.ts normalizes it. */
  target?: string;
  mode: OutwardMode;
  /** When it was set (ISO). */
  at: string;
  /** The user's words it was set on. */
  quote?: string;
}

export interface OutwardPass {
  kind: OutwardKind;
  /** null: any target of the kind, once. */
  target: string | null;
  quote: string;
  at: string;
  /** Past this (ISO) it lets nothing through. */
  until: string;
  /** Once used: when, and by which tool call (the same call seen by two hooks is let through by both). */
  used_at?: string;
  used_by?: string;
}

/** Where a rule sits: one work's row, or a workspace's defaults. */
export type RulePlace = { work: number } | { workspace: number };

const parse = <T>(text: string | null | undefined): T[] => {
  if (!text) return [];
  try {
    const v = JSON.parse(text) as unknown;
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
};

function workMeta(db: DatabaseSync, id: number): Record<string, unknown> | undefined {
  const row = db.prepare('SELECT meta FROM works WHERE id = ?').get(id) as { meta: string | null } | undefined;
  if (!row) return undefined;
  try {
    return row.meta ? (JSON.parse(row.meta) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function setWorkMetaKey(db: DatabaseSync, id: number, key: string, value: unknown[]): void {
  const meta = workMeta(db, id) ?? {};
  if (value.length) meta[key] = value;
  else delete meta[key];
  db.prepare('UPDATE works SET meta = ?, updated_at = ? WHERE id = ?').run(Object.keys(meta).length ? JSON.stringify(meta) : null, nowIso(), id);
}

/** A work's own rules (not the ones above it). */
export const workRules = (db: DatabaseSync, workId: number): OutwardRule[] => parse<OutwardRule>(JSON.stringify(workMeta(db, workId)?.[RULES_KEY] ?? []));

/** The rules in a workspace row's outward_rules ([] when none or unreadable). */
export const parseRules = (text: string | null | undefined): OutwardRule[] => parse<OutwardRule>(text);

/** A workspace's default rules. */
export function workspaceRules(db: DatabaseSync, workspaceId: number): OutwardRule[] {
  const row = db.prepare('SELECT outward_rules FROM workspaces WHERE id = ?').get(workspaceId) as { outward_rules: string | null } | undefined;
  return parse<OutwardRule>(row?.outward_rules);
}

export const rulesAt = (db: DatabaseSync, place: RulePlace): OutwardRule[] => ('work' in place ? workRules(db, place.work) : workspaceRules(db, place.workspace));

const sameSlot = (a: Pick<OutwardRule, 'kind' | 'target'>, b: Pick<OutwardRule, 'kind' | 'target'>) => a.kind === b.kind && (a.target ?? '') === (b.target ?? '');

/**
 * A rule set at a place (one per kind and target: a new mode replaces the old), or the one there taken out (`mode`
 * null). The change goes into the history of `eventWork` (the work it was decided for). Returns the rule that was there.
 */
export function putRule(
  db: DatabaseSync,
  place: RulePlace,
  rule: { kind: OutwardKind; target?: string; mode: OutwardMode | null; quote?: string },
  eventWork: number,
  text: string,
  sourceLogId?: number | null,
): OutwardRule | undefined {
  return atomic(db, () => {
    const list = rulesAt(db, place);
    const old = list.find((r) => sameSlot(r, rule));
    const rest = list.filter((r) => !sameSlot(r, rule));
    const next = rule.mode ? [...rest, { kind: rule.kind, ...(rule.target ? { target: rule.target } : {}), mode: rule.mode, at: nowIso(), ...(rule.quote ? { quote: rule.quote } : {}) }] : rest;
    if ('work' in place) setWorkMetaKey(db, place.work, RULES_KEY, next);
    else db.prepare('UPDATE workspaces SET outward_rules = ?, updated_at = ? WHERE id = ?').run(next.length ? JSON.stringify(next) : null, nowIso(), place.workspace);
    addWorkEvent(db, { workId: eventWork, kind: OUTWARD_EVENT, text, sourceLogId });
    return old;
  });
}

/** A work's one-time allowances still unused and in time (`now` ISO). */
export function openPasses(db: DatabaseSync, workId: number, now = nowIso()): OutwardPass[] {
  return parse<OutwardPass>(JSON.stringify(workMeta(db, workId)?.[ONCE_KEY] ?? [])).filter((p) => !p.used_at && p.until > now);
}

/** A one-time allowance on a work (used ones and those out of time are dropped on the way), with its history row. */
export function addPass(db: DatabaseSync, workId: number, pass: OutwardPass, text: string, sourceLogId?: number | null): void {
  atomic(db, () => {
    const now = nowIso();
    const kept = parse<OutwardPass>(JSON.stringify(workMeta(db, workId)?.[ONCE_KEY] ?? [])).filter((p) => !p.used_at && p.until > now);
    setWorkMetaKey(db, workId, ONCE_KEY, [...kept, pass]);
    addWorkEvent(db, { workId, kind: OUTWARD_EVENT, text, actor: SECRETARY, sourceLogId });
  });
}

/**
 * The first of a work's allowances `fits` takes, marked used by `toolUseId` (with a history row the hook wrote); one
 * already used by the same tool call is given again (the secretary's folder settings and a run's own settings may both
 * run the hook on one call). undefined: none fits.
 */
export function takePass(db: DatabaseSync, workId: number, fits: (p: OutwardPass) => boolean, toolUseId: string, text: (p: OutwardPass) => string, now = nowIso()): OutwardPass | undefined {
  return atomic(db, () => {
    const all = parse<OutwardPass>(JSON.stringify(workMeta(db, workId)?.[ONCE_KEY] ?? []));
    const again = toolUseId ? all.find((p) => p.used_by === toolUseId && fits(p)) : undefined;
    if (again) return again;
    const i = all.findIndex((p) => !p.used_at && p.until > now && fits(p));
    if (i < 0) return undefined;
    all[i] = { ...all[i], used_at: now, ...(toolUseId ? { used_by: toolUseId } : {}) };
    // Used ones are kept a while (the same call may come again), then dropped with the ones out of time.
    setWorkMetaKey(db, workId, ONCE_KEY, all.filter((p) => p.until > now || p === all[i]));
    db.prepare('INSERT INTO work_events (work_id, kind, status, text, actor, source_log_id, handled_at, created_at) VALUES (?, ?, NULL, ?, ?, NULL, ?, ?)').run(
      workId, OUTWARD_EVENT, text(all[i]), GATE_ACTOR, now, now,
    );
    return all[i];
  });
}

/** The open works whose session_ref is the session (refMatches-style: "bg:" and a short id, or the full id), most recently changed first. */
export function openWorksOfSession(db: DatabaseSync, matches: (ref: string | null) => boolean): Work[] {
  const rows = db.prepare("SELECT * FROM works WHERE session_ref IS NOT NULL AND status NOT IN ('완료', '취소') ORDER BY updated_at DESC, id DESC").all() as unknown as Work[];
  return rows.filter((w) => matches(w.session_ref));
}
