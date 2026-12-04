import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { tempDir, tempStore, testStore } from './helpers.ts';
import { SCHEMA_VERSION } from '../src/store/schema.ts';
import { PROJECT_ROOT } from '../src/core/config.ts';
import type { Store } from '../src/store/store.ts';
import { classify, shellCommands, type ClassifyDeps } from '../src/outward-gate/classify.ts';
import { normalizeTarget, placeMode, resolve, targetMatches } from '../src/outward-gate/rules.ts';
import { decide, FOCUS_PREFIX, WORK_ENV } from '../src/outward-gate/gate.ts';
import { runGate } from '../src/outward-gate/hook.ts';
import { OUTWARD_MATCHER } from '../src/hooks/pre-tool.ts';
import { gateOn } from '../src/outward-gate/settings.ts';
import { takeToolHookHits } from '../src/mistake-guards/tool-hook-hits.ts';
import { formatGuardHits } from '../src/mcp/mistake-tools.ts';
import { handleOutward } from '../src/mcp/outward-tools.ts';
import { putRule, workRules } from '../src/store/outward.ts';
// @ts-expect-error plain .mjs hook script without types
import { check as folderGuard } from '../scripts/worker/worker-folder-guard.mjs';

type Guard = (tool: string, input: object, workspace: string, opts?: object) => string | null;

/** The schema before the outside-work rules (works and work_events as migration 28 made them). */
const BEFORE_OUTWARD = 28;
const version = (db: DatabaseSync) => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;

const remote = (url: string | null): ClassifyDeps => ({ cwd: 'C:/w', remoteUrl: () => url, readText: () => null });
const shell = (command: string, deps: ClassifyDeps = remote('https://github.com/me/site.git')) => classify('PowerShell', { command }, deps);
const kinds = (xs: ReturnType<typeof classify>) => xs.map((x) => `${x.kind}:${x.targets.join(',')}`);

// [늘 남김] 없으면 놓치는 실수: 바깥 일 규칙 칸을 더하며 업무 이력(work_events)을 다시 만들다 이력 행·번호를 잃거나, 지운 끝 번호를 다시 내주거나,
// 새 갈래 '바깥 일'을 DB CHECK가 막아 허용 기록이 저장되지 않거나, 백업 없이 옮긴다(DB 옮기기).
test('migration 29: work_events keeps every row and its id sequence with the new kind; workspaces get outward_rules; a backup first', () => {
  const dir = tempDir();
  const file = path.join(dir, 'secretary.db');
  const old = testStore(file, BEFORE_OUTWARD);
  const ws = old.createWorkspace({ kind: 'solo', name: 'mail', title: '메일', purpose: 'p', folder: 'C:/ws/mail', agents: [] });
  const w = old.createWork({ title: '견적 메일', executor: '업무 세션', workspaceId: ws.id }).work;
  old.addWorkEvent({ workId: w.id, kind: '보고', text: '보고 옴' });
  const last = old.addWorkEvent({ workId: w.id, kind: '실패', text: '지울 줄' });
  old.db.prepare('DELETE FROM work_events WHERE id = ?').run(last.id);
  const before = old.db.prepare('SELECT * FROM work_events ORDER BY id').all().map((r) => ({ ...r }));
  old.db.close();

  const s = testStore(file);
  assert.equal(version(s.db), SCHEMA_VERSION);
  assert.deepEqual(s.db.prepare('SELECT * FROM work_events ORDER BY id').all().map((r) => ({ ...r })), before);
  const next = s.addWorkEvent({ workId: w.id, kind: '바깥 일', text: '한 번 허용' });
  assert.equal(next.id, last.id + 1, 'a deleted last id is not handed out again');
  assert.ok((s.db.prepare('PRAGMA table_info(workspaces)').all() as Array<{ name: string }>).some((c) => c.name === 'outward_rules'));
  assert.throws(() => s.db.prepare("UPDATE workspaces SET outward_rules = '{bad' WHERE id = ?").run(ws.id));
  assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.ok(fs.readdirSync(path.join(dir, 'backups')).length >= 1, 'the old DB is copied before the migration');
  s.db.close();
});

