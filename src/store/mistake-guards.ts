/**
 * 실수 막기 장치(기능 'mistake-guards', src/mistake-guards/)가 DB에 남기는 것: 턴마다 부른 도구와 Stop 훅 검사 결과(turn_tools), 비서가 적는
 * 실수 기록(mistakes). Store(store/store.ts)가 이 함수들을 묶어 메서드로 내놓는다.
 */
import type { DatabaseSync } from 'node:sqlite';
import { nowIso } from '../core/kst-time.ts';

// ---- turn tools -------------------------------------------------------------

/**
 * One guard's catch in a turn. A Stop check on the answer (no hook) never sends the turn back (the user's call 2026-11-28):
 * block puts it into the mistakes record right away, warn waits for the next answer to set it right; both are told on the
 * next prompt (catches kept at block before that day were sent back). A PreToolUse, PostToolUse or SubagentStop hook's
 * (mistake-guards/tool-hook-hits.ts): refused the call (block) or added a note (warn), with the tool and the time. The
 * level names are kept as stored: renaming them would mean moving every stored row and this PC's levels setting.
 */
export interface GuardHit {
  check: string;
  level: 'block' | 'warn';
  hook?: 'PreToolUse' | 'PostToolUse' | 'SubagentStop';
  tool?: string;
  at?: string;
  /** What the hook read the call as, the outside-work stop's (outward-gate/hook.ts outwardDetail): its refusals are counted by it. */
  detail?: string;
  /**
   * The session a tool hook caught it in when that is not the secretary's own: 'run-job' or '업무 세션 <공간 이름>' (the
   * outside-work stop's, written straight in by addHookHit). Missing: the secretary's session.
   */
  where?: string;
  /**
   * A Stop warning, once the answer after its notice has ended (stop-guard.ts): 'fixed' when that answer set it right with a
   * "바로잡음(…)" line (the check was right), 'unfixed' when it did not (checked and found right, or let be). Missing: not
   * decided yet (no answer after the notice), or caught before the outcome was kept.
   */
  outcome?: WarnOutcome;
}

export type WarnOutcome = 'fixed' | 'unfixed';

export interface TurnTools {
  id: number;
  session_id: string;
  /** Transcript uuid of the line that started the turn (a user prompt: raw_log.message_uuid). */
  turn_uuid: string;
  tools: string[];
  guard: GuardHit[];
  created_at: string;
}

interface TurnRow {
  id: number;
  session_id: string;
  turn_uuid: string;
  tools: string;
  guard: string;
  created_at: string;
}

const turnOf = (r: TurnRow): TurnTools => ({ ...r, tools: JSON.parse(r.tools), guard: JSON.parse(r.guard) });

/** Saves (or, for the same turn written again, replaces) one turn's tool names and check results. */
export function saveTurnTools(db: DatabaseSync, t: { sessionId: string; turnUuid: string; tools: string[]; guard: GuardHit[] }): void {
  db.prepare(
    `INSERT INTO turn_tools (session_id, turn_uuid, tools, guard, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (session_id, turn_uuid) DO UPDATE SET tools = excluded.tools, guard = excluded.guard, created_at = excluded.created_at`,
  ).run(t.sessionId, t.turnUuid, JSON.stringify(t.tools), JSON.stringify(t.guard), nowIso());
}

export function turnTools(db: DatabaseSync, opts: { sessionId?: string; limit?: number } = {}): TurnTools[] {
  const rows = opts.sessionId
    ? db.prepare('SELECT * FROM turn_tools WHERE session_id = ? ORDER BY id DESC LIMIT ?').all(opts.sessionId, opts.limit ?? 50)
    : db.prepare('SELECT * FROM turn_tools ORDER BY id DESC LIMIT ?').all(opts.limit ?? 50);
  return (rows as unknown as TurnRow[]).map(turnOf);
}

