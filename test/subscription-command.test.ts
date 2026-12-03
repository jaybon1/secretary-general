// Attaching and detaching a subscription in one command (feature multi-subscription, src/usage/subscription-command.ts), and
// the AI kinds it reads (scripts/lib/cli-types.json, src/usage/cli-types.ts). Everything in temp folders.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { keyFileMentions, subscriptionAdd, subscriptionRemove, type SubscriptionDeps } from '../src/usage/subscription-command.ts';
import { readCliTypes } from '../src/usage/cli-types.ts';
import { readProviders } from '../src/usage/provider-usage.ts';
import { routingTargets } from '../src/usage/subscription-routing.ts';
import { tempDir, write } from './helpers.ts';

function setup() {
  const base = tempDir();
  const root = path.join(base, 'secretary');
  const installed: string[] = [];
  const d: SubscriptionDeps & { installed: string[] } = {
    root,
    keysDir: path.join(base, 'keys'),
    usageDir: path.join(base, 'usage'),
    logDir: path.join(base, 'logs'),
    stateDir: path.join(base, 'state'),
    workspaceRoot: path.join(base, 'workspaces'),
    desktopDirs: [path.join(base, 'Desktop')],
    home: path.join(base, 'home'),
    now: new Date('2026-11-23T03:00:00Z'),
    installed,
    installGuard(dir) {
      installed.push(dir);
      return `${dir}\\settings.json\n- 정지 훅 등록`;
    },
  };
  write(path.join(root, 'scripts', 'lib', 'providers.json'), JSON.stringify({ default: 'subscription', providers: { subscription: { type: 'claude-subscription', personalDataAllowed: true, usage: 'claude-usage' } } }, null, 2));
  write(path.join(root, 'this-secretary.local.json'), JSON.stringify({ 'usage-poll': { providers: ['subscription'] } }));
  write(path.join(d.keysDir!, 'README.md'), '# 키 폴더 목록\n\n| 파일 | 계정 | 쓰는 곳 |\n|---|---|---|\n| `other-key.env` | x | y |\n\n끝 문단\n');
  const providers = () => JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'lib', 'providers.json'), 'utf8')).providers;
  const usageList = () => JSON.parse(fs.readFileSync(path.join(root, 'this-secretary.local.json'), 'utf8'))['usage-poll'].providers;
  return { base, root, d, providers, usageList };
}

// 없으면 놓치는 실수: 구독을 붙일 때 providers.json·키 파일·키 폴더 README·사용량 조회 목록·정지 장치 가운데 하나를 빠뜨리거나, 개인정보 허용 값을
// 받지 않았는데 true로 적거나, 사용량을 조회할 수 없는 종류(Codex)를 조회 목록과 auto 고르기에 넣거나, PC당 한 계정뿐인 종류를 둘째로 붙인다.
test('subscription add: every place at once, personalDataAllowed false unless given, a kind without usage left out of the list and of auto', () => {
  const { d, providers, usageList, root } = setup();
  const out = subscriptionAdd('subscription-c', { cli: 'claude-subscription', label: '계정 c(Pro)' }, d).join('\n');
  const c = providers()['subscription-c'];
  assert.equal(c.type, 'claude-subscription');
  assert.equal(c.personalDataAllowed, false);
  assert.equal(c.usage, 'claude-usage');
  assert.equal(c.effort, 'high');
  assert.equal(c.label, '계정 c(Pro)');
  assert.match(c.note, /%USERPROFILE%\\\.claude-c/, 'the note in git names the folder without the user name');
  const configDir = path.join(d.home!, '.claude-c');
  assert.equal(fs.readFileSync(path.join(d.keysDir!, 'subscription-c.env'), 'utf8'), `CLAUDE_CONFIG_DIR=${configDir}\n`);
  assert.ok(fs.statSync(configDir).isDirectory());
  const readme = fs.readFileSync(path.join(d.keysDir!, 'README.md'), 'utf8');
  assert.match(readme, /\| `other-key\.env` \| x \| y \|\n\| `subscription-c\.env` \| 계정 c\(Pro\) \| 비서 공급자 subscription-c/, 'the row goes at the end of the table');
  assert.match(readme, /끝 문단/);
  assert.deepEqual(usageList(), ['subscription', 'subscription-c']);
  assert.deepEqual(d.installed, [configDir]);
  assert.match(out, /개인정보 허용 값을 받지 않아 false/);
  assert.match(out, new RegExp(`\\$env:CLAUDE_CONFIG_DIR="${configDir.replace(/\\/g, '\\\\')}"; claude auth login; Remove-Item env:CLAUDE_CONFIG_DIR`));
  // 없으면 놓치는 실수: 새 설정 폴더가 폴더 신뢰·Remote Control 동의를 받지 않아 그 계정의 숨긴 비서 서버가 끝없이 다시 켜진다.
  assert.match(out, /claude remote-control --spawn=same-dir/);

  subscriptionAdd('subscription-g', { cli: 'codex-cli', personalData: true }, d);
  const g = providers()['subscription-g'];
  assert.equal(g.personalDataAllowed, true);
  assert.equal(g.usage, 'none');
  assert.equal(fs.readFileSync(path.join(d.keysDir!, 'subscription-g.env'), 'utf8'), `CODEX_HOME=${path.join(d.home!, '.codex-g')}\n`);
  assert.ok(fs.statSync(path.join(d.home!, '.codex-g')).isDirectory(), 'Codex needs CODEX_HOME to be there');
  assert.deepEqual(usageList(), ['subscription', 'subscription-c'], 'no usage reading: not on the list');
  assert.deepEqual(d.installed.length, 1, 'no Claude usage guard for Codex');
  assert.deepEqual(routingTargets(readProviders(root)).map((p) => p.name), ['subscription-c'], 'auto picks only kinds whose usage can be read');

  assert.throws(() => subscriptionAdd('subscription-c', { cli: 'claude-subscription' }, d), /이미 있는 공급자/);
  assert.throws(() => subscriptionAdd('subscription-z', { cli: 'grok-cli' }, d), /AI 종류가 없어요/);
  assert.throws(() => subscriptionAdd('subscription', { cli: 'claude-subscription' }, d), /붙이거나 뗄 수 없는/);
  subscriptionAdd('agy-1', { cli: 'antigravity-cli', personalData: true }, d);
  assert.throws(() => subscriptionAdd('agy-2', { cli: 'antigravity-cli' }, d), /계정 하나만/);
  assert.equal(fs.existsSync(path.join(d.keysDir!, 'agy-1.env')), false, 'one login per PC: no key file');
  // Every kind in the file has what add and run-job read.
  for (const [n, t] of Object.entries(readCliTypes())) {
    assert.ok(t.label && t.runner && t.command && t.loginCommand && ['claude-usage', 'agy', 'none'].includes(t.usage), n);
    if (t.runner === 'other-cli') assert.ok(Array.isArray(t.args) && t.args.includes('{model}'), n);
    if (t.configDirEnv) assert.ok(t.configDirName?.includes('{x}'), n);
  }
});