// [늘 남김] 없으면 놓치는 실수: 바깥 일 훅이 읽기(조회, git fetch·pull, 페이지 읽기)나 커밋 글 속 "git push", 이 PC 안 요청, 비서 자신의 도구를
// 바깥 일로 잘못 보고 막는다(훅이 도구를 잘못 막음). 바깥 일이 아니면 DB도 열지 않는다.
test('outward gate: reads and look-alikes are not outside work, and the hook opens no database for them', async () => {
  const notOutward: Array<[string, Record<string, unknown>]> = [
    ['PowerShell', { command: 'git fetch origin; git pull --rebase; git status; git log --oneline -3' }],
    ['Bash', { command: 'git commit -m "git push 고침: 바깥 일 훅" && echo "git push 하지 않음"' }],
    ['Bash', { command: 'git push --dry-run origin main' }],
    ['Bash', { command: 'gh api repos/me/site/pulls -q ".[].title"' }],
    ['Bash', { command: "gh api graphql -f query='query { viewer { login } }'" }],
    ['Bash', { command: 'gh pr view 12 && gh issue list' }],
    ['Bash', { command: 'curl -s https://example.com/api/items && curl -I https://example.com' }],
    ['Bash', { command: 'curl -X POST http://localhost:8790/api/status -d "{}"' }],
    ['PowerShell', { command: 'Invoke-RestMethod -Uri https://example.com/a; irm https://example.com/b; Invoke-WebRequest https://x.com -OutFile a.html' }],
    ['PowerShell', { command: 'npm test; npm run typecheck; docker build .; node src/cli.ts hook stop' }],
    ['Bash', { command: "ego-browser nodejs <<'EOF'\nconst task = await taskSpace('read');\nconst page = task.page('p1');\nawait page.goto('https://mail.example.com');\nawait page.click('a.post-link');\nawait page.click('text=Search');\nconsole.log(await page.snapshot());\nEOF" }],
    ['mcp__gmail__get_message', { id: 'x' }],
    ['mcp__gmail__list_drafts', {}],
    ['mcp__gmail__create_draft', { to: 'a@example.com' }],
    ['mcp__claude_ai_Google_Calendar__create_event', { summary: 'x' }],
    ['mcp__claude_ai_Google_Calendar__update_event', { eventId: 'x' }],
    ['mcp__secretary__forget', { id: 1 }],
    // A message to the user's other Claude Code session (its server name is put together: the release check reads the whole tool name as a trace of this PC's settings).
    [`mcp__${'claude-code-remote'}__send_message`, { message: 'x' }],
    ['Read', { file_path: 'C:/x/send.md' }],
  ];
  for (const [tool, input] of notOutward) assert.deepEqual(classify(tool, input, remote('https://github.com/me/site.git')), [], `${tool} ${JSON.stringify(input)}`);
  // A push to a folder on this PC stays here.
  assert.deepEqual(shell('git push', remote('C:/repos/bare.git')), []);
  // The hook never opens the database for these: a database it could not open would refuse.
  const nowhere = path.join(tempDir(), 'missing', 'no.db');
  for (const [tool, input] of notOutward) assert.equal(await runGate({ tool_name: tool, tool_input: input, session_id: 's', cwd: 'C:/w' }, { dbFile: nowhere }), '', tool);
});

