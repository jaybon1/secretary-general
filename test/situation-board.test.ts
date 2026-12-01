import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { boardBlock, markBoardPending } from '../src/session-continuity/situation-board.ts';
import { boardContext, HANDOFF_MARK } from '../src/session-continuity/situation-board-notice.ts';
import { updateOpenQuestions } from '../src/store/open-questions.ts';
import { addStructuredMessage, settleStructuredMessage } from '../src/store/structured-messages.ts';
import { say, tempStore } from './helpers.ts';
import { NO_MODEL_ENV, assertModelCallsAllowed } from '../src/core/no-model-calls.ts';
import { runJobScript } from '../src/staff/launch.ts';
import { PROJECT_ROOT } from '../src/core/config.ts';
import { spawnSync } from 'node:child_process';

// No real transcripts in tests.
const offline = { catchUp: () => 0 };

// [늘 남김] 없으면 놓치는 실수: 시험을 돌릴 때 실제 run-job·claude 명령이 떠 모델을 부른다.
test('under the tests\' mark the real run-job and claude are refused', async () => {
  assert.ok(process.env[NO_MODEL_ENV], 'test/env.ts sets the mark');
  await assert.rejects(runJobScript(['-Model', 'haiku'], 'none.txt', 1000), /테스트 중에는 claude·run-job을 부르지 않아요/);
  assert.doesNotThrow(() => assertModelCallsAllowed('x', {}), 'without the mark nothing is refused');
  // The PowerShell scripts find claude in one place (common.ps1 Get-ClaudeExe), which refuses too.
  if (process.platform === 'win32') {
    const common = path.join(PROJECT_ROOT, 'scripts', 'lib', 'common.ps1');
    const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `. '${common}'; Get-ClaudeExe`], { encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /SECRETARY_NO_MODEL_CALLS/);
  }
});

// [늘 남김] 없으면 놓치는 실수: 새 세션의 첫 질문에 상황판이 안 붙거나, 질문마다 다시 붙거나, 넘기기 첫 질문에 붙는다(기억 주입).
test('only the first prompt of a session marked at its start gets the board, made from the DB', () => {
  const s = tempStore();
  say(s, 'old-sess-1', 'user', '소개 페이지 문구 다듬어 줘');
  say(s, 'old-sess-1', 'assistant', '**문구 2차 시안을 만들었어요.**\n\n설명\n\n다음 행동 및 순서:\n1. 시안 보고 고를 것 알려 주기');
  markBoardPending(s, 'new');
  const ctx = boardContext(s, 'new', '', offline);
  assert.match(ctx, /^<secretary-board>/);
  assert.match(ctx, /> 이어서: …/);
  assert.match(ctx, /직전 세션 old-sess/);
  assert.equal(boardContext(s, 'new', '', offline), '');
  assert.equal(boardContext(s, 'never-started', '', offline), '');
  // A handoff prompt gets no board: that session runs session-handoff-wake after archiving the old one.
  markBoardPending(s, 'handed');
  assert.equal(boardContext(s, 'handed', `${HANDOFF_MARK}\n넘길 일 없음`, offline), '');
  assert.equal(s.getMeta('board_pending:handed'), undefined);
});