/**
 * A tool hook's catch in a session with no secretary Stop hook to take the per-session file (a work session, a run-job):
 * its own row, keyed by the call (`key`, the tool_use_id) so a hook run twice for one call keeps one.
 */
export function addHookHit(db: DatabaseSync, sessionId: string, hit: GuardHit, key: string): void {
  db.prepare(`INSERT OR IGNORE INTO turn_tools (session_id, turn_uuid, tools, guard, created_at) VALUES (?, ?, '[]', ?, ?)`).run(sessionId, `hook:${key}`, JSON.stringify([hit]), nowIso());
}

/** The session a tool hook's catch came from, as list_mistakes shows it ('비서' for the secretary's own). */
export const SECRETARY_PLACE = '비서';

/**
 * One line of guardHitSummary; details: the catches by what the hook read the call as (only hits that carry one);
 * places: a tool hook's catches by the session they came from (GuardHit where, SECRETARY_PLACE when missing).
 */
export interface GuardHitCount {
  hook: string;
  check: string;
  level: 'block' | 'warn';
  n: number;
  last_at: string;
  details?: Record<string, number>;
  places?: Record<string, number>;
}

/** Per hook (Stop for the answer checks), check and level since a time: how many turns caught, and the last one. */
export function guardHitSummary(db: DatabaseSync, since: string): GuardHitCount[] {
  const rows = db.prepare(`SELECT guard, created_at FROM turn_tools WHERE guard <> '[]' AND created_at >= ?`).all(since) as unknown as Array<{ guard: string; created_at: string }>;
  const out = new Map<string, GuardHitCount>();
  for (const r of rows) {
    let hits: GuardHit[];
    try {
      hits = JSON.parse(r.guard);
    } catch {
      continue;
    }
    for (const h of hits) {
      const hook = h.hook ?? 'Stop';
      const key = `${hook}\0${h.check}\0${h.level}`;
      const at = h.at ?? r.created_at;
      const s = out.get(key) ?? { hook, check: h.check, level: h.level, n: 0, last_at: at };
      s.n++;
      if (h.detail) s.details = { ...s.details, [h.detail]: (s.details?.[h.detail] ?? 0) + 1 };
      if (h.hook) {
        const place = h.where ?? SECRETARY_PLACE;
        s.places = { ...s.places, [place]: (s.places?.[place] ?? 0) + 1 };
      }
      if (at > s.last_at) s.last_at = at;
      out.set(key, s);
    }
  }
  return [...out.values()].sort((a, b) => b.n - a.n || b.last_at.localeCompare(a.last_at));
}

/**
 * Keeps on one turn's record how its Stop warnings came out (outcome by check). Every warn hit of that check without a
 * hook gets it; a turn not recorded, or a check not on it, is left alone. Returns how many hits were marked.
 */
export function markWarnOutcomes(db: DatabaseSync, sessionId: string, turnUuid: string, outcomes: Record<string, WarnOutcome>): number {
  const row = db.prepare('SELECT id, guard FROM turn_tools WHERE session_id = ? AND turn_uuid = ?').get(sessionId, turnUuid) as { id: number; guard: string } | undefined;
  if (!row) return 0;
  let hits: GuardHit[];
  try {
    hits = JSON.parse(row.guard);
  } catch {
    return 0;
  }
  let marked = 0;
  for (const h of hits) {
    const o = outcomes[h.check];
    if (!o || h.hook || h.level !== 'warn') continue;
    h.outcome = o;
    marked++;
  }
  if (marked) db.prepare('UPDATE turn_tools SET guard = ? WHERE id = ?').run(JSON.stringify(hits), row.id);
  return marked;
}

/** One Stop warning check's catches since a time: turns caught, and of those how the answer after the notice took them. */
export interface WarnPrecision {
  check: string;
  /** Turns it caught (a check caught twice in one turn counts once). */
  caught: number;
  /** Set right by the next answer: the check was right. */
  fixed: number;
  /** Not set right: the secretary found the answer right, or let it be. */
  unfixed: number;
}