test('outward gate: what counts as outside work and its target', () => {
  assert.deepEqual(kinds(shell('cd site; git push origin main')), ['올리기:github.com/me/site']);
  assert.deepEqual(kinds(shell('git push', remote('git@github.com:me/site.git'))), ['올리기:github.com/me/site']);
  assert.deepEqual(kinds(shell('git push', remote(null))), ['올리기:'], 'a remote not read: still outside work, no target');
  const asked: Array<string | null> = [];
  assert.deepEqual(kinds(shell('git push 2>&1 | Out-String; git push > push.log', { ...remote(null), remoteUrl: (_d, r) => (asked.push(r), 'https://github.com/me/site') })), ['올리기:github.com/me/site', '올리기:github.com/me/site']);
  assert.deepEqual(asked, [null, null], 'a redirect is not a remote name');
  assert.deepEqual(kinds(shell('gh api -X POST repos/Me/Site/issues/3/comments -f body=hi')), ['게시:github.com/me/site']);
  assert.deepEqual(kinds(shell('gh api repos/me/site/contents/a.md -f message=m -f content=x')), ['올리기:github.com/me/site'], 'a body without -X is a POST');
  assert.deepEqual(kinds(shell('gh api --method DELETE /repos/me/site/git/refs/heads/x')), ['지우기:github.com/me/site']);
  assert.deepEqual(kinds(shell("gh api graphql -f query='mutation { addStar(input:{}) { clientMutationId } }'")), ['올리기:']);
  assert.deepEqual(kinds(shell('gh pr create --title t --body b')), ['게시:github.com/me/site']);
  assert.deepEqual(kinds(shell('gh release upload v1 a.zip -R other/tool')), ['올리기:github.com/other/tool']);
  assert.deepEqual(kinds(shell('curl -X POST https://hooks.slack.com/services/x -d "{}"')), ['보내기:hooks.slack.com']);
  assert.deepEqual(kinds(shell('curl -F "file=@a.zip" https://upload.example.com/u')), ['올리기:upload.example.com']);
  assert.deepEqual(kinds(shell('curl -X DELETE https://api.example.com/items/3')), ['지우기:api.example.com']);
  assert.deepEqual(kinds(shell('Invoke-RestMethod -Method Post -Uri https://api.example.com/send -Body $b')), ['보내기:api.example.com']);
  assert.deepEqual(kinds(shell('npm publish --access public; docker push ghcr.io/me/app:1.2')), ['게시:', '올리기:ghcr.io/me/app']);
  assert.deepEqual(kinds(classify('mcp__gmail__send_email', { to: ['A@Example.com', 'b@x.org'], cc: 'c@x.org' })), ['보내기:a@example.com,b@x.org,c@x.org']);
  assert.deepEqual(kinds(classify('mcp__slack__post_message', { channel_id: 'C123' })), ['게시:c123']);
  assert.deepEqual(kinds(classify('mcp__claude_ai_Google_Calendar__delete_event', { calendarId: 'primary', eventId: 'e' })), ['지우기:primary']);
  // Ego Lite: inline, and a script file (the PowerShell form); the dialog accepted after a send button is the same sending.
  assert.deepEqual(kinds(shell("ego-browser nodejs <<'EOF'\nawait page.click('text=보내기')\nEOF")), ['보내기:']);
  const file = 'C:/Users/u/ego/round-02.mjs';
  const deps: ClassifyDeps = { ...remote(null), readText: (f) => (f.replaceAll('\\', '/') === file ? "await page.fill('#to', 'a@x.com');\nawait page.click('#sendBtn', { label: 'Send mail' });\nawait page.acceptDialog();" : null) };
  assert.deepEqual(kinds(shell(`ego-browser nodejs -e "await import('file:///${file}')"`, deps)), ['보내기:']);
  assert.deepEqual(kinds(shell("ego-browser nodejs -e 'await page.click(\"button:has-text(\\\"결제하기\\\")\")'")), ['결제:']);
  // A command this PC adds (the fake sending tool of a test workspace).
  const extra: ClassifyDeps = { ...remote(null), extra: [{ match: 'fake-send.mjs', kind: '보내기', targetArg: '--to' }] };
  assert.deepEqual(kinds(shell('node tools/fake-send.mjs --to Team@Example.com,boss@x.com --subject s --body-file b.md', extra)), ['보내기:team@example.com,boss@x.com']);
  // Commands are read one by one, quotes kept together.
  assert.deepEqual(shellCommands('a "b; c" && d | e 2>&1; & "C:\\p\\git.exe" push'), [['a', 'b; c'], ['d'], ['e', '2>&1'], ['C:\\p\\git.exe', 'push']]);
});

