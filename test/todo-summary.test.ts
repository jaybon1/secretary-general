import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { updateOpenQuestions, writeOpenQuestionState } from '../src/store/open-questions.ts';
import { buildSummary, dueNotice, renderSummary, todoNotice } from '../src/todo-summary/todo-summary.ts';
import { addLocalDays } from '../src/store/store.ts';
import { formatLocal } from '../src/core/kst-time.ts';
import { recall } from '../src/memory/recall.ts';
import { CALENDAR_META } from '../src/todo-summary/calendar.ts';
import type { ActionInput, Store } from '../src/store/store.ts';
import { overviewText, STALE_MARK } from '../src/todo-summary/overview.ts';
import { say, tempDir, tempStore } from './helpers.ts';
import { mainAgendaBlock } from '../src/hooks/session-start.ts';

/** 2026-11-14 12:00 in Korea. */
const NOW = Date.parse('2026-11-14T03:00:00Z');

function action(s: Store, content: string, values?: Omit<ActionInput, 'by'>): number {
  const { id } = s.remember({ kind: 'action', content });
  if (values) s.setAction(id, { ...values, by: 'test' });
  return id;
}

function task(s: Store, title: string, status: '할 일' | '진행' | '사용자 차례' | '완료') {
  const ws = s.quickWorkspace() ?? s.createWorkspace({ kind: 'quick', name: 'quick', title: '간단', purpose: 'p', folder: path.join(tempDir(), 'q'), agents: [] });
  return s.createWork({ title, goal: 'g', executor: '업무 세션', workspaceId: ws.id, name: `t${Math.random()}`, outputDir: `o${Math.random()}`, status, ...(status === '완료' ? { evidence: '보고 확인' } : {}) }).work;
}

const event = (start: string, title: string, over: { all_day?: boolean; location?: string } = {}) => ({ uid: title, recurrence_at: start, start_at: start, end_at: null, all_day: over.all_day ?? false, title, location: over.location ?? null });