// 없으면 놓치는 실수: 프로그램이 만든 상황판에 "> 이어서:"를 쓸 근거(부른 요청, 마지막 답의 결론과 다음 행동, 그 뒤 원문, 열린 업무)가 빠지거나,
// 업무 세션의 업무·사용자 할 일처럼 다른 안내가 이미 붙이는 것을 또 실어 상황판이 커진다.
test('the board holds the last talk, the rows after its last answer, the secretary\'s open works and to-dos, and the carried questions', () => {
  const s = tempStore();
  say(s, 'old-sess-2', 'user', '로고 넣은 시안 보여 줘');
  say(s, 'old-sess-2', 'assistant', '**로고 넣은 시안을 만들었어요.**\n\n긴 설명 '.padEnd(200, '…') + '\n\nA. 어느 시안으로 할까요?\n1. 첫째 (추천)\n2. 둘째\n\n다루는 업무:\n- 업무3(소개 페이지) [진행]\n\n다음 행동 및 순서:\n1. 남은 질문에 답해 주세요: A(시안 고르기)');
  updateOpenQuestions(s, 'old-sess-2');
  // Said on the other server after that answer: no answer took it up yet.
  say(s, 'other-srv', 'user', '시안은 내일 볼게');
  const mine = s.createWork({ title: '소개 페이지 손보기', status: '진행', meta: { note: '시안 고르기 기다림' } }).work;
  s.createWork({ title: '업무 세션이 하는 일', status: '진행', executor: '업무 세션' });
  s.createWork({ title: '끝난 일', status: '완료', evidence: '끝남' });
  const todo = s.remember({ kind: 'action', content: '시안을 고르면 페이지에 넣는다' }).id;
  s.setAction(todo, { owner: 'secretary', condition: { kind: 'text', value: '사용자가 시안을 고름' }, by: 't' });
  const users = s.remember({ kind: 'action', content: '로고 파일을 보낸다' }).id;
  s.setAction(users, { owner: 'user', by: 't' });

  const ctx = boardBlock(s, { sessionId: 'new', viewOnly: true });
  assert.match(ctx, /그 답 앞 사용자의 마지막 말[^\n]*\n {2}- \(#\d+\) "로고 넣은 시안 보여 줘"/);
  assert.match(ctx, /비서의 마지막 답 \(#\d+[^\n]*\n {2}첫 줄: 로고 넣은 시안을 만들었어요\.\n {2}끝부분:\n {4}다루는 업무:\n {4}- 업무3\(소개 페이지\) \[진행\]\n {4}다음 행동 및 순서:/);
  assert.doesNotMatch(ctx, /긴 설명/, 'the middle of the answer is left out');
  assert.match(ctx, /\[마지막 답 뒤 대화 원문\][^\n]*\n\[#\d+ [^\n]*세션 other-sr 사용자\]\n시안은 내일 볼게\n\[원문 끝\]/);
  assert.match(ctx, new RegExp(`## 열린 업무[^\\n]*\\n- 업무${mine.id}\\(소개 페이지 손보기\\) \\[진행\\] — 시안 고르기 기다림`));
  assert.doesNotMatch(ctx.split('## 열린 업무')[1].split('## 비서 할 일')[0], /업무 세션이 하는 일|끝난 일/, 'a work session\'s work comes with the watch lines; a finished one not at all');
  assert.match(ctx, /돌고 있는 업무[^\n]*\n- 업무 \d+ "업무 세션이 하는 일"/);
  assert.match(ctx, new RegExp(`## 비서 할 일 \\(사용자 할 일 1개는 할 일 요약에 있다\\)\\n- #${todo} \\[비서 · 조건 사용자가 시안을 고름 \\(기다림\\)\\]`));
  assert.doesNotMatch(ctx, /로고 파일을 보낸다/);
  assert.match(ctx, /남은 질문\(보기만, 알파벳 그대로\):\n- A\. 어느 시안으로 할까요\?/);
  // Only looking does not relabel: the first prompt of a new session still does it once.
  assert.match(boardBlock(s, { sessionId: 'new' }), /- A \(#\d+\)\. 어느 시안으로 할까요\?/);
});

// 없으면 놓치는 실수: 마지막 답을 마감 도구가 남긴 칸이 아니라 원문을 잘라 읽거나(프로그램이 정한 남은 질문·기다리기 단계가 빠짐),
// 앱이 턴 끝에 남긴 [턴 요약] 줄을 마지막 답으로 읽는다.
test('the last answer is read from the fields tied to it, past a recap row; an answer without them from its text', () => {
  const s = tempStore();
  say(s, 'old-sess-3', 'user', '소개 페이지 정리해 줘');
  say(s, 'old-sess-3', 'assistant', '**원문 첫 줄이에요.**\n\n다음 행동 및 순서:\n1. 원문 단계');
  const reply = s.sessionTail('old-sess-3', 1, 'assistant')[0];
  const id = addStructuredMessage(s.db, {
    kind: 'secretary_answer',
    schemaVersion: 7,
    sessionId: 'old-sess-3',
    turnId: 't-x',
    source: 'compose_answer',
    json: { conclusion: '칸의 결론이에요.', questions: [{ short: '저장 위치' }], next: { steps: [{ text: '기다리기', wait: { work: 900001 } }] }, shown: { labels: ['C'], steps: ['남은 질문에 답해 주세요: B(색), C(저장 위치)', '정리 작업 결과 기다리기 (끝나면 비서가 알려 드려요)'] } },
    markdown: '',
  });
  settleStructuredMessage(s.db, id, { rawLogId: reply.id, same: true });
  say(s, 'old-sess-3', 'assistant', '[턴 요약] 소개 페이지를 정리함');
  const ctx = boardBlock(s, { sessionId: 'new', viewOnly: true });
  assert.match(
    ctx,
    new RegExp(`비서의 마지막 답 \\(#${reply.id}[^\\n]*\\n {2}결론: 칸의 결론이에요\\.\\n {2}질문: C\\(저장 위치\\)\\n {2}다음 행동 및 순서:\\n {4}1\\. 남은 질문에 답해 주세요: B\\(색\\), C\\(저장 위치\\)\\n {4}2\\. 정리 작업 결과 기다리기`),
  );
  assert.doesNotMatch(ctx, /원문 첫 줄/);
  // A draft kept before the fields carried what was shown: read from the text, as an answer made without the tool.
  s.db.prepare('UPDATE structured_messages SET json = ? WHERE id = ?').run(JSON.stringify({ conclusion: '옛 칸', next: 'none' }), id);
  assert.match(boardBlock(s, { sessionId: 'new', viewOnly: true }), /첫 줄: 원문 첫 줄이에요\.\n {2}끝부분:\n {4}다음 행동 및 순서:\n {4}1\. 원문 단계/);
});

// 없으면 놓치는 실수: 압축 뒤 첫 질문의 상황판이 다른 세션의 대화를 "직전 대화"로 보여 주거나, 이 세션의 대화가 원문 꼬리에서 빠진다.
test('after a compaction the last talk is the session\'s own', () => {
  const s = tempStore();
  say(s, 'elsewhere', 'user', '다른 이야기');
  say(s, 'same', 'user', '압축 전 요청');
  say(s, 'same', 'assistant', '압축 전 답\n\n다음 행동 및 순서: 없음');
  say(s, 'elsewhere', 'user', '다른 서버의 말');
  markBoardPending(s, 'same', 'compact');
  const ctx = boardContext(s, 'same', '', offline);
  assert.match(ctx, /압축 전 이 세션 same/);
  assert.match(ctx, /"압축 전 요청"/);
  assert.match(ctx, /다른 서버의 말/, 'the other server\'s row after the answer is in the raw tail');
});
