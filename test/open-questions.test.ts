import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boardBlock } from '../src/session-continuity/situation-board.ts';
import { carryOverQuestions, questionAnswered, resolveQuestionCondition, updateOpenQuestions } from '../src/store/open-questions.ts';
import { say, tempStore } from './helpers.ts';

test('open questions carry into the next session with their text', () => {
  const s = tempStore();
  say(s, 'old-session-1', 'user', '기억정리해줘');
  say(s, 'old-session-1', 'assistant', 'V. 1번 공간 검증 칸 추가할까요? 1) 넣음 2) 안 넣음\n\nW. 남은 예약 작업 지울까요? 1) 지움 2) 둠\n\n남은 질문: V, W');
  updateOpenQuestions(s, 'old-session-1');
  say(s, 'old-session-1', 'user', 'v1');
  say(s, 'old-session-1', 'assistant', '반영했어요.\n\n남은 질문: W');
  updateOpenQuestions(s, 'old-session-1');

  const ctx = boardBlock(s, { sessionId: 'new-session' });
  assert.match(ctx, /직전 세션 old-sess/);
  assert.match(ctx, /- \(#\d+\) "v1"/);
  // Carried questions are relabeled from A, keeping the old label and the log id that asked them.
  assert.match(ctx, /- A \(옛 W, #\d+\)\. 남은 예약 작업 지울까요\?/);
  assert.doesNotMatch(ctx, /1번 공간/);
  assert.match(ctx, /새 질문은 B부터/);
  assert.match(ctx, /search_log\(session_id="old-sess"\)/);

  // A reply without a closing list keeps the list; a closing list without the remaining step clears it.
  say(s, 'new-session', 'assistant', '네, 알겠어요.');
  updateOpenQuestions(s, 'new-session');
  assert.match(boardBlock(s, { sessionId: 'x' }), /- A \(#\d+\)\. 남은/);
  say(s, 'new-session', 'assistant', '다 처리했어요.\n\n다음 행동 및 순서: 없음');
  updateOpenQuestions(s, 'new-session');
  assert.doesNotMatch(boardBlock(s, { sessionId: 'x' }), /남은 질문\(/);
});

// 없으면 놓치는 실수: 앱이 턴 끝에 남긴 [턴 요약] 줄을 마지막 답으로 읽어, 그 앞 답이 물은 질문이 남은 질문에 들어가지 않는다.
test('the question list reads the answer before the end-of-turn recap row', () => {
  const s = tempStore();
  say(s, 's1', 'user', '시작');
  say(s, 's1', 'assistant', 'G. 알림 시각은요?\n1. 아침\n2. 기타 (직접 입력)\n\n다음 행동 및 순서:\n1. 남은 질문에 답해 주세요: G(알림 시각)');
  say(s, 's1', 'assistant', '[턴 요약] 알림 시각을 물음');
  updateOpenQuestions(s, 's1');
  assert.equal(resolveQuestionCondition(s, { kind: 'question_answered', value: 'G' }).value, '2:G');
  assert.equal(s.lastAnswer('s1')?.id, 2);
});

// 없으면 놓치는 실수: 새 세션 첫 답이 넘어온 질문을 "A(옛 G, #줄)"로 다시 보여 주면 질문 목록이 그것을 새 질문으로 받아 처음 물은 줄을 잃고,
// 그 질문을 기다리는 할 일의 조건("<줄>:G")이 사용자가 답해도 채워지지 않는다.
test('a carried question shown again keeps the row that asked it, so a condition on it is met by the answer', () => {
  const s = tempStore();
  say(s, 's1', 'user', '시작');
  say(s, 's1', 'assistant', 'G. 알림 시각은요?\n1. 아침\n2. 기타 (직접 입력)\n\n다음 행동 및 순서:\n1. 남은 질문에 답해 주세요: G(알림 시각)');
  updateOpenQuestions(s, 's1');
  const c = resolveQuestionCondition(s, { kind: 'question_answered', value: 'G' });
  assert.equal(c.value, '2:G');
  carryOverQuestions(s, 's2');
  say(s, 's2', 'user', '이어서');
  say(s, 's2', 'assistant', 'A(옛 G, #2). 알림 시각은요?\n1. 아침\n2. 기타 (직접 입력)\n\n다음 행동 및 순서:\n1. 남은 질문에 답해 주세요: A(알림 시각)');
  updateOpenQuestions(s, 's2');
  assert.equal(questionAnswered(s, c.value), false, 'still open');
  say(s, 's2', 'user', 'a1');
  say(s, 's2', 'assistant', '반영했어요.\n\n다음 행동 및 순서: 없음');
  updateOpenQuestions(s, 's2');
  assert.equal(questionAnswered(s, c.value), true);
});
