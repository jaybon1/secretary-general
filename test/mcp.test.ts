import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs';
import { PROJECT_ROOT } from '../src/core/config.ts';
import type { Store } from '../src/store/store.ts';
import { guardsOn } from '../src/mistake-guards/mistake-guard-settings.ts';
import { MISTAKE_TOOLS } from '../src/mcp/mistake-tools.ts';
import { tempDir, testStore } from './helpers.ts';
import { runConsolidate } from '../src/memory/consolidate-run.ts';
import { readTally } from '../src/memory/consolidate-tally.ts';
import { writeOpenQuestionState } from '../src/store/open-questions.ts';
import { composeOn } from '../src/answer-compose/turns.ts';
import { gateOn } from '../src/outward-gate/settings.ts';

const text = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? '');

// [늘 남김] 없으면 놓치는 실수: 실제 MCP 서버에서 기억 저장 → 찾기 → 바꾸기가 끊겨, 비서가 기억을 남기거나 꺼내지 못한다(기억 핵심 경로).
test('MCP server: remember → recall → supersede → stats over stdio', async () => {
  const workspaces = tempDir();
  const answers = tempDir();
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(PROJECT_ROOT, 'src', 'mcp', 'server.ts')],
      env: {
        ...(process.env as Record<string, string>),
        SECRETARY_DB: path.join(tempDir(), 'mcp.db'),
        SECRETARY_WORKSPACE_ROOT: workspaces,
        SECRETARY_ANSWERS_DIR: answers,
      },
    }),
  );
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    // The mistake record's tools come with feature 'mistake-guards' (off in a copy that turned it off).
    assert.deepEqual(tools, [
      'create_work', 'create_workspace', 'forget', 'get_profile', 'get_unconsolidated_log', 'get_work',
      'list_memories', 'list_topics', 'list_workspaces', 'list_works', 'mark_consolidated', 'recall', 'remember', 'search_log',
      'stats', 'update_profile', 'update_work', ...(guardsOn() ? MISTAKE_TOOLS : []), ...(composeOn() ? ['compose_answer'] : []),
      ...(gateOn() ? ['outward_gate'] : []),
    ].sort());
    // 없으면 놓치는 실수: 마감 도구의 필드 스키마가 MCP를 거치며 깨져 비서가 검사 결과를 받지 못한다(칸이 틀리면 서버가 거절한다).
    if (composeOn()) {
      // The fields come from the answer file (the tool takes its path only): broken JSON tells its line, a wrong shape its field.
      const file = path.join(answers, 'cli-answer.json');
      const call = async () => client.callTool({ name: 'compose_answer', arguments: { file } });
      fs.writeFileSync(file, '{\n  "conclusion": "다 됐어요."\n  "next": "none"\n}');
      const broken = await call();
      assert.equal(broken.isError, true);
      assert.match(text(broken), /JSON이 깨졌다\(3줄/);
      fs.writeFileSync(file, JSON.stringify({ next: 'none' }));
      assert.match(text(await call()), /conclusion:/);
      fs.writeFileSync(file, JSON.stringify({ conclusion: '다 됐어요.', next: 'none', review: { answers_question: { ok: true, why: '바로 답함' } }, support: ['s1.1.2'], sections: [{ blocks: [{ list: ['하나', { text: '둘', sure: 'guess', no_source: '써 봐야 앎' }] }] }] }));
      const passed = text(await call());
      assert.match(passed, /통과 #\d+[^]*재검토/);
      assert.doesNotMatch(passed, /\*\*다 됐어요\.\*\*/, 'no draft');
      // Only a file in the answers folder.
      const away = await client.callTool({ name: 'compose_answer', arguments: { file: path.join(workspaces, 'a.json') } });
      assert.match(text(away), /답 파일은 /);
    }

    const r1 = text(await client.callTool({ name: 'remember', arguments: { kind: 'preference', content: '회의는 오전 10시 이후를 선호한다.' } }));
    assert.match(r1, /#1 저장/);
    const r2 = text(
      await client.callTool({
        name: 'remember',
        arguments: { kind: 'preference', content: '회의는 오후 2시 이후를 선호한다.', supersedes: [1], importance: 4 },
      }),
    );
    assert.match(r2, /무효 처리: #1/);

    const found = text(await client.callTool({ name: 'recall', arguments: { query: '회의 시간 선호' } }));
    assert.match(found, /오후 2시/);
    assert.doesNotMatch(found, /오전 10시/);

    const bad = await client.callTool({ name: 'update_profile', arguments: { content: '가'.repeat(5000), reason: 'x' } });
    assert.equal(bad.isError, true);

    const stats = JSON.parse(text(await client.callTool({ name: 'stats', arguments: {} })));
    assert.equal(stats.memoriesActive, 1);
    assert.equal(stats.memoriesInvalidated, 1);
    // 없으면 놓치는 실수: 비서가 덧붙인 말이 사용자 결정으로 기억에 남는다(2026-11-13 사용자 결정: 결정은 사용자 원문 발췌와 함께, 프로그램이 글자 그대로 있는지 확인).
    const noQuote = await client.callTool({ name: 'remember', arguments: { kind: 'decision', content: '회의는 화요일로 정했다.' } });
    assert.equal(noQuote.isError, true);
    assert.match(text(noQuote), /quote/);
    const pending = text(await client.callTool({ name: 'remember', arguments: { kind: 'decision', content: '회의는 화요일로 정했다.', quote: '화요일로 하자' } }));
    assert.match(pending, /#3 저장/);
    // 없으면 놓치는 실수(2026-11-24 사용자 결정): 비서가 건마다 정한 다시 볼 날이 안 남거나 기한 있는 할 일에도 받거나, 값을 빼면 프로그램이 붙인 날을
    // 말하지 않거나, 할 일을 닫을 때 갈래가 안 남고 빠져도 말이 없다.
    const later = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
    const todo = text(await client.callTool({ name: 'remember', arguments: { kind: 'action', content: '로고를 받으면 소개 페이지에 넣는다.', owner: 'secretary', condition: { kind: 'text', value: '로고 받음' }, review: later } }));
    assert.match(todo, /#4 저장/);
    assert.doesNotMatch(todo, /프로그램이 붙인/);
    assert.equal((await client.callTool({ name: 'remember', arguments: { kind: 'action', content: '보고서를 낸다.', owner: 'secretary', due: '2099-01-01', review: later } })).isError, true);
    assert.equal((await client.callTool({ name: 'remember', arguments: { kind: 'action', content: '보고서를 낸다.', owner: 'secretary', review: '2000-01-01' } })).isError, true);
    assert.match(text(await client.callTool({ name: 'remember', arguments: { kind: 'action', content: '사진 폴더를 정리한다.', owner: 'secretary' } })), /#5 저장 · 다시 볼 날 \d{4}-\d{2}-\d{2}\(프로그램이 붙인 14일 뒤/);
    assert.match(text(await client.callTool({ name: 'forget', arguments: { id: 4, reason: '로고 넣음', close_as: 'done' } })), /#4 무효 처리됨 \(할 일 완료\)/);
    assert.match(text(await client.callTool({ name: 'remember', arguments: { kind: 'action', content: '사진 폴더를 날짜별로 정리한다.', owner: 'secretary', supersedes: [5] } })), /닫은 할 일 #5의 갈래가 빠짐/);
    assert.doesNotMatch(text(await client.callTool({ name: 'remember', arguments: { kind: 'action', content: '사진 폴더를 연도별로 정리한다.', owner: 'secretary', supersedes: [6], close_as: 'merged' } })), /갈래가 빠짐/);

    // Simple job → shared quick folder, created on first use.
    const quick = text(
      await client.callTool({
        name: 'create_work',
        arguments: { quick: true, name: 'cafe-intro', title: '카페 소개', goal: '소개 페이지', done_criteria: ['끝낸다'], proof: ['p'] },
      }),
    );
    assert.match(quick, /업무 #1 준비됨 — 공간 #1 간단한 결과물 모음/);
    assert.ok(quick.includes(path.join(workspaces, 'quick-outputs')), 'quick folder lands under SECRETARY_WORKSPACE_ROOT');
    assert.match(quick, /업무 폴더: output\/research\/\d{8}-cafe-intro\//);
    // A second quick job reuses the same folder.
    assert.match(
      text(await client.callTool({ name: 'create_work', arguments: { quick: true, name: 'memo', title: '메모', goal: 'g', done_criteria: ['x'], proof: ['p'] } })),
      /공간 #1 /,
    );

    // Team workspace, reused by id.
    const ws = text(
      await client.callTool({
        name: 'create_workspace',
        arguments: {
          kind: 'team', name: 'web-team', title: '웹페이지 제작팀', purpose: '웹페이지 제작',
          agents: [{ name: 'developer', description: '코드', prompt: '코드를 쓴다.' }],
        },
      }),
    );
    assert.match(ws, /공간 #2 생성/);
    const onTeam = text(
      await client.callTool({ name: 'create_work', arguments: { workspace_id: 2, name: 'landing', title: '랜딩', goal: 'g', done_criteria: ['x'], proof: ['p'] } }),
    );
    assert.match(onTeam, /업무 #3 준비됨 — 공간 #2 웹페이지 제작팀/);
    // 없으면 놓치는 실수: 비서가 지시서 대조를 따로 부르는 것을 잊어 빠진 결정·빈 의도 칸을 모른 채 업무 세션을 띄운다.
    assert.match(onTeam, /--- 지시서 대조 \(delegate-check brief\) ---\n지시서 칸 빠짐: 의도/);
    assert.match(text(await client.callTool({ name: 'list_workspaces', arguments: {} })), /공간 #2 \[팀: developer\] 웹페이지 제작팀 · 업무 1건/);

    for (const args of [
      { name: 'Bad Name', quick: true, title: 'x', goal: 'x', done_criteria: ['x'], proof: ['p'] },
      { name: 'both', quick: true, workspace_id: 2, title: 'x', goal: 'x', done_criteria: ['x'], proof: ['p'] },
      { name: 'neither', title: 'x', goal: 'x', done_criteria: ['x'], proof: ['p'] },
      { name: 'missing', workspace_id: 99, title: 'x', goal: 'x', done_criteria: ['x'], proof: ['p'] },
    ]) {
      assert.equal((await client.callTool({ name: 'create_work', arguments: args })).isError, true, args.name);
    }

    await client.callTool({ name: 'update_work', arguments: { id: 3, status: '진행', session_ref: 'local_x' } });
    assert.match(text(await client.callTool({ name: 'list_works', arguments: { status: '진행' } })), /업무 #3 \[진행\] 랜딩 — 업무 세션 · 웹페이지 제작팀\(팀\)/);
    assert.match(text(await client.callTool({ name: 'get_work', arguments: { id: 3 } })), /이력\(최근 2개\):[\s\S]*REPORT\.md 아직 없음/);
    // 없으면 놓치는 실수: 비서가 보고 대조를 따로 부르는 것을 잊어 "지웠다"는 보고를 그 자리를 보지 않고 전한다.
    const teamDir = /공간 폴더\(세션 cwd\): (.+)/.exec(onTeam)![1].trim();
    const outDir = path.join(teamDir, /업무 폴더: (\S+)\/ \(/.exec(onTeam)![1]);
    fs.mkdirSync(path.join(outDir, 'scratch'), { recursive: true });
    fs.writeFileSync(path.join(outDir, 'REPORT.md'), `# 보고\n임시 폴더는 지웠다: ${path.join(outDir, 'scratch')}\n`);
    const done = text(await client.callTool({ name: 'get_work', arguments: { id: 3 } }));
    assert.match(done, /--- 보고 대조 \(delegate-check report\) ---\n보고 대조:[\s\S]*실제로 있음: /);
    fs.rmSync(path.join(outDir, 'REPORT.md'));
    // 없으면 놓치는 실수: 비서가 보고를 확인한 근거 없이 업무를 완료로 닫는다.
    const bare = await client.callTool({ name: 'update_work', arguments: { id: 3, status: '완료' } });
    assert.equal(bare.isError, true);
    assert.match(text(bare), /근거/);
    // 없으면 놓치는 실수: 계획 단계를 한꺼번에 만들지 못해 항목이 떨어져 나가거나, 이미 있는 단계에 업무 폴더를 붙이며 행이 하나 더 생기거나,
    // 단계가 끝났을 때 상위 업무의 남은 단계를 알리지 않는다.
    const plan = text(await client.callTool({ name: 'create_work', arguments: { title: '소개 페이지', executor: '비서', main_agenda: true, note: '초안', steps: [{ title: '시안', executor: '업무 세션' }, { title: '검수' }] } }));
    assert.match(plan, /^업무 #4 \[할 일\] 소개 페이지 \(초안\) — 비서 · 주요 현안 · .*\n {2}1\. #5 \[할 일\] 시안 — 업무 세션\n {2}2\. #6 \[할 일\] 검수 — 묶음$/);
    const attached = text(await client.callTool({ name: 'create_work', arguments: { for_step: 5, workspace_id: 2, name: 'intro', title: '시안', goal: 'g', done_criteria: ['x'], proof: ['p'] } }));
    assert.match(attached, /업무 #5 준비됨 — 공간 #2 웹페이지 제작팀 \(계획 단계에 업무 폴더를 붙임\)/);
    assert.match(text(await client.callTool({ name: 'update_work', arguments: { id: 5, status: '완료', evidence: '보고 확인' } })), /상위 업무 #4\(소개 페이지\) 남은 하위 1개: #6\(검수\) 할 일/);
    const closed = text(await client.callTool({ name: 'update_work', arguments: { id: 3, status: '완료', evidence: 'REPORT.md 확인', result: '끝' } }));
    assert.match(closed, /\[완료\]/);
    assert.doesNotMatch(closed, /상위 업무|주요 현안/);
    assert.match(text(await client.callTool({ name: 'list_works', arguments: { main_agenda: true } })), /^- \[#4\] 소개 페이지 — 할 일 \(초안\) · /);
    assert.match(text(await client.callTool({ name: 'get_work', arguments: { id: 4 } })), /하위 단계:\n {2}1\. #5 \[완료\] 시안 — 업무 세션\n {2}2\. #6 \[할 일\] 검수 — 묶음/);
    assert.equal((await client.callTool({ name: 'update_work', arguments: { id: 999, status: '진행' } })).isError, true);
    // 없으면 놓치는 실수: 비서가 공간에서 직접 하는 일에 공간 번호를 받지 않아 어느 공간의 일인지 장부에 남지 않거나, 그 일에 업무 폴더·지시서가 생긴다.
    const own = text(await client.callTool({ name: 'create_work', arguments: { title: '직접 해 보기', executor: '비서', workspace_id: 2 } }));
    assert.match(own, /^업무 #7 \[할 일\] 직접 해 보기 — 비서 · 웹페이지 제작팀\(팀\)/);
    assert.doesNotMatch(own, /업무 폴더|TASK\.md/);
    // 없으면 놓치는 실수: 비서·서브에이전트·run-job이 공간에서 하는 업무를 다시 볼 때 어느 폴더에서 일할지 몰라 다시 찾는다.
    assert.match(own, /\n {3}공간 폴더: .+/);
    assert.match(text(await client.callTool({ name: 'get_work', arguments: { id: 7 } })), /공간 폴더: /);
    assert.equal((await client.callTool({ name: 'create_work', arguments: { title: 'x', executor: '비서', quick: true } })).isError, true);
    assert.equal((await client.callTool({ name: 'create_work', arguments: { title: 'x', executor: '비서', workspace_id: 2, done_criteria: ['x'] } })).isError, true);
    // 없으면 놓치는 실수: 지시서가 report.md를 결과 파일로 시켜 Windows에서 업무 보고서 REPORT.md와 같은 파일이 되고 업무 세션이 멈춘다.
    const clash = await client.callTool({ name: 'create_work', arguments: { workspace_id: 2, name: 'clash', title: 'x', goal: '결과를 report.md에 쓴다', done_criteria: ['x'], proof: ['p'] } });
    assert.equal(clash.isError, true);
    assert.match(text(clash), /report\.md.*대소문자/);
    // 없으면 놓치는 실수: 지시서가 결과 파일을 task.md·Plan.md로 시켜 업무 지시서 TASK.md나 계획 plan.md를 덮어쓴다.
    for (const [name, reserved] of [['task.md', 'TASK.md'], ['PLAN.md', 'plan.md']]) {
      const r = await client.callTool({ name: 'create_work', arguments: { workspace_id: 2, name: 'clash2', title: 'x', goal: 'g', done_criteria: [`결과를 ${name}에 쓴다`], proof: ['p'] } });
      assert.equal(r.isError, true, name);
      assert.ok(text(r).includes(name) && text(r).includes(reserved), text(r));
    }
    assert.match(text(await client.callTool({ name: 'create_work', arguments: { workspace_id: 2, name: 'plain', title: 'x', goal: 'g', done_criteria: ['x'], proof: ['REPORT.md에 결과가 있다'] } })), /준비됨/);
  } finally {
    await client.close();
  }
});

// [늘 남김] 없으면 놓치는 실수: 업무 세션에 주는 읽기 전용 기억 서버(--readonly)가 recall·search_log 밖의 도구를 내주거나 recall이 DB에 쓴다.
test('MCP server --readonly: only recall and search_log, and recalls write nothing', async () => {
  const db = path.join(tempDir(), 'ro.db');
  const s = testStore(db);
  const { id } = s.remember({ kind: 'fact', content: '알림 앱 기본값은 켜짐이다.' });
  const usageRows = () => s.stats().injectedTokensLast7d;
  const before = usageRows();
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(PROJECT_ROOT, 'src', 'mcp', 'server.ts'), '--readonly'],
      env: { ...(process.env as Record<string, string>), SECRETARY_DB: db, SECRETARY_SEMANTIC_SEARCH: 'off' },
    }),
  );
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ['recall', 'search_log']);
    assert.match(text(await client.callTool({ name: 'recall', arguments: { query: '알림 앱 기본값' } })), /켜짐/);
    assert.match(text(await client.callTool({ name: 'recall', arguments: { ids: [id] } })), /켜짐/);
    const r = await client.callTool({ name: 'remember', arguments: { kind: 'fact', content: 'x' } });
    assert.equal(r.isError, true);
    assert.equal(s.getMemory(id)?.access_count, 0, 'readonly recall does not touch memories');
    assert.equal(usageRows(), before, 'readonly recall does not log usage');
  } finally {
    await client.close();
  }
});

// [늘 남김] 없으면 놓치는 실수: 읽기 전용 서버(run-job·업무 세션)가 옛 DB를 옮기거나 없는 DB를 새로 만든다(DB 옮기기).
test('MCP server --readonly opens the DB read-only: an old one is not migrated, a missing one is not made', async () => {
  const dir = tempDir();
  const old = path.join(dir, 'old.db');
  const s = testStore(old, 10);
  s.remember({ kind: 'fact', content: '옛 DB의 기억이다.' });
  s.db.close();
  const version = () => {
    const raw = testStore(old, 0).db;
    const v = (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    raw.close();
    return v;
  };
  for (const [db, query] of [[old, '옛 DB'], [path.join(dir, 'none.db'), '아무거나']] as const) {
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [path.join(PROJECT_ROOT, 'src', 'mcp', 'server.ts'), '--readonly'],
        env: { ...(process.env as Record<string, string>), SECRETARY_DB: db, SECRETARY_SEMANTIC_SEARCH: 'off' },
      }),
    );
    try {
      assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), ['recall', 'search_log']);
      await client.callTool({ name: 'recall', arguments: { query } });
    } finally {
      await client.close();
    }
  }
  assert.equal(version(), 10, 'still on its old schema');
  assert.ok(!fs.existsSync(path.join(dir, 'none.db')), 'no DB made');
});

// [늘 남김] 없으면 놓치는 실수: 기억 정리 보고의 개수(새 기억·대체·무효·현안·프로필)를 모델이 세어 틀리거나(2026-11-12 비교 시험:
// 보고 33개, DB 37개), 같은 때 비서가 대화 중 저장한 기억까지 세어, 비서가 사용자에게 틀린 숫자를 전한다.
test('MCP server: get_unconsolidated_log hands out whole messages, a long one part by part; the consolidation run counts only its own writes', async () => {
  const db = path.join(tempDir(), 'log.db');
  const s = testStore(db);
  const long = 'ㄱ'.repeat(20_000) + 'ㄴ'.repeat(20_000) + '끝';
  s.appendLog(
    ['짧은 말', '가'.repeat(1500), long, '다음 말'].map((content, n) => ({
      // A minute ahead: the candidates citing these rows are said after the memories the test saves (the time a verdict compares).
      session_id: 's', message_uuid: `m${n}`, role: n % 2 ? 'assistant' : 'user', content, created_at: new Date(Date.now() + 60_000 + n).toISOString(),
    })) as Parameters<Store['appendLog']>[0],
  );
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(PROJECT_ROOT, 'src', 'mcp', 'server.ts'), '--staff', 'memory-consolidation'],
      env: { ...(process.env as Record<string, string>), SECRETARY_DB: db, SECRETARY_SEMANTIC_SEARCH: 'off', SECRETARY_CONSOLIDATE_REVIEW: 'on' },
    }),
  );
  const next = async () => text(await client.callTool({ name: 'get_unconsolidated_log', arguments: { budget_tokens: 20000 } }));
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    assert.ok(!r.isError, `${name}: ${text(r)}`);
  };
  const mark = async (id: string) => call('mark_consolidated', { through_log_id: Number(id) });
  const refused = async (name: string, args: Record<string, unknown>) => assert.ok((await client.callTool({ name, arguments: args })).isError, `${name} is refused`);
  // The secretary's own memories, one before the run and one while it runs (its own server has no --staff).
  const old = s.remember({ kind: 'fact', content: '옛 사실: 회의는 월요일이다' }).id;
  const wrong = s.remember({ kind: 'fact', content: '틀린 사실: 고양이 이름은 나비다' }).id;
  // Saved by the secretary from row 1 during the chat, with tags the migration split by spaces.
  const fromChat = s.remember({ kind: 'action', content: '대화 중 저장: 화분을 산다', tags: ['화분', '할', '일'], sourceLogId: 1 }).id;
  // A to-do the talk names (its last row), and one the run ends (its close kept as done).
  const textTodo = s.remember({ kind: 'action', content: '로고 파일을 받으면 소개 페이지에 넣는다' }).id;
  s.setAction(textTodo, { owner: 'secretary', condition: { kind: 'text', value: '로고 파일 받음' }, by: 't' });
  s.db.prepare('UPDATE raw_log SET content = ? WHERE id = 4').run(`다음 말: 로고를 넣었어요(할 일 #${textTodo})`);
  const bulbs = s.remember({ kind: 'action', content: '칸나구근 심기' }).id;
  s.setAction(bulbs, { owner: 'user', due: '2099-01-01', by: 't' });
  try {
    // 없으면 놓치는 실수: 정리 담당이 끝 번호를 잘못 적어, 넘겨받지 않은(읽지 않은) 대화까지 정리 끝으로 표시되고 거기서 나올 기억이 영영 빠진다.
    await refused('mark_consolidated', { through_log_id: 0 });
    // 없으면 놓치는 실수: 긴 비서 답의 뒷부분을 못 읽어 답 대화 판정이 틀린다(search_log가 연 대화도 1,500자로 자름). 앞뒤 대화까지 전문이면 출력이 불어난다.
    assert.ok(text(await client.callTool({ name: 'search_log', arguments: { log_id: 3, full: true } })).includes(long), 'the row asked for comes whole');
    const next4 = text(await client.callTool({ name: 'search_log', arguments: { log_id: 4, full: true } }));
    assert.ok(next4.includes('다음 말') && !next4.includes('끝'), 'a neighbour is still cut');
    assert.ok(!text(await client.callTool({ name: 'search_log', arguments: { log_id: 3 } })).includes('끝'), 'cut without full');
    let r = await next();
    assert.ok(r.includes('가'.repeat(1500)), 'a 1,500-char reply comes whole');
    // 없으면 놓치는 실수: 정리 담당이 대화 중 이미 저장한 내용을 다시 후보로 냈다가 버린다(정리 한 번마다 되풀이).
    assert.match(r, new RegExp(`\\[log #1 [^\\]]*\\] \\(이 줄에서 이미 저장한 기억: #${fromChat}\\)`));
    assert.match(r, /through_log_id=2 · 남은 미정리 2건\n알림: 후보 글에는/);
    await refused('mark_consolidated', { through_log_id: 3 });
    assert.equal(s.consolidatedThrough(), 0, 'a number past the batch moves nothing');
    // 없으면 놓치는 실수: 정리 담당이 배치의 결정을 스스로 적지 않고(목록 먼저) 정리 위치를 옮겨, 알파벳 질문이 아닌 결정이 빠진다.
    await refused('mark_consolidated', { through_log_id: 2 });
    await refused('fill_decision_cells', { fills: [{ cell: 'D1', reason: 'one_off' }] });
    await call('list_decisions', { decisions: [] });
    // 없으면 놓치는 실수: 정리 담당이 첫 배치만 정리 완료로 적고 남은 대화를 둔 채 뒷정리(4-1·4-3)로 넘어가 정리가 늦어진다.
    assert.match(text(await client.callTool({ name: 'mark_consolidated', arguments: { through_log_id: 2 } })), /이번 정리에 남은 대화 2건 → get_unconsolidated_log/);
    await refused('get_talk_todos', {});
    await refused('get_memory_pairs', {});
    r = await next();
    assert.match(r, /\[log #3 .*\] \(1\/3 부분\)/);
    assert.match(r, /through_log_id=2 · 남은 미정리 2건\n로그 #3의 다음 부분이 남았다/);
    await mark('2');
    assert.match(await next(), /\(2\/3 부분\)\nㄴ/);
    r = await next();
    assert.match(r, /\(3\/3 부분\)\n끝\n\nthrough_log_id=3 · 남은 미정리 1건\n알림: /);
    await call('list_decisions', { decisions: [] });
    await mark('3');
    assert.match(await next(), /다음 말/);
    // Memory candidates go through propose_memory → judge_memory (memory/consolidate-verdicts.ts): every close memory listed gets a verdict.
    const propose = async (content: string, row = 1) => {
      const r = text(await client.callTool({ name: 'propose_memory', arguments: { kind: 'fact', content, source_log_id: row } }));
      return { key: /후보 (C\d+)/.exec(r)![1], near: [...r.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1])) };
    };
    const report = (await runConsolidate(s, 'idle', async () => {
      const c1 = await propose('정리 담당이 저장한 첫 사실: 사용자는 차를 좋아한다');
      // 없으면 놓치는 실수: 대화 중 그 줄에서 이미 저장한 기억과 같은 사실을 정리 담당이 모두 unrelated로 판정해 같은 내용 기억이 둘 생긴다.
      const unrelated = (ids: number[]) => ids.map((id) => ({ id, observation_about: '기억', verdict: 'unrelated' }));
      const back = await client.callTool({ name: 'judge_memory', arguments: { candidate: c1.key, about: '사용자', duration: 'lasting', verdicts: unrelated(c1.near) } });
      assert.ok(back.isError && text(back).includes('근거 대화 #1에서 이미 저장한 기억') && text(back).includes(`#${fromChat} action`), text(back));
      // Asked once only: unrelated again (with the row's memory judged too) is taken.
      await call('judge_memory', { candidate: c1.key, about: '사용자', duration: 'lasting', verdicts: unrelated([...new Set([...c1.near, fromChat])]) });
      const c2 = await propose('바뀐 사실: 회의는 화요일이다');
      assert.ok(c2.near.includes(old), 'the old meeting day is listed as close');
      // 없으면 놓치는 실수: 다른 기억의 판정(changes·ends)이 섞여 있으면 되묻지 않아, 그 줄에서 이미 저장한 사실이 또 저장된다.
      const c2verdicts = (ids: number[]) => ({ candidate: c2.key, about: '회의', duration: 'lasting', verdicts: ids.map((id) => ({ id, observation_about: '회의', verdict: id === old ? 'changes' : 'unrelated' })) });
      const back2 = await client.callTool({ name: 'judge_memory', arguments: c2verdicts(c2.near) });
      assert.ok(back2.isError && text(back2).includes('근거 대화 #1에서 이미 저장한 기억'), text(back2));
      await call('judge_memory', c2verdicts([...new Set([...c2.near, fromChat])]));
      s.remember({ kind: 'fact', content: '비서가 대화 중 같은 때 저장한 사실: 점심은 국수였다' });
      // 없으면 놓치는 실수: 주제 이름을 바꿔 적은 요약은 어느 주제의 요약으로도 세지 않아, 그 주제가 정리 때마다 다시 요약 대상이 된다.
      await refused('remember', { kind: 'summary', content: '주제 요약', tags: ['없는 주제', '요약'] });
      // 없으면 놓치는 실수: 주제 요약에 질문 알파벳("J·K 답 대기")을 그대로 써서, 다음 세션에서 뜻 없는 말이 요약으로 붙는다.
      await refused('remember', { kind: 'summary', content: '주제 요약: 사용자의 J·K 답 대기', tags: ['화분', '요약'] });
      await call('remember', { kind: 'summary', content: '주제 요약', tags: ['화분', '요약'] });
      // 없으면 놓치는 실수: 같은 주제 요약을 supersedes 없이 한 번 더 저장해(같은 글이든 다른 글이든) 한 주제에 요약 둘이 살아 남는다.
      assert.match(text(await client.callTool({ name: 'remember', arguments: { kind: 'summary', content: '주제 요약', tags: ['화분', '요약'] } })), /이미 같은 글로 저장돼 있어 새로 쓰지 않음/);
      await refused('remember', { kind: 'summary', content: '고쳐 쓴 주제 요약', tags: ['화분', '요약'] });
      // On this server remember takes summaries only and forget is refused: an old state ends through a judged candidate.
      await refused('remember', { kind: 'fact', content: '판정 없이 저장하려는 사실', allow_similar: true });
      await refused('forget', { id: wrong, reason: '틀림' });
      // 없으면 놓치는 실수: 정리 담당이 낸 할 일의 "질문 답함" 조건이 질문 알파벳 그대로 저장돼, 새 세션에서 같은 알파벳이 다른 질문을 가리킨다.
      writeOpenQuestionState(s, { lastLogId: 0, open: ['B'], defs: { B: { text: 'B. 색은 바꿀까요?', session: 'q', at: new Date().toISOString(), logId: 2 } } });
      const asked = text(await client.callTool({ name: 'propose_memory', arguments: { kind: 'action', content: '색 질문에 답을 받으면 색을 바꾼다', source_log_id: 2, owner: 'secretary', condition: { kind: 'question_answered', value: 'b' } } }));
      const ca = { key: /후보 (C\d+)/.exec(asked)![1], near: [...asked.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1])) };
      await call('judge_memory', { candidate: ca.key, about: '색', duration: 'lasting', verdicts: ca.near.map((id) => ({ id, observation_about: '기억', verdict: 'unrelated' })) });
      const c3 = await propose('판정하지 않고 둔 후보');
      await refused('mark_consolidated', { through_log_id: 4 });
      await call('judge_memory', { candidate: c3.key, about: '후보', duration: 'lasting', verdicts: [], withdraw_reason: '시험' });
      // 없으면 놓치는 실수(2026-11-24 사용자 결정): 정리가 끝낸 할 일의 갈래가 남지 않는다.
      const c5 = await propose('칸나구근 심기 끝남', 3);
      assert.ok(c5.near.includes(bulbs), 'the to-do is listed as close');
      await call('judge_memory', { candidate: c5.key, about: '칸나구근', duration: 'lasting', verdicts: c5.near.map((id) => ({ id, observation_about: '기억', verdict: id === bulbs ? 'ends' : 'unrelated' })) });
      await call('list_works', { main_agenda: true });
      await call('update_profile', { content: '# 프로필', reason: '시험' });
      await call('list_decisions', { decisions: [] });
      // 없으면 놓치는 실수: 배치에서 "끝냈다"는 기억을 저장하고도 그 일의 열린 할 일을 닫지 않은 채 정리 위치를 옮긴다.
      const bought = text(await client.callTool({ name: 'propose_memory', arguments: { kind: 'event', content: '화분을 샀다', tags: ['화분'], source_log_id: 4 } }));
      const cb = { key: /후보 (C\d+)/.exec(bought)![1], near: [...bought.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1])) };
      await call('judge_memory', { candidate: cb.key, about: '화분', duration: 'once', verdicts: unrelated(cb.near) });
      const cellsText = text(await client.callTool({ name: 'mark_consolidated', arguments: { through_log_id: 4 } }));
      assert.match(cellsText, new RegExp(`할 일 닫기 칸[\\s\\S]*T1: 할 일 #${fromChat} [\\s\\S]*fill_todo_cells`));
      await refused('fill_todo_cells', { fills: [{ cell: 'T1' }] });
      await call('fill_todo_cells', { fills: [{ cell: 'T1', keep_reason: '산다는 할 일과 샀다는 일이 다른 화분' }] });
      assert.deepEqual(readTally(s).todoCells, [`#${fromChat} 남김: 산다는 할 일과 샀다는 일이 다른 화분`], 'the fill is kept for the evaluation');
      assert.match(text(await client.callTool({ name: 'mark_consolidated', arguments: { through_log_id: 4 } })), /이번 정리에 남은 대화 없음/);
      // The upkeep after the batches: close pairs (none without vectors).
      assert.match(text(await client.callTool({ name: 'get_memory_pairs', arguments: {} })), /짝 없음/);
      // 없으면 놓치는 실수(2026-12-01 사용자 결정): 이번 대화에 나온 할 일이 끝났거나 조건이 채워졌는데 열린 채 남거나, 정리가 대화에 나오지 않은
      // 할 일까지 매번 훑거나, 근거 대화 없이 표시를 달거나, 판단이 보고에 안 붙고 판단 안 한 것이 말없이 빠진다.
      const talk = text(await client.callTool({ name: 'get_talk_todos', arguments: {} }));
      assert.match(talk, new RegExp(`대화 #1~#4에 나온 열린 할 일 2개:\\n- #${textTodo} \\[비서 · 조건 로고 파일 받음 \\(기다림\\)[^\\n]*\\n- #\\d+ \\[비서 · 조건 #2에서 물은 질문 B에 답함`), 'named in a row, or saved from one (this run\'s own to-do too); one without its values is left out');
      await refused('judge_talk_todo', { id: wrong, verdict: 'waiting', reason: '#2' });
      await refused('judge_talk_todo', { id: textTodo, verdict: 'met', reason: '로고를 넣었다는 대화 #4' });
      await refused('judge_talk_todo', { id: fromChat, verdict: 'met', reason: '대화 #1', log_id: 1 });
      await call('judge_talk_todo', { id: textTodo, verdict: 'met', reason: '로고를 넣었다는 대화 #4', log_id: 4 });
      await call('judge_talk_todo', { id: Number(/- #(\d+) \[비서 · 조건 #2에서/.exec(talk)![1]), verdict: 'done', reason: '색을 바꿨다는 대화 #3', log_id: 3 });
      return '정리 보고';
    })).report!;
    assert.equal(report.ok, true, report.text);
    assert.equal(report.text.split('\n\n')[0], '정리 보고');
    assert.ok(s.getMemory(old)!.superseded_by, 'the changed memory is replaced');
    assert.equal(s.getMemory(wrong)!.valid_to, null, 'forget was refused');
    // A candidate dropped without a verdict is counted with its reason (C10).
    assert.match(report.text, /\[프로그램이 센 이번 정리 결과\] 새 기억 5개 · 대체 2개 · 무효 0개 · 판정 없이 버린 후보 1개 · 주제 요약 1개 · 프로필 갱신함\(v\d+\)\n새 기억 번호: #\d+, #\d+, #\d+, #\d+, #\d+\n버린 후보: C4: 시험\n\n/);
    assert.match(report.text, new RegExp(`대화에 나온 할 일 판단\\(정리 담당, 닫지 않음[^\\n]*\\): 끝났을 듯 1 · 조건 채워졌을 듯 1 · 그대로 0 · 쓸모없을 듯 0\\n- #${textTodo} 조건 채워졌을 듯\\(대화 #4\\): 로고 파일을 받으면[^\\n]* — 로고를 넣었다는 대화 #4\\n- #\\d+ 끝났을 듯\\(대화 #3\\): 색 질문에[^\\n]*\\n\\n검수\\(다른 Haiku, 읽기만\\): \\d+번[^\\n]* · 실패 \\d+번`));
    // 없으면 놓치는 실수: 검수 담당을 못 띄우면(여기서는 테스트의 모델 호출 막음) 정리가 멈추거나 실패가 보고에서 빠진다.
    assert.match(report.text, /검수 실패\(배치 #\d+~#\d+\): 테스트 중에는/);
    assert.equal((s.db.prepare('SELECT kind FROM action_closes WHERE memory_id = ?').get(bulbs) as { kind: string } | undefined)?.kind, 'done', 'a to-do the run ended is closed as done');
    assert.equal(s.getMemory(textTodo)?.valid_to, null, 'the run only judges a to-do the talk named');
    assert.deepEqual([s.getAction(textTodo)?.state, s.getAction(textTodo)?.marked_by, s.getAction(textTodo)?.marked_log_id], ['maybe_met', 'consolidation', 4], 'marked for the secretary\'s to-do notice');
    const saved = s.liveActions().find((a) => a.content === '색 질문에 답을 받으면 색을 바꾼다');
    assert.equal(saved?.action?.cond_value, '2:B', 'kept as the row that asked and its label there');
    assert.equal(saved?.action?.done_log_id, 3, 'a done verdict leaves the seems-done mark on its row');
  } finally {
    await client.close();
  }
});

// 없으면 놓치는 실수: 큰 배치(설정 batchTokens)가 도구 답 하나로 나가 Claude Code가 그 답을 정리 담당이 못 읽는 파일로 돌리거나, 이어지는 쪽을
// 같은 줄부터 다시 주거나, mark_consolidated 뒤 다음 배치를 받으라고 말하지 않는다.
test('MCP server: a batch bigger than a page comes in pages up to its size, and the mark says to take the next batch', async () => {
  const db = path.join(tempDir(), 'pages.db');
  const s = testStore(db);
  s.appendLog(
    ['가', '나', '다', '라'].map((ch, n) => ({ session_id: 's', message_uuid: `p${n}`, role: n % 2 ? 'assistant' : 'user', content: ch.repeat(9000), created_at: new Date(Date.now() + n).toISOString() })) as Parameters<Store['appendLog']>[0],
  );
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(PROJECT_ROOT, 'src', 'mcp', 'server.ts'), '--staff', 'memory-consolidation'],
      env: { ...(process.env as Record<string, string>), SECRETARY_DB: db, SECRETARY_SEMANTIC_SEARCH: 'off', SECRETARY_CONSOLIDATE_REVIEW: 'off', SECRETARY_CONSOLIDATE_BATCH_TOKENS: '20000' },
    }),
  );
  const next = async () => text(await client.callTool({ name: 'get_unconsolidated_log', arguments: {} }));
  try {
    let r = await next();
    assert.match(r, /through_log_id=1 · 남은 미정리 3건[\s\S]*다음 쪽으로 이어진다/);
    await client.callTool({ name: 'list_decisions', arguments: { decisions: [] } });
    assert.match(text(await client.callTool({ name: 'mark_consolidated', arguments: { through_log_id: 1 } })), /다음 쪽이 남아/, 'not marked before the last page');
    r = await next();
    assert.ok(r.includes('나'.repeat(9000)) && !r.includes('가'.repeat(9000)), 'the next page goes on after the last row handed');
    assert.match(r, /through_log_id=2 · 남은 미정리 2건[\s\S]*list_decisions에 적고/);
    await client.callTool({ name: 'list_decisions', arguments: { decisions: [] } });
    const marked = text(await client.callTool({ name: 'mark_consolidated', arguments: { through_log_id: 2 } }));
    assert.match(marked, /log #2까지 정리 완료로 기록 · 이번 정리에 남은 대화 2건 → get_unconsolidated_log로 다음 배치를 받는다$/);
    assert.match(await next(), /\[log #3 [\s\S]*through_log_id=3/);
  } finally {
    await client.close();
  }
});