/**
 * How often each Stop warning was right since a time (the user's call: count, with no model, which warnings are worth
 * keeping). Only warnings (Stop checks at warn level); a block-level catch goes into the mistakes record at once, so it has
 * no outcome to wait for. The answer tool's refusals (kept at warn with the tool's name, mistake-guards/stop-guard.ts) are
 * counts, never set right by an answer: left out (they stay in guardHitSummary).
 * Most caught first.
 */
export function warnPrecision(db: DatabaseSync, since: string): WarnPrecision[] {
  const rows = db.prepare(`SELECT guard FROM turn_tools WHERE guard LIKE '%"warn"%' AND created_at >= ?`).all(since) as unknown as Array<{ guard: string }>;
  const out = new Map<string, WarnPrecision>();
  for (const r of rows) {
    let hits: GuardHit[];
    try {
      hits = JSON.parse(r.guard);
    } catch {
      continue;
    }
    const byCheck = new Map<string, WarnOutcome | undefined>();
    for (const h of hits) {
      if (h.hook || h.tool || h.level !== 'warn') continue;
      // 'fixed' wins over 'unfixed' within one turn; both come from the same next answer, so they agree in practice.
      const before = byCheck.get(h.check);
      byCheck.set(h.check, before === 'fixed' || h.outcome === 'fixed' ? 'fixed' : (h.outcome ?? before));
    }
    for (const [check, outcome] of byCheck) {
      const s = out.get(check) ?? { check, caught: 0, fixed: 0, unfixed: 0 };
      s.caught++;
      if (outcome === 'fixed') s.fixed++;
      else if (outcome === 'unfixed') s.unfixed++;
      out.set(check, s);
    }
  }
  return [...out.values()].sort((a, b) => b.caught - a.caught || a.check.localeCompare(b.check));
}

// ---- mistakes ---------------------------------------------------------------

/** Who found it: the user, the secretary itself, a review of a report, or a guard (hook, check script). */
export const MISTAKE_FINDERS = ['사용자', '비서', '검수', '장치'] as const;
/** Why it happened: ① no rule ② a rule not followed ③ missing information ④ a missing tool. */
export const MISTAKE_CAUSES = ['규칙 없음', '안 지킴', '정보 부족', '도구 부족'] as const;
export type MistakeFinder = (typeof MISTAKE_FINDERS)[number];
export type MistakeCause = (typeof MISTAKE_CAUSES)[number];

export interface Mistake {
  id: number;
  happened_at: string;
  session_id: string | null;
  what: string;
  /** 비서 / 업무 세션:<공간 이름> / run-job / 서브에이전트 / 상황판 */
  made_by: string;
  found_by: MistakeFinder;
  /** The group several mistakes of one kind share (e.g. "영어 답"). */
  group_name: string;
  cause: MistakeCause;
  /** Evidence conversation ids, "3146,3161". */
  log_ids: string;
  /** Where the rule is (AGENTS.md section, skill), '' when there is none. */
  rule_ref: string;
  harm: string;
  /** The guard the rule moved into (hook, script), '' while there is none. */
  guard: string;
  /** 1 when the group had happened before (counted when it is recorded, or set directly by the secretary). */
  recurred: number;
  created_at: string;
}

export interface NewMistake {
  happenedAt?: string;
  sessionId?: string;
  what: string;
  madeBy: string;
  foundBy: MistakeFinder;
  group: string;
  cause: MistakeCause;
  logIds?: number[];
  ruleRef?: string;
  harm?: string;
  guard?: string;
  /** Left out: 1 when an earlier mistake has the same group. */
  recurred?: boolean;
}

const joinIds = (xs: Array<number | string> | undefined) => (xs ?? []).map((x) => String(x).trim()).filter(Boolean).join(',');