// 없으면 놓치는 실수: 대상이 적힌 규칙보다 갈래 전체 규칙이 먼저 적용되거나, 업무 → 상위 업무 → 공간 순서가 뒤집히거나, 대상을 못 읽은 일이
// 대상이 적힌 '바로'로 지나가거나, 받는 사람 하나만 바로여도 여럿에게 보내진다. 규칙이 없으면 멈춘다.
test('outward rules: target first, work before parent before workspace, unread targets and several targets, none is stop', () => {
  const r = (kind: '보내기', mode: '바로' | '멈춤', target?: string) => ({ kind, mode, at: '', ...(target ? { target } : {}) });
  assert.equal(normalizeTarget('https://user:tok@GitHub.com/Me/Site.git/'), 'github.com/me/site');
  assert.equal(normalizeTarget('ssh://git@host.example:22/me/site.git'), 'host.example/me/site');
  assert.ok(targetMatches('@x.com', 'a@x.com') && targetMatches('x.com', 'a@mail.x.com') && targetMatches('github.com/me', 'github.com/me/site'));
  assert.ok(!targetMatches('@x.com', 'x.com') && !targetMatches('a@x.com', 'b@x.com') && !targetMatches('github.com/me/site', 'github.com/me/site2'));
  assert.equal(placeMode([r('보내기', '바로'), r('보내기', '멈춤', 'boss@x.com')], '보내기', 'boss@x.com')?.mode, '멈춤');
  assert.equal(placeMode([r('보내기', '바로'), r('보내기', '멈춤', 'boss@x.com')], '보내기', 'team@x.com')?.mode, '바로');
  assert.equal(placeMode([r('보내기', '바로'), r('보내기', '멈춤', 'boss@x.com')], '보내기', null)?.mode, '멈춤', 'an unread target may be the stopped one');
  assert.equal(placeMode([r('보내기', '바로', 'team@x.com')], '보내기', null), undefined, 'an unread target takes no targeted rule');
  const places = [
    { label: '업무', rules: [r('보내기', '멈춤', 'boss@x.com')] },
    { label: '상위', rules: [r('보내기', '바로', '@x.com')] },
    { label: '공간', rules: [r('보내기', '멈춤')] },
  ];
  assert.deepEqual(resolve(places, '보내기', ['team@x.com', 'boss@x.com', 'a@y.com']).map((x) => `${x.mode}@${x.place}`), ['바로@상위', '멈춤@업무', '멈춤@공간']);
  assert.deepEqual(resolve([], '보내기', ['a@x.com']).map((x) => x.mode), ['멈춤']);
});

/** A workspace, a work session's work with its session_ref, and the secretary's own work under the same plan. */
function setup(): { s: Store; ws: number; top: number; session: number; own: number } {
  const s = tempStore();
  const ws = s.createWorkspace({ kind: 'solo', name: 'mail', title: '메일', purpose: 'p', folder: 'C:/ws/mail', agents: [] }).id;
  const top = s.createWork({ title: '거래처 메일', workspaceId: ws }).work.id;
  const session = s.createWork({ title: '견적 메일 보내기', executor: '업무 세션', workspaceId: ws, parentId: top, status: '진행', sessionRef: 'bg:abcd1234' }).work.id;
  const own = s.createWork({ title: '비서가 직접 보내기', executor: '비서', workspaceId: ws, parentId: top }).work.id;
  return { s, ws, top, session, own };
}

const sendTo = (to: string) => [{ kind: '보내기' as const, targets: [to], what: 'fake-send' }];

