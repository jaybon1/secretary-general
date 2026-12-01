import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { usageFile } from '../src/usage/usage-files.ts';
import { subscriptionPick, pauseLimit, routingContext, runAccount } from '../src/usage/subscription-routing.ts';
import { subscriptionAccounts } from '../src/core/provider-accounts.ts';
import { staffAccountArgs } from '../src/staff/launch.ts';
import { tempDir } from './helpers.ts';

const NOW = Date.parse('2026-11-08T05:00:00Z');
const iso = (msAgo = 0) => new Date(NOW - msAgo).toISOString();

/**
 * A secretary folder of its own: providers.json with account a ('subscription'), the given other subscriptions (each
 * logged in from its own config folder named by its key file) and a gateway, usage files in a temp folder.
 * Accounts are made-up names (acct-a@example.com …).
 */
function fixture(others: string[], def: string = 'subscription-b') {
  const dir = tempDir();
  const root = path.join(dir, 'root');
  const lib = path.join(root, 'scripts', 'lib');
  fs.mkdirSync(lib, { recursive: true });
  const providers: Record<string, unknown> = { subscription: { type: 'claude-subscription', usage: 'claude-usage' } };
  for (const n of others) providers[n] = { type: 'claude-subscription', usage: 'claude-usage' };
  providers.gw = { type: 'claude-gateway', usage: 'none' };
  fs.writeFileSync(path.join(lib, 'providers.json'), JSON.stringify({ default: def, providers }));
  const home = path.join(dir, 'home');
  const keys = path.join(dir, 'keys');
  const login = (folder: string, email: string) => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: email } }));
  };
  login(home, 'acct-a@example.com');
  fs.mkdirSync(keys);
  for (const n of others) {
    const id = n.replace('subscription-', '');
    login(path.join(dir, `cfg-${id}`), `acct-${id}@example.com`);
    fs.writeFileSync(path.join(keys, `${n}.env`), `CLAUDE_CONFIG_DIR=${path.join(dir, `cfg-${id}`)}\n`);
  }
  const usage = path.join(dir, 'usage');
  fs.mkdirSync(usage);
  const account = { root, keysDir: keys, env: { SECRETARY_TEST_LOGIN_HOME: home } };
  const set = (provider: string, five: number | null, more: Record<string, unknown> = {}) => {
    const file = usageFile(provider, usage, account);
    if (five === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, JSON.stringify({ five_hour_pct: five, resets_at: iso(-3600_000), updated_at: iso(), ...more }));
  };
  const deps = { dir: usage, account, limit: 90 };
  return {
    dir,
    root,
    home,
    keys,
    usage,
    account,
    set,
    line: (chat = 'subscription') => routingContext(NOW, chat, deps),
    pick: (chat = 'subscription') => subscriptionPick(NOW, chat, deps),
  };
}

// Without it: with just a and b (this secretary's own setup) the line lost the numbers, kept a routing level (gone 2026-11-12),
// or b at the guard's limit went unsaid; or auto picked other than b.
test('two subscriptions (a and b): the usage line shows the numbers, and b is the account handed to', () => {
  const f = fixture(['subscription-b']);
  const line = (body: string) => `<secretary-usage>${body}</secretary-usage>`;
  f.set('subscription', 30);
  f.set('subscription-b', 50);
  assert.equal(f.line(), line('5시간 사용량: 계정 a 30% · 계정 b 50%'));
  f.set('subscription-b', 60);
  assert.equal(f.line(), line('5시간 사용량: 계정 a 30% · 계정 b 60%'));
  // b at the guard's limit is still the one (no other to pick), and the line says to ask before going elsewhere.
  f.set('subscription', 50);
  f.set('subscription-b', 95);
  assert.equal(f.line(), line('5시간 사용량: 계정 a 50% · 계정 b 95% → 보낼 구독 모두 90% 이상, 다른 계정·공급자로 돌릴지 먼저 묻는다'));
  assert.equal(f.pick(), 'subscription-b');
  f.set('subscription', 30, { updated_at: iso(25 * 60_000) });
  f.set('subscription-b', null);
  assert.equal(f.line(), line('5시간 사용량: 계정 a 30%(25분 전 기록) · 계정 b 기록 없음'));
  assert.equal(f.pick(), 'subscription-b');
  f.set('subscription-b', 80, { resets_at: iso(60_000) });
  assert.equal(f.line(), line('5시간 사용량: 계정 a 30%(25분 전 기록) · 계정 b 초기화됨'));
  // Chatting on b: work stays on b.
  f.set('subscription', 30);
  f.set('subscription-b', 70);
  assert.equal(f.line('subscription-b'), line('이 세션은 계정 b. 5시간 사용량: 계정 b 70% · 계정 a 30% → 보내는 일도 b'));
  assert.equal(f.pick('subscription-b'), 'subscription-b');
  // No reading for the chat's own account: no line.
  f.set('subscription-b', null);
  assert.equal(f.line('subscription-b'), '');
  f.set('subscription', null);
  assert.equal(f.line(), '');
  // A chat on a provider that is not a subscription handed to (the gateway) reads like account a's.
  f.set('subscription', 30);
  f.set('subscription-b', 50);
  assert.equal(f.line('gw'), line('5시간 사용량: 계정 a 30% · 계정 b 50%'));
  // Only account a listed: auto stays on a.
  const solo = fixture([]);
  assert.equal(solo.pick(), 'subscription');
  assert.equal(pauseLimit({}), 90);
  // 없으면 놓치는 실수: SECRETARY_USAGE_GUARD_PCT로 정한 기준을 계정 고르기가 읽지 않는다.
  assert.equal(pauseLimit({ SECRETARY_USAGE_GUARD_PCT: '85' }), 85);
});

