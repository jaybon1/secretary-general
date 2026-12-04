import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { promptNotices } from '../src/hooks/prompt-notices.ts';
import { HOOK_ERRORS_TOLD_KEY, hookErrorsFile, noteHookError, REPEAT_COUNT } from '../src/core/hook-errors.ts';
import { BACKUP_TOLD_KEY, backupRecordFile, recordBackup } from '../src/core/backup-record.ts';
import { syncBackup, syncHookErrors } from '../src/secretary-notices/sources.ts';
import { secretaryNoticesContext } from '../src/secretary-notices/render.ts';
import path from 'node:path';
import { tempStore } from './helpers.ts';
import { HOOK_NOTICE_KEYS, hookNoticeText } from '../src/core/hook-notice-text.ts';
import { FORMAT_NOTICE_KEYS } from '../src/mistake-guards/answer-check-table.ts';
import { PROJECT_ROOT, PROMPT_HOOK_TIMEOUT_S, PROMPT_HOOK_BUDGET_MS } from '../src/core/config.ts';
import { TIMEOUT_NOTE_LEAD_MS, noteTimeoutSoon } from '../src/hooks/run-hook.ts';

// 없으면 놓치는 실수: .agents/hook-notices의 파일이나 `## 항목` 이름이 바뀌어, 훅이 붙이는 안내(상황판 읽는 법, 기억 정리 보고 때 할 일, 답 형식)가 빈 채로 나간다.
test('hook notices: every text a hook reads is in .agents/hook-notices, and a missing one is empty', () => {
  // The answer checks' pieces are listed by their own feature (2026-11-12: core does not import mistake-guards).
  assert.ok(FORMAT_NOTICE_KEYS.length > 0);
  for (const [name, keys] of Object.entries({ ...HOOK_NOTICE_KEYS, 'answer-format': FORMAT_NOTICE_KEYS })) for (const key of keys) assert.ok(hookNoticeText(name, key).length > 10, `${name}.md ## ${key}`);
  assert.equal(hookNoticeText('situation-board', 'no-such-key'), '');
  assert.equal(hookNoticeText('no-such-file', 'reading'), '');
});

// [늘 남김] 없으면 놓치는 실수: 안내 하나(예: DB 잠김으로 실패한 상황판)가 예외를 내면 기억 주입까지 모든 안내가 사라지고, 기록도 없어 비서가 "관련 기억 없음"으로 읽는다.
test('prompt notices: one that throws is left out alone, named in a tag line first, and recorded', async () => {
  const file = hookErrorsFile();
  fs.rmSync(file, { force: true });
  const n = (name: string, text: string) => ({ name, run: () => text });
  const boom = { name: 'situation-board', run: async () => Promise.reject(new Error('database is locked')) };
  const out = await promptNotices({ store: tempStore(), prompt: '질문' }, [n('a', 'A'), boom, n('memory-core', 'M')]);
  const lines = out.split('\n');
  assert.match(lines[0], /^<secretary-hook-error>질문 훅에서 안내 1개가 실패해 이번 질문에 빠졌어요: situation-board — .*recall.*<\/secretary-hook-error>$/);
  assert.ok(lines[0].includes(file), 'the record path is told');
  assert.deepEqual(lines.slice(1), ['A', 'M'], 'the others still go out');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8').trim());
  assert.equal(rec.hook, 'prompt');
  assert.equal(rec.part, 'situation-board');
  assert.equal(rec.error, 'Error: database is locked');
});

// [늘 남김] 없으면 놓치는 실수: 질문 훅이 시간 제한(330초)에 끊기면 그 질문의 안내가 모두 빠지는데, 끊긴 훅은 아무 기록도 남기지 않는다. 또는 설정의 330초와 코드의 예산이 따로 바뀐다.
test('prompt hook time: settings.json limit and the code agree, a hook about to be cut is recorded', async () => {
  const settings = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, '.claude', 'settings.json'), 'utf8'));
  const timeout = settings.hooks.UserPromptSubmit[0].hooks[0].timeout;
  assert.equal(timeout, PROMPT_HOOK_TIMEOUT_S);
  assert.ok(PROMPT_HOOK_BUDGET_MS + TIMEOUT_NOTE_LEAD_MS < timeout * 1000, 'the budget ends before the note and the cut');
  const file = hookErrorsFile();
  fs.rmSync(file, { force: true });
  noteTimeoutSoon('s-timeout', 1);
  await new Promise((r) => setTimeout(r, 30));
  const rec = JSON.parse(fs.readFileSync(file, 'utf8').trim());
  assert.deepEqual([rec.hook, rec.part, rec.session], ['prompt', 'timeout', 's-timeout']);
  assert.match(rec.error, /시간 제한\(330초\)/);
});