// 없으면 놓치는 실수: 할 일 요약이 DB 밖(상황판)에서 읽거나, 사용자 할 일을 기한·조건으로 잘못 나누거나, 비서 할 일·값 없는 할 일·닫힌 할 일·7일 밖
// 일정을 사용자에게 보여 주거나, 오늘 이미 지난 일정을 빼거나, 일정 받기가 실패했는데 몇 시 기준인지 말하지 않는다(2026-11-14 사용자 결정).
// 남은 질문을 18자로 잘라 뜻을 잃거나(답변 마지막 단계의 짧은 이름이 있으면 그 이름, 없으면 물음표로 끝나는 질문 문장 전체), [질문]으로 멈춘 업무를 진행 중으로 보인다.
test('the summary: open questions, running tasks, the user\'s agenda lines, the user\'s actions by due date and condition, today\'s and the next 7 days\' events', () => {
  const s = tempStore();
  assert.equal(renderSummary(buildSummary(s, NOW)), '할 일 요약: 없음');
  say(s, 'q', 'assistant', 'A. 알림은 몇 시에 보낼까요?\n1. 9시\n2. 기타 (직접 입력)\n\nB. 지금은 같은 알림이 폰에 두 번 와요. 아침 알림과 저녁 알림을 하나로 합쳐서 보낼까요?\n1. 합친다\n2. 기타 (직접 입력)\n\n다음 행동 및 순서:\n1. 남은 질문에 답해 주세요: A(알림 시각), B');
  updateOpenQuestions(s, 'q', NOW);
  const running = task(s, '영상 만들기', '진행');
  const asking = task(s, '로고 시안', '사용자 차례');
  task(s, '끝난 일', '완료');
  const garden = s.createWork({ title: '텃밭 정리', executor: '비서', status: '사용자 차례', mainAgenda: true, meta: { note: '구역 정하기' } }).work;
  s.createWork({ title: '이사 준비', status: '진행', mainAgenda: true });
  action(s, '2026-11-10 화분 흙 사기', { owner: 'user', due: '2026-11-12' });
  action(s, '씨앗 주문하기', { owner: 'user', due: '2026-11-21T15:00+09:00' });
  action(s, '겨울 준비', { owner: 'user', due: '2026-12-30' });
  action(s, '물뿌리개 고르기', { owner: 'user', condition: { kind: 'task_done', value: String(running.id) }, state: 'met' });
  action(s, '비료 주기', { owner: 'user', condition: { kind: 'text', value: '싹이 남' } });
  // 없으면 놓치는 실수: 기한도 조건도 없는 사용자 할 일이 요약 어디에도 없어 사용자가 잊는다(2026-11-18 사용자 결정: '기한 없는 할 일' 칸).
  action(s, '텃밭 구역 그리기', { owner: 'user' });
  action(s, '비서가 일정표를 만든다', { owner: 'secretary', due: '2026-11-15' });
  action(s, '값 없는 옛 할 일');
  s.forget(action(s, '닫힌 할 일', { owner: 'user', due: '2026-11-15' }), '끝남');
  s.replaceCalendarRange('2026-11-12T15:00:00.000Z', '2026-12-15T15:00:00.000Z', [
    event('2026-11-13T05:00:00.000Z', '어제 일'),
    event('2026-11-14T00:00:00.000Z', '아침 회의'),
    event('2026-11-13T15:00:00.000Z', '김장', { all_day: true }),
    event('2026-11-16T06:00:00.000Z', '치과', { location: '강남' }),
    event('2026-11-22T06:00:00.000Z', '8일 뒤 일'),
  ], new Date(NOW).toISOString());
  s.setJson(CALENDAR_META, { at: new Date(NOW).toISOString(), ok: false, error: 'HTTP 500', lastOkAt: '2026-11-14T00:30:00.000Z' });
  const text = renderSummary(buildSummary(s, NOW));
  assert.deepEqual(text.split('\n'), [
    '할 일 요약',
    '- 남은 질문',
    '  - A(알림 시각)',
    '  - B(아침 알림과 저녁 알림을 하나로 합쳐서 보낼까요?)',
    '- 도는 업무',
    `  - 업무${running.id}(영상 만들기) 진행 중`,
    `  - 업무${asking.id}(로고 시안) 질문 대기`,
    '- 사용자 차례 업무',
    `  - 업무${garden.id}(텃밭 정리) — 구역 정하기`,
    '- 기한 지난 할 일',
    '  - 화분 흙 사기 (2026-11-12까지)',
    '- 7일 안 기한',
    '  - 씨앗 주문하기 (2026-11-21 15:00까지)',
    '- 조건 채워진 할 일',
    `  - 물뿌리개 고르기 (업무 ${running.id} 끝남)`,
    '- 조건 기다리는 할 일',
    '  - 비료 주기 (조건: 싹이 남)',
    '- 기한 없는 할 일',
    '  - 텃밭 구역 그리기',
    '- 오늘 일정',
    '  - 종일 김장',
    '  - 09:00 아침 회의',
    '- 7일 안 일정',
    '  - 2026-11-16(월) 15:00 치과 (강남)',
    '(일정은 2026-11-14 09시 기준(그 뒤 받기 실패))',
  ]);
});