// 없으면 놓치는 실수: 기억 정리처럼 프로그램이 띄우는 run-job이 계정 a가 다 차도 a로만 돌아 멈추거나, 다른 계정에 여유가 있는데
// 모두 찼다고 멈추거나, API 키·게이트웨이·개인정보를 보내지 않는 계정을 고르거나, 구독이 하나뿐인데 동작이 달라진다.
test('a program run: its own subscription while the guard lets it through, else the one with the most room, none when all are full', () => {
  const f = fixture(['subscription-b', 'subscription-c', 'subscription-x']);
  const lib = path.join(f.root, 'scripts', 'lib', 'providers.json');
  const config = JSON.parse(fs.readFileSync(lib, 'utf8'));
  for (const n of ['subscription', 'subscription-b', 'subscription-c', 'gw']) config.providers[n].personalDataAllowed = true;
  config.providers.api = { type: 'claude-api-key', personalDataAllowed: true };
  // subscription-x has no personalDataAllowed; subscription-d has no key file (it would run on account a's login).
  config.providers['subscription-d'] = { type: 'claude-subscription', personalDataAllowed: true };
  fs.writeFileSync(lib, JSON.stringify(config));
  const env = { SECRETARY_TEST_LOGIN_HOME: f.home };
  const accounts = subscriptionAccounts(f.root, env, f.keys);
  assert.deepEqual(accounts.map((a) => [a.provider, a.configDir ? path.basename(a.configDir) : null, a.personalData]), [
    ['subscription', null, true],
    ['subscription-b', 'cfg-b', true],
    ['subscription-c', 'cfg-c', true],
    ['subscription-x', 'cfg-x', false],
  ]);
  const pick = (preferred = 'subscription') => runAccount(preferred, { root: f.root, keysDir: f.keys, env, dir: f.usage, now: NOW });
  // Readings of the real files: a under the limit stays a.
  f.set('subscription', 50);
  f.set('subscription-b', 70);
  f.set('subscription-c', 20);
  f.set('subscription-x', 0);
  assert.equal(pick(), 'subscription');
  // a at the limit (5 hours, or the week): the open one with the lowest 5 hours, not x (no personal data).
  f.set('subscription', 95);
  assert.equal(pick(), 'subscription-c');
  f.set('subscription', 10, { week_pct: 92, week_resets_at: iso(-86_400_000) });
  assert.equal(pick(), 'subscription-c');
  f.set('subscription-c', 91);
  assert.equal(pick(), 'subscription-b');
  // Every one it may go to full: none (nothing starts). A reading over 30 minutes old does not stop work (the guard would read again).
  f.set('subscription-b', 99);
  assert.equal(pick(), null);
  f.set('subscription-b', 99, { updated_at: iso(31 * 60_000) });
  assert.equal(pick(), 'subscription-b');
  // A provider that is not such a subscription is kept as chosen.
  assert.equal(pick('api'), 'api');
  assert.equal(pick('gw'), 'gw');
  // One subscription (account a alone): a, or none when it is full; and the staff member's run-job arguments say the same.
  const solo = fixture([]);
  const soloLib = path.join(solo.root, 'scripts', 'lib', 'providers.json');
  const c2 = JSON.parse(fs.readFileSync(soloLib, 'utf8'));
  c2.providers.subscription.personalDataAllowed = true;
  fs.writeFileSync(soloLib, JSON.stringify(c2));
  const soloPick = (p: string) => runAccount(p, { root: solo.root, keysDir: solo.keys, env: { SECRETARY_TEST_LOGIN_HOME: solo.home }, dir: solo.usage, now: NOW });
  assert.deepEqual(subscriptionAccounts(solo.root, {}, solo.keys).map((a) => a.provider), ['subscription']);
  solo.set('subscription', 40);
  assert.deepEqual(staffAccountArgs({ provider: 'subscription' }, soloPick), []);
  solo.set('subscription', 96);
  assert.throws(() => staffAccountArgs({ provider: 'subscription' }, soloPick), /모든 구독 계정이 사용량 정지 장치에/);
  assert.deepEqual(staffAccountArgs({ provider: 'subscription' }, () => 'subscription-b'), ['-Account', 'subscription-b']);
});
