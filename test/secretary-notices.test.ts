// The secretary's notices (src/secretary-notices/, src/notice-wake/, the table of src/store/secretary-notices.ts) and the
// phone channels they share with the end notice (src/phone-push/channels.ts). No model is called: the sender, the session
// list, the usage guard and the channels are fakes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir, tempStore } from './helpers.ts';
import type { ClaudeSessionFile } from '../src/core/claude-sessions.ts';
import { claudeProcessRunning, readSessionFiles } from '../src/core/claude-sessions.ts';
import { addSecretaryNotice, claimForWatcher, deliverNotice, noticeIdleTick, WAKE_ATTEMPTS, type DeliverDeps, type WakeTarget } from '../src/secretary-notices/notices.ts';
import { secretaryNoticesContext, wokenIds } from '../src/secretary-notices/render.ts';
import { addStallNotice, processRunningOnAnyAccount, secretaryNoticeCommand } from '../src/secretary-notices/command.ts';
import { pickWakeTarget, saidSent, secretarySessions, senderEnv, senderPrompt, wakeLine } from '../src/notice-wake/wake.ts';
import { channelsFor, noticeSources, setChannels } from '../src/phone-push/channel-settings.ts';
import { sendPush, type PushChannel } from '../src/phone-push/channels.ts';
import type { Notice } from '../src/phone-push/ntfy.ts';
import { NO_MODEL_ENV } from '../src/core/no-model-calls.ts';
import type { Store } from '../src/store/store.ts';

const session = (over: Partial<WakeTarget> = {}): WakeTarget => ({ pid: 100, sessionId: 's-a', cwd: 'C:\\sec', kind: 'interactive', name: 'secretary-a', status: 'idle', updatedMs: 1, ...over });
const NTFY = { url: 'http://127.0.0.1:2586', topic: 't' };
/** Deliver deps with no model, no network: `sent` collects what the fake sender sent, `pushed` what went to the phone. */
function fakes(over: Partial<DeliverDeps> = {}) {
  const sent: string[] = [];
  const pushed: Notice[] = [];
  const d: DeliverDeps = {
    root: tempDir('notice-root-'),
    sessions: () => [session()],
    send: async (t, line) => (sent.push(`${t.name}|${line}`), { sent: true, out: '보냄' }),
    guard: () => null,
    push: async (m) => (pushed.push(m), { sent: ['ntfy'], failed: [], skipped: '' }),
    section: NTFY,
    wakeOn: true,
    ...over,
  };
  return { d, sent, pushed };
}
const wake = (s: Store, title = '업무 끝남') => s.addNotice({ kind: 'wake', source: 'worker-watch', title, body: '결과 글' }).notice;

// [늘 남김] 없으면 놓치는 실수: 알림 표가 같은 일을 두 줄로 넣거나(같은 실행·보고가 질문마다 새 줄), 상태가 아닌 값이 들어간다.
test('notice table: one row per source and key, statuses checked, the open list', () => {
  const s = tempStore();
  const a = s.addNotice({ kind: 'notify', source: 'x', title: '하나', dedupeKey: 'k1' });
  assert.equal(a.added, true);
  assert.equal(s.addNotice({ kind: 'notify', source: 'x', title: '둘', dedupeKey: 'k1' }).added, false);
  assert.equal(s.addNotice({ kind: 'notify', source: 'y', title: '셋', dedupeKey: 'k1' }).added, true, 'another source');
  assert.throws(() => s.addNotice({ kind: 'nope' as 'wake', source: 'x', title: 't' }));
  assert.throws(() => s.updateNotice(a.notice.id, { status: 'done' as 'seen' }));
  s.updateNotice(a.notice.id, { status: 'seen' });
  assert.deepEqual(s.listNotices({ open: true }).map((n) => n.title), ['셋']);
  assert.equal(s.claimNotice(a.notice.id, 60_000), true);
  assert.equal(s.claimNotice(a.notice.id, 60_000), false, 'taken once until it goes stale');
});