// 없으면 놓치는 실수(2026-11-24 사용자 결정): 다시 떠오를 길이 없는 비서 할 일(글 조건, 기한·조건 없음)이 다시 볼 날 없이 묻히거나, 그날이 와도
// 알림이 없거나, 비서가 날을 다시 정해도 알림이 계속 오거나, 기한·조건이 있는 할 일에 다시 볼 날이 붙는다. 조건과 기한을 함께 가진 비서 할 일이
// 기한이 와도 알리지 않는다. 한 번 알린 표시를 비서가 넘기면 다음 /clear까지 다시 오지 않거나, 닫은 뒤에도 남는다.
test('secretary to-dos: a review date when nothing else brings them back, its notice until a new date; a due date counts beside a condition; unhandled marks stay as one line until closed', () => {
  const s = tempStore();
  const DAY = 86_400_000;
  const text = action(s, '로고를 받으면 소개 페이지에 넣는다', { owner: 'secretary', condition: { kind: 'text', value: '로고 받음' } });
  const bare = action(s, '사진 폴더를 정리한다', { owner: 'secretary' });
  const both = action(s, '검수 보고를 쓴다', { owner: 'secretary', due: '2026-01-02', condition: { kind: 'text', value: '업무 결과 옴' } });
  const users = action(s, '가격표를 보낸다', { owner: 'user', condition: { kind: 'text', value: '가게 열림' } });
  // A review date 14 days after the day it was made for the two nothing brings back; none for one with a due date or the user's.
  const plus14 = (id: number) => addLocalDays(formatLocal(s.getMemory(id)!.created_at, true), 14);
  assert.deepEqual([s.getAction(text)?.review_at, s.getAction(bare)?.review_at], [plus14(text), plus14(bare)]);
  assert.deepEqual([s.getAction(both)?.review_at, s.getAction(users)?.review_at], [null, null]);
  assert.throws(() => s.setAction(users, { review: '2099-01-01', by: 't' }), /다시 볼 날은/);
  // Given a due date the bare one loses its review date; without one again, it gets the default back.
  s.setAction(bare, { due: '2099-01-01', by: 't' });
  assert.equal(s.getAction(bare)?.review_at, null);
  s.setAction(bare, { due: null, by: 't' });
  assert.equal(s.getAction(bare)?.review_at, plus14(bare));

  // Before the review date no notice for them; the one with a condition and a due date come is met by its due date.
  const first = todoNotice(s, 'sess', { now: Date.now() });
  assert.equal(s.getAction(both)?.state, 'met');
  assert.match(first, new RegExp(`#${both} 검수 보고를 쓴다 \\(프로그램 확인: 기한 2026-01-02 됨\\)`));
  assert.doesNotMatch(first, new RegExp(`#${text} |#${bare} `));
  // The review date comes: the check line in full once; the next prompt keeps every unhandled mark as one line.
  const later = Date.now() + 15 * DAY;
  const due = dueNotice(s, 'sess', undefined, later);
  assert.match(due, new RegExp(`#${text} 로고를 받으면[^\\n]*\\(다시 볼 날 \\d{4}-\\d{2}-\\d{2} 됨, 조건: 로고 받음 — 점검: 채워진 듯 / 그대로 / 쓸모없음\\)`));
  assert.match(due, new RegExp(`#${bare} 사진 폴더를 정리한다 \\(다시 볼 날`));
  assert.match(due, new RegExp(`미처리 1개\\(#${both}\\)`), 'the mark told on the first prompt stays');
  const again = dueNotice(s, 'sess', undefined, later);
  assert.match(again, new RegExp(`미처리 3개\\(#${text} #${bare} #${both}\\)`));
  assert.doesNotMatch(again, /점검: 채워진 듯/);
  // With the turn block each unhandled mark is an item of its list (with what to do with it): no "미처리" line.
  assert.equal(dueNotice(s, 'sess', undefined, later, undefined, true), '');
  // A new review date turns its notice off; a closed to-do leaves the line.
  s.setAction(text, { review: '2099-12-31', by: 't' });
  s.forget(both, '썼음', { kind: 'done', by: 't' });
  assert.match(dueNotice(s, 'sess', undefined, later), new RegExp(`미처리 1개\\(#${bare}\\)`));
  assert.equal((s.db.prepare('SELECT kind FROM action_closes WHERE memory_id = ?').get(both) as { kind: string } | undefined)?.kind, 'done');
  s.forget(bare, '정리함');
  assert.equal(dueNotice(s, 'sess', undefined, later), '');
  assert.deepEqual(s.closedActionCounts(), { counts: { done: 1, dropped: 0, merged: 0, wrong: 0, none: 1 }, without: [bare] });
});

