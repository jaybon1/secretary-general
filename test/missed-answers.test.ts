import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runConsolidate } from '../src/memory/consolidate-run.ts';
import { checkAnswers, labelAnswers, missedAnswers, namedLabels, reasonProblem } from '../src/memory/missed-answers.ts';
import { say, tempStore } from './helpers.ts';

// 없으면 놓치는 실수: 사용자가 알파벳 질문에 답해 정한 것을 기억 정리가 빠뜨려도 아무도 모른다(2026-11-22 사용자 결정). 번호 답만 보고
// "zz - 이건 …" 같은 자유 형식 답을 놓치거나, 앞 답에서 이어진 열린 질문을 못 보거나, 압축 요약·다른 세션 말을 사용자 답으로 잡는다.
test('missed answers: picks and words at a line front name the open labels; a row with a memory, or naming no open label, is left out', () => {
  const s = tempStore();
  say(s, 'a', 'user', '정리 방법을 정하자');
  say(s, 'a', 'assistant', 'ZZ. 어느 쪽으로 할까요?\n1. 코드 검사\n2. 모델 판단\n\nZA. 시험도 할까요?\n1. 함\n2. 안 함\n\n다음 행동 및 순서:\n1. 남은 질문에 답해 주세요: ZZ(방법), ZA(시험)');
  say(s, 'a', 'user', 'zz1');
  say(s, 'a', 'assistant', '코드 검사로 할게요.\n\n다음 행동 및 순서:\n1. 남은 질문에 답해 주세요: ZA(시험)');
  // Words, not a pick; a label that is not open (Q) is not read.
  say(s, 'a', 'user', '[끼어든 말] za - 시험은 뭘로 하는 건가?\nq1');
  say(s, 'a', 'user', 'This session is being continued from a previous conversation. za1 zz1');
  say(s, 'a', 'assistant', '평가 세트로 해요.\n\nZB. 이렇게 할까요?\n1. 네\n\n다음 행동 및 순서:\n1. 남은 질문에 답해 주세요: ZA(시험), ZB(확인)');
  say(s, 'a', 'user', 'zb: 좋아. 그리고 za1');
  say(s, 'a', 'user', '고마워');
  const rows = s.logAfter(0);
  const id = (i: number) => rows[i].id;

  const all = labelAnswers(s, 0, id(rows.length - 1));
  assert.deepEqual(
    all.map((a) => [a.logId, a.labels]),
    [
      [id(2), ['ZZ']],
      [id(4), ['ZA']],
      [id(7), ['ZA', 'ZB']],
    ],
  );
  assert.match(all[0].questions.ZZ, /^ZZ\. 어느 쪽으로 할까요\?/);
  assert.equal(all[1].text, 'za - 시험은 뭘로 하는 건가?\nq1', 'the queued mark taken off');
  // A memory resting on the row (memories.source_log_id) takes it off the missed list.
  s.remember({ kind: 'decision', content: '기억 정리 빠짐은 코드로 검사한다', sourceLogId: id(2) });
  assert.deepEqual(missedAnswers(s, 0, id(rows.length - 1)).map((a) => a.logId), [id(4), id(7)]);
  // The range is the rows of the run: an earlier question still counts for a row inside it.
  assert.deepEqual(missedAnswers(s, id(5), id(rows.length - 1)).map((a) => a.logId), [id(7)]);
  // Another session's talk is apart.
  say(s, 'b', 'user', 'zz1');
  assert.deepEqual(labelAnswers(s, id(rows.length - 1), id(rows.length - 1) + 1), []);
  assert.deepEqual(namedLabels('- ZZ) 이건\nzz–저건\nab: 다른 것', ['ZZ']), ['ZZ']);
});