// [늘 남김] 없으면 놓치는 실수: 구독을 뗄 때 미리보기만 하랬는데 지우거나, default인 공급자를 지우거나, 같은 로그인을 쓰는 다른 공급자의 사용량 파일을
// 지우거나, 다른 공급자의 상태 기록·이름이 비슷한 공급자(subscription-cc)의 바로가기까지 지우거나, 계정 설정 폴더(대화 원문·로그인)를 지운다.
// 계정을 떼며 흔적을 남기던 실수를 명령으로 옮긴 것이라, 지울 곳과 남길 곳이 어긋나면 개인 자료가 사라진다.
test('subscription remove: a preview first, --yes removes every trace of that provider only, the config folder and shared usage kept', () => {
  const { d, providers, usageList } = setup();
  subscriptionAdd('subscription-c', { cli: 'claude-subscription', personalData: true }, d);
  const configDir = path.join(d.home!, '.claude-c');
  write(path.join(configDir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'kim9@example.com' } }));
  write(path.join(configDir, 'projects', 'x.jsonl'), '{}');
  for (const f of ['subscription-kim9.json', 'subscription-kim9.refresh', 'usage-guard-override-subscription-kim9.json', 'subscription-other.json']) write(path.join(d.usageDir!, f), '{}');
  write(path.join(d.logDir!, 'server-c', '2026-11-22.log'), 'x');
  write(path.join(d.logDir!, 'server-a', '2026-11-22.log'), 'x');
  write(path.join(d.stateDir!, 'worker-sessions.json'), JSON.stringify({ w1: { id: 'w1', provider: 'subscription-c' }, w2: { id: 'w2', provider: 'subscription' } }));
  write(path.join(d.stateDir!, 'run-job-sessions.json'), JSON.stringify({ 'subscription-c|C:\\w|opus': { session_id: 's1' }, 'subscription|C:\\w|opus': { session_id: 's2' } }));
  const lnk = (text: string) => Buffer.concat([Buffer.from([0x4c, 0, 0, 0, 0]), Buffer.from(text, 'utf16le')]);
  write(path.join(d.desktopDirs![0], '비서 c 켜기.lnk'));
  fs.writeFileSync(path.join(d.desktopDirs![0], '비서 c 켜기.lnk'), lnk('-Action restart -Now -Provider subscription-c -Notify'));
  fs.writeFileSync(path.join(d.desktopDirs![0], '비서 cc 켜기.lnk'), lnk('-Action restart -Provider subscription-cc -Notify'));
  write(path.join(d.workspaceRoot!, 'space', 'output', 'products', 'tool', 'config.json'), `{\n  "key": "C:/keys/subscription-c.env"\n}`);
  // The removed account's server window keeps serving it until the PC restarts unless remove stops it.
  const stoppedPids: number[] = [];
  d.findServerPids = (name) => (name === 'subscription-c' ? [4242] : []);
  d.stopPid = (pid) => stoppedPids.push(pid);

  // The default: stops, lists, removes nothing.
  const pf = path.join(d.root!, 'scripts', 'lib', 'providers.json');
  const cfg = JSON.parse(fs.readFileSync(pf, 'utf8'));
  fs.writeFileSync(pf, JSON.stringify({ ...cfg, default: 'subscription-c' }));
  const stopped = subscriptionRemove('subscription-c', true, d);
  assert.equal(stopped.blocked, true);
  assert.match(stopped.lines[0], /default가 subscription-c/);
  assert.ok(providers()['subscription-c'], 'nothing removed while it is the default');
  fs.writeFileSync(pf, JSON.stringify(cfg));

  const preview = subscriptionRemove('subscription-c', false, d);
  const text = preview.lines.join('\n');
  assert.equal(preview.blocked, false);
  for (const want of [/providers\.json 항목 subscription-c/, /키 파일 .*subscription-c\.env/, /README의 subscription-c\.env 줄/, /사용량 조회 목록/, /subscription-kim9\.json/, /usage-guard-override-subscription-kim9\.json/, /server-c/, /서버 창\(PID 4242\) 끄기/, /업무 세션 기록 1건.*w1/, /run-job 재사용 세션 기록 1건/, /비서 c 켜기\.lnk/, /지우지 않음: 계정 설정 폴더/, /config\.json:2/]) assert.match(text, want);
  assert.doesNotMatch(text, /비서 cc 켜기|server-a|subscription-other/);
  assert.ok(providers()['subscription-c'] && fs.existsSync(path.join(d.keysDir!, 'subscription-c.env')), 'a preview removes nothing');

  assert.deepEqual(stoppedPids, [], 'a preview stops nothing');
  subscriptionRemove('subscription-c', true, d);
  assert.deepEqual(stoppedPids, [4242]);
  assert.equal(providers()['subscription-c'], undefined);
  assert.equal(fs.existsSync(path.join(d.keysDir!, 'subscription-c.env')), false);
  assert.doesNotMatch(fs.readFileSync(path.join(d.keysDir!, 'README.md'), 'utf8'), /subscription-c/);
  assert.match(fs.readFileSync(path.join(d.keysDir!, 'README.md'), 'utf8'), /other-key\.env/);
  assert.deepEqual(usageList(), ['subscription']);
  assert.deepEqual(fs.readdirSync(d.usageDir!), ['subscription-other.json']);
  assert.deepEqual(fs.readdirSync(d.logDir!), ['server-a']);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(d.stateDir!, 'worker-sessions.json'), 'utf8'))), ['w2']);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(d.stateDir!, 'run-job-sessions.json'), 'utf8'))), ['subscription|C:\\w|opus']);
  assert.deepEqual(fs.readdirSync(d.desktopDirs![0]), ['비서 cc 켜기.lnk']);
  assert.ok(fs.existsSync(path.join(configDir, 'projects', 'x.jsonl')), 'the config folder (transcripts, login) is kept');
  assert.match(fs.readFileSync(path.join(d.workspaceRoot!, 'space', 'output', 'products', 'tool', 'config.json'), 'utf8'), /subscription-c\.env/, 'other workspaces are only listed');

  // Two providers on one login share the usage files: removing one keeps them.
  subscriptionAdd('subscription-d', { cli: 'claude-subscription', personalData: true, configDir }, d);
  subscriptionAdd('subscription-e', { cli: 'claude-subscription', personalData: true, configDir }, d);
  write(path.join(d.usageDir!, 'subscription-kim9.json'), '{}');
  const shared = subscriptionRemove('subscription-d', true, d).lines.join('\n');
  assert.match(shared, /지우지 않음: 사용량 파일 1개.*subscription-e/);
  assert.ok(fs.existsSync(path.join(d.usageDir!, 'subscription-kim9.json')));
  assert.throws(() => subscriptionRemove('subscription', false, d), /뗄 수 없는/);
});

// Without it the preview walks every old record (records, research, memory-eval, copied repos) and lists dozens of stale places.
test('keyFileMentions: in output only products is read, a release copy is skipped; skills and other workspace files are read', () => {
  const root = tempDir();
  const hit = 'env_file: C:/keys/subscription-c.env';
  for (const rel of ['ws/output/products/tool/config.json', 'ws/.claude/skills/x/SKILL.md', 'ws/tools/run.ps1', 'ws/output/records/r1/REPORT.md', 'ws/output/research/r2/REPORT.md', 'ws/output/repo/scripts/a.ps1', 'home/output/memory-eval/case.json', 'dist/output/products/copy/.agents/skills/y/a.md'])
    write(path.join(root, ...rel.split('/')), hit);
  write(path.join(root, 'dist', 'output', 'products', 'copy', 'release-files.json'), '{}');
  const found = keyFileMentions(root, 'subscription-c', 50).map((p) => path.relative(root, p.replace(/:\d+$/, '')).split(path.sep).join('/')).sort();
  assert.deepEqual(found, ['ws/.claude/skills/x/SKILL.md', 'ws/output/products/tool/config.json', 'ws/tools/run.ps1']);
});