// 없으면 놓치는 실수: 깨우기가 엉뚱한 세션(업무 세션, 다른 폴더, 죽은 프로세스, 오래 쉰 세션)으로 가거나, Haiku가 '못 보냄'을 보냈다고 읽힌다.
// 다른 구독 계정의 비서 세션이 가장 최근인데 그 계정 폴더를 안 봐서 놓치거나, 보내는 Haiku를 그 계정이 아닌 로그인으로 띄운다.
// 다른 계정 세션이 띄운 감시가 끝날 때, 그 세션이 살아 있는데도 꺼졌다고 보고 엉뚱한 세션을 깨운다.
test('wake target: an interactive session in this folder whose process lives, the newest conversation first', () => {
  const dir = tempDir('sessions-');
  const w = (pid: number, o: object) => fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, ...o }));
  w(1, { sessionId: 'old', cwd: 'C:\\Sec\\', kind: 'interactive', name: 'n-old', updatedAt: 50 });
  w(2, { sessionId: 'new', cwd: 'c:/sec', kind: 'interactive', name: 'n-new', updatedAt: 10 });
  w(3, { sessionId: 'bg', cwd: 'C:\\sec', kind: 'background', name: 'worker' });
  w(4, { sessionId: 'other', cwd: 'C:\\work', kind: 'interactive', name: 'elsewhere' });
  w(5, { sessionId: 'dead', cwd: 'C:\\sec', kind: 'interactive', name: 'gone' });
  fs.writeFileSync(path.join(dir, 'broken.json'), '{');
  // Account b's own config folder: its secretary session talked last, so the wake goes there, on b's login.
  const bDir = tempDir('config-b-');
  fs.mkdirSync(path.join(bDir, 'sessions'));
  fs.writeFileSync(path.join(bDir, 'sessions', '7.json'), JSON.stringify({ pid: 7, sessionId: 'on-b', cwd: 'C:\\sec', kind: 'interactive', name: 'n-b', updatedAt: 1 }));
  const one = [{ provider: 'subscription', configDir: null, sessionsDir: dir }];
  const list = secretarySessions('C:\\sec', one, (pid) => pid !== 5);
  assert.deepEqual(list.map((x) => x.sessionId).sort(), ['new', 'old']);
  // The DB's newest row wins over the file's update time; with no row, the file's time.
  assert.equal(pickWakeTarget(list, () => new Map([['new', '2026-11-26T01:00:00Z'], ['old', '2026-11-25T01:00:00Z']]))!.name, 'n-new');
  assert.equal(pickWakeTarget(list, () => new Map())!.name, 'n-old');
  assert.equal(pickWakeTarget([], () => new Map()), null);
  const both = secretarySessions('C:\\sec', [...one, { provider: 'subscription-b', configDir: bDir, sessionsDir: path.join(bDir, 'sessions') }], (pid) => pid !== 5);
  const latest = pickWakeTarget(both, () => new Map([['new', '2026-11-26T01:00:00Z'], ['on-b', '2026-11-26T02:00:00Z']]))!;
  assert.deepEqual([latest.sessionId, latest.provider, latest.configDir], ['on-b', 'subscription-b', bDir]);
  assert.equal(pickWakeTarget(both, () => new Map([['new', '2026-11-26T03:00:00Z'], ['on-b', '2026-11-26T02:00:00Z']]))!.provider, 'subscription');
  // The sender runs on the picked session's login: b's folder for b; for account a no CLAUDE_CONFIG_DIR (the default login).
  const host = { CLAUDE_CONFIG_DIR: 'C:\\inherited', SECRETARY_PROVIDER: 'subscription-x', ANTHROPIC_API_KEY: 'k', Path: 'p' };
  assert.deepEqual(senderEnv(latest, host), { Path: 'p', CLAUDE_CONFIG_DIR: bDir, SECRETARY_PROVIDER: 'subscription-b' });
  assert.deepEqual(senderEnv({ provider: 'subscription', configDir: null }, host), { Path: 'p', SECRETARY_PROVIDER: 'subscription' });
  assert.equal(claudeProcessRunning(2, dir, () => true), true);
  assert.equal(claudeProcessRunning(9, dir, () => true), false, 'no session file: not running a session');
  assert.equal(readSessionFiles(dir).length, 5);
  // A watcher started from b's session: its process has its file in b's folder only, so a's folder alone says it is gone.
  fs.writeFileSync(path.join(bDir, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 'b-live', cwd: 'C:\\sec', kind: 'interactive' }));
  const bAccount = { provider: 'subscription-b', configDir: bDir, sessionsDir: path.join(bDir, 'sessions') };
  assert.equal(processRunningOnAnyAccount(process.pid, one), false);
  assert.equal(processRunningOnAnyAccount(process.pid, [...one, bAccount]), true);
  assert.ok(saidSent('보냄') && saidSent(' 보냄. ') && !saidSent('못 보냄') && !saidSent('보냄 실패'));
  const prompt = senderPrompt(session({ name: 'secretary-a' }), wakeLine(7, '업무\n끝남'));
  assert.match(prompt, /이름이 정확히 secretary-a 인 세션/);
  // 없으면 놓치는 실수: ListAgents가 보여 주는 짧은 id와 다른 세션 파일 id를 지시에 넣어 Haiku가 맞는 세션을 '못 찾음'으로 답한다.
  assert.doesNotMatch(prompt, /세션 id/);
  assert.match(prompt, /<msg>\[비서 알림 #7\] 업무 끝남 \(/);
});

