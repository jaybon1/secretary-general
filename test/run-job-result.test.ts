import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ACK_DIVIDER, callTurns, pickRunJobResult, runJobResult } from '../src/workspace/run-job-result.ts';
import { parseLines } from '../src/core/transcript.ts';

// Lines shaped like a run-job transcript (made-up words). A turn starts at a user line with turnOrigin (sdk: the call's
// prompt; task_notification / scheduled: a background event woke the session).
const UUID = 'feed1234-0000-4000-8000-000000000000';
let n = 0;
const line = (o: object) => JSON.stringify({ sessionId: UUID, isSidechain: false, timestamp: '2026-11-14T05:00:00.000Z', uuid: `x-${n++}`, ...o });
const prompt = (text: string) => line({ type: 'user', turnOrigin: 'sdk', promptSource: 'sdk', message: { role: 'user', content: text } });
const wake = (event: string, opts: { marked?: boolean } = {}) =>
  line({
    type: 'user',
    ...(opts.marked === false ? {} : { turnOrigin: 'task_notification', origin: { kind: 'task-notification', producer: 'session-task' } }),
    message: { role: 'user', content: `<task-notification>\n<task-id>b1</task-id>\n<summary>Monitor event: "progress"</summary>\n<event>${event}</event>\n</task-notification>` },
  });
