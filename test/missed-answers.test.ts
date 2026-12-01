import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runConsolidate } from '../src/memory/consolidate-run.ts';
import { checkAnswers, labelAnswers, missedAnswers, namedLabels, reasonProblem, SPOKEN_KEY, uncomposedUserRows } from '../src/memory/missed-answers.ts';
import { addStructuredMessage, settleStructuredMessage } from '../src/store/structured-messages.ts';
import { QUEUED_PREFIX } from '../src/store/conversation-log.ts';
import type { Store } from '../src/store/store.ts';
import { CONTEXT_HEAD, contextBefore } from '../src/mcp/memory-tools.ts';
import { DecisionCells } from '../src/memory/decision-cells.ts';
import { say, tempStore } from './helpers.ts';
import { PROJECT_ROOT } from '../src/core/config.ts';

/** The answer tool's draft that passed for a turn, tied to the answer's row as the Stop hook ties it. */
function addSettled(s: Store, session: string, answerRow: number, json: unknown): void {
  const id = addStructuredMessage(s.db, { kind: 'secretary_answer', schemaVersion: 1, sessionId: session, turnId: `t-${answerRow}`, source: 'compose_answer', json, markdown: '' });
  settleStructuredMessage(s.db, id, { rawLogId: answerRow, same: true });
}

// 없으면 놓치는 실수: 알파벳 없이 "그걸로 하자"처럼 말로 한 결정이 빠진 결정 검사에 안 걸려 결정이 기억 없이 사라진다. 긴 새 지시나
// 되묻기까지 걸면 헛걸림에 진짜 빠진 결정이 묻힌다.
test('missed answers: a short go-ahead after a recommendation counts, a question back or a long new instruction does not', () => {
  const s = tempStore();
  say(s, 'a', 'assistant', '정리 방식은 두 가지예요.\n1. 코드 검사 (추천)\n2. 모델 판단\n어느 쪽으로 할까요?');
  say(s, 'a', 'user', '그걸로 하자');
  say(s, 'a', 'user', '좋아');
  say(s, 'a', 'assistant', '코드 검사로 할게요. 시험도 같이 돌릴까요?');
  say(s, 'a', 'user', '시험은 어떤 걸 돌리는 건가?');
  say(s, 'a', 'assistant', '평가 세트예요. 진행할까요?');
  say(s, 'a', 'user', '좋아, 그런데 다른 이야기로 넘어가서 이번 주 일정과 다음 주 일정을 함께 정리해서 보여 주고, 캘린더에도 넣어 줘');
  say(s, 'a', 'assistant', 'ZA. 첫째?\n1. 예\n\nZB. 둘째?\n1. 예\n\nZC. 셋째?\n1. 예\n\nZD. 넷째?\n1. 예');
  say(s, 'a', 'user', 'za1 zb1 zc1 zd1');
  say(s, 'a', 'assistant', '네.');
  const rows = s.logAfter(0);
  const id = (i: number) => rows[i].id;
  const last = id(rows.length - 1);
  const all = labelAnswers(s, 0, last);
  assert.deepEqual(all.map((a) => [a.logId, a.spoken ?? false]), [[id(1), true], [id(8), false]], 'not a second row, a question back or a long new instruction');
  assert.match(all[0].questions[SPOKEN_KEY], /코드 검사 \(추천\)\n어느 쪽으로 할까요\?/);
  assert.deepEqual(checkAnswers(s, 0, last).missed.map((a) => a.logId), [id(1), id(8)]);
  s.remember({ kind: 'decision', content: '첫째는 예', sourceLogId: id(8) });
  s.remember({ kind: 'decision', content: '정리는 코드 검사로 한다', sourceLogId: id(2) });
  assert.deepEqual(checkAnswers(s, 0, last).missed, [], 'a memory on the spoken answer counts');
});

