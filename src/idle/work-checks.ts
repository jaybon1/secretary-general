/**
 * The idle jobs' look at the works table (the user's call: the idle jobs find stalled works, and a repeated work that
 * fails several times in a row is told and then goes to the user's turn). No model, DB only:
 *
 *   - stalled: a work going (진행) or waiting on the user (사용자 차례) with no history row for longer than its status's
 *     hours (work-checks.json stalledHours). A group row (no executor) is left out: its steps carry its history. One
 *     notice per stall: the same last row is not told twice; a new row and a new stall are.
 *   - failing: a work going or in operation (진행·운영 중) whose last runs and failures (history kinds 회차·실패, newest
 *     first) start with failStreak failures. It is told, then set to 사용자 차례 by the idle jobs: that history row waits
 *     for the secretary (handled_at empty) and comes into a turn's list (workspace/work-events-notice.ts). A group row
 *     runs nothing and never takes 사용자 차례 (store/works.ts GROUP_USER_TURN): left out.
 *   - children done: a work going or waiting on the user (진행·사용자 차례), a group row or not, with rows under it that
 *     have all closed (완료·취소): its own status was left as it was (the user's call: a group row stayed at 사용자 차례
 *     after every step under it was done). Told once per state (the newest status row of the work and its rows under
 *     it); one a turn already decided on in that state (workspace/children-done.ts) is not. Its status is not changed:
 *     all closed is not "done" (a goal may be left).
 *
 * The thresholds are in work-checks.json beside this file, set at first to recommended values for the user to choose.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonFile } from '../core/json-file.ts';
import { formatLocal } from '../core/kst-time.ts';
import { NOTICE_SOURCE } from '../core/names.ts';
import type { Store } from '../store/store.ts';
import { lastWorkEvent } from '../store/works.ts';
import { addSecretaryNotice } from '../secretary-notices/notices.ts';
import { childrenDone, childrenDoneDecided } from '../workspace/children-done.ts';

export interface WorkCheckSettings {
  stalledHours: { 진행: number; '사용자 차례': number };
  failStreak: number;
}

/** What the checks use when the settings file is missing or a value is not a positive number. */
export const WORK_CHECK_DEFAULTS: WorkCheckSettings = { stalledHours: { 진행: 16, '사용자 차례': 48 }, failStreak: 3 };

export const WORK_CHECKS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'work-checks.json');

/** Who the history rows say made the change when the idle jobs set a failing work to the user's turn. */
export const IDLE_ACTOR = '쉬는 시간 작업';

const positive = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d);

export function readWorkCheckSettings(file = WORK_CHECKS_FILE): WorkCheckSettings {
  const raw = readJsonFile<Partial<WorkCheckSettings>>(file) ?? {};
  const d = WORK_CHECK_DEFAULTS;
  return {
    stalledHours: { 진행: positive(raw.stalledHours?.진행, d.stalledHours.진행), '사용자 차례': positive(raw.stalledHours?.['사용자 차례'], d.stalledHours['사용자 차례']) },
    failStreak: Math.trunc(positive(raw.failStreak, d.failStreak)),
  };
}

export interface WorkCheckDeps {
  now?: number;
  settings?: WorkCheckSettings;
  /** Instead of adding the row and starting its delivery (secretary-notices/notices.ts addSecretaryNotice). */
  notify?: (n: { source: string; title: string; body: string; dedupeKey: string }) => boolean;
}

/**
 * The failures a work's latest runs start with (history kinds 회차·실패, newest first), and the newest failure's row id.
 * Only rows after its last status change count: a work set going again after the user's call starts a new count.
 */
function failStreakOf(store: Store, workId: number, limit: number): { streak: number; lastId: number } {
  const rows = store.db
    .prepare(
      `SELECT id, kind FROM work_events WHERE work_id = ? AND kind IN ('회차', '실패')
         AND id > coalesce((SELECT max(id) FROM work_events WHERE work_id = ? AND kind = '상태'), 0) ORDER BY id DESC LIMIT ?`,
    )
    .all(workId, workId, limit) as Array<{ id: number; kind: string }>;
  let streak = 0;
  for (const r of rows) {
    if (r.kind !== '실패') break;
    streak++;
  }
  return { streak, lastId: rows[0]?.id ?? 0 };
}

