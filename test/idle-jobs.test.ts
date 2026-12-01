import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { clearNothingNext, noteNothingNext, type ConsolidateReport } from '../src/memory/consolidate-notice.ts';
import { closesWithNothingNext } from '../src/store/open-questions.ts';
import { runIdleJobs } from '../src/idle/idle-jobs.ts';
import { IDLE_ACTOR, readWorkCheckSettings, runWorkChecks, WORK_CHECK_DEFAULTS } from '../src/idle/work-checks.ts';
import type { Store } from '../src/store/store.ts';
import { noteChildrenDoneDecided } from '../src/workspace/children-done.ts';
import { say, talk, tempStore } from './helpers.ts';

const MIN = 60_000;
const okReport = (s: Store): Promise<ConsolidateReport> => Promise.resolve({ at: new Date().toISOString(), ok: true, text: '보고', fromLogId: 0, throughLogId: s.logAfter(0).at(-1)!.id });

test('idle jobs: consolidation after 30 quiet minutes with 60 waiting, nothing while talk goes on', async () => {
  const s = tempStore();
  const now = Date.now();
  talk(s, 61, now - 5 * MIN);
  const calls: string[] = [];
  const deps = { now, dirs: [], consolidate: async (st: Store) => (calls.push('consolidate'), okReport(st)) };
  assert.match((await runIdleJobs(s, deps)).join(), /할 일 없음 \(대화 멈춘 지 5분, 정리 대기 61건\)/);
  assert.match((await runIdleJobs(s, { ...deps, now: now + 6 * MIN })).join(), /할 일 없음/, '11 minutes quiet: no board rewrite any more');
  assert.deepEqual(calls, []);
  assert.deepEqual(await runIdleJobs(s, { ...deps, now: now + 26 * MIN }), ['consolidate']);

  // A consolidation still running (another tick) is not started twice.
  s.setMeta('consolidate_job', JSON.stringify({ startedAt: new Date(now + 20 * MIN).toISOString() }));
  calls.length = 0;
  await runIdleJobs(s, { ...deps, now: now + 26 * MIN });
  assert.deepEqual(calls, []);
  // A failed one waits an hour before the next try.
  s.setMeta('consolidate_job', JSON.stringify({ startedAt: new Date(now + 20 * MIN).toISOString(), done: true, ok: false }));
  await runIdleJobs(s, { ...deps, now: now + 50 * MIN });
  assert.deepEqual(calls, []);
  await runIdleJobs(s, { ...deps, now: now + 90 * MIN });
  assert.deepEqual(calls, ['consolidate']);
  // 없으면 놓치는 실수: 모든 구독이 사용량 정지 장치에 걸렸는데 정리를 띄워 실패로 남기거나(한 시간 기다림), 풀린 뒤에도 안 돈다.
  calls.length = 0;
  s.setMeta('consolidate_job', JSON.stringify({ startedAt: new Date(now + 20 * MIN).toISOString(), done: true, ok: true }));
  assert.deepEqual(await runIdleJobs(s, { ...deps, now: now + 95 * MIN, consolidateAccountFree: () => false }), ['consolidate-waits-usage']);
  assert.deepEqual(calls, []);
  assert.deepEqual(await runIdleJobs(s, { ...deps, now: now + 100 * MIN, consolidateAccountFree: () => true }), ['consolidate']);
});