// 없으면 놓치는 실수(2026-12-01 사용자 결정): "기억 정리 확인"의 할 일 보기에서 오래 멈춘 주요 현안이 표시되지 않거나, 아래 업무가 최근에 움직인
// 안건까지 멈춘 것으로 표시되거나, 핵심 프로필에 번호가 붙거나 빈 줄이 빠져 원문과 다른 모양으로 보인다.
test('the overview for "기억 정리 확인": to-dos, main agenda with lines idle two weeks marked, the profile as stored', () => {
  const s = tempStore();
  assert.equal(overviewText(s, NOW), '[핵심 프로필] (v0)\n없음\n\n[주요 현안]\n없음\n\n[할 일]\n없음');
  const old = new Date(NOW - 20 * 86_400_000).toISOString();
  const idle = s.createWork({ title: '텃밭 정리', status: '진행', mainAgenda: true }).work;
  const moving = s.createWork({ title: '이사 준비', status: '진행', mainAgenda: true }, { steps: [{ title: '짐 싸기' }] });
  s.db.prepare('UPDATE works SET updated_at = ? WHERE id IN (?, ?)').run(old, idle.id, moving.work.id);
  s.db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(new Date(NOW - 86_400_000).toISOString(), moving.steps[0].id);
  s.updateProfile('# 사용자\n\n- 호칭: 시험\n- 답은 짧게', 'test');
  action(s, '씨앗 주문하기', { owner: 'user' });
  const text = overviewText(s, NOW);
  assert.match(text, /\n\[할 일\]\n- 기한 없는 할 일\n {2}- 씨앗 주문하기$/);
  assert.match(text, new RegExp(`\\[#${idle.id}\\] 텃밭 정리 — 진행 · [^\\n]* ${STALE_MARK.replace(/[()]/g, '\\$&')}`));
  assert.match(text, new RegExp(`\\[#${moving.work.id}\\] 이사 준비 — 진행 · [^\\n(]*갱신\\n`));
  assert.match(text, /^\[핵심 프로필\] \(v1\)\n# 사용자\n\n- 호칭: 시험\n- 답은 짧게\n\n\[주요 현안\]/);
});

// 없으면 놓치는 실수(2026-12-01 사용자 결정): 세션을 열 때 붙는 주요 현안에 오래 멈춘 줄 표시가 없어, 비서가 낡은 현안을 세션 내내 못 알아챈다.
test('the session-start main agenda marks a line idle two weeks', () => {
  const s = tempStore();
  const idle = s.createWork({ title: '텃밭 정리', status: '진행', mainAgenda: true }).work;
  const fresh = s.createWork({ title: '이사 준비', status: '진행', mainAgenda: true }).work;
  s.db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(new Date(Date.now() - 20 * 86_400_000).toISOString(), idle.id);
  const lines = mainAgendaBlock(s).split('\n');
  assert.ok(lines.some((l) => l.includes(`[#${idle.id}]`) && l.endsWith(STALE_MARK)), lines.join('\n'));
  assert.ok(lines.some((l) => l.includes(`[#${fresh.id}]`) && !l.includes(STALE_MARK)), lines.join('\n'));
});

// 없으면 놓치는 실수: 턴 블록이 나가는 질문에 할 일 요약 블록이 턴 블록의 열린 질문을 또 싣고, 남은 질문 하나만 바뀌어도 요약을 통째로
// 다시 붙인다. 거꾸로 턴 블록이 없는 질문(마감 도구 기능을 끈 설치)에서 남은 질문이 빠진다.
test('the to-do notice leaves the open questions to the turn block when one goes out, and keeps them without it', () => {
  const s = tempStore();
  const at = new Date().toISOString();
  writeOpenQuestionState(s, { lastLogId: 0, open: ['A'], defs: { A: { text: 'A. 알림 시각을 바꿀까요?', session: 's', at, name: '알림 시각' } } });
  assert.match(todoNotice(s, 'plain'), /남은 질문[\s\S]*A\(알림 시각\)/);
  assert.match(todoNotice(s, 'plain'), /마감 도구를 쓸 수 없으니/, 'without the turn block the file head says how to attach it');
  const first = todoNotice(s, 'turn', {}, undefined, false, true);
  assert.doesNotMatch(first, /남은 질문|마감 도구를 쓸 수 없으니/);
  writeOpenQuestionState(s, { lastLogId: 0, open: ['A', 'B'], defs: { A: { text: 'A. 알림 시각을 바꿀까요?', session: 's', at, name: '알림 시각' }, B: { text: 'B. 색을 바꿀까요?', session: 's', at } } });
  assert.match(todoNotice(s, 'turn', {}, undefined, false, true), /^<secretary-todo>할 일 요약: 앞과 같음\.<\/secretary-todo>$/, 'a new question alone is not a new summary');
});