export function recordMistake(db: DatabaseSync, m: NewMistake): Mistake {
  const what = m.what.trim();
  const group = m.group.trim();
  if (!what) throw new Error('what is empty');
  if (!group) throw new Error('group is empty');
  const t = m.happenedAt === undefined ? Date.parse(nowIso()) : Date.parse(m.happenedAt);
  if (Number.isNaN(t)) throw new Error(`happened_at is not a date: ${m.happenedAt}`);
  const at = new Date(t).toISOString();
  const before = db.prepare('SELECT count(*) AS n FROM mistakes WHERE group_name = ?').get(group) as { n: number };
  const recurred = m.recurred === undefined ? Number(before.n) > 0 : m.recurred;
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO mistakes (happened_at, session_id, what, made_by, found_by, group_name, cause, log_ids, rule_ref, harm, guard, recurred, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      at,
      m.sessionId ?? null,
      what,
      m.madeBy.trim(),
      m.foundBy,
      group,
      m.cause,
      joinIds(m.logIds),
      m.ruleRef?.trim() ?? '',
      m.harm?.trim() ?? '',
      m.guard?.trim() ?? '',
      recurred ? 1 : 0,
      nowIso(),
    );
  return getMistake(db, Number(lastInsertRowid))!;
}

/** A mistake taken back by the one that recorded it in the same turn (the answer tool's memory action dropped: answer-compose/memory-actions.ts). */
export function deleteMistake(db: DatabaseSync, id: number): boolean {
  return Number(db.prepare('DELETE FROM mistakes WHERE id = ?').run(id).changes) > 0;
}

export function getMistake(db: DatabaseSync, id: number): Mistake | undefined {
  return db.prepare('SELECT * FROM mistakes WHERE id = ?').get(id) as Mistake | undefined;
}

/** The fields a later step fills in: the group (moved to an existing one of the same kind), the guard it moved into, whether it came back. */
export function updateMistake(db: DatabaseSync, id: number, patch: { group?: string; guard?: string; recurred?: boolean; harm?: string; ruleRef?: string }): Mistake | undefined {
  const sets: string[] = [];
  const params: Array<string | number> = [];
  const set = (col: string, v: string | number) => {
    sets.push(`${col} = ?`);
    params.push(v);
  };
  if (patch.group !== undefined && patch.group.trim()) set('group_name', patch.group.trim());
  if (patch.guard !== undefined) set('guard', patch.guard.trim());
  if (patch.recurred !== undefined) set('recurred', patch.recurred ? 1 : 0);
  if (patch.harm !== undefined) set('harm', patch.harm.trim());
  if (patch.ruleRef !== undefined) set('rule_ref', patch.ruleRef.trim());
  if (sets.length) db.prepare(`UPDATE mistakes SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
  return getMistake(db, id);
}

export function listMistakes(db: DatabaseSync, opts: { group?: string; cause?: MistakeCause; limit?: number } = {}): Mistake[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (opts.group) {
    where.push('group_name = ?');
    params.push(opts.group.trim());
  }
  if (opts.cause) {
    where.push('cause = ?');
    params.push(opts.cause);
  }
  return db
    .prepare(`SELECT * FROM mistakes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY happened_at DESC, id DESC LIMIT ?`)
    .all(...params, opts.limit ?? 50) as unknown as Mistake[];
}

/** Per group: how many, how many after the first, the latest time, and whether a guard holds it now. */
export function mistakeGroups(db: DatabaseSync): Array<{ group_name: string; n: number; recurred: number; last_at: string; guarded: number }> {
  return db
    .prepare(
      `SELECT group_name, count(*) AS n, sum(recurred) AS recurred, max(happened_at) AS last_at, max(guard <> '') AS guarded
       FROM mistakes GROUP BY group_name ORDER BY n DESC, last_at DESC`,
    )
    .all() as unknown as Array<{ group_name: string; n: number; recurred: number; last_at: string; guarded: number }>;
}