// Without it, talk that never pauses 30 minutes keeps 60+ entries waiting for hours, an answer waiting on background
// work (a numbered step) would start one, or one already read by the last consolidation would start it again.
test('idle jobs: consolidation also after an answer ending with "다음 행동 및 순서: 없음", until the next prompt', async () => {
  assert.equal(closesWithNothingNext('답\n\n다음 행동 및 순서: 없음'), true);
  assert.equal(closesWithNothingNext('답\n\n**다음 행동 및 순서:** 없음.'), true);
  assert.equal(closesWithNothingNext('답\n\n다음 행동 및 순서:\n없음'), true);
  assert.equal(closesWithNothingNext('답\n\n다음 행동 및 순서:\n1. 업무3(소개페이지) 결과 기다리기 (끝나면 비서가 알려 드려요)'), false);
  assert.equal(closesWithNothingNext('설명만 드려요.'), false);

  const s = tempStore();
  const now = Date.now();
  talk(s, 61, now - 2 * MIN);
  const calls: string[] = [];
  const deps = { now, dirs: [], consolidate: async (st: Store) => (calls.push('consolidate'), okReport(st)) };
  // Waiting on background work: not settled, nothing starts while talk is 2 minutes old.
  say(s, 'a', 'assistant', '띄웠어요.\n\n다음 행동 및 순서:\n1. 업무3(소개페이지) 결과 기다리기');
  noteNothingNext(s, 'a', '띄웠어요.\n\n다음 행동 및 순서:\n1. 업무3(소개페이지) 결과 기다리기');
  await runIdleJobs(s, deps);
  assert.deepEqual(calls, []);
  // A "없음" answer, then a new prompt: talk goes on, nothing starts.
  say(s, 'a', 'assistant', '끝났어요.\n\n다음 행동 및 순서: 없음');
  noteNothingNext(s, 'a', '끝났어요.\n\n다음 행동 및 순서: 없음');
  clearNothingNext(s);
  await runIdleJobs(s, deps);
  assert.deepEqual(calls, []);
  // A "없음" answer with no prompt after it: started, and named in the log line.
  say(s, 'a', 'assistant', '정했어요.\n\n다음 행동 및 순서: 없음');
  noteNothingNext(s, 'a', '정했어요.\n\n다음 행동 및 순서: 없음');
  assert.deepEqual(await runIdleJobs(s, deps), ['consolidate (after-nothing-next)']);
  // That answer is read now: with 60 waiting again it does not start another.
  s.markConsolidated(s.logAfter(0).at(-1)!.id);
  talk(s, 61, now);
  calls.length = 0;
  await runIdleJobs(s, deps);
  assert.deepEqual(calls, []);
});

// 없으면 놓치는 실수: Stop 훅이 돌지 못한 세션(강제 종료)의 열린 턴 표시가 DB meta에 끝없이 쌓인다.
test('idle jobs: the open-turn mark of a session quiet for a week is dropped, a recent one kept', async () => {
  const s = tempStore();
  const now = Date.now();
  talk(s, 1, now - 8 * 24 * 60 * MIN);
  s.setMeta('answer_turn_open:talk', JSON.stringify({ id: 't-old', at: new Date(now - 8 * 24 * 60 * MIN).toISOString() }));
  say(s, 'recent', 'user', '말');
  s.setMeta('answer_turn_open:recent', JSON.stringify({ id: 't-new', at: new Date(now).toISOString() }));
  await runIdleJobs(s, { now, dirs: [], consolidate: okReport });
  assert.equal(s.getMeta('answer_turn_open:talk'), undefined);
  assert.ok(s.getMeta('answer_turn_open:recent'));
});