// 없으면 놓치는 실수: 정리 담당이 프로그램 목록만 보고 말로 한 결정을 빠뜨리거나, 한 답의 여러 알파벳 결정 가운데 하나만 저장하고 넘어간다.
// 칸을 채운 척(낸 적 없는 후보, 죽은 기억 번호, 자기 자신을 가리키는 same_as)으로 빈 칸 검사를 지나간다.
test('decision cells: own decisions first, then a cell per label picked; every cell filled by a real candidate or a reason that holds', () => {
  const s = tempStore();
  say(s, 'a', 'assistant', 'ZA. 첫째?\n1. 예\n\nZB. 둘째?\n1. 예\n\nZC. 셋째?\n1. 예');
  say(s, 'a', 'user', 'za1 zb1 zc1');
  say(s, 'a', 'assistant', '네, 백업은 비서가 14일로 정해 줄였어요.');
  const rows = s.logAfter(0);
  const last = rows.at(-1)!.id;
  const live = s.remember({ kind: 'decision', content: '셋째는 예' }).id;
  const cells = new DecisionCells(0, last, uncomposedUserRows(s, 0, last));
  assert.deepEqual([cells.listed, cells.required], [false, true]);
  const listed = cells.list(['백업 보관을 비서가 14일로 정함'], () => labelAnswers(s, 0, last));
  assert.deepEqual(listed.map((c) => [c.key, c.label ?? c.kind]), [['D1', 'own'], ['L1', 'ZA'], ['L2', 'ZB'], ['L3', 'ZC']]);
  assert.deepEqual(cells.open(), ['D1', 'L1', 'L2', 'L3']);
  const known = (k: string) => k === 'C1';
  // Refused whole: a candidate never handed out, a dead memory, both a candidate and a reason, same_as to itself.
  assert.match(cells.fill([{ cell: 'D1', candidate: 'C9' }], s, known), /낸 적 없다/);
  assert.match(cells.fill([{ cell: 'L3', reason: 'already_saved', memoryId: 999999 }], s, known), /없다/);
  assert.match(cells.fill([{ cell: 'L1', candidate: 'C1', reason: 'one_off' }], s, known), /하나만/);
  assert.match(cells.fill([{ cell: 'L2', reason: 'same_as', sameAs: 'L2' }], s, known), /다른 칸/);
  assert.deepEqual(cells.open(), ['D1', 'L1', 'L2', 'L3'], 'nothing filled by a refused call');
  assert.equal(cells.fill([{ cell: 'd1', candidate: 'c1' }, { cell: 'L1', reason: 'same_as', sameAs: 'D1' }, { cell: 'L3', reason: 'already_saved', memoryId: live }], s, known), '');
  assert.deepEqual(cells.open(), ['L2']);
  // A candidate dropped later (withdraw_reason) leaves its cell, and a same_as on it, empty again; naming one is refused.
  assert.deepEqual(cells.open((k) => k === 'C1'), ['D1', 'L1', 'L2']);
  assert.match(cells.fill([{ cell: 'L2', candidate: 'C1' }], s, known, (k) => k === 'C1'), /버린 후보/);
  assert.equal(cells.fill([{ cell: 'L2', reason: 'one_off' }], s, known), '');
  assert.deepEqual(cells.open(), []);
  // A row is kept with a reason only when all its cells have one (not a candidate or same_as).
  assert.deepEqual(cells.rowReasons(), []);
  assert.match(cells.lines().join('\n'), /D1: 백업 보관을 비서가 14일로 정함 → C1\n- L1 \[log #\d+\] ZA: ZA\. 첫째\?[^\n]* → D1과 같음/);
});

// 없으면 놓치는 실수: 비서가 그 턴에 마감 도구로 사용자 말마다 저장했는지 적은 턴을 기억 정리가 또 결정 칸·빠진 답으로 보거나(같은 검사를
// 두 번), 마감 도구 기록이 없는 턴(훅이 없는 도구, 마감 도구를 쓰지 않은 턴)을 빼먹는다. 끼어든 말도 그 턴의 답이 처리한 것으로 본다.
test('missed decisions: only the user words the answer tool did not deal with get cells and the look back', () => {
  const s = tempStore();
  say(s, 'a', 'assistant', 'ZA. 첫째?\n1. 예\n\nZB. 둘째?\n1. 예');
  say(s, 'a', 'user', 'za1');
  say(s, 'a', 'user', `${QUEUED_PREFIX}zb1`);
  say(s, 'a', 'assistant', '정했어요.\n\nZC. 셋째?\n1. 예');
  const answered = s.logAfter(0).at(-1)!.id;
  addSettled(s, 'a', answered, { conclusion: '정했어요.', user_words: { not_saved: { kind: 'one_off', why: '한 번' } } });
  say(s, 'a', 'user', 'zc1');
  say(s, 'a', 'assistant', '셋째도 예로 할게요.');
  // A draft with no word dealt with (a notification turn) does not count.
  addSettled(s, 'a', s.logAfter(0).at(-1)!.id, { conclusion: '셋째도 예로 할게요.' });
  const rows = s.logAfter(0);
  const [za, zb, zc] = rows.filter((r) => r.role === 'user').map((r) => r.id);
  const last = rows.at(-1)!.id;
  assert.deepEqual(uncomposedUserRows(s, 0, last), [zc]);
  assert.deepEqual(checkAnswers(s, 0, last).all.map((a) => a.logId), [zc]);
  const cells = new DecisionCells(0, last, uncomposedUserRows(s, 0, last));
  assert.deepEqual(cells.list([], () => labelAnswers(s, 0, last)).map((c) => c.label), ['ZC']);
  assert.ok(![za, zb].some((id) => cells.lines().join('\n').includes(`#${id}]`)));
  assert.equal(new DecisionCells(0, answered, uncomposedUserRows(s, 0, answered)).required, false, 'every word dealt with: no cells to fill');
});

// 없으면 놓치는 실수: 정리 첫 배치가 "그걸로 하자"로 시작하면 무엇을 골랐는지 몰라 결정을 빠뜨리거나 "1번"으로 적는다.
// 다른 세션의 말이나 이미 정리한 긴 답 전체를 붙이면 문맥이 불어난다.
test('consolidation context: the end of the answer and the turn just before the first row, in its session, cut to their ends', () => {
  const s = tempStore();
  say(s, 'a', 'user', '정리 방식을 정하자');
  say(s, 'a', 'assistant', `${'설명 '.repeat(400)}\n1. 코드 검사 (추천)\n2. 모델 판단`);
  say(s, 'b', 'user', '다른 세션 말');
  say(s, 'a', 'user', '그걸로 하자');
  const rows = s.logAfter(0);
  const ctx = contextBefore(s, rows[3]);
  assert.ok(ctx.startsWith(CONTEXT_HEAD));
  assert.match(ctx, /\[문맥 #\d+ [^\]]* user\]\n정리 방식을 정하자\n\[문맥 #\d+ [^\]]* assistant\]\n…[\s\S]*코드 검사 \(추천\)\n2\. 모델 판단\n\(문맥 끝/);
  assert.ok(ctx.length < 700 && !ctx.includes('다른 세션'), ctx);
  // A batch starting with the reply: the answer before the user's turn, then the turn.
  say(s, 'a', 'assistant', '코드 검사로 할게요.');
  const reply = s.logAfter(0).at(-1)!;
  assert.match(contextBefore(s, reply), /assistant\]\n…[\s\S]*모델 판단\n\[문맥 #\d+ [^\]]* user\]\n그걸로 하자\n\(문맥 끝/);
  assert.equal(contextBefore(s, rows[0]), '', 'nothing before a session start');
});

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
  // Saved before the talk: it is not a later decision however slowly the test runs (its time, not a row, says when).
  const early = s.remember({ kind: 'decision', content: '저장은 늘 한다', validFrom: '2020-01-01T00:00:00Z' }).id;
  s.db.prepare("UPDATE memories SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(early);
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

// 없으면 놓치는 실수: 비서가 대화 중 저장한 턴을 줄이는 설정이 켜지면, 정리 담당이 비서 답 속 알파벳 질문을 못 봐 다음 턴의 "za1"이 무엇을 골랐는지
// 모르거나, 프로그램이 찾는 빠진 결정 칸이 줄인 글을 읽어 사라진다. 상황판이 만든 할 일이나 이미 정리된 기억 때문에 줄어서도 안 된다.
test('trimmed saved turns: the user words and the chat-saved memories stay, the long answer goes but its labelled questions stay; the missed-answer look still reads the whole turn', async () => {
  const { trimmedTurns } = await import('../src/memory/saved-turns.ts');
  const { consolidateTrimSaved, TRIM_SAVED_ENV } = await import('../src/memory/consolidate-settings.ts');
  const s = tempStore();
  say(s, 'a', 'user', '백업은 14일 보관으로 하자');
  say(s, 'a', 'assistant', `${'설명 '.repeat(300)}\nZA. 백업 시각은?\n1. 새벽 3시 (추천)\n2. 새벽 5시`);
  say(s, 'a', 'assistant', '[턴 요약] 백업 보관 14일로 바꿈');
  say(s, 'a', 'user', 'za1');
  say(s, 'a', 'assistant', '새벽 3시로 할게요.');
  say(s, 'b', 'user', '다른 세션의 말');
  say(s, 'b', 'assistant', '다른 세션의 답');
  const rows = s.logAfter(0);
  const id = (i: number) => rows[i].id;
  const chat = s.remember({ kind: 'decision', content: '백업은 14일 보관한다', sourceLogId: id(0), sourceSession: 'a' });
  s.remember({ kind: 'fact', content: '정리가 저장한 기억', sourceLogId: id(5) });
  const board = s.remember({ kind: 'action', content: '상황판이 만든 할 일', sourceLogId: id(3), sourceSession: 'a' });
  s.setAction(board.id, { owner: 'user', by: 'board', logId: id(3) });
  const t = trimmedTurns(s, rows);
  assert.match(t.get(id(0))!, new RegExp(`^백업은 14일 보관으로 하자\\n\\(이 턴에서 비서가 대화 중 저장한 기억\\)\\n- #${chat.id} decision: 백업은 14일 보관한다$`));
  const answer = t.get(id(1))!;
  assert.match(answer, new RegExp(`본문 \\d+자 줄임[^\\n]*#${chat.id}[^\\n]*search_log\\(log_id=${id(1)}, full=true\\)`));
  assert.match(answer, /ZA\. 백업 시각은\? 1\. 새벽 3시 \(추천\) 2\. 새벽 5시/);
  assert.doesNotMatch(answer, /설명 설명/);
  assert.deepEqual([...t.keys()], [id(0), id(1)], 'the recap, a turn with only the board\'s to-do, a consolidation memory and other sessions stay whole');
  // The program's own look reads the database: the answer row and its question are found as before.
  assert.deepEqual(labelAnswers(s, 0, id(6)).map((a) => [a.logId, a.labels]), [[id(3), ['ZA']]]);
  assert.equal(consolidateTrimSaved(PROJECT_ROOT, { [TRIM_SAVED_ENV]: 'on' }), true);
  assert.equal(consolidateTrimSaved(PROJECT_ROOT, { [TRIM_SAVED_ENV]: 'off' }), false);
  assert.equal(consolidateTrimSaved(PROJECT_ROOT, {}), false, 'off unless set');
});