// 없으면 놓치는 실수: 훅 실패가 기록 파일에만 쌓여 아무도 모르거나, 세션이 열릴 때마다 같은 실패를 다시 알리거나, 되풀이되는 실패를 한 번짜리와
// 구별하지 못하거나, Stop 훅 실패가 다음 질문에 붙지 않는다. 알림 표로 옮기기 전에 알린 실패를 다시 알린다.
test('hook failures become notice rows: each Stop failure, the count at session start once, a repeat that waits for the user', () => {
  const dir = path.dirname(hookErrorsFile());
  for (const f of fs.readdirSync(dir)) if (f.startsWith('hook-errors')) fs.rmSync(path.join(dir, f), { force: true });
  const s = tempStore();
  const now = Date.now();
  // Before the table: the old mark told everything up to an hour ago.
  noteHookError('prompt', new Error('old one'), 'memory-core', { now: now - 3600_000 });
  s.setMeta(HOOK_ERRORS_TOLD_KEY, new Date(now - 3600_000).toISOString());
  assert.deepEqual(syncHookErrors(s, { sessionStart: true, now }), [], 'nothing new since the old mark');
  assert.equal(s.getMeta(HOOK_ERRORS_TOLD_KEY), undefined, 'the old mark is read once and dropped');
  noteHookError('prompt', new Error('database is locked'), 'situation-board', { now: now - 3000 });
  noteHookError('stop', new Error('boom'), undefined, { now: now - 2500, session: 's1' });
  const perQuestion = syncHookErrors(s, { now });
  assert.equal(perQuestion.length, 1, 'a question: the Stop failure only');
  assert.match(s.getNotice(perQuestion[0])!.body, /Stop 훅이 실패했어요: 전체\(Error: boom\)/);
  const atStart = syncHookErrors(s, { sessionStart: true, now });
  assert.equal(atStart.length, 1, 'session start: the count');
  assert.match(s.getNotice(atStart[0])!.body, /^훅 실패 2건\(/);
  assert.deepEqual(syncHookErrors(s, { sessionStart: true, now }), [], 'counted once');
  for (let i = 1; i < REPEAT_COUNT; i++) noteHookError('prompt', new Error('database is locked'), 'situation-board', { now: now - 2000 + i });
  const rep = syncHookErrors(s, { now });
  const row = rep.map((id) => s.getNotice(id)!).find((n) => n.needs_ack === 1)!;
  assert.match(row.body, new RegExp(`prompt·situation-board "Error: database is locked" ${REPEAT_COUNT}번`));
  noteHookError('prompt', new Error('database is locked'), 'situation-board', { now: now - 100 });
  assert.equal(syncHookErrors(s, { now }).length, 0, 'an open repeat row is not doubled');
  // Attached once in full (the stop row with its words), the repeat then waits on every question in one line.
  const text = secretaryNoticesContext(s, 'sess', '질문', now);
  assert.match(text, /^<secretary-notice>/);
  assert.match(text, /Stop 훅 실패[\s\S]*→ [^\n]*다음 행동 및 순서/);
  assert.match(text, /같은 훅 실패 되풀이[\s\S]*고칠지 묻는다/);
  const again = secretaryNoticesContext(s, 'sess', '또', now);
  assert.match(again, new RegExp(`- #${row.id} 같은 훅 실패 되풀이`));
  assert.doesNotMatch(again, /Stop 훅 실패/, 'a row without needs_ack is attached once');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('told') || f.includes('pending')), [], 'no mark beside the record');
});