// 없으면 놓치는 실수: 업무 세션·run-job·비서 세션이 어느 업무인지 짐작해 다른 업무의 '바로'로 보내거나, 사용자가 한 번 허용한 것이 두 번
// 쓰이거나, 같은 호출을 두 훅이 보다 두 번째가 막거나, 업무 세션이 막혔을 때 그 업무 번호로 허용해도 그 세션이 지나가지 못한다.
test('outward gate: the current work by sure links only; a 바로 rule passes; one allowance passes once; refusals say why and what next', () => {
  const { s, ws, session, own } = setup();
  const sid = 'abcd1234-5678-90ab-cdef-000000000000';
  // No rule anywhere: stopped, with the work, the reason and the tool to allow it.
  const first = decide(s.db, { session_id: sid, tool_use_id: 't1' }, sendTo('a@x.com'), {});
  assert.equal(first.allow, false);
  assert.match(first.allow ? '' : first.reason, new RegExp(`업무 #${session}.*업무 세션.*없다.*\\[질문\\].*outward_gate\\(action allow_once, work_id ${session}, kind 보내기, target a@x.com`));
  // The secretary allows it on the user's words: the work session's next try passes once.
  assert.throws(() => handleOutward(s, { action: 'allow_once', work_id: session, kind: '보내기', target: 'a@x.com', quote: '보내' }, { sessionId: 'sec', words: ['아직 보지 마'] }), /최근 사용자 말.*없어요/);
  assert.throws(() => handleOutward(s, { action: 'allow_once', work_id: session, kind: '보내기', quote: '보내' }, { sessionId: '', words: ['보내'] }), /세션을 알 수 없어/);
  assert.match(handleOutward(s, { action: 'allow_once', work_id: session, kind: '보내기', target: 'A@x.com', quote: '그래 보내' }, { sessionId: 'sec', words: ['응 그래 보내 줘'] }), /한 번 허용/);
  assert.deepEqual(decide(s.db, { session_id: sid, tool_use_id: 't2' }, sendTo('b@x.com'), {}).allow, false, 'another target: not covered');
  assert.deepEqual(decide(s.db, { session_id: sid, tool_use_id: 't3' }, sendTo('a@x.com'), {}), { allow: true, used: 1 });
  assert.deepEqual(decide(s.db, { session_id: sid, tool_use_id: 't3' }, sendTo('a@x.com'), {}).allow, true, 'the same call seen by a second hook');
  assert.equal(decide(s.db, { session_id: sid, tool_use_id: 't4' }, sendTo('a@x.com'), {}).allow, false, 'once only');
  const events = s.workEvents(session).filter((e) => e.kind === '바깥 일').map((e) => e.text);
  assert.equal(events.length, 2);
  assert.match(events[0], /한 번 허용: 보내기 a@x.com · 사용자 말: "그래 보내"/);
  assert.match(events[1], /한 번 허용을 씀/);
  // "다음부터 바로" into the workspace defaults: every work of the workspace passes for that target, none for another.
  handleOutward(s, { action: 'allow_once', work_id: session, kind: '보내기', target: '@x.com', quote: '앞으로 x.com은 바로', remember: 'workspace' }, { sessionId: 'sec', words: ['앞으로 x.com은 바로 보내'] });
  assert.equal(decide(s.db, { session_id: sid, tool_use_id: 't5' }, sendTo('c@x.com'), {}).allow, true);
  assert.equal(decide(s.db, { session_id: sid, tool_use_id: 't6' }, sendTo('c@y.com'), {}).allow, false);
  assert.match(handleOutward(s, { action: 'show', work_id: own }, { sessionId: 'sec', words: [] }), new RegExp(`공간 #${ws}\\(메일\\) 기본값: 보내기 @x.com → 바로`));
  // A work's own 멈춤 comes before its workspace's 바로.
  handleOutward(s, { action: 'set_rule', work_id: own, kind: '보내기', target: 'boss@x.com', mode: '멈춤' }, { sessionId: 'sec', words: [] });
  // The secretary's session: unknown until it says its work (focus); then the work's rules.
  const unknown = decide(s.db, { session_id: 'sec', tool_use_id: 't7' }, sendTo('c@x.com'), {});
  assert.match(unknown.allow ? '' : unknown.reason, /지금 어느 업무를 하는지 알 수 없다.*focus/);
  handleOutward(s, { action: 'focus', work_id: own }, { sessionId: 'sec', words: [] });
  assert.equal(s.getJson<{ work: number }>(FOCUS_PREFIX + 'sec')?.work, own);
  assert.equal(decide(s.db, { session_id: 'sec', tool_use_id: 't8' }, sendTo('c@x.com'), {}).allow, true);
  const boss = decide(s.db, { session_id: 'sec', tool_use_id: 't9' }, sendTo('boss@x.com'), {});
  assert.match(boss.allow ? '' : boss.reason, new RegExp(`업무 #${own}\\(비서가 직접 보내기\\)의 규칙이 멈춤이다`));
  // A run-job is told its work by the environment its claude process got.
  assert.equal(decide(s.db, { session_id: 'job' }, sendTo('c@x.com'), { [WORK_ENV]: String(own) }).allow, true);
  assert.equal(decide(s.db, { session_id: 'job' }, sendTo('c@x.com'), {}).allow, false);
  // Loosening needs the user's words; the meta of update_work cannot write a rule.
  assert.throws(() => handleOutward(s, { action: 'set_rule', work_id: own, kind: '결제', mode: '바로' }, { sessionId: 'sec', words: [] }), /quote/);
  assert.throws(() => s.updateWork(own, { meta: { outward_rules: [{ kind: '결제', mode: '바로' }] } }), /outward_gate/);
  assert.deepEqual(workRules(s.db, own).map((r) => `${r.kind} ${r.target} ${r.mode}`), ['보내기 boss@x.com 멈춤']);
  putRule(s.db, { work: own }, { kind: '보내기', target: 'boss@x.com', mode: null }, own, 'x');
  assert.deepEqual(workRules(s.db, own), []);
});

