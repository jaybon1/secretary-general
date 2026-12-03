import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { currentProvider, NOT_ADDED_PROVIDER } from '../src/usage/usage-files.ts';
import { sessionKindBlock } from '../src/hooks/session-kind.ts';
import { serverState } from '../src/core/server-sessions.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-kind-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const UUID_A = '00000000-0000-4000-8000-00000000000a';
const UUID_B = '00000000-0000-4000-8000-00000000000b';
const root = path.join(dir, 'root');
const keys = path.join(dir, 'keys');
const home = path.join(dir, 'home');
const cfgB = path.join(dir, 'cfg-b');
const logDir = path.join(dir, 'logs');
for (const d of [path.join(root, 'scripts', 'lib'), keys, home, cfgB, logDir]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(
  path.join(root, 'scripts', 'lib', 'providers.json'),
  JSON.stringify({ default: 'subscription', providers: { subscription: { type: 'claude-subscription' }, 'subscription-b': { type: 'claude-subscription' } } }),
);
fs.writeFileSync(path.join(keys, 'subscription-b.env'), `CLAUDE_CONFIG_DIR=${cfgB}\n`);
const login = (where: string, uuid: string, email: string) =>
  fs.writeFileSync(path.join(where, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: uuid, emailAddress: email } }));
login(home, UUID_A, 'alpha@example.com');
login(cfgB, UUID_B, 'beta@example.com');
const base = { SECRETARY_KEYS_DIR: keys, SECRETARY_TEST_LOGIN_HOME: home };

// Without these a desktop app session logged in as another subscription is taken for account a and stopped by a's usage.
test('계정 판정: SECRETARY_PROVIDER 다음 세션 계정 UUID를 붙은 구독의 로그인과 대조한다', () => {
  assert.equal(currentProvider({ ...base, SECRETARY_PROVIDER: 'subscription-x', CLAUDE_CODE_ACCOUNT_UUID: UUID_B }, root), 'subscription-x');
  assert.equal(currentProvider({ ...base, CLAUDE_CODE_ACCOUNT_UUID: UUID_B }, root), 'subscription-b');
  assert.equal(currentProvider({ ...base, CLAUDE_CODE_BRIDGE_OWNER_ACCOUNT_UUID: UUID_A }, root), 'subscription');
  assert.equal(currentProvider({ ...base, CLAUDE_CODE_ACCOUNT_UUID: '00000000-0000-4000-8000-0000000000ff' }, root), NOT_ADDED_PROVIDER);
  assert.equal(currentProvider({ ...base }, root), 'subscription');
  // No attached login readable: nothing to compare with, so the old default.
  assert.equal(currentProvider({ SECRETARY_KEYS_DIR: path.join(dir, 'none'), SECRETARY_TEST_LOGIN_HOME: path.join(dir, 'none'), CLAUDE_CODE_ACCOUNT_UUID: UUID_B }, root), 'subscription');
});

test('세션 시작 안내: 붙지 않은 계정, 데스크톱 앱 세션(서버 꺼짐·켜짐·모름), 그 밖에는 없음', () => {
  const never = () => {
    throw new Error('서버 상태를 볼 일이 아니다');
  };
  const unattached = sessionKindBlock({ env: { ...base, CLAUDE_CODE_ACCOUNT_UUID: '00000000-0000-4000-8000-0000000000ff' }, root, logDir, serverState: never });
  assert.match(unattached, /구독 붙여 줘/);

  const desktopB = { ...base, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_ACCOUNT_UUID: UUID_B };
  // Server never set up (no log folder): the install check names it, nothing here.
  assert.equal(sessionKindBlock({ env: desktopB, root, logDir, serverState: never }), '');
  fs.mkdirSync(path.join(logDir, 'server-b'));
  const asked: string[] = [];
  const down = sessionKindBlock({ env: desktopB, root, logDir, serverState: (p) => (asked.push(p), 'down') });
  assert.deepEqual(asked, ['subscription-b']);
  assert.match(down, /데스크톱 앱 세션/);
  assert.match(down, /비서-b' 서버가 꺼져/);
  assert.match(down, /-Provider subscription-b/);
  const up = sessionKindBlock({ env: desktopB, root, logDir, serverState: () => 'up' });
  assert.match(up, /데스크톱 앱 세션/);
  assert.doesNotMatch(up, /꺼져|안 보이면/);
  const unknown = sessionKindBlock({ env: desktopB, root, logDir, serverState: () => 'unknown' });
  assert.match(unknown, /안 보이면/);
  assert.doesNotMatch(unknown, /꺼져 있어요/);

  assert.equal(sessionKindBlock({ env: { ...base }, root, logDir, serverState: never }), '');
});

// Without it a desktop app session (no administrator rights, server window's command line hidden) says a running server is down.
test('서버 상태: 그 계정 설정 폴더의 세션 파일로 본다(서버 세션이 살아 있으면 켜짐, 모양이 다르면 모름)', () => {
  const dir = path.join(cfgB, 'sessions');
  const o = { root, env: base, alive: (pid: number) => pid !== 9 };
  assert.equal(serverState('subscription-b', o), 'unknown'); // no folder
  fs.mkdirSync(dir);
  const file = (pid: number, v: Record<string, unknown>) => fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, sessionId: `s${pid}`, cwd: root, kind: 'interactive', ...v }));
  file(5, { entrypoint: 'claude-desktop', bridgeSessionId: 'session_x' });
  assert.equal(serverState('subscription-b', o), 'down');
  file(9, { entrypoint: 'sdk-cli', bridgeSessionId: 'session_y' }); // left from a crash
  assert.equal(serverState('subscription-b', o), 'down');
  file(7, { entrypoint: 'sdk-cli', bridgeSessionId: 'session_z' });
  assert.equal(serverState('subscription-b', o), 'up');
  file(8, {}); // a Claude Code that no longer writes the entrypoint
  assert.equal(serverState('subscription-b', o), 'unknown');
  assert.equal(serverState('subscription-x', o), 'unknown'); // not attached
});