// 없으면 놓치는 실수: DB 백업 예약 작업이 외부 기기 연결 안 됨·설정 없음으로 조용히 끝나 며칠째 복사되지 않아도 아무도 모른다(또는 같은 말을 되풀이하거나,
// 알림 표로 옮기기 전에 이미 알린 실행을 다시 알린다).
test('a DB backup or device copy older than three days is one row waiting for the user, none while it is open', () => {
  const file = backupRecordFile();
  fs.rmSync(file, { force: true });
  const s = tempStore();
  const day = 24 * 3600_000;
  const now = Date.now();
  assert.equal(syncBackup(s, now), null, 'no record: nothing');
  recordBackup({ backup: 'ok', kept: 3 }, now - 5 * day);
  recordBackup({ backup: 'failed', reason: 'node 종료 코드 1' }, now - 50);
  assert.match(s.getNotice(syncBackup(s, now)!)!.body, /^DB 백업이 [^·]+ 뒤로 성공하지 않았어요 · 마지막 실행 \S+ \S+: 백업 failed \(node 종료 코드 1\)/);
  assert.throws(() => recordBackup({ backup: 'done' as 'ok' }), /ok\|failed/);
});
// 없으면 놓치는 실수: 턴 블록이 나가는 질문에 마감 도구가 하는 일(다음 질문 알파벳, 기억 정리 줄의 자리, 답 검사 머리말)을 안내로 또 붙이거나
// 그 줄 값을 마감 도구에 넘기지 않는다. 또는 새 세션 첫 질문의 출력이 한도를 넘어 앞 2KB만 보이고 턴 블록·기억이 가려진다.
// 사람이 보내지 않은 메시지에 기억을 검색해 붙인다.
test('prompt notices with the turn block: it comes first, the answer tool gets its lines as values, a long board drops its raw talk', async () => {
  const { PROMPT_NOTICES, PROMPT_OUTPUT_MAX_CHARS } = await import('../src/hooks/prompt-notices.ts');
  const { NOTICE } = await import('../src/core/names.ts');
  const { addGuardWarnings } = await import('../src/mistake-guards/stop-guard.ts');
  const { saveConsolidateReport } = await import('../src/memory/consolidate-notice.ts');
  const { readTurn, turnIdIn, closeTurn } = await import('../src/answer-compose/turns.ts');
  const { promptContext, MACHINE_MEMORY_BLOCK } = await import('../src/hooks/prompt-memory.ts');
  const store = tempStore();
  addGuardWarnings(store, 's', ['[영어 답] 답이 영어로 쓰였다.']);
  saveConsolidateReport(store, { at: new Date().toISOString(), ok: true, by: 'idle', text: '끝', fromLogId: 0, throughLogId: 1 });
  const raw = Array.from({ length: 300 }, (_, i) => `[#${900001 + i} 12-04 10:00 세션 other 사용자]\n긴 대화 ${'가'.repeat(30)}`).join('\n');
  const board = {
    name: NOTICE.situationBoard,
    first: true,
    run: () => `<secretary-board>\n상황판\n## 직전 대화\n[마지막 답 뒤 대화 원문] (#900001~#900300, 300개. 위 답보다 나중 일이니 어긋나면 이것을 따른다)\n${raw}\n[원문 끝]\n이어지는 이야기면 search_log로 본다.\n</secretary-board>`,
  };
  const pick = (names: string[]) => PROMPT_NOTICES.filter((n) => names.includes(n.name));
  const names = [NOTICE.answerCheckWarn, NOTICE.questionLabel, NOTICE.memoryConsolidation, NOTICE.answerTurn];
  const out = await promptNotices({ store, prompt: '이어서 하자', sessionId: 's' }, [board, ...pick(names)]);
  assert.match(out, /^<secretary-turn id="/, 'the turn block first');
  assert.match(out, /<\/secretary-turn>\n<secretary-answer-check>\n- \[영어 답\]/, 'then the findings, without the head the turn list says');
  assert.doesNotMatch(out, /다음 질문 알파벳|<secretary-consolidate>|지난 답변 검사에서/);
  assert.match(readTurn(store, turnIdIn(out))?.attach.consolidate ?? '', /기억 정리 확인/, 'the line goes to the answer tool');
  assert.ok(out.length <= PROMPT_OUTPUT_MAX_CHARS, String(out.length));
  assert.match(out, /\[마지막 답 뒤 대화 원문\] #900001~#900300 300개: [^\n]*search_log\(log_id=900001\)/);
  assert.doesNotMatch(out, /긴 대화|\[원문 끝\]/);
  closeTurn(store, 's');
  // Without the turn block (the answer tool's feature off) the notices say it all, as before.
  const plain = await promptNotices({ store, prompt: '다른 질문', sessionId: 's' }, pick([NOTICE.questionLabel, NOTICE.memoryConsolidation]));
  assert.match(plain, /다음 질문 알파벳/);
  assert.match(plain, /<secretary-consolidate>[^\n]*기억 정리 확인/);
  // A message no person sent: no search, a block saying so.
  assert.equal(await promptContext(store, '<task-notification><summary>Agent "x" completed</summary></task-notification>', 's'), MACHINE_MEMORY_BLOCK);
});