// 없으면 놓치는 실수: 깨운 줄이 보냄으로 남지 않아 다시 깨우거나, 사용량 정지 장치가 걸렸는데 Haiku를 띄우거나, 못 보낸 깨우기가 사라지거나
// 끝없이 다시 보내 토큰을 쓴다. 깨울 세션이 없으면 폰과 다음 질문으로 가야 한다.
test('wake delivery: sent to the picked session; the usage guard and a failed sender try once more later, then the phone; no session goes to the phone at once', async () => {
  const s = tempStore();
  const ok = fakes();
  const r = await deliverNotice(s, wake(s).id, ok.d);
  assert.equal(r.outcome, 'sent');
  assert.equal(r.notice!.delivered_session, 's-a');
  assert.match(ok.sent[0], /^secretary-a\|\[비서 알림 #\d+\] 업무 끝남/);
  assert.equal(ok.pushed.length, 0, 'a wake sends nothing to the phone itself');
  assert.equal((await deliverNotice(s, r.notice!.id, ok.d)).outcome, 'nothing', 'sent once');
  // 없으면 놓치는 실수: 깨운 세션의 질문 훅이 보낸 쪽보다 먼저 'seen'으로 바꾸면, 보낸 쪽이 'sent'로 되돌려 30분 뒤 같은 알림이 다시 붙는다.
  const raced = wake(s, '먼저 봄');
  const racing = { ...ok.d, send: async () => (s.updateNotice(raced.id, { status: 'seen' }), { sent: true, out: '보냄' }) };
  assert.equal((await deliverNotice(s, raced.id, racing)).notice!.status, 'seen');

  // The usage guard at its limit: no sender, failed; the idle tick waits while it holds, then tries once more.
  let guard: ReturnType<NonNullable<DeliverDeps['guard']>> = { label: '5시간', pct: 93 };
  const g = fakes({ guard: () => guard });
  const n = wake(s, '질문으로 멈춤');
  const first = await deliverNotice(s, n.id, g.d);
  assert.equal(first.outcome, 'failed');
  assert.match(first.notice!.last_error!, /사용량 정지 장치\(5시간 93%/);
  assert.equal(g.sent.length, 0);
  assert.deepEqual(await noticeIdleTick(s, g.d), [], 'still at the limit: waits');
  // The guard read is the account of the session the wake goes to: account b full stops a wake to b's session, not one to a's.
  const asked: string[] = [];
  const onB = fakes({ sessions: () => [session({ sessionId: 's-b', provider: 'subscription-b', configDir: 'C:\\b' })], guard: (p) => (asked.push(p), p === 'subscription-b' ? { label: '주간', pct: 95 } : null) });
  const s2 = tempStore();
  const toB = await deliverNotice(s2, wake(s2, 'b로 갈 깨우기').id, onB.d);
  assert.equal(toB.outcome, 'failed');
  assert.match(toB.notice!.last_error!, /사용량 정지 장치\(subscription-b 주간 95%/);
  assert.deepEqual(asked, ['subscription-b']);
  const onA = fakes({ guard: (p) => (p === 'subscription-b' ? { label: '주간', pct: 95 } : null) });
  assert.equal((await deliverNotice(s2, wake(s2, 'a로 갈 깨우기').id, onA.d)).outcome, 'sent');
  guard = null;
  const failing = fakes({ send: async () => ({ sent: false, out: '못 찾음' }) });
  const tick = await noticeIdleTick(s, failing.d);
  assert.deepEqual(tick, [`notice#${n.id}-escalated`]);
  const after = s.getNotice(n.id)!;
  assert.equal(after.attempts, WAKE_ATTEMPTS);
  assert.ok(after.escalated_at && after.pushed_at);
  assert.match(failing.pushed[0].message, /^못 전한 알림 · 질문으로 멈춤/);
  assert.deepEqual(await noticeIdleTick(s, ok.d), [], 'escalated: not tried again');

  // No secretary session: to the phone at once, and kept for the next question.
  const none = fakes({ sessions: () => [] });
  const lone = await deliverNotice(s, wake(s, '밤새 끝난 업무').id, none.d);
  assert.equal(lone.outcome, 'escalated');
  assert.match(lone.notice!.last_error!, /깨울 비서 세션이 없음/);
  assert.equal(none.pushed.length, 1);

  // The wake feature off: the phone and the next question only.
  const off = fakes({ wakeOn: false });
  assert.equal((await deliverNotice(s, wake(s, '꺼짐').id, off.d)).outcome, 'escalated');
  assert.equal(off.sent.length, 0);

  // The next question shows every failed wake in full, once.
  const text = secretaryNoticesContext(s, 'sess-b', '안녕', Date.now());
  assert.match(text, /깨우기 못 함: 깨울 비서 세션이 없음[^\n]*\] 밤새 끝난 업무\n결과 글/);
  assert.match(text, /비서를 깨우려 했지만 못 했다/);
  assert.equal(s.getNotice(lone.notice!.id)!.status, 'seen');
  assert.equal(s.getNotice(lone.notice!.id)!.delivered_session, 'sess-b');
  assert.equal(secretaryNoticesContext(s, 'sess-b', '또', Date.now()), '');
});

// 없으면 놓치는 실수: 깨운 세션의 질문 훅이 그 알림 내용을 붙이지 않아 비서가 한 줄 제목만 보고 답하거나, 다른 세션이 보낸 글이 아닌
// 사람이 친 글의 번호까지 깨우기로 읽는다. 알림만 줄은 한 번만 붙고, 확인이 필요한 줄은 ack 전까지 질문마다 한 줄로 붙는다.
test('the prompt hook: a woken session gets its row in full; notify rows once; needs_ack rows until acked', async () => {
  const s = tempStore();
  const ok = fakes();
  const n = wake(s, '업무 9 끝남');
  await deliverNotice(s, n.id, ok.d);
  const peer = `Another Claude session sent a message:\n<agent-message from="x">\n${wakeLine(n.id, n.title)}\n</agent-message>`;
  assert.deepEqual(wokenIds(peer), [n.id]);
  assert.deepEqual(wokenIds(`[비서 알림 #${n.id}] 사람이 붙여 넣음`), [], 'typed by the person: not a wake');
  assert.equal(secretaryNoticesContext(s, 's-a', '다른 질문'), '', 'a sent wake is not shown to another prompt (yet)');
  const woken = secretaryNoticesContext(s, 's-a', peer);
  assert.match(woken, new RegExp(`\\[#${n.id} [^\\]]*깨우기\\] 업무 9 끝남\\n결과 글`));
  assert.match(woken, /다른 세션이 이 세션을 깨웠다/);
  assert.equal(s.getNotice(n.id)!.status, 'seen');

  const plain = addSecretaryNotice(s, { kind: 'notify', source: 'nightly', title: '정기 업무 결과', body: '3건' }, { launch: () => assert.fail('no phone source, nothing to deliver'), section: NTFY }).notice;
  const ack = s.addNotice({ kind: 'notify', source: 'nightly-check', title: '도구 새 버전', body: '| a | 1 |', needsAck: true }).notice;
  const first = secretaryNoticesContext(s, 's-a', '질문');
  assert.match(first, /정기 업무 결과\n3건/);
  assert.match(first, new RegExp(`secretary-notice ack ${ack.id}`));
  const second = secretaryNoticesContext(s, 's-a', '질문 2');
  assert.doesNotMatch(second, /정기 업무 결과/);
  assert.match(second, new RegExp(`^- #${ack.id} 도구 새 버전`, 'm'));
  const out = await secretaryNoticeCommand(['ack', String(ack.id)], { withStore: async (fn) => fn(s), usage: () => new Error('usage') });
  assert.match(out.out[0], /확인함/);
  assert.equal(secretaryNoticesContext(s, 's-a', '질문 3'), '');
  assert.equal(s.getNotice(plain.id)!.status, 'seen');
});

// 없으면 놓치는 실수: 작업이 연달아 두 번 멈췄을 때 모니터링과 알림 표가 같은 일로 비서를 두 번 깨우거나, 모니터링이 없는데 아무도 깨우지 않거나,
// 한 번 멈춤이 폰으로 가지 않는다.
test('a stalled job: once is a notify row for the phone, twice in a row a wake a live watcher takes, else delivered at once', () => {
  const s = tempStore();
  const rec = (streak: number, at: string) => ({ at, source: 'external-device-job', job: 'ffmpeg', key: 'k', stage: '3단계(실행)', evidence: '10분 변화 없음', streak });
  const launched: number[] = [];
  const once = addStallNotice(s, rec(1, '2026-11-26T01:00:00Z'), { watchersAlive: () => true, launch: (id) => launched.push(id) })!;
  assert.equal(once.kind, 'notify');
  // The phone channel is read from this PC's settings, none in a test: nothing launched for a notify row.
  const twice = addStallNotice(s, rec(2, '2026-11-26T01:05:00Z'), { watchersAlive: () => true, launch: (id) => launched.push(id) })!;
  assert.deepEqual([twice.kind, twice.claimable], ['wake', true]);
  assert.equal(launched.length, 0, 'left for the watcher');
  assert.deepEqual(claimForWatcher(s, 'job-stall', 'sess-w'), [twice.id]);
  assert.equal(s.getNotice(twice.id)!.status, 'sent');
  assert.deepEqual(claimForWatcher(s, 'job-stall', 'sess-w'), [], 'taken once');
  const alone = addStallNotice(s, rec(3, '2026-11-26T01:10:00Z'), { watchersAlive: () => false, launch: (id) => launched.push(id) })!;
  assert.deepEqual(launched, [alone.id], 'no watcher: delivered at once');
  assert.equal(addStallNotice(s, rec(3, '2026-11-26T01:10:00Z'), { watchersAlive: () => false, launch: () => {} }), null, 'the same line once');
});

// 없으면 놓치는 실수: 감시를 띄운 비서 세션이 살아 있는데도 다른 세션을 깨우거나(같은 결과를 두 번 받음), 업무 세션이 띄운 기다리기 결과로 비서를 깨운다.
test('secretary-notice add --if-launcher-gone: only when that Claude process runs no session, only from inside the secretary', async () => {
  const s = tempStore();
  const root = tempDir('sec-root-');
  const body = path.join(root, 'body.md');
  fs.writeFileSync(body, '\uFEFF끝: run-job 정리 (종료 코드 0)');
  const launched: number[] = [];
  const d = (running: boolean) => ({ withStore: async <T>(fn: (st: Store) => T | Promise<T>) => fn(s), usage: () => new Error('usage'), root, processRunning: () => running, launch: (id: number) => launched.push(id) });
  const args = (from: string) => ['add', '--kind', 'wake', '--source', 'wait-job', '--title', 'run-job 끝남', '--body-file', body, '--if-launcher-gone', '123', '--from-dir', from];
  assert.match((await secretaryNoticeCommand(args(root), d(true))).out[0], /살아 있어/);
  assert.match((await secretaryNoticeCommand(args(tempDir('workspace-')), d(false))).out[0], /비서 폴더 밖/);
  const r = JSON.parse((await secretaryNoticeCommand(args(path.join(root, 'sub')), d(false))).out[0]);
  assert.equal(r.added, true);
  assert.deepEqual(launched, [r.id]);
  assert.equal(s.getNotice(r.id)!.body, '끝: run-job 정리 (종료 코드 0)', 'a BOM is taken off');
  assert.equal((await secretaryNoticeCommand(['alive', '123'], d(false))).code, 2);
  await assert.rejects(secretaryNoticeCommand(['add', '--kind', 'x', '--source', 'a', '--title', 'b'], d(false)), /usage/);
});

// 없으면 놓치는 실수: 감시·기다리기가 끝나는 길 하나가 띄운 세션이 꺼졌는지 보지 않고 그냥 끝나 그 결과가 사라지거나, 연달아 멈춤을
// 모니터링과 알림 표가 둘 다 깨운다.
test('the watchers: every waking end goes through the launcher check, the twice-in-a-row stall is claimed', () => {
  const read = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, '..', ...p), 'utf8');
  const watch = read('scripts', 'worker', 'watch-worker.ps1');
  const loop = watch.slice(watch.indexOf('while ($true) {'));
  assert.equal((loop.match(/Exit-Watch '|Exit-Watch \$\(/g) ?? []).length, 5, 'error, gone, approval, rest, stall');
  assert.equal((loop.match(/^\s*exit 0$/gm) ?? []).length, 1, 'only the twice-in-a-row stall exits on its own (its row is the job-stall wake)');
  assert.match(loop, /'secretary-notice', 'claim', '--source', 'job-stall'/);
  assert.match(loop, /-not \(Test-LauncherAlive\)/, 'the time limit waits on when the launcher is gone');
  const wait = read('scripts', 'run-job', 'wait-job.ps1');
  assert.equal((wait.match(/Exit-Wait '/g) ?? []).length + (wait.match(/Exit-Wait "/g) ?? []).length, 2);
  const common = read('scripts', 'lib', 'common.ps1');
  assert.match(common, /'--if-launcher-gone', "\$env:CLAUDE_PID", '--from-dir'/);
});

// 없으면 놓치는 실수: 통로를 더할 때 설정 한 줄로 붙지 않거나, 옛 ntfy 설정(맨 위 url·topic)이 통로로 읽히지 않아 끝 알림이 멈추거나,
// 고른 통로·출처 말고도 보내거나, 시험 중에 실제로 보낸다. 한 통로가 실패해도 다른 통로는 보낸다.
test('channels: ntfy from the old top-level keys, another channel by its file and one key, send and noticeSources choose, none in a test', async () => {
  const dir = tempDir('channels-');
  for (const id of ['ntfy', 'telegram']) fs.writeFileSync(path.join(dir, `${id}.ts`), '');
  assert.deepEqual(setChannels(NTFY, dir), ['ntfy']);
  const both = { ...NTFY, telegram: { chatId: '1' }, discord: { url: 'x' } };
  assert.deepEqual(setChannels(both, dir), ['ntfy', 'telegram'], 'a key without its file is not a channel');
  assert.deepEqual(setChannels({ ntfy: NTFY }, dir), ['ntfy']);
  assert.deepEqual(channelsFor({ ...both, send: { end: ['telegram'], server: ['nope'] } }, 'end', dir), ['telegram']);
  assert.deepEqual(channelsFor({ ...both, send: { end: ['telegram'], server: ['nope'] } }, 'server', dir), []);
  assert.deepEqual(channelsFor({ ...both, send: { end: ['telegram'] } }, 'notice', dir), ['ntfy', 'telegram'], 'a kind not listed goes everywhere');
  assert.deepEqual(noticeSources(null), ['job-stall']);
  assert.deepEqual(noticeSources({ noticeSources: ['db-backup'] }), ['db-backup']);
  const got: string[] = [];
  const load = async (id: string): Promise<PushChannel> => ({
    id,
    send: async (settings, m) => {
      if (id === 'telegram') throw new Error('down');
      got.push(`${id}:${(settings as { topic?: string }).topic}:${m.message}`);
      return true;
    },
  });
  const live = { env: { ...process.env, [NO_MODEL_ENV]: '' }, root: tempDir('push-root-'), dir, load, logFile: path.join(tempDir('push-log-'), 'notify.log') };
  const r = await sendPush('notice', { title: '비서 알림', message: '작업 멈춤' }, { ...live, section: both });
  assert.deepEqual(r, { sent: ['ntfy'], failed: ['telegram'], skipped: '' });
  assert.deepEqual(got, ['ntfy:t:작업 멈춤']);
  assert.match(fs.readFileSync(live.logFile, 'utf8'), /telegram 통로 실패: down/);
  assert.equal((await sendPush('end', { title: 'x', message: 'y' }, { ...live, section: null })).skipped, 'no channel');
  assert.equal((await sendPush('end', { title: 'x', message: 'y' }, { dir, load, section: both })).skipped, 'test run');
  assert.equal(got.length, 1);
});