/** One tick's look at the works; returns one word per notice added or work changed (for the idle log). */
export function runWorkChecks(store: Store, deps: WorkCheckDeps = {}): string[] {
  const now = deps.now ?? Date.now();
  const s = deps.settings ?? readWorkCheckSettings();
  const notify =
    deps.notify ?? ((n: { source: string; title: string; body: string; dedupeKey: string }) => addSecretaryNotice(store, { kind: 'notify', ...n }).added);
  const did: string[] = [];

  for (const w of store.listWorks({ status: ['진행', '운영 중'], limit: 1000 })) {
    if (w.executor === null) continue;
    const { streak, lastId } = failStreakOf(store, w.id, s.failStreak);
    if (streak < s.failStreak) continue;
    notify({
      source: NOTICE_SOURCE.workFailing,
      title: `업무${w.id}(${w.title}) ${streak}번 연달아 실패`,
      body: `업무${w.id}(${w.title})의 최근 회차가 ${streak}번 연달아 실패해 상태를 ${w.status}에서 사용자 차례로 바꿨다. get_work로 실패 이력을 보고 사용자에게 다시 돌릴지, 고칠지, 멈출지 묻는다.`,
      dedupeKey: `work-failing:${w.id}:${lastId}`,
    });
    store.updateWork(w.id, { status: '사용자 차례' }, IDLE_ACTOR);
    did.push(`work-failing#${w.id}`);
  }

  for (const w of store.listWorks({ status: ['진행', '사용자 차례'], limit: 1000 })) {
    if (w.executor === null) continue;
    const hours = s.stalledHours[w.status as '진행' | '사용자 차례'];
    const last = lastWorkEvent(store.db, w.id);
    const lastAt = last?.created_at ?? w.updated_at;
    const idleH = (now - Date.parse(lastAt)) / 3_600_000;
    if (!(idleH > hours)) continue;
    const added = notify({
      source: NOTICE_SOURCE.workStall,
      title: `업무${w.id}(${w.title}) ${w.status}인 채 ${Math.floor(idleH)}시간 이력 없음`,
      body: `업무${w.id}(${w.title}, ${w.executor})이 ${w.status}인데 ${formatLocal(lastAt)} 뒤로 이력이 없다(기준 ${hours}시간). get_work로 보고 이어 갈지, 미룸·취소로 바꿀지 본다(사용자 차례면 사용자에게 다시 묻는다).`,
      dedupeKey: `work-stall:${w.id}:${last?.id ?? 0}`,
    });
    if (added) did.push(`work-stall#${w.id}`);
  }

  for (const w of store.listWorks({ status: ['진행', '사용자 차례'], limit: 1000 })) {
    const c = childrenDone(store, w.id);
    if (!c || childrenDoneDecided(store, c)) continue;
    const kids = `하위 ${c.done + c.cancelled}개(완료 ${c.done} · 취소 ${c.cancelled})`;
    const added = notify({
      source: NOTICE_SOURCE.workChildrenDone,
      title: `업무${w.id}(${w.title}) 하위가 모두 끝났는데 ${w.status}`,
      body: `업무${w.id}(${w.title}, ${w.executor ?? '묶음'})의 ${kids}가 모두 끝났는데 상위가 ${w.status}로 남아 있다. get_work로 보고 상위 상태를 정한다(끝났으면 완료, 목표가 남았으면 미룸·운영 중 등). 사용자에게 물을 것이면 묻는다.`,
      dedupeKey: `work-children-done:${w.id}:${c.state}`,
    });
    if (added) did.push(`work-children-done#${w.id}`);
  }
  return did;
}