const scheduled = (text: string) => line({ type: 'user', isMeta: true, turnOrigin: 'scheduled', message: { role: 'user', content: text } });
const tool = (id: string, name = 'Bash') => [
  line({ type: 'assistant', message: { id, role: 'assistant', content: [{ type: 'tool_use', id: `t-${id}`, name, input: {} }] } }),
  line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t-${id}`, content: 'ok' }] } }),
];
const say = (id: string, text: string) => line({ type: 'assistant', message: { id, role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } });
const noise = [line({ type: 'queue-operation' }), line({ type: 'api-request' }), line({ type: 'attachment' })];

const REPORT = '## 결론\n\n문턱을 올려도 거의 거르지 못한다.\n\n결정이 필요한 점: 문턱을 바꿀지.';
const ACK = '이 알림은 이미 끝난 모니터가 만료됐다는 안내라서 더 할 일은 없습니다.';

/** The call: the prompt starts a background run and a Monitor, a Monitor event wakes the worker that writes the report, then the Monitor's expiry wakes it once more. */
function wokenAfterReport(): string[] {
  return [
    prompt('# 지시서: 문턱 점검'),
    ...tool('m1'),
    ...tool('m2', 'Monitor'),
    say('m3', '판정이 도는 중입니다. 끝나면 표를 만들겠습니다.'),
    ...noise,
    wake('[Monitor expired after 10m. Re-arm it if you still need the watch.]'),
    ...tool('m4'),
    ...tool('m5', 'Monitor'),
    say('m6', '아직 도는 중입니다.'),
    scheduled('continue: check the judge output'),
    ...tool('m7'),
    say('m8', '판정 40개 중 3개 끝.'),
    wake('ok 40 fail 0'),
    ...tool('m9'),
    say('m10', REPORT),
    ...noise,
    wake('[Monitor expired after 10m with 1 event delivered.]'),
    say('m11', ACK),
    line({ type: 'last-prompt' }),
  ];
}

// 없으면 놓치는 실수: 보고를 낸 뒤 남은 Monitor의 만료 알림이 작업자를 깨워 짧게 답하면, claude -p가 그 마지막 답만 결과로 줘서
// 본 보고가 결과 글·REPORT.md에서 사라진다. 본 보고가 맨 앞에 오고, 뒤 답은 구분선 아래에 남아야 한다.
test('a trailing turn woken by a background event that called no tool goes below the report, the report first', () => {
  const picked = pickRunJobResult(parseLines(wokenAfterReport()), ACK);
  assert.ok(picked);
  assert.equal(picked.acknowledgements, 1);
  assert.ok(picked.text.startsWith(REPORT));
  const [head, tail] = picked.text.split(ACK_DIVIDER);
  assert.ok(head.includes(REPORT) && !head.includes(ACK));
  assert.ok(tail.includes(ACK));
});

// 없으면 놓치는 실수: 백그라운드 일이 끝났다는 알림에 깨어 도구를 부르며 보고를 쓴 턴(정상)을 짧은 답으로 보고 앞 턴의 "도는 중" 답으로 바꾼다.
test('a woken turn that called tools is the work itself and the result stays as claude -p gave it', () => {
  const lines = wokenAfterReport().slice(0, -3);
  assert.equal(pickRunJobResult(parseLines(lines), REPORT), null);
  const turns = callTurns(parseLines(lines));
  assert.deepEqual(
    turns.map((t) => t.start),
    ['prompt', 'woken', 'woken', 'woken'],
  );
  assert.equal(turns.at(-1)?.answer, REPORT);
});

// 없으면 놓치는 실수: 재사용한 세션에서 앞 호출의 보고를 이번 호출의 결과로 집거나, 다른 파일·새 턴을 claude -p의 결과 대신 쓴다.
test('only this call counts, and nothing changes when the transcript does not end in claude -p result', () => {
  const earlier = [prompt('# 앞 일'), ...tool('p1'), say('p2', '앞 일의 긴 보고')];
  const now = [prompt('# 이번 일'), say('q1', '이번 일의 답'), wake('[Monitor expired]'), say('q2', ACK)];
  const picked = pickRunJobResult(parseLines([...earlier, ...now]), ACK);
  assert.ok(picked && picked.text.startsWith('이번 일의 답'));
  assert.ok(!picked.text.includes('앞 일의 긴 보고'));
  assert.equal(pickRunJobResult(parseLines([...earlier, ...now]), '다른 글'), null);
  assert.equal(pickRunJobResult(parseLines([prompt('# 일'), say('r1', ACK)]), ACK), null);
});

// 없으면 놓치는 실수: turnOrigin이 없는 옛 기록에서 알림 줄을 사용자 지시로 읽어 이번 호출이 그 알림부터라고 본다.
test('without turnOrigin a notification is read off its text, and a meta line inside a turn starts none', () => {
  const lines = [
    line({ type: 'user', message: { role: 'user', content: '# 지시서' } }),
    ...tool('o1', 'Skill'),
    line({ type: 'user', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'Base directory for this skill: …' }] } }),
    ...tool('o2'),
    say('o3', REPORT),
    wake('[Monitor expired]', { marked: false }),
    say('o4', ACK),
  ];
  const turns = callTurns(parseLines(lines));
  assert.deepEqual(
    turns.map((t) => [t.start, t.tools]),
    [
      ['prompt', 2],
      ['woken', 0],
    ],
  );
  assert.ok(pickRunJobResult(parseLines(lines), ACK)?.text.startsWith(REPORT));
});

// 없으면 놓치는 실수: run-job이 부르는 명령이 설정 폴더에서 그 세션의 기록을 못 찾거나, 바꾼 글을 파일로 넘기지 못한다.
test('runJobResult finds the session under the config folder and writes the picked text', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'run-job-result-'));
  try {
    const dir = path.join(tmp, 'projects', 'C--work-_run-job-home');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${UUID}.jsonl`), wokenAfterReport().join('\n') + '\n', 'utf8');
    const resultFile = path.join(tmp, 'result.txt');
    const outFile = path.join(tmp, 'picked.txt');
    fs.writeFileSync(resultFile, ACK, 'utf8');
    assert.equal(runJobResult(tmp, UUID, resultFile, outFile), 'changed');
    assert.ok(fs.readFileSync(outFile, 'utf8').startsWith(REPORT));
    fs.writeFileSync(resultFile, '다른 글', 'utf8');
    assert.equal(runJobResult(tmp, UUID, resultFile, path.join(tmp, 'none.txt')), 'same');
    assert.equal(runJobResult(tmp, 'beef1234-0000-4000-8000-000000000000', resultFile, outFile), 'none');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
