// The regular jobs (src/idle/regular-jobs.ts): the list in a temp secretary folder's this-secretary.local.json, the idle
// tick that starts the due ones apart, one run's steps, the works history and the command. No model is called: the model
// step, the account pick and the process start are fakes; the program step is a fake, except one real run of the example.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  claimRegularJob,
  normalizeJob,
  parseCheckOutput,
  readRegularJobs,
  regularJobCommand,
  regularJobRecord,
  regularJobsTick,
  runCheckCommand,
  runRegularJob,
  type RegularJob,
  type RunDeps,
} from '../src/idle/regular-jobs.ts';
import { runWorkChecks } from '../src/idle/work-checks.ts';
import type { Store } from '../src/store/store.ts';
import { tempDir, tempStore } from './helpers.ts';

const MIN = 60_000;
const ROOT_OF_REPO = path.resolve(import.meta.dirname, '..');

function fixture() {
  const root = tempDir('regular-root-');
  const s = tempStore();
  const cmd = (...args: string[]) => regularJobCommand(args, s, { root, run: { stateRoot: path.join(root, 'state') } });
  return { root, s, cmd };
}

// 없으면 놓치는 실수: 정기 업무를 등록·고치기·끄기·빼기 할 때 목록 파일의 다른 키를 지우거나, 업무 장부에 행이 안 생기거나, 끄고 켜고 뺀 것이
// 업무 상태(미룸·운영 중·취소)에 안 맞거나, 쉬는 시간 작업 간격보다 짧은 주기를 받는다.
test('regular jobs command: add makes the work row, set/off/on/remove change the list and the work, other keys kept', async () => {
  const { root, s, cmd } = fixture();
  fs.writeFileSync(path.join(root, 'this-secretary.local.json'), JSON.stringify({ paths: { otherPcRoot: 'X:\\a' }, 'idle-jobs': { about: '설명' } }));
  await assert.rejects(cmd('add', 'mail', '--every', '3', '--command', 'node'), /everyMinutes는 5 이상/);
  const added = await cmd('add', 'mail', '--every', '60', '--command', 'node', '--arg', '{secretary}/check.mjs', '--arg', '--flag', '--title', '메일 확인', '--model', 'sonnet');
  assert.match(added[0], /정기 업무를 넣었어요: mail \(60분마다, 업무 #\d+\)/);
  await cmd('add', 'files', '--every', '30', '--command', 'node', '--no-work');
  await assert.rejects(cmd('add', 'mail', '--every', '60', '--command', 'node'), /이미 있는 이름/);
  const file = JSON.parse(fs.readFileSync(path.join(root, 'this-secretary.local.json'), 'utf8'));
  assert.deepEqual(file.paths, { otherPcRoot: 'X:\\a' });
  assert.equal(file['idle-jobs'].about, '설명');
  const [mail, files] = readRegularJobs(root).jobs;
  assert.deepEqual(mail.check.args, ['{secretary}/check.mjs', '--flag']);
  assert.equal(mail.model?.model, 'sonnet');
  assert.equal(files.work, undefined);
  const work = s.getWork(mail.work!)!;
  assert.deepEqual([work.status, work.executor], ['운영 중', '외부 프로그램']);

  await cmd('set', 'mail', '--every', '120', '--no-model');
  assert.deepEqual([readRegularJobs(root).jobs[0].everyMinutes, readRegularJobs(root).jobs[0].model], [120, undefined]);
  await cmd('off', 'mail');
  assert.equal(readRegularJobs(root).jobs[0].enabled, false);
  assert.equal(s.getWork(mail.work!)!.status, '미룸');
  await cmd('on', 'mail');
  assert.equal(s.getWork(mail.work!)!.status, '운영 중');
  assert.match((await cmd('list')).join('\n'), /- mail \(메일 확인\): 120분마다 · 켜짐 · 업무 #\d+ · 아직 안 돎/);
  await cmd('remove', 'mail');
  assert.deepEqual(readRegularJobs(root).jobs.map((j) => j.name), ['files']);
  assert.equal(s.getWork(mail.work!)!.status, '취소');
  // A broken entry is told and left out; the others still run.
  fs.writeFileSync(path.join(root, 'this-secretary.local.json'), JSON.stringify({ 'idle-jobs': { regularJobs: [{ name: 'ok', everyMinutes: 10, check: { command: 'x' } }, { name: 'Bad Name', everyMinutes: 10 }] } }));
  assert.deepEqual(readRegularJobs(root).jobs.map((j) => j.name), ['ok']);
  assert.match((await cmd('list')).join('\n'), /설정 문제\(이 항목은 돌지 않음\): 이름이 없거나/);
  assert.equal(normalizeJob({ name: 'a', everyMinutes: 5, check: {} }).problem, 'a: check.command(확인 명령) 없음');
});

// 없으면 놓치는 실수: 쉬는 시간 작업이 차례가 안 된 일을 돌리거나, 도는 중인 일을 겹쳐 띄우거나, 오래 걸리는 일을 기다리느라 다른 일을 막거나,
// 꺼졌거나 업무가 운영 중이 아닌 일을 돌린다. 60분 주기가 5분 틱 하나 늦게(65분) 밀리지 않아야 한다.
test('regular jobs tick: due jobs are claimed and started apart, a running one is not started twice', () => {
  const root = tempDir('regular-tick-');
  const s = tempStore();
  const w = s.createWork({ title: '정기 업무 메일', status: '운영 중', executor: '외부 프로그램' }).work;
  const jobs = [
    { name: 'mail', everyMinutes: 60, check: { command: 'node' }, work: w.id },
    { name: 'files', everyMinutes: 30, check: { command: 'node' } },
    { name: 'off', everyMinutes: 5, enabled: false, check: { command: 'node' } },
  ];
  fs.writeFileSync(path.join(root, 'this-secretary.local.json'), JSON.stringify({ 'idle-jobs': { regularJobs: jobs } }));
  const started: string[] = [];
  let alive = true;
  const deps = (now: number) => ({ root, now, alive: () => alive, launch: (n: string) => (started.push(n), 4242) });
  const t0 = Date.parse('2026-12-02T00:00:10Z');
  assert.deepEqual(regularJobsTick(s, deps(t0)), ['regular-job:mail', 'regular-job:files']);
  assert.equal(regularJobRecord(s, 'mail')!.pid, 4242);
  // Still running at the next tick: not started again.
  assert.deepEqual(regularJobsTick(s, deps(t0 + 5 * MIN)), []);
  // Ended (its process gone): files is due at 30 minutes, mail at 60, a tick that comes a few seconds early included.
  alive = false;
  assert.deepEqual(regularJobsTick(s, deps(t0 + 25 * MIN)), []);
  assert.deepEqual(regularJobsTick(s, deps(t0 + 30 * MIN - 20_000)), ['regular-job:files']);
  assert.deepEqual(regularJobsTick(s, deps(t0 + 60 * MIN - 20_000)), ['regular-job:mail', 'regular-job:files']);
  // Its work not in operation (the user's turn after failures): not started.
  s.updateWork(w.id, { status: '사용자 차례' });
  assert.deepEqual(regularJobsTick(s, deps(t0 + 125 * MIN)), ['regular-job:files']);
  // A process that did not start: the record says so, and the next turn tries again.
  const failing = { root, now: t0 + 160 * MIN, alive: () => false, launch: () => undefined };
  assert.deepEqual(regularJobsTick(s, failing), ['regular-job-failed:files']);
  assert.equal(regularJobRecord(s, 'files')!.ok, false);
  // A manual claim while one runs is refused.
  const job = readRegularJobs(root).jobs[1];
  assert.ok(claimRegularJob(s, job, 'manual', { now: t0 + 200 * MIN, alive: () => true }));
  assert.equal(claimRegularJob(s, job, 'manual', { now: t0 + 201 * MIN, alive: () => true }), null);
  assert.deepEqual(started, ['mail', 'files', 'files', 'mail', 'files', 'files']);
});

/** One job's list and the deps of a run with fake steps (what the check prints, the account picked, the model's answer). */
function runFixture(job: Partial<RegularJob> & Record<string, unknown> = {}) {
  const root = tempDir('regular-run-');
  const s = tempStore();
  const w = s.createWork({ title: '정기 업무 메일', status: '운영 중', executor: '외부 프로그램' }).work;
  fs.writeFileSync(path.join(root, 'this-secretary.local.json'), JSON.stringify({ 'idle-jobs': { regularJobs: [{ name: 'mail', title: '메일', everyMinutes: 60, check: { command: 'node' }, model: { model: 'sonnet' }, work: w.id, ...job }] } }));
  const woke: Array<{ title: string; body: string }> = [];
  const models: string[] = [];
  const state = { out: { code: 0 as number | null, stdout: '', stderr: '' }, account: 'subscription' as string | null, answer: '처리함: 답장 1건' };
  const d: RunDeps = {
    root,
    stateRoot: path.join(root, 'state'),
    runCheck: async () => state.out,
    pickAccount: () => state.account,
    runModel: async (_j, account, prompt) => (models.push(`${account}|${prompt}`), state.answer),
    notify: (n) => void woke.push(n),
  };
  const events = (st: Store) => st.workEvents(w.id).filter((e) => e.kind === '회차' || e.kind === '실패');
  return { s, w, d, woke, models, state, events: () => events(s) };
}

// 없으면 놓치는 실수: 프로그램 단계가 새 것이 없다는데 모델을 부르거나 보고하거나, 모델 단계가 필요하다는데 안 부르거나, 모든 계정이 차서
// 못 돈 모델 단계 일이 사라지거나, 보고가 비서 깨우기로 안 가거나, 조용한 회차마다 업무 이력이 쌓여 get_work의 최근 이력을 덮는다.
// 3번 연달아 실패하면 업무 점검이 알리고 사용자 차례로 바꾼다.
test('a regular job run: program step first, the model only when asked, reports as wakes, the works history', async () => {
  const f = runFixture();
  // Nothing new: no model, no wake, no history row.
  assert.deepEqual(await runRegularJob(f.s, 'mail', f.d), { outcome: 'ok', line: '새 것 없음', reports: 0 });
  assert.equal(f.models.length + f.woke.length + f.events().length, 0);
  // A report from the program step alone.
  f.state.out = { code: 0, stdout: 'log line\n{"title":"새 메일 2통","report":"A, B"}\n', stderr: '' };
  assert.equal((await runRegularJob(f.s, 'mail', { ...f.d, now: Date.now() + 61 * MIN })).line, '보고 1건');
  assert.deepEqual(f.woke.map((w) => w.title), ['메일: 새 메일 2통']);
  assert.match(f.woke[0].body, /^A, B\n\n\(정기 업무 mail\./);
  // The model step asked for, every account full: kept for the next run, a failure recorded.
  f.state.out = { code: 0, stdout: '{"model":"답장할 메일: C"}', stderr: '' };
  f.state.account = null;
  const full = await runRegularJob(f.s, 'mail', f.d);
  assert.equal(full.outcome, 'failed');
  assert.match(full.line, /모든 구독 계정이 사용량 정지 장치/);
  assert.equal(regularJobRecord(f.s, 'mail')!.pending, '답장할 메일: C');
  // Usage free again (account b has room): the kept part and the new one go to the model on b; its answer is the report.
  f.state.out = { code: 0, stdout: '{"model":"답장할 메일: D"}', stderr: '' };
  f.state.account = 'subscription-b';
  const ran = await runRegularJob(f.s, 'mail', f.d);
  assert.equal(ran.line, '보고 1건 (모델 단계 거침)');
  assert.match(f.models[0], /^subscription-b\|[\s\S]*답장할 메일: C\n\n답장할 메일: D[\s\S]*보고 없음/);
  assert.equal(regularJobRecord(f.s, 'mail')!.pending, undefined);
  assert.equal(regularJobRecord(f.s, 'mail')!.account, 'subscription-b');
  assert.match(f.woke[1].body, /^처리함: 답장 1건[\s\S]*모델 단계 subscription-b/);
  // The model says there is nothing to report: no wake.
  f.state.answer = '보고 없음';
  f.state.out = { code: 0, stdout: '{"model":"E"}', stderr: '' };
  assert.equal((await runRegularJob(f.s, 'mail', f.d)).line, '모델 단계 거침, 보고 없음');
  assert.equal(f.woke.length, 2);
  // History: the report, the failure, the model runs; a quiet run after a success adds none, a success after a failure does.
  f.state.out = { code: 0, stdout: '', stderr: '' };
  await runRegularJob(f.s, 'mail', f.d);
  assert.deepEqual(f.events().map((e) => e.kind), ['회차', '실패', '회차', '회차']);
  assert.ok(f.events().every((e) => e.handled_at), 'handled: the wake carries the report');
  // Three failures in a row: the works check tells and sets the user's turn; the tick then leaves the job alone.
  f.state.out = { code: 3, stdout: '', stderr: 'IMAP 연결 실패' };
  for (let i = 0; i < 3; i++) assert.match((await runRegularJob(f.s, 'mail', f.d)).line, /확인 명령 실패\(종료 코드 3\): IMAP 연결 실패/);
  const told: string[] = [];
  runWorkChecks(f.s, { notify: (n) => (told.push(n.title), true) });
  assert.match(told[0], /3번 연달아 실패/);
  assert.equal(f.s.getWork(f.w.id)!.status, '사용자 차례');
  f.state.out = { code: 0, stdout: '', stderr: '' };
  await runRegularJob(f.s, 'mail', f.d);
  assert.equal(f.events().at(-1)!.kind, '회차', 'the first success after failures is recorded');
  // A model step asked for by a job with no model: a failure that says how to set one.
  const g = runFixture({ model: undefined });
  g.state.out = { code: 0, stdout: '{"model":"x"}', stderr: '' };
  assert.match((await runRegularJob(g.s, 'mail', g.d)).line, /모델 설정이 없음/);
  assert.deepEqual(parseCheckOutput('{"report": 1, "model": " m "}'), { model: 'm' });
  assert.deepEqual(parseCheckOutput('끝\n[1]'), {});
});

// 없으면 놓치는 실수: 예시 확인 명령이 첫 회차부터 폴더의 모든 파일을 새 것으로 알리거나, 새 파일을 놓치거나, 실행기가 준 상태 폴더를 쓰지 않거나,
// {secretary}를 비서 폴더로 바꾸지 않는다.
test('the example program step: the first run remembers, later runs tell the new files', async () => {
  const dir = tempDir('regular-example-');
  const watched = path.join(dir, 'inbox');
  fs.mkdirSync(watched);
  fs.writeFileSync(path.join(watched, 'old.txt'), 'x');
  const job = normalizeJob({ name: 'inbox', everyMinutes: 60, check: { command: process.execPath, args: ['{secretary}/scripts/idle/new-files-check.mjs', '--folder', watched] } }).job!;
  const state = path.join(dir, 'state');
  const first = await runCheckCommand(job, ROOT_OF_REPO, state);
  assert.deepEqual([first.code, first.stdout.trim()], [0, '']);
  fs.writeFileSync(path.join(watched, 'new.pdf'), 'y');
  const second = await runCheckCommand(job, ROOT_OF_REPO, state);
  assert.equal(second.code, 0);
  assert.deepEqual(parseCheckOutput(second.stdout), { title: '새 파일 1개', report: `${watched}\n- new.pdf` });
  assert.ok(fs.existsSync(path.join(state, 'inbox', '.new-files-check.json')));
  assert.equal((await runCheckCommand(job, ROOT_OF_REPO, state)).stdout.trim(), '');
});