// 없으면 놓치는 실수: 정리 담당이 한 번 더 보고도 기억이 없는 답 대화가 정리 보고에 안 올라 비서가 모르거나, 그 개수를 모델이 센다.
test('the consolidation report lists the answers of its range still without a memory, counted by the program', async () => {
  const s = tempStore();
  say(s, 'a', 'assistant', 'ZC. 알림을 켤까요?\n1. 켬\n2. 끔');
  say(s, 'a', 'user', 'zc2 - 밤에는 끄자');
  say(s, 'a', 'assistant', '끌게요.\n\n다음 행동 및 순서: 없음');
  const report = (await runConsolidate(s, 'manual', async () => {
    s.markConsolidated(s.logAfter(0).at(-1)!.id);
    return '정리 보고';
  })).report!;
  assert.equal(report.ok, true);
  assert.match(report.text, /\n\n비서가 확인할 답 대화: 1개 [^\n]*\n- #\d+ \(ZC\) "zc2 - 밤에는 끄자"$/);
});

// 없으면 놓치는 실수: 비서가 답 다음 턴에 저장한 기억(Stop 훅이 그 턴의 사용자 말에 이음)이나 다음 턴에 마무리된 결정을 기억 없음으로 올려,
// 진짜로 빠진 결정이 헛걸림에 묻힌다. 두 턴 뒤나 다른 세션의 기억까지 세면 진짜 빠진 결정을 가린다.
test('missed answers: a memory on the reply or the next user turn counts, two turns on or another session does not', () => {
  const s = tempStore();
  say(s, 'a', 'assistant', 'ZD. 어느 색으로 할까요?\n1. 파랑\n2. 빨강\n\nZE. 크기는요?\n1. 크게\n2. 작게');
  say(s, 'a', 'user', 'zd1');
  say(s, 'a', 'assistant', '파랑으로 할게요.');
  say(s, 'a', 'user', 'ze2');
  say(s, 'a', 'assistant', '작게 할게요.');
  say(s, 'b', 'user', '다른 세션 말');
  say(s, 'a', 'user', '고마워');
  say(s, 'a', 'assistant', '네.');
  say(s, 'a', 'user', '하나 더');
  const rows = s.logAfter(0);
  const id = (i: number) => rows[i].id;
  const all = labelAnswers(s, 0, id(rows.length - 1));
  assert.deepEqual(all.map((a) => a.span), [[id(1), id(2), id(3), id(4)], [id(3), id(4), id(6), id(7)]], 'the other session is not in a span');
  // The secretary's remember in its reply rests on the next user turn of ZD (the ZE answer): ZD has a memory.
  s.remember({ kind: 'decision', content: '색은 파랑', sourceLogId: id(3) });
  s.remember({ kind: 'fact', content: '두 턴 뒤 말', sourceLogId: id(8) });
  s.remember({ kind: 'fact', content: '다른 세션 기억', sourceLogId: id(5) });
  const c = checkAnswers(s, 0, id(rows.length - 1));
  assert.deepEqual([...c.saved.keys()], [id(1), id(3)]);
  // Without the memory on the ZE answer, ZD's span holds nothing: two turns on (#8) does not count.
  s.forget(c.saved.get(id(1))![0], '시험');
  assert.deepEqual(missedAnswers(s, 0, id(rows.length - 1)).map((a) => a.logId), [id(1), id(3)]);
});

// 없으면 놓치는 실수: 정리 담당이 되묻기·한 번뿐인 승인·이미 저장·나중에 바뀜으로 판단해 둔 답이 다시 보고에 올라 비서가 헛걸림을 다시 본다.
// 또는 지어낸 기억 번호·무효가 된 기억·답보다 앞선 기억을 근거로 한 이유가 진짜 빠진 결정을 보고에서 감춘다.
test('missed answers: a reason that holds takes the answer off the report; a memory number that is not live, or not later, does not', async () => {
  const s = tempStore();
  say(s, 'a', 'assistant', 'ZF. 추천은 1 2 4 5예요. 어떻게 할까요?\n1. 추천대로\n2. 다르게\n\nZG. 바로 시작할까요?\n1. 네\n\nZH. 알림은요?\n1. 켬\n\nZI. 저장은요?\n1. 함');
  say(s, 'a', 'user', 'zf - 아까 추천한 번호가 1 2 4 5 였나?');
  say(s, 'a', 'assistant', '네, 1 2 4 5예요.');
  say(s, 'a', 'user', 'zg1');
  say(s, 'a', 'assistant', '시작할게요.');
  say(s, 'a', 'user', 'zh1');
  say(s, 'a', 'assistant', '켤게요.');
  say(s, 'a', 'user', 'zi1');
  say(s, 'a', 'assistant', '저장할게요.');
  say(s, 'a', 'user', '알림은 역시 끄자');
  say(s, 'a', 'assistant', '끌게요.');
  say(s, 'a', 'user', '고마워');
  const rows = s.logAfter(0);
  const id = (i: number) => rows[i].id;
  const last = id(rows.length - 1);
  const early = s.remember({ kind: 'decision', content: '저장은 늘 한다' }).id;
  const gone = s.remember({ kind: 'decision', content: '옛 결정' }).id;
  s.forget(gone, '시험');
  const later = s.remember({ kind: 'decision', content: '알림은 끈다', sourceLogId: id(9) }).id;
  const ans = (i: number) => labelAnswers(s, 0, last).find((a) => a.logId === id(i))!;
  assert.equal(reasonProblem(s, ans(5), 'changed_later', null) !== '', true, 'a number is required');
  assert.match(reasonProblem(s, ans(5), 'already_saved', gone), /살아 있는 기억이 아니다/);
  assert.match(reasonProblem(s, ans(5), 'changed_later', early), /나중의 결정이 아니다/);
  assert.equal(reasonProblem(s, ans(5), 'changed_later', later), '');
  s.setAnswerReason(id(1), 'question_back', null);
  s.setAnswerReason(id(3), 'one_off', null);
  s.setAnswerReason(id(5), 'changed_later', later);
  s.setAnswerReason(id(7), 'already_saved', early);
  let c = checkAnswers(s, 0, last);
  // ZI's span reaches the next user turn, where the later decision rests: it has a memory and needs no reason.
  assert.deepEqual([...c.saved.keys()], [id(7)]);
  assert.deepEqual([...c.reasoned.keys()], [id(1), id(3), id(5)]);
  assert.deepEqual(c.missed, []);
  // The later decision forgotten: its reason no longer holds and ZH comes back; ZI, its memory gone too, falls back on its own reason.
  s.forget(later, '시험');
  c = checkAnswers(s, 0, last);
  assert.deepEqual(c.missed.map((a) => a.logId), [id(5)]);
  assert.equal(c.reasoned.get(id(7))?.memory_id, early);
  const report = (await runConsolidate(s, 'manual', async () => {
    s.markConsolidated(last);
    return '정리 보고';
  })).report!;
  assert.match(report.text, /비서가 확인할 답 대화: 1개 [^\n]*\n- #\d+ \(ZH\) "zh1"$/);
  assert.doesNotMatch(report.text, /아까 추천한/);
});