// 없으면 놓치는 실수: 진행·사용자 차례인 채 오래 이력이 없는 업무를 아무도 모르거나 같은 멈춤을 쉬는 시간마다 다시 알리고, 연달아 실패하는 반복 업무가
// 알림 없이 계속 돌거나, 사용자가 다시 돌리게 한 뒤에도 옛 실패로 곧바로 다시 멈춘다. 묶음 행(누가 하는지 없음)은 하위가 이력을 맡아 빼고 본다.
test('work checks: a stalled work is told once per stall, a work failing in a row is told and set to the user\'s turn', () => {
  const s = tempStore();
  const told: string[] = [];
  const notify = (n: { source: string; title: string; dedupeKey: string }) => (told.includes(n.dedupeKey) ? false : (told.push(n.dedupeKey), true));
  const settings = { stalledHours: { 진행: 24, '사용자 차례': 72 }, failStreak: 3 };
  const going = s.createWork({ title: '조사', executor: 'run-job', status: '진행' }).work.id;
  s.createWork({ title: '묶음', status: '진행' });
  const run = s.createWork({ title: '매일 글 올리기', executor: '외부 프로그램', status: '운영 중' }).work.id;
  const now = Date.now();
  assert.deepEqual(runWorkChecks(s, { now, settings, notify }), [], 'nothing stalled yet');
  const later = now + 25 * 3_600_000;
  assert.deepEqual(runWorkChecks(s, { now: later, settings, notify }), [`work-stall#${going}`], '24 hours with no row: told; 운영 중 and a group row are no stall');
  assert.deepEqual(runWorkChecks(s, { now: later, settings, notify }), [], 'the same stall is not told twice');

  for (const kind of ['회차', '실패', '실패'] as const) s.updateWork(run, { event: { kind, text: kind } });
  assert.deepEqual(runWorkChecks(s, { now, settings, notify }), [], 'two failures in a row: not yet');
  s.updateWork(run, { event: { kind: '실패', text: '로그인 만료' } });
  assert.deepEqual(runWorkChecks(s, { now, settings, notify }), [`work-failing#${run}`]);
  assert.equal(s.getWork(run)?.status, '사용자 차례');
  assert.deepEqual(s.unhandledWorkEvents().map((e) => [e.work_id, e.status, e.actor]), [[run, '사용자 차례', IDLE_ACTOR]], 'the change waits for the secretary');
  s.updateWork(run, { status: '운영 중' });
  assert.deepEqual(runWorkChecks(s, { now, settings, notify }), [], 'set going again: the old failures no longer count');
  assert.deepEqual(readWorkCheckSettings(path.join(path.dirname(new URL(import.meta.url).pathname), 'no-such-file.json')), WORK_CHECK_DEFAULTS);
});

// 없으면 놓치는 실수: 하위가 모두 끝났는데 진행·사용자 차례로 남은 상위 업무(묶음 행이든 담당자가 있든)를 쉬는 시간 점검이 빼고 보거나, 같은 상태를
// 쉬는 시간마다 다시 알리거나, 턴에서 이미 정한(고치거나 그대로 둔) 상위를 같은 상태로 또 알린다. 하위가 없는 묶음 행은 알리지 않는다.
test('work checks: a work whose rows under it all closed is told once per state; one a turn decided on is not', () => {
  const s = tempStore();
  const told: string[] = [];
  const notify = (n: { source: string; title: string; dedupeKey: string }) => (told.includes(n.dedupeKey) ? false : (told.push(n.dedupeKey), true));
  const settings = WORK_CHECK_DEFAULTS;
  const now = Date.now();
  const group = s.createWork({ title: '카페 열기', status: '진행' }, { steps: [{ title: '메뉴판', executor: '비서' }] });
  const own = s.createWork({ title: '이사', executor: '비서', status: '사용자 차례' }, { steps: [{ title: '계약', executor: '비서' }, { title: '청소', executor: '비서' }] });
  s.createWork({ title: '하위 없는 묶음', status: '진행' });
  assert.deepEqual(runWorkChecks(s, { now, settings, notify }), [], 'rows still open');
  s.updateWork(group.steps[0].id, { status: '완료', evidence: '대화 #900001' });
  s.updateWork(own.steps[0].id, { status: '완료', evidence: '대화 #900002' });
  s.updateWork(own.steps[1].id, { status: '취소', evidence: '대화 #900003' });
  assert.deepEqual(runWorkChecks(s, { now, settings, notify }).sort(), [`work-children-done#${group.work.id}`, `work-children-done#${own.work.id}`].sort());
  assert.deepEqual(runWorkChecks(s, { now, settings, notify }), [], 'the same state is not told twice');
  // A new state (the work set going) is told again, unless a turn decided on it in that state.
  s.updateWork(own.work.id, { status: '진행' });
  noteChildrenDoneDecided(s, [own.work.id]);
  assert.deepEqual(runWorkChecks(s, { now, settings, notify }), [], 'decided in a turn');
  s.updateWork(group.work.id, { status: '미룸', condition: '개업일이 정해지면' });
  s.updateWork(group.work.id, { status: '진행' });
  assert.deepEqual(runWorkChecks(s, { now, settings, notify }), [`work-children-done#${group.work.id}`]);
});