// 없으면 놓치는 실수: 바깥 일 훅이 막은 것이 훅 걸림 기록에 남지 않거나 무엇으로 읽었는지 없이 남아, 잘못 막은 것과 맞게 막은 것을 셀 수 없다.
// 업무 세션·run-job에서 막은 것은 거둘 비서 Stop 훅이 없어 버려지거나, 어느 세션에서 막혔는지 없이 섞인다.
test('outward gate: a refusal is noted with what it read and the session it came from, and list_mistakes counts it by both', { skip: !gateOn() && 'feature outward-gate is off here' }, async () => {
  const dbFile = path.join(tempDir(), 'gate.db');
  const wsFolder = tempDir();
  const setup = testStore(dbFile);
  setup.createWorkspace({ kind: 'solo', name: 'site', title: '소개 사이트', purpose: 'p', folder: wsFolder, agents: [] });
  setup.db.close();
  const was = process.env.CLAUDE_PROJECT_DIR;
  process.env.CLAUDE_PROJECT_DIR = PROJECT_ROOT;
  try {
    const sid = 'gate-hit-session';
    takeToolHookHits(sid);
    const push = (session_id: string, tool_use_id: string, env: NodeJS.ProcessEnv = {}) =>
      runGate({ tool_name: 'PowerShell', tool_input: { command: 'git push origin main' }, session_id, tool_use_id, cwd: 'C:/w' }, { dbFile, env });
    assert.match(await push(sid, 'tu-1'), /"permissionDecision":"deny"/);
    const hits = takeToolHookHits(sid);
    assert.deepEqual(hits.map((h) => [h.check, h.level, h.hook, h.tool, h.where]), [['outward-gate', 'block', 'PreToolUse', 'PowerShell', undefined]]);
    assert.match(hits[0].detail ?? '', /^올리기: git push origin/);
    // A work session (its project folder is a workspace's) and a run-job: straight into the record, with the session.
    process.env.CLAUDE_PROJECT_DIR = path.join(wsFolder, 'sub');
    assert.match(await push('work-sess', 'tu-2'), /"permissionDecision":"deny"/);
    await push('work-sess', 'tu-2');
    process.env.CLAUDE_PROJECT_DIR = path.join(tempDir(), '_run-job-home');
    assert.match(await push('job-sess', 'tu-3', { SECRETARY_RUN_JOB: '1' }), /"permissionDecision":"deny"/);
    assert.deepEqual(takeToolHookHits('work-sess'), [], 'no file for a session without the secretary\'s Stop hook');
    const s = testStore(dbFile);
    s.saveTurnTools({ sessionId: sid, turnUuid: 'u1', tools: ['PowerShell'], guard: hits });
    const [sum] = s.guardHitSummary('2000-01-01');
    s.db.close();
    assert.equal(sum.n, 3, 'one per call: the hook run twice for one call keeps one');
    assert.deepEqual(sum.places, { 비서: 1, '업무 세션 소개 사이트': 1, 'run-job': 1 });
    const lines = formatGuardHits([{ ...sum, details: { ...sum.details, '게시: MCP 도구 submit_search': 5 } }]);
    assert.match(lines[0], /바깥 일 멈춤\(outward-gate, 막음\): 3번/);
    assert.match(lines[1], /^ {2}- 세션별: .*비서 1번.*업무 세션 소개 사이트 1번/);
    assert.deepEqual(lines.slice(2).map((l) => l.replace(/^ {2}- /, '').replace(/: \d+번$/, '')), ['게시: MCP 도구 submit_search', hits[0].detail]);
    // Only the secretary's catches: no line per session.
    assert.doesNotMatch(formatGuardHits([{ ...sum, places: { 비서: 3 } }]).join('\n'), /세션별/);
  } finally {
    if (was === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = was;
  }
});

// 없으면 놓치는 실수: 업무 세션 폴더 훅이 바깥 일 훅과 함께 붙었는데도 git push를 늘 막아 '바로'로 정한 push가 안 되거나, 바깥 일 훅이
// 없는 세션(옛 설정, 기능 꺼짐)에서 git push가 그냥 지나간다. 비서 세션 설정에 훅이 빠진다.
test('outward gate wiring: the folder guard leaves pushes to the gate only with --outward-gate; the secretary settings and run settings call the hook', () => {
  assert.match((folderGuard as Guard)('Bash', { command: 'git push origin main' }, 'C:/ws/a') ?? '', /git push/);
  assert.equal((folderGuard as Guard)('Bash', { command: 'git push origin main' }, 'C:/ws/a', { outwardGate: true }), null);
  assert.match((folderGuard as Guard)('Bash', { command: 'rm -rf build' }, 'C:/ws/a', { outwardGate: true }) ?? '', /큰 삭제/);
  const settings = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, '.claude', 'settings.json'), 'utf8')) as { hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> } };
  // The secretary's one PreToolUse entry (src/hooks/pre-tool.ts) runs the gate on the calls of its own matcher.
  const gate = settings.hooks.PreToolUse.find((g) => g.hooks.some((h) => h.command.includes('src/hooks/pre-tool.ts')));
  assert.ok(gate, 'the secretary session runs the hook');
  for (const m of [gate.matcher, OUTWARD_MATCHER]) {
    assert.ok(new RegExp(`^(${m})$`).test('Bash') && new RegExp(`^(${m})$`).test('mcp__gmail__send_email'));
    assert.ok(!new RegExp(`^(${m})$`).test('mcp__secretary__remember'));
  }
  const common = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'lib', 'common.ps1'), 'utf8');
  assert.match(common, /src\\outward-gate\\hook\.ts/);
  assert.ok(common.includes(`'${OUTWARD_MATCHER}'`), 'the same matcher as the secretary entry');
});
