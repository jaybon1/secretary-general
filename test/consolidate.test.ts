import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { consolidateLineShown, consolidateNotice, reportCells, saveConsolidateReport, totalsLine, unseenReports, type ConsolidateReport } from '../src/memory/consolidate-notice.ts';
import { planJudgement, type Duration, type Plan, type VerdictInput } from '../src/memory/consolidate-verdicts.ts';
import type { Memory } from '../src/store/store.ts';
import { readTally, todoSection } from '../src/memory/consolidate-tally.ts';
import { labelProblem, labelWords, pointerWords, unreadableProblem } from '../src/memory/label-words.ts';
import { PairBook } from '../src/memory/memory-pairs.ts';
import { lostValues, lostValuesProblem, valueTokens } from '../src/memory/kept-values.ts';
import { VECTOR_KEY } from '../src/semantic-search/config.ts';
import { SUMMARY_REWRITE_MIN, TOPIC_MARKS_KEY, topicLines } from '../src/memory/topic-summary.ts';
import { runConsolidate } from '../src/memory/consolidate-run.ts';
import { taskNumbers, TodoCells } from '../src/memory/todo-cells.ts';
import { addToTally, startTally } from '../src/memory/consolidate-tally.ts';
import { batchTodos, parseReview, REVIEW_SIMILAR_SIM, pruneReviewLogs, ReviewBook, reviewLog, reviewSection, type ReviewLogEntry } from '../src/memory/consolidate-review.ts';
import { carriedQuestions, carryOverQuestions, dropQuestionsFrom, resolveQuestionCondition, updateOpenQuestions } from '../src/store/open-questions.ts';
import { labelAnswers } from '../src/memory/missed-answers.ts';
import { actionConditionProblem } from '../src/mcp/memory-tools.ts';
import { say, tempDir, tempStore } from './helpers.ts';
import { withoutBoilerplate } from '../src/memory/boilerplate.ts';
const report = (over: Partial<ConsolidateReport>): ConsolidateReport => ({ at: new Date().toISOString(), ok: true, text: '보고', fromLogId: 0, throughLogId: 2, ...over });

// 없으면 놓치는 실수: 정리 안내 줄은 "다음 행동 및 순서: 없음"인 답에만 붙는데(2026-11-14 사용자 결정) 세션마다 한 번만 주면, 할 일이 있는 답이
// 그 줄을 빼는 순간 다시 나오지 않아 사용자가 정리 보고를 못 본다.
test('consolidation notice: the line is asked for until an answer of the session carries it, and "기억 정리 확인" hands over the reports once', () => {
  const s = tempStore();
  assert.equal(consolidateNotice(s, 'a', '안녕'), '');
  saveConsolidateReport(s, report({ text: '새 기억 2개' }));
  const line = consolidateNotice(s, 'a', '안녕');
  assert.match(line, /<secretary-consolidate>[^\n]*"없음"인 답에만[^\n]*\/clear 안내가 있으면 그 윗줄[^\n]*"기억 정리가 끝났어요\. 필요하신 경우 '기억 정리 확인'을 보내 주세요\."[^\n]*할 일이 있는 답에는 붙이지 않는다/);
  consolidateLineShown(s, 'a', '답\n\n다음 행동 및 순서:\n1. 확인하기');
  assert.match(consolidateNotice(s, 'a', '또'), /기억 정리가 끝났어요/, 'asked again until an answer carries it');
  consolidateLineShown(s, 'a', "답\n\n기억 정리가 끝났어요. 필요하신 경우 '기억 정리 확인'을 보내 주세요.\n\n다음 행동 및 순서: 없음");
  assert.equal(consolidateNotice(s, 'a', '또'), '', 'shown in this session');
  // The report's row in the secretary's notices is seen once an answer showed it, in whichever session.
  assert.equal(consolidateNotice(s, 'b', '다른 세션'), '');
  assert.equal(s.listNotices({ source: 'memory-consolidation' })[0].status, 'seen');

  saveConsolidateReport(s, report({ at: new Date(Date.now() + 1000).toISOString(), ok: false, text: 'rate limited', fromLogId: 2 }));
  assert.match(consolidateNotice(s, 'a', '또'), /기억 정리가 실패했어요\(rate limited\)/, 'a newer report is announced again');

  // "기억 정리 확인" quoted by a subagent's report or a task notice does not take the reports.
  const quoted = 'Another Claude session sent a message:\n<agent-message from="add2bf77">\n[Subagent hand-back] 질문 2번(두 번째는 "기억 정리 확인")\n</agent-message>';
  const REPORT = /<secretary-consolidate-report>/;
  assert.doesNotMatch(consolidateNotice(s, 'a', quoted), REPORT);
  assert.doesNotMatch(consolidateNotice(s, 'a', '<task-notification>\n<summary>기억 정리 확인</summary>\n</task-notification>'), REPORT);
  assert.equal(unseenReports(s).length, 2);
  // Inside a sentence it is ordinary talk.
  for (const p of ['기억 정리 확인해 줘', '기억 정리 확인?', '"기억 정리 확인"이 뭐야', '기억 정리 확인 부탁']) assert.doesNotMatch(consolidateNotice(s, 'a', p), REPORT, p);
  // The old phrase (before 2026-11-06) is ordinary talk.
  for (const p of ['정리 확인', '정리확인']) assert.doesNotMatch(consolidateNotice(s, 'a', p), REPORT, p);
  assert.equal(unseenReports(s).length, 2);

  const out = consolidateNotice(s, 'a', '기억 정리 확인', () => '[할 일]\n없음');
  assert.match(out, /<secretary-consolidate-report>/);
  assert.match(out, /정리 끝남 · 대화 #1~#2\] 비서가 손댈 항목 없음/);
  assert.match(out, /실패 1개\([^)]*rate limited\)/);
  assert.match(out, /\[할 일\]\n없음/);
  assert.deepEqual(unseenReports(s), []);
  assert.deepEqual(s.listNotices({ source: 'memory-consolidation' }).map((n) => n.status), ['acked', 'acked'], '"기억 정리 확인" closes the rows');
  // 없으면 놓치는 실수(2026-12-01 사용자 결정): 보고가 없을 때 "기억 정리 확인"을 보내면 아무것도 안 붙어, 할 일을 보려던 사용자가 빈 답을 받는다.
  const none = consolidateNotice(s, 'a', '기억 정리 확인', () => '[할 일]\n없음');
  assert.match(none, /<secretary-consolidate-report>[\s\S]*기다리는 기억 정리 보고 없음[\s\S]*\[할 일\]\n없음/);
  assert.equal(consolidateNotice(s, 'a', '안녕'), '', 'no report, no line for other prompts');

  // Another session's message is not the person's, whatever it starts with (this release has no session that speaks for the person).
  saveConsolidateReport(s, report({ text: '새 기억 1개' }));
  const peer = 'Another Claude session sent a message:\n<agent-message from="relay01">\n[전달]\n기억정리확인\n</agent-message>';
  assert.doesNotMatch(consolidateNotice(s, 'a', peer), /<secretary-consolidate-report>/);
});

// 없으면 놓치는 실수(2026-12-01 사용자 결정): "기억 정리 확인"이 보고 원문(9개면 약 3만 자)을 통째로 붙여 비서가 다 풀어 쓰거나, 줄이다가
// 비서가 손댈 줄(바뀐 듯한 안건, 끝났을 듯 할 일, 확인할 답 대화)까지 빠지거나, 합계가 보고마다의 프로그램 숫자와 어긋난다.
test('"기억 정리 확인" hands over the totals and only the sections the secretary acts on', () => {
  const text = [
    '처리 범위: #900001~#900050',
    '새 기억:',
    '- 계정 b를 치웠다',
    '**바뀐 듯한 안건:**',
    '- [#900010] 소개 페이지: 진행 → 사용자 차례 (#900020)',
    '',
    '- 새 일: 없음 → 진행 (#900030)',
    '개선 후보: 없음',
    '남은 질문:',
    '- A 알림 시각 (#900040)',
    '주제 요약(따로 돈 단계):',
    '- 비서: 다시 씀',
    '',
    '[프로그램이 센 이번 정리 결과] 새 기억 3개(그중 대체된 기억의 바뀌지 않은 나머지 1개) · 대체 2개 · 무효 1개 · 판정 없이 버린 후보 0개 · 주제 요약 1개 · 프로필 갱신 안 함',
    '새 기억 번호: #900101, #900102, #900103',
    '가까운 기억 짝 다시 판정 2개(대체한 짝 1개)',
    '',
    '나머지로 새로 생긴 할 일 1개(대체된 할 일의 바뀌지 않은 나머지, 그사이 비서가 같은 일을 닫았는지 확인):',
    '- #900103 계정 c를 만든다',
    '',
    '대화에 나온 할 일 판단(정리 담당, 닫지 않음. 끝났을 듯·조건 채워졌을 듯은 할 일에 표시해 비서 할 일 알림으로도 간다): 끝났을 듯 1 · 조건 채워졌을 듯 0 · 그대로 1 · 쓸모없을 듯 1',
    '- #900201 끝났을 듯(대화 #900045): 보고서 보내기 — 보냈다고 함',
    '- #900202 쓸모없을 듯: 옛 일 — 다른 결정으로 바뀜',
    '- 그대로: #900203',
    '',
    '검수(다른 Haiku, 읽기만): 1번 · 본 것 3개 · 문제 0개(고침 0 · 받아들이지 않음 0 · 답 없음 0) · 비용 0.010달러',
    '',
    '비서가 확인할 답 대화: 1개 (질문 알파벳이나 짧은 승인으로 답한 줄 가운데, 줄마다 프로그램이 셈)',
    '- #900048 (ZZ) "zz1"',
  ].join('\n');
  assert.deepEqual(reportCells(text), [
    '바뀐 듯한 안건:',
    '- [#900010] 소개 페이지: 진행 → 사용자 차례 (#900020)',
    '- 새 일: 없음 → 진행 (#900030)',
    '나머지로 새로 생긴 할 일 1개:',
    '- #900103 계정 c를 만든다',
    '대화에 나온 할 일 판단:',
    '- #900201 끝났을 듯(대화 #900045): 보고서 보내기 — 보냈다고 함',
    '- #900202 쓸모없을 듯: 옛 일 — 다른 결정으로 바뀜',
    '비서가 확인할 답 대화 1개:',
    '- #900048 (ZZ) "zz1"',
  ]);
  // An old report without those headings has none; a sentence that starts with a heading's words is not one.
  assert.deepEqual(reportCells('처리 범위 #900001~#900009\n새 기억 2개\n개선 후보는 이번에 없다.'), []);
  assert.deepEqual(reportCells('개선 후보:\n1. 같은 질문을 두 번 함 (#900060)'), ['개선 후보:', '1. 같은 질문을 두 번 함 (#900060)']);

  const reports = [report({ text }), report({ text: `${text.replace('새 기억 3개', '새 기억 4개')}` }), report({ ok: false, text: 'rate limited' })];
  assert.match(totalsLine(reports), /^\[기억 정리 합계\] 보고 3개 · 새 기억 7개 · 대체 4개 · 무효 2개 · 실패 1개\([^)]*rate limited\)$/);

  const s = tempStore();
  saveConsolidateReport(s, reports[0]);
  s.setJson('consolidate_rules_chars', 1000);
  const out = consolidateNotice(s, 'a', '기억 정리 확인', () => '[핵심 프로필] (v0)\n없음\n\n[주요 현안]\n없음\n\n[할 일]\n없음');
  // The AGENTS.md size line left the report (2026-12-01), and its old meta value goes.
  assert.ok(!out.includes('규칙 파일 크기'));
  assert.equal(s.getJson('consolidate_rules_chars'), undefined);
  for (const gone of ['계정 b를 치웠다', '알림 시각', '주제 요약(', '새 기억 번호', '검수(', '그대로: #900203', '가까운 기억 짝']) assert.ok(!out.includes(gone), gone);
  assert.match(out, /\[기억 정리 합계\] 보고 1개 · 새 기억 3개/);
  assert.match(out, /\[기억 정리 합계\][\s\S]*\[핵심 프로필\][\s\S]*\[주요 현안\][\s\S]*\[할 일\][\s\S]*\[비서가 손댈 항목\][\s\S]*바뀐 듯한 안건:/);
});

// [늘 남김] 없으면 놓치는 실수: 정리 담당의 판정을 코드가 작업으로 잘못 바꿔, 옛 상태가 대체되지 않고 남거나("UAC 꺼짐" 기억이
// UAC를 켠 뒤에도 남음) 같은 내용이 두 번 저장되거나, 늦게 정리된 옛 말이 그 뒤에 말한 지금 값을 덮는다(2026-11-13 평가 I).
// 출처 재검토 고칠 것(2026-11-13 사용자 결정): 그 일 한 번(once)의 예외가 늘 따르는 규칙을 대체함(C3), 잘못 적은 번호 하나로
// 보여 주지 않은 기억이 대체됨(C2), 여러 결정이 든 옛 기억이 통째로 무효가 돼 바뀌지 않은 결정이 사라짐(C4), 대화 중 저장한 기억이
// 후보의 일부만 담았을 때 나머지가 버려짐(C5).
test('consolidation verdicts become actions: changes/ends replace with what still holds merged in, repeats save only what they add, once replaces nothing, a later memory stays', () => {
  const at = (d: string) => `2026-11-${d}T00:00:00.000Z`;
  const rows: Array<[number, string, string, string | null]> = [
    [1, 'fact', '01', null],
    [2, 'action', '01', null],
    [3, 'event', '01', null],
    [4, 'decision', '20', null],
    [5, 'fact', '01', at('02')],
    [6, 'decision', '01', null],
  ];
  const mems = new Map(rows.map(([id, kind, d, validTo]) => [id, { id, kind, content: `기억 ${'가나다라마바'[id - 1]}`, tags: '', valid_from: at('01'), created_at: at(d), valid_to: validTo, superseded_by: null } as unknown as Memory]));
  const c = { kind: 'decision' as const, content: '후보', saidAt: at('10') };
  const shown = new Set([1, 2, 3, 4, 5]);
  const plan = (duration: Duration, verdicts: VerdictInput[], required = [1, 2, 3], adds?: string, merged?: string) => planJudgement(c, { duration, verdicts, adds, merged }, required, shown, (id) => mems.get(id));
  const v = (id: number, verdict: VerdictInput['verdict']) => ({ id, verdict });
  const error = (j: ReturnType<typeof plan>) => ('error' in j ? j.error : '');
  const base = { repeats: [], keptNewer: [], keptForOnce: [], ignored: [] };

  // changes and ends both replace the old memory with the saved candidate; unrelated leaves it.
  assert.deepEqual(plan('lasting', [v(1, 'changes'), v(2, 'ends'), v(3, 'unrelated')]), { ...base, save: { kind: 'decision', content: '후보', supersedes: [1, 2] } });
  // C4: what still holds in a replaced memory is merged into the saved candidate (one memory, not a fragment); merged that
  // copies an old memory whole, merged with nothing replaced (once) or with repeats is refused.
  assert.deepEqual((plan('lasting', [v(1, 'changes'), v(2, 'ends'), v(3, 'unrelated')], [1, 2, 3], undefined, '후보와 나머지 결정') as Plan).save, { kind: 'decision', content: '후보와 나머지 결정', supersedes: [1, 2] });
  assert.match(error(plan('once', [v(1, 'changes'), v(2, 'unrelated'), v(3, 'unrelated')], [1, 2, 3], undefined, '합친 글')), /대체하는 옛 기억이 있을 때만/);
  assert.match(error(plan('lasting', [v(1, 'repeats'), v(2, 'ends'), v(3, 'unrelated')], [1, 2, 3], undefined, '합친 글')), /adds에 합쳐/);
  assert.match(error(plan('lasting', [v(1, 'changes'), v(2, 'unrelated'), v(3, 'unrelated')], [1, 2, 3], undefined, '기억 가')), /옛 기억 #1 글 그대로/);
  // C3: once (a permission for that one job) is an event and replaces nothing, even judged changes or ends.
  assert.deepEqual(plan('once', [v(1, 'changes'), v(2, 'ends'), v(3, 'unrelated')]), { ...base, keptForOnce: [1, 2], save: { kind: 'event', content: '후보', supersedes: [] } });
  // repeats: nothing new is saved; an old state it ends is replaced by the memory that already says it.
  assert.deepEqual(plan('lasting', [v(1, 'repeats'), v(2, 'ends'), v(3, 'unrelated')]), { ...base, repeats: [1], replaceWith: { by: 1, ids: [2] } });
  // C5: with repeats, what the candidate adds is saved by itself.
  assert.deepEqual((plan('lasting', [v(1, 'repeats'), v(2, 'unrelated'), v(3, 'unrelated')], [1, 2, 3], '더한 내용') as Plan).save, { kind: 'decision', content: '더한 내용', supersedes: [] });
  // C1: a memory said after the candidate (its time, not a date the model wrote) is not replaced by older news.
  assert.deepEqual(plan('lasting', [v(1, 'unrelated'), v(2, 'unrelated'), v(3, 'unrelated'), v(4, 'changes')], [1, 2, 3, 4]), { ...base, keptNewer: [4], save: { kind: 'event', content: '후보', supersedes: [] } });
  // Refused: a listed memory without a verdict, one judged twice, a made-up id, a real memory that was not shown (C2).
  assert.match(error(plan('lasting', [v(1, 'changes')])), /판정이 빠진 기억: #2, #3/);
  assert.match(error(plan('lasting', [v(1, 'changes'), v(1, 'unrelated'), v(2, 'unrelated'), v(3, 'unrelated')])), /판정이 둘: #1/);
  assert.match(error(plan('lasting', [v(1, 'unrelated'), v(2, 'unrelated'), v(3, 'unrelated'), v(99, 'ends')])), /없는 기억 번호: #99/);
  assert.match(error(plan('lasting', [v(1, 'unrelated'), v(2, 'unrelated'), v(3, 'unrelated'), v(6, 'changes')])), /보여 준 목록 밖의 번호: #6/);
  assert.equal(mems.get(6)!.valid_to, null);
  assert.ok('save' in plan('lasting', [v(1, 'unrelated')], [1, 5]), 'an invalid listed memory needs no verdict');
  assert.deepEqual((plan('lasting', [v(1, 'unrelated'), v(5, 'ends')], [1, 5]) as Plan).ignored, [5]);
});

// 없으면 놓치는 실수: 정리 담당이 "질문 E에 대한 답", "u1·ag1 승인", "1번으로 진행"처럼 세션이 바뀌면 뜻이 없는 말로 기억을 저장하고,
// 거꾸로 이름(업무 1, 1번 국도, S1, v1.2, .ps1, 버전 v3, 횟수 "3번으로 나누고")까지 거절해 저장을 막는다.
test('memory text with a question label or a bare option number is refused, names and counts pass', () => {
  for (const bad of ['질문 E에 대한 답으로 골랐다', '사용자가 u1·ag1을 승인했다', '"v1 w1 x1" 답대로 고친다', '사용자가 1번으로 진행하기로 함', 'Y3으로 답함', '추천안 2번 안대로 함', '(질문 AU2)', '보고서대로 고치기로 함(추천 1번)', '주요 현안은 사용자 차례다(J·K 답 대기)', 'BW~BZ 질문은 모두 닫음'])
    assert.notEqual(labelWords(bad).length, 0, bad);
  for (const fine of ['업무 1을 끝냈다', '1번 국도로 간다', '후보 S1·S2를 넣는다', 'v1.2를 올렸다', 'run.ps1 구문 테스트', 'mem0 v3 코드', '충돌 3번을 풀고, 3번으로 나눠 보냈다', '질문 DB 설계를 정했다', '#1234 결정', '웹 AI 답 받기를 준비한다'])
    assert.deepEqual(labelWords(fine), [], fine);
  assert.match(labelProblem('질문 K를 고름'), /뜻 모를 말[\s\S]*고른 것의 이름/);
  assert.equal(labelProblem(undefined), '');
  // 없으면 놓치는 실수: 앞뒤 대화에서 잘라 낸 조각("…는 이 테이블 하나만 읽는다")이 무엇을 가리키는지 없이 저장돼 나중에 뜻을 모른다.
  for (const bad of ['ntfy 보내기와 다음 질문 때 붙이기는 이 테이블 하나만 읽는다.', '그 공간 일은 비서가 임시로 처리한다.', '해당 폴더는 지우지 않는다', '위 결정대로 진행한다. 다음 주에 다시 본다.'])
    assert.notEqual(pointerWords(bad).length, 0, bad);
  for (const fine of ['알림 테이블을 새로 만들고, ntfy는 이 테이블 하나만 읽는다.', '그 뒤로 백업은 새벽에 한다.', '이 PC에서는 PowerShell을 쓴다.', '로그인 프로필이면 오른쪽 위 계정 머리글자를 흐리게 한다.', '영상을 봤다. 그 출처는 아직 모른다.', '투자 자문 해당 여부를 확인한다.'])
    assert.deepEqual(pointerWords(fine), [], fine);
  assert.match(unreadableProblem('이 테이블 하나만 읽는다', 'adds'), /^adds에 무엇을 가리키는지[\s\S]*이름을 넣어/);
});

// 없으면 놓치는 실수: 옛 기억을 대체하면서 바뀌지 않은 숫자·날짜·#번호(14일 치, 1,500자, 업무 3)가 말없이 사라진다. 거꾸로 기억 앞머리의
// 날짜(말한 때)나 "3시"로 쓴 같은 시각까지 버린 값으로 몰아 거절한다.
test('a replacement keeps every value of the old memory or names it as dropped', () => {
  assert.deepEqual([...valueTokens('2026-10-20 결정: 매일 22:30에 백업, 14일 치, 1,500자, #1234, 업무 3, 11월 3일, 11/5')].sort(), ['#1234', '1500', '11/3', '11/5', '14', '22:30', '10/20', '업무3'].sort());
  const old = '2026-10-20 사용자 결정: 백업은 매일 22:30에 하고 14일 치를 남기며 업무 3 폴더로 보낸다.';
  assert.deepEqual(lostValues(old, ['백업은 매일 새벽 3시에 하고 14일 치를 남기며 업무3 폴더로 보낸다']), ['22:30'], 'the leading date is when it was said');
  assert.deepEqual(lostValues(old, ['백업은 매일 03:00에 한다'], '22:30, 14일, 업무 3'), []);
  assert.deepEqual(lostValues('22:30에서 3:00으로', ['백업은 3시에 한다'], '22:30'), [], '"3시" keeps 3:00');
  assert.match(lostValuesProblem(7, old, ['백업은 03:00에 한다'], undefined, 'merged'), /#7의 값 22:30, 14, 업무3이 merged에 없다[\s\S]*dropped/);
  // In the judge: a changes verdict that loses a value is refused until merged keeps it or dropped names it.
  const mems = new Map([[1, { id: 1, kind: 'decision', content: '글은 1,500자로 쓰고 화요일에 올린다', tags: '', valid_from: '2026-11-01T00:00:00.000Z', created_at: '2026-11-01T00:00:00.000Z', valid_to: null, superseded_by: null } as unknown as Memory]]);
  const judge = (input: Partial<Parameters<typeof planJudgement>[1]>) => planJudgement({ kind: 'decision', content: '금요일에 올린다', saidAt: '2026-11-10T00:00:00.000Z' }, { duration: 'lasting', verdicts: [{ id: 1, verdict: 'changes' }], ...input }, [1], new Set([1]), (id) => mems.get(id));
  assert.match((judge({}) as { error: string }).error, /#1의 값 1500/);
  assert.equal((judge({ merged: '금요일에 올리고 글은 1,500자로 쓴다' }) as Plan).save?.content, '금요일에 올리고 글은 1,500자로 쓴다');
  assert.ok('save' in judge({ dropped: '1,500' }));
});

// 없으면 놓치는 실수(2026-11-26 사용자 결정): 같은 결정을 다시 말한 짝(repeats)에서 옛 기억을 끝내 처음 정한 날이 사라지거나, 바뀐 짝(changes)의
// 옛 기억 나머지가 조각 기억으로 따로 남아 의미 검색에서 밀린다. 합친 글이 할 일 값을 잃는다.
test('close pairs: repeats keeps the older memory and ends the newer, changes merges what still holds into one rewritten memory', () => {
  const s = tempStore();
  const unit = new Float32Array([1, 0, 0]);
  const mk = (content: string, validFrom: string, kind: 'decision' | 'action' = 'decision') => s.remember({ kind, content, tags: ['블로그'], validFrom }).id;
  const pair = (older: number, newer: number) => {
    s.saveVectors(VECTOR_KEY, [{ id: older, vector: unit }, { id: newer, vector: unit }]);
    const book = new PairBook();
    assert.match(book.hand(s), /짝 P1/);
    return book;
  };
  const a = mk('블로그는 화요일에 올린다', '2026-10-01T00:00:00Z');
  const b = mk('블로그는 화요일에 올리기로 했다', '2026-11-01T00:00:00Z');
  let book = pair(a, b);
  assert.match(book.judge(s, 'P1', { verdict: 'repeats', olderAbout: '블로그', newerAbout: '블로그', merged: '합친 글' }).text, /changes에만/);
  const r = book.judge(s, 'P1', { verdict: 'repeats', olderAbout: '블로그', newerAbout: '블로그' });
  assert.deepEqual(r.superseded, [b]);
  assert.equal(s.getMemory(a)!.valid_to, null, 'the first decided memory stays');
  assert.equal(s.getMemory(b)!.superseded_by, a);

  const c = mk('글 길이는 1,500자로 하고 금요일에 올린다', '2026-10-02T00:00:00Z', 'action');
  const d = mk('이제 토요일에 올린다', '2026-11-02T00:00:00Z', 'action');
  s.setAction(d, { owner: 'user', due: '2099-01-01', by: 't' });
  s.forget(a, '시험');
  book = pair(c, d);
  const m = book.judge(s, 'P1', { verdict: 'changes', olderAbout: '블로그', newerAbout: '블로그', merged: '이제 토요일에 올리고, 글 길이는 1,500자로 한다' });
  assert.ok(m.ok && m.saved, m.text);
  assert.deepEqual(m.superseded, [c, d]);
  assert.equal(s.getMemory(m.saved!)!.content, '이제 토요일에 올리고, 글 길이는 1,500자로 한다');
  assert.equal(s.getAction(m.saved!)?.owner, 'user', 'the merged memory keeps the newer one\'s to-do values');
});

// 없으면 놓치는 실수: 배치에서 "끝냈다"는 기억을 저장하고도(대화 중 비서가 저장한 것 포함) 그 일의 열린 할 일을 닫지 않아, 끝난 일이 할 일로
// 계속 남는다. 거꾸로 뜻이 먼 할 일이나 그 뒤에 생긴 할 일까지 칸을 만들어 정리가 늘어난다.
test('to-do close cells: an open to-do close to a done memory of the batch gets a cell, closed or kept by the run', async () => {
  const s = tempStore();
  const at = (d: string) => `2099-01-${d}T00:00:00.000Z`;
  s.appendLog([1, 2, 3].map((n) => ({ session_id: 't', message_uuid: `u${n}`, role: 'user' as const, content: `말 ${n}`, created_at: at(`1${n}`) })));
  const todo = s.remember({ kind: 'action', content: '공유기 펌웨어 자동 업데이트를 설정한다', tags: ['공유기', '펌웨어', '할 일'], validFrom: at('01') }).id;
  const far = s.remember({ kind: 'action', content: '화분을 산다', tags: ['화분', '할 일'], validFrom: at('01') }).id;
  const done = s.remember({ kind: 'event', content: '공유기 펌웨어 자동 업데이트를 켰다', tags: ['공유기', '펌웨어'], sourceLogId: 2 }).id;
  const later = s.remember({ kind: 'action', content: '공유기 펌웨어를 다시 확인한다', tags: ['공유기', '펌웨어', '할 일'], sourceLogId: 3 }).id;
  const outside = s.remember({ kind: 'event', content: '화분을 샀다', tags: ['화분'], sourceLogId: 1 }).id;
  const v = (x: number) => new Float32Array([x, Math.sqrt(1 - x * x), 0]);
  s.saveVectors(VECTOR_KEY, [
    { id: todo, vector: v(1) },
    { id: far, vector: new Float32Array([0, 0, 1]) },
    { id: done, vector: v(0.9) },
    { id: later, vector: v(1) },
    { id: outside, vector: new Float32Array([0, 0, 1]) },
  ]);
  const cells = new TodoCells(1, 3);
  const found = await cells.find(s);
  assert.deepEqual(found.map((c) => [c.action, c.done]), [[todo, done]], 'only the to-do said before it, close in meaning; a done memory outside the batch makes none');
  assert.deepEqual(cells.open(s), ['T1']);
  assert.match(cells.lines(s).join('\n'), new RegExp(`T1: 할 일 #${todo} .*← 끝난 듯한 기억 #${done} .*뜻 점수 0\\.90`));
  assert.match((cells.fill(s, [{ cell: 'T1' }]) as { error: string }).error, /하나만/);
  assert.deepEqual(cells.fill(s, [{ cell: 'T1', close: 'done' }]), { closed: [todo], forgotten: [] });
  assert.equal(s.getMemory(todo)!.superseded_by, done);
  assert.equal((s.db.prepare('SELECT kind FROM action_closes WHERE memory_id = ?').get(todo) as { kind: string } | undefined)?.kind, 'done');
  assert.deepEqual(cells.open(s), []);
  assert.deepEqual(await cells.find(s), [], 'a cell is made once per to-do');

  // Without vectors (semantic search off): a to-do the word search ranks near it that shares a tag word.
  const w = tempStore();
  w.appendLog([{ session_id: 't', message_uuid: 'w1', role: 'user', content: '켰어', created_at: at('12') }]);
  const wTodo = w.remember({ kind: 'action', content: '공유기 펌웨어 야간 자동 업데이트를 설정한다', tags: ['공유기', '펌웨어', '할 일'], validFrom: at('01') }).id;
  w.remember({ kind: 'action', content: '화분을 산다', tags: ['화분', '할 일'], validFrom: at('01') });
  w.remember({ kind: 'event', content: '공유기 펌웨어 야간 자동 업데이트를 켰다', tags: ['공유기', '펌웨어'], sourceLogId: 1 });
  const wc = new TodoCells(0, 1);
  assert.deepEqual((await wc.find(w)).map((c) => [c.action, c.sim]), [[wTodo, null]]);
  assert.deepEqual(wc.fill(w, [{ cell: 'T1', keep: '확인이 남음' }]), { closed: [], forgotten: [] });
  assert.equal(w.getMemory(wTodo)!.valid_to, null, 'kept open');
  assert.deepEqual(wc.open(w), []);

  // 없으면 놓치는 실수: 끝냈다는 기억 글이 열린 할 일을 번호로 적었는데("할 일 #N") 뜻 점수가 문턱 아래라 칸이 안 생겨 할 일이 열린 채 남는다.
  const n = tempStore();
  n.appendLog([{ session_id: 't', message_uuid: 'n1', role: 'user', content: '고쳤어', created_at: at('12') }]);
  const nTodo = n.remember({ kind: 'action', content: '정리 담당이 묶음 하나만 정리한 건을 재검토 때 살펴본다', tags: ['비서', '할 일'], validFrom: at('01') }).id;
  const nFar = n.remember({ kind: 'action', content: '화분을 산다', tags: ['화분', '할 일'], validFrom: at('01') }).id;
  const nDone = n.remember({ kind: 'fact', content: `원인(할 일 #${nTodo})은 코드로 고쳤다. 대화 #${nFar}에서 말함`, tags: ['비서'], sourceLogId: 1 }).id;
  n.saveVectors(VECTOR_KEY, [
    { id: nTodo, vector: new Float32Array([1, 0, 0]) },
    { id: nFar, vector: new Float32Array([0, 0, 1]) },
    { id: nDone, vector: new Float32Array([0, 1, 0]) },
  ]);
  const nc = new TodoCells(0, 1);
  assert.deepEqual((await nc.find(n)).map((c) => [c.action, c.done, c.byNumber]), [[nTodo, nDone, true]], 'named by number, a row number written with 대화 is not');
  assert.match(nc.lines(n).join('\n'), new RegExp(`기억 글에 할 일 번호 #${nTodo}`));

  // 없으면 놓치는 실수(2026-11-26 사용자 결정): "업무 N이 끝나면" 할 일이 그 업무가 끝났다는 기억이 생겨도 뜻 점수가 낮아 칸 없이 열린 채 남거나,
  // "K·L·M에 답한다" 할 일이 사용자가 세 질문에 모두 답한 뒤에도 열린 채 남는다. 다른 세션의 같은 알파벳이나 일부만 답한 것으로는 칸을 만들지 않는다.
  const k = tempStore();
  say(k, 'q', 'assistant', 'K. 색을 바꿀까요?\n1. 바꾼다\n2. 기타 (직접 입력)\n\nL. 크기는요?\n1. 크게\n2. 기타 (직접 입력)');
  say(k, 'q', 'user', '나중에');
  const after = k.consolidatedThrough();
  const taskTodo = k.remember({ kind: 'action', content: '업무 #7이 끝나면 새 세션을 연다', tags: ['비서', '할 일'], sourceLogId: 2 }).id;
  const answerTodo = k.remember({ kind: 'action', content: '사용자가 K(색), L(크기)에 답한다', tags: ['비서', '할 일'], sourceLogId: 1 }).id;
  const partTodo = k.remember({ kind: 'action', content: '사용자가 K와 M에 답한다', tags: ['비서', '할 일'], sourceLogId: 1 }).id;
  say(k, 'q', 'user', 'k1 l2');
  // 없으면 놓치는 실수: 답한 턴에 저장된 다른 할 일(미룬 질문을 다시 묻기)을 끝난 듯한 기억으로 집어, 닫으면 이 할 일이 그 할 일로 대체돼 묻힌다.
  k.remember({ kind: 'action', content: '사용자에게 크기를 다시 여쭌다', tags: ['비서', '할 일'], sourceLogId: 3 });
  say(k, 'other', 'user', 'm1');
  k.remember({ kind: 'event', content: '업무 7(소개 페이지)을 끝냈다', tags: ['소개 페이지'], sourceLogId: 4 });
  const kc = new TodoCells(after, 4);
  const kFound = await kc.find(k);
  assert.deepEqual(kFound.map((c) => [c.action, c.byTask ?? null, c.byAnswer?.labels ?? null]).sort(), [[taskTodo, 7, null], [answerTodo, null, ['K', 'L']]].sort());
  assert.ok(!kFound.some((c) => c.action === partTodo), 'M was answered in another session');
  const answerCell = kFound.find((c) => c.action === answerTodo)!;
  assert.match(kc.lines(k).join('\n'), /질문 K·L에 모두 답함/);
  // An answer with no memory on its turn: closing forgets the to-do with the answer row named.
  assert.equal(answerCell.done, null);
  assert.deepEqual(kc.fill(k, [{ cell: answerCell.key, close: 'done' }]), { closed: [], forgotten: [answerTodo] });
  assert.match(k.getMemory(answerTodo)!.invalid_reason ?? '', /질문 K·L에 답함\(대화 #3/);
  // 없으면 놓치는 실수: 비서 답에 "업무(#7)"처럼 괄호로 쓴 업무 번호를 못 읽어 그 업무가 끝나도 할 일 칸이 안 생긴다.
  assert.deepEqual(taskNumbers('작업을 업무(#7)로 띄웠어요, 업무 #8, 업무9'), [7, 8, 9]);
});

// 없으면 놓치는 실수: 새 기억 하나만 생겨도 주제 요약 전체를 다시 써 정리 비용의 절반이 요약에 들거나, 거꾸로 무효가 된 기억이 요약에 남은 채
// 다시 쓰지 않는다. 요약할 주제가 없는데도 요약 단계를 띄워 돈이 든다.
test('topic summaries: rewritten after enough new memories or one ended, kept as it was otherwise, in a step of their own only when due', async () => {
  const s = tempStore();
  const at = (min: number) => new Date(Date.UTC(2026, 10, 20, 0, min)).toISOString();
  const add = (n: number, min: number) => {
    const id = s.remember({ kind: 'fact', content: `텃밭 사실 ${n}`, tags: ['텃밭'] }).id;
    s.db.prepare('UPDATE memories SET created_at = ? WHERE id = ?').run(at(min), id);
    return id;
  };
  const ids = Array.from({ length: 10 }, (_, i) => add(i, i));
  const line = () => topicLines(s).find((l) => l.startsWith('텃밭'))!;
  assert.match(line(), /요약 없음 → 새로 만듦$/);
  const sum = s.remember({ kind: 'summary', content: '텃밭 요약', tags: ['텃밭', '요약'] }).id;
  s.db.prepare('UPDATE memories SET created_at = ? WHERE id = ?').run(at(20), sum);
  assert.match(line(), /최신$/);
  add(10, 21);
  assert.match(line(), new RegExp(`새 기억 1개\\(${SUMMARY_REWRITE_MIN}개 아래\\) → 이번엔 둠$`));
  for (let i = 1; i < SUMMARY_REWRITE_MIN; i++) add(10 + i, 21 + i);
  assert.match(line(), /→ 다시 씀$/);
  // Kept as it was: nothing due until new memories pile up again; one that stops holding is due at once.
  s.setJson(TOPIC_MARKS_KEY, { 텃밭: at(40) });
  assert.match(line(), /최신$/);
  s.forget(ids[0], '틀림');
  assert.match(line(), /무효가 된 기억 있음 → 다시 씀$/);

  // The step runs after the main run only while a topic is due.
  const prompts: string[] = [];
  const run = async (file: string) => {
    prompts.push(fs.readFileSync(file, 'utf8'));
    if (prompts.length === 1) s.markConsolidated(s.logAfter(0).at(-1)?.id ?? 0);
    return prompts.length === 1 ? '정리 보고' : '텃밭: 다시 씀';
  };
  s.appendLog([{ session_id: 's', message_uuid: 'u1', role: 'user', content: '말', created_at: new Date().toISOString() }]);
  const r = (await runConsolidate(s, 'manual', run)).report!;
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /^# 주제 요약 고쳐 쓰기/);
  assert.match(r.text, /주제 요약\(따로 돈 단계\):\n텃밭: 다시 씀/);
  s.setJson(TOPIC_MARKS_KEY, { 텃밭: new Date(Date.now() + 60_000).toISOString() });
  prompts.length = 0;
  s.appendLog([{ session_id: 's', message_uuid: 'u2', role: 'user', content: '말 둘', created_at: new Date().toISOString() }]);
  await runConsolidate(s, 'manual', run);
  assert.equal(prompts.length, 1, 'no topic due, no summary step');
});

// 없으면 놓치는 실수(2026-11-24 사용자 결정): 늦게 돈 정리가 대체된 할 일의 나머지로 이미 끝난 일을 할 일로 되살렸는데 보고에 따로 안 보여 비서가
// 그대로 둔다. 할 일이 아닌 나머지까지 그 줄에 섞인다.
test('the report lists to-dos made of a replaced to-do\'s remainder, and nothing else from the remainders', () => {
  const s = tempStore();
  const todo = s.remember({ kind: 'action', content: '계정 b를 치우고 계정 c를 만든다' }).id;
  s.setAction(todo, { owner: 'secretary', by: 't' });
  const fact = s.remember({ kind: 'fact', content: '집은 서울이고 회사는 판교다' }).id;
  const r = s.rememberJudged({ save: { kind: 'event', content: '계정 b를 치웠다 · 집을 옮겼다', supersedes: [todo, fact] }, rests: [{ id: todo, content: '계정 c를 만든다' }, { id: fact, content: '회사는 판교다' }] });
  const restTodo = r.rests.find((x) => x.old === todo)!.id;
  assert.equal(s.getAction(restTodo)?.owner, 'secretary', 'the remainder keeps the to-do values');
  const section = todoSection(s, { ...readTally(s), rests: r.rests.map((x) => x.id) });
  assert.match(section, new RegExp(`^나머지로 새로 생긴 할 일 1개[^\\n]*\\n- #${restTodo} 계정 c를 만든다$`));
  assert.equal(todoSection(s, readTally(s)), '', 'nothing to say without rests or open to-dos in words');
});

// 없으면 놓치는 실수: 정리 담당이 원문과 어긋난 기억(추천을 결정으로, 끝난 일을 할 일로)을 저장한 채 배치를 넘기고, 검수가 찾은 문제를
// 정리 담당이 답 없이 넘기거나, 검수가 한 배치를 거듭 돌려보내 정리가 끝나지 않는다. 검수가 실패하면 정리가 멈춘다.
test('consolidation review: another reader sees the batch, its problems come back once, every one is answered, the report keeps what was not taken', async () => {
  const s = tempStore();
  startTally(s);
  say(s, 't', 'user', '그럼 A안으로 가자');
  say(s, 't', 'assistant', '비서 추천은 B안이에요');
  const decided = s.remember({ kind: 'decision', content: '사용자가 B안으로 하기로 함', sourceLogId: 1 }).id;
  const old = s.remember({ kind: 'fact', content: '옛 사실: 회의는 월요일이다' }).id;
  s.forget(old, 'test');
  addToTally(s, { memories: [decided], forgotten: [old] });
  const asked: string[] = [];
  let answer = `D1: 맞음\nM${decided}: 문제: 사용자는 A안을 골랐다, B안은 비서 추천 (근거 [log #1])\n빠진 결정: 없음이 아니라 A안 (근거 [log #1])\nX${old}: 맞음`;
  const logDir = path.join(tempDir(), 'reviews');
  const book = new ReviewBook(s, async (p) => (asked.push(p), { text: answer, costUsd: 0.01, ms: 5 }), (part) => addToTally(s, part), { log: reviewLog(logDir) });
  const scope = { label: '배치 #1~#2', rows: [0, 2] as [number, number], cellLines: ['- D1: A안·B안 결정 → C1(기억 #1 저장)'] };
  const refusal = await book.gate(scope, '지시');
  assert.match(asked[0], /^지시\n\n# 검수 자료 \(배치 #1~#2\)[\s\S]*D1: A안[\s\S]*M\d+ \(decision[^)]*근거 \[log #1\]\): 사용자가 B안[\s\S]*X\d+ \(fact\) → 무효\(test\)[\s\S]*\[log #1 [^\]]*user\]\n그럼 A안으로 가자/);
  assert.match(refusal, /문제 2개[\s\S]*R1 \[M\d+\] 사용자는 A안[\s\S]*R2 \[빠진 결정\][\s\S]*answer_review/);
  assert.match(await book.gate(scope, '지시'), /아직 답하지 않아[\s\S]*R1, R2/, 'held until every problem is answered');
  assert.match((book.answer([{ problem: 'R1' }]) as { error: string }).error, /하나만/);
  assert.equal(book.ownMemory(decided, 'retract'), '', 'this run saved it');
  assert.match(book.ownMemory(old, 'retract'), /저장한 기억이 아니다/);
  assert.equal(book.ownMemory(old, 'restore'), '', 'this run marked it untrue');
  assert.deepEqual(book.answer([{ problem: 'r1', fixed: true }, { problem: 'R2', reason: '원문에 그런 결정 없음 [log #2]' }]), { left: [] });
  answer = 'M1: 문제: 다시 걸면 안 됨';
  assert.equal(await book.gate(scope, '지시'), '', 'answered: on, without a second review');
  assert.equal(asked.length, 1);
  assert.equal(await book.gate({ label: '배치 뒤 단계', rows: null, cellLines: [] }, '지시'), '', 'nothing new: no review run');
  assert.equal(asked.length, 1);
  // A reviewer that fails holds nothing back; it is said in the report.
  const s2 = s.remember({ kind: 'fact', content: '새 사실' }).id;
  addToTally(s, { memories: [s2] });
  const failing = new ReviewBook(s, async () => { throw new Error('시간 초과'); }, (part) => addToTally(s, part), { log: reviewLog(logDir, new Date(Date.now() + 1000)) });
  assert.equal(await failing.gate({ label: '배치 #3~#4', rows: null, cellLines: [] }, '지시'), '');
  // 없으면 놓치는 실수(2026-11-27 사용자 결정): 검수가 무엇을 보고 왜 돌려보냈는지(또는 넘겼는지) 정리가 끝나면 남지 않아 사후에 확인할 수 없다.
  const logged = fs.readdirSync(logDir).sort().flatMap((f) => fs.readFileSync(path.join(logDir, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as ReviewLogEntry));
  const [first, ...rest] = logged;
  assert.ok(first.type === 'round' && /^# 검수 자료 \(배치 #1~#2\)[\s\S]*그럼 A안으로 가자/.test(first.material) && /사용자는 A안을 골랐다/.test(first.answer ?? '') && first.problems.length === 2, 'what the reviewer saw and said');
  assert.deepEqual(rest.filter((e) => e.type === 'answer').map((e) => [e.type === 'answer' && e.key, e.type === 'answer' && (e.fixed ?? e.reason)]), [['R1', true], ['R2', '원문에 그런 결정 없음 [log #2]']]);
  assert.ok(rest.some((e) => e.type === 'round' && e.error === '시간 초과'), 'a failed round is kept too');
  const section = reviewSection(readTally(s));
  assert.match(section, /^검수\(다른 Haiku, 읽기만\): 2번 · 본 것 \d+개 · 문제 2개\(고침 1 · 받아들이지 않음 1 · 답 없음 0\) · 비용 0\.010달러 · 실패 1번/);
  assert.match(section, /받아들이지 않음: R2 \[빠진 결정\][^\n]* — 원문에 그런 결정 없음 \[log #2\]/);
  assert.match(section, /검수 실패\(배치 #3~#4\): 시간 초과/);
  assert.deepEqual(parseReview('- **M12**: 맞음\n`T1`: 문제: 아직 남은 일이 있다\n아무 말').problems, [{ item: 'T1', text: '아직 남은 일이 있다' }]);
});

// 없으면 놓치는 실수: 새 기억이 이미 살아 있던 옛 기억과 같은 사실인데 검수는 새 기억만 보고 "맞음"이라 답해 중복이 남는다. 비슷한 기억은 참고로만
// 붙어야 하고(판정 줄로 읽혀 문제 번호가 생기면 안 된다), 이번 실행이 만든 기억·주제 요약·무효 기억·기준값 아래 기억은 붙지 않는다.
test('review material: under each new memory, up to three close live memories from before the run, as a reference', async () => {
  const s = tempStore();
  startTally(s);
  const old = s.remember({ kind: 'event', content: '정전 뒤 자동 켜짐을 켰다', tags: ['서버'] }).id;
  const old2 = s.remember({ kind: 'fact', content: '정전 뒤 자동 켜짐 설정은 바이오스에 있다' }).id;
  const old3 = s.remember({ kind: 'fact', content: '자동 켜짐은 전원 메뉴에 있다' }).id;
  const old4 = s.remember({ kind: 'fact', content: '전원 메뉴는 고급 탭에 있다' }).id;
  const gone = s.remember({ kind: 'fact', content: '정전 뒤 자동 켜짐을 꺼 두었다' }).id;
  s.forget(gone, 'test');
  const summary = s.remember({ kind: 'summary', content: '서버 요약', tags: ['서버', '요약'] }).id;
  const far = s.remember({ kind: 'fact', content: '점심은 국수였다' }).id;
  const other = s.remember({ kind: 'event', content: '같은 실행이 저장한 다른 기억' }).id;
  const fresh = s.remember({ kind: 'event', content: '서버 바이오스에서 정전 뒤 자동 켜짐을 켰다', tags: ['서버'] }).id;
  addToTally(s, { memories: [other, fresh] });
  const sims: Record<number, number> = { [fresh]: 1, [old]: 0.9, [other]: 0.88, [gone]: 0.87, [summary]: 0.86, [old2]: REVIEW_SIMILAR_SIM + 0.04, [old3]: REVIEW_SIMILAR_SIM + 0.02, [old4]: REVIEW_SIMILAR_SIM + 0.01, [far]: REVIEW_SIMILAR_SIM - 0.05 };
  const queries: string[] = [];
  const search = async (q: string) => (queries.push(q), { median: 0.3, hits: Object.entries(sims).map(([id, sim]) => ({ id: Number(id), sim })).sort((a, b) => b.sim - a.sim) });
  const asked: string[] = [];
  const book = new ReviewBook(s, async (p) => (asked.push(p), { text: `M${fresh}: 맞음`, costUsd: 0, ms: 1 }), (part) => addToTally(s, part), { search });
  assert.equal(await book.gate({ label: '배치 #1~#1', rows: null, cellLines: [] }, '지시'), '');
  assert.ok(queries.includes('서버 바이오스에서 정전 뒤 자동 켜짐을 켰다\n서버'), 'searched with the text the server embeds');
  const under = asked[0].split(`- M${fresh} `)[1].split('\n- M')[0];
  assert.deepEqual([...under.matchAll(/^ {2}- 참고 #(\d+) /gm)].map((m) => Number(m[1])), [old, old2, old3], 'the closest three, not the run\'s, a summary or a gone one');
  assert.match(under, /참고 #\d+ \(event, 유사도 0\.90\): 정전 뒤 자동 켜짐을 켰다/);
  assert.equal(parseReview(asked[0]).seen.size, 0, 'a reference line is not an item');
  // Below the bar nothing is shown; no search (the semantic search down) shows nothing and the review goes on.
  for (const id of [old, old2, old3, old4]) sims[id] = REVIEW_SIMILAR_SIM - 0.01;
  assert.doesNotMatch((await new ReviewBook(s, async () => ({ text: '', costUsd: 0, ms: 1 }), () => {}, { search }).material({ label: 'x', rows: null, cellLines: [] })).text, /참고 #/);
  assert.doesNotMatch((await new ReviewBook(s, async () => ({ text: '', costUsd: 0, ms: 1 }), () => {}, { search: async () => null }).material({ label: 'x', rows: null, cellLines: [] })).text, /참고 #/);
});
// 없으면 놓치는 실수: 정리 담당과 검수가 매 답의 틀 글(경로 코드 블록 짝·폰 링크·대화 크기 안내·할 일 요약·안내 줄)까지 읽어 정리 비용이 늘거나,
// 틀 글을 빼다 결정·질문·선택지·근거 줄이나 "다음 행동 및 순서"의 남은 질문 단계까지 빠진다.
test('frame text: path block pairs become one line, notice lines and the to-do summary go, the questions and steps stay', () => {
  const answer = [
    '결론 한 줄',
    '',
    'A. 색을 바꿀까요?',
    '1. 바꾼다 (추천)',
    '   > 근거: 시안 두 장을 견줌',
    '2. 기타 (직접 입력)',
    '',
    '보고서:',
    '```',
    'C:\\work\\out\\report.md',
    '```',
    '```',
    'D:\\share\\out\\report.md',
    '```',
    '[https://example.ts.net/share/work/out/report.md](https://example.ts.net/share/work/out/report.md)',
    '',
    '할 일 요약',
    '- 사용자 할 일',
    '  - 화분 사기',
    '',
    "기억 정리가 끝났어요. 필요하신 경우 '기억 정리 확인'을 보내 주세요.",
    '',
    '대화가 27만 토큰 이상 쌓였어요. 필요한 경우 아래 명령어를 사용하세요.',
    '/compact(같은 이야기를 이어 갈 때: 앞 대화를 요약해 남겨요)',
    '/clear(다른 이야기로 넘어갈 때: 앞 대화를 비워요)',
    '',
    '다음 행동 및 순서:',
    '1. 남은 질문에 답해 주세요: A(색)',
    '2. 업무7(소개 페이지) 결과 기다리기 (끝나면 비서가 알려 드려요. 그동안 다른 일이 있으면 말씀해 주세요)',
  ].join('\n');
  const out = withoutBoilerplate(answer);
  for (const kept of ['A. 색을 바꿀까요?', '   > 근거: 시안 두 장을 견줌', '보고서:\n(경로: C:\\work\\out\\report.md)', '1. 남은 질문에 답해 주세요: A(색)', '2. 업무7(소개 페이지) 결과 기다리기']) assert.ok(out.includes(kept), kept);
  for (const gone of ['D:\\share', 'https://', '할 일 요약', '화분 사기', '기억 정리가 끝났어요', '토큰 이상 쌓였어요', '/compact(', '/clear(', '끝나면 비서가 알려']) assert.ok(!out.includes(gone), gone);
  assert.ok(!/\n{3,}/.test(out));
  // A code block that is not a lone path (a command) stays.
  assert.equal(withoutBoilerplate('명령:\n```\nnpm test\n```'), '명령:\n```\nnpm test\n```');
});

// 없으면 놓치는 실수(2026-11-26 사용자 결정): 배치 대화로 끝난 열린 할 일이 검수 자료에 없어 검수가 그 할 일이 열린 채 남는 것을 못 잡거나,
// 검수가 짚은 할 일을 정리 담당이 닫을 길이 없다. 검수가 보이지 않은 할 일까지 닫게 되면 상관없는 할 일이 닫힌다.
test('consolidation review: the open to-dos the batch may have finished are shown (O…), and only those may be closed on a problem', async () => {
  const s = tempStore();
  startTally(s);
  const named = s.remember({ kind: 'action', content: '백업 스크립트를 고친다', tags: ['백업', '할 일'] }).id;
  const task = s.remember({ kind: 'action', content: '업무 #9가 끝나면 결과를 사용자에게 알린다', tags: ['비서', '할 일'] }).id;
  const other = s.remember({ kind: 'action', content: '화분을 산다', tags: ['화분', '할 일'] }).id;
  say(s, 't', 'assistant', `할 일 #${named}(백업 스크립트)은 고쳐서 끝났어요. 업무 9도 끝났어요.`);
  say(s, 't', 'user', '좋아');
  const todos = batchTodos(s, [0, 2], [], new Set());
  assert.deepEqual(todos.map((t) => t.id).sort(), [named, task].sort());
  assert.deepEqual(batchTodos(s, [0, 2], [], new Set([named])).map((t) => t.id), [task], 'a to-do with a cell is left to the cell lines');
  const asked: string[] = [];
  const book = new ReviewBook(s, async (p) => (asked.push(p), { text: `O${named}: 문제: 배치에서 끝났다 (근거 [log #1])`, costUsd: 0, ms: 1 }), (part) => addToTally(s, part));
  const refusal = await book.gate({ label: '배치 #1~#2', rows: [0, 2], cellLines: [] }, '지시');
  assert.match(asked[0], new RegExp(`## 이 배치와 가까운 열린 할 일[^\\n]*\\n[\\s\\S]*- O${named} \\(action\\): 백업 스크립트를 고친다`));
  assert.match(refusal, new RegExp(`R1 \\[O${named}\\] 배치에서 끝났다`));
  assert.equal(book.ownMemory(named, 'close'), '');
  assert.match(book.ownMemory(other, 'close'), /열린 할 일\(O…\)이 아니다/);
});

// 없으면 놓치는 실수: 다른 주제(태그 [비서, 할 일, 요약, 상황판])에 저장된 나중 결정을 주제 요약 단계가 못 보고, 그 결정이 바꾼 옛 상태를 요약에 지금 상태처럼 쓴다.
test('topic summary material: later memories of other topics tagged with the topic name come along, capped, newest first', async () => {
  const { laterInOtherTopics, otherTopicSection, topicWords, OTHER_TOPIC_MAX } = await import('../src/memory/topic-summary.ts');
  assert.deepEqual(topicWords('비서/상황판'), ['상황판']);
  assert.deepEqual(topicWords('텃밭'), ['텃밭']);
  const s = tempStore();
  const own = s.remember({ kind: 'decision', content: '상황판 칸은 여덟 개다', tags: ['비서', '상황판'] });
  const later = s.remember({ kind: 'decision', content: '상황판에서 할 일 칸 셋을 빼 다섯 개로 한다', tags: ['비서', '할 일', '요약', '상황판'] });
  // Saved in the same millisecond, "later" would not be later: its time is set apart.
  s.db.prepare("UPDATE memories SET created_at = '2998-01-01T00:00:00.000Z' WHERE id = ?").run(later.id);
  s.remember({ kind: 'decision', content: '할 일 요약은 매일 아침에 낸다', tags: ['비서', '할 일'] });
  s.remember({ kind: 'summary', content: '할 일 요약', tags: ['비서/할 일', '요약'] });
  const found = laterInOtherTopics(s, '비서/상황판', '2000-01-01T00:00:00Z');
  assert.deepEqual(found.map((m) => m.id), [later.id], '이 주제의 기억·요약·태그 없는 다른 주제는 빠진다');
  const section = otherTopicSection(found, '비서/상황판', s.getMemory(own.id)!.created_at, (m) => `#${m.id} ${m.content}`);
  assert.match(section, /다른 주제의 나중 기억 1개/);
  assert.match(section, new RegExp(`#${later.id} [^\\n]*\\(이 주제의 마지막 기억보다 나중\\)`));
  assert.deepEqual(laterInOtherTopics(s, '비서/상황판', '2999-01-01T00:00:00Z'), [], '그때 뒤 것만');
  for (let i = 0; i < OTHER_TOPIC_MAX + 3; i++) s.remember({ kind: 'fact', content: `상황판 사실 ${i}`, tags: ['쇼핑몰', '상황판'] });
  assert.equal(laterInOtherTopics(s, '비서/상황판', '2000-01-01T00:00:00Z').length, OTHER_TOPIC_MAX);
});

// 없으면 놓치는 실수: 요약 단계가 다른 주제의 나중 결정을 보고도 옛 상태를 지금 상태로 쓴 요약이 검수 없이 저장되고, 검수가 켜져도
// 검수가 그 나중 결정을 못 보거나, 돌려보낸 요약이 답 없이 저장되거나, 같은 주제를 거듭 돌려보내 요약 단계가 끝나지 않는다.
test('summary review: the reviewer sees the draft beside other topics\' later memories, a problem comes back once, answered it saves', async () => {
  const { summaryMaterial, summaryReviewOn } = await import('../src/memory/consolidate-review.ts');
  const s = tempStore();
  startTally(s);
  s.remember({ kind: 'decision', content: '상황판 칸은 여덟 개다', tags: ['비서', '상황판'] });
  const later = s.remember({ kind: 'decision', content: '상황판에서 할 일 칸 셋을 빼 다섯 개로 한다', tags: ['비서', '할 일', '요약', '상황판'] });
  s.db.prepare("UPDATE memories SET created_at = '2999-01-01T00:00:00.000Z' WHERE id = ?").run(later.id);
  const material = summaryMaterial(s, '비서/상황판', '현재 상태: 칸 여덟 개', null);
  assert.match(material, /## S1: 검수할 요약 \(새로 만듦\)\n현재 상태: 칸 여덟 개[\s\S]*다른 주제의 나중 기억[\s\S]*#\d+ decision[^\n]*다섯 개로[^\n]*\(이 주제의 마지막 기억보다 나중\)[\s\S]*이 주제의 살아 있는 기억 \(새것부터 1개\)\n#\d+ decision[^\n]*여덟 개다/);
  const asked: string[] = [];
  let answer = `S1: 문제: 칸 여덟 개는 옛 값, 다섯 개로 바뀜 (근거 #${later.id})\nM5: 문제: 요약과 상관없는 줄`;
  const book = new ReviewBook(s, async (p) => (asked.push(p), { text: answer, costUsd: 0.002, ms: 3 }), (part) => addToTally(s, part), { batches: false, summaries: true });
  assert.equal(book.batches, false);
  const refusal = await book.gateSummary('비서/상황판', '현재 상태: 칸 여덟 개', null, '지시');
  assert.match(asked[0], /^지시\n\n# 요약 검수 자료 \(주제 "비서\/상황판"\)/);
  assert.match(refusal, /문제 1개[\s\S]*R1 \[S1\] 칸 여덟 개는 옛 값[\s\S]*answer_review[\s\S]*remember/, 'only the summary\'s own line comes back');
  assert.match(await book.gateSummary('비서/상황판', '현재 상태: 칸 다섯 개', null, '지시'), /아직 답하지 않아[\s\S]*R1/, 'held until answered');
  assert.deepEqual(book.answer([{ problem: 'R1', fixed: true }]), { left: [] });
  answer = 'S1: 문제: 다시 걸면 안 됨';
  assert.equal(await book.gateSummary('비서/상황판', '현재 상태: 칸 다섯 개', null, '지시'), '', 'answered: saved without a second review');
  assert.equal(asked.length, 1);
  answer = 'S1: 맞음';
  assert.equal(await book.gateSummary('텃밭', '현재 상태: 토마토', null, '지시'), '', 'another topic: its own round, nothing wrong');
  assert.equal(asked.length, 2);
  assert.match(reviewSection(readTally(s)), /^검수\(다른 Haiku, 읽기만\): 2번 · 본 것 2개 · 문제 1개\(고침 1 · 받아들이지 않음 0 · 답 없음 0\) · 비용 0\.004달러/);
  // The staff file's key decides (absent: off; the original turns it on, the release off), the environment first.
  const staffFile = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'staff', 'memory-consolidation.json'), 'utf8'));
  assert.equal(summaryReviewOn(undefined, {}), staffFile.summaryReview === true);
  assert.equal(summaryReviewOn(undefined, { SECRETARY_CONSOLIDATE_SUMMARY_REVIEW: 'off' }), false);
  assert.equal(summaryReviewOn(undefined, { SECRETARY_CONSOLIDATE_SUMMARY_REVIEW: 'on' }), true);
});

// 없으면 놓치는 실수: 검수 기록(대화 원문이 든 파일)이 끝없이 쌓이거나, 지우는 기준이 새 기록까지 지운다.
test('review records: older than the keeping days go, then the oldest while the folder is over the size', () => {
  const dir = tempDir();
  const day = 86_400_000;
  const now = Date.now();
  const put = (name: string, ageDays: number, bytes: number) => {
    fs.writeFileSync(path.join(dir, name), 'x'.repeat(bytes));
    const t = new Date(now - ageDays * day);
    fs.utimesSync(path.join(dir, name), t, t);
  };
  put('old.jsonl', 100, 10);
  put('mid.jsonl', 10, 60);
  put('new.jsonl', 1, 60);
  put('note.txt', 200, 10);
  assert.deepEqual(pruneReviewLogs(dir, now, 90, 100), ['old.jsonl', 'mid.jsonl']);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['new.jsonl', 'note.txt']);
});

// 없으면 놓치는 실수(2026-11-27 사용자 결정): 글에 번호·알파벳이 없는 할 일이 조건 칸(질문 답함)이 채워져도 닫기 칸에 오르지 않거나, 알파벳 글자로만
// 맞춰 다른 세션의 같은 알파벳 질문에 대한 답으로 칸이 생긴다. 세션이 바뀌어 알파벳이 바뀌어도 처음 물은 대화 번호로 같은 질문을 찾아야 한다.
test('to-do cells by condition: a question kept by its asking row is matched by that row, not by the letter', async () => {
  const s = tempStore();
  say(s, 's1', 'assistant', 'G. 색을 바꿀까요?\n1. 바꾼다\n2. 기타 (직접 입력)');
  updateOpenQuestions(s, 's1');
  const todo = s.remember({ kind: 'action', content: '색이 정해지면 배너를 고친다', tags: ['배너', '할 일'], sourceLogId: 1 }).id;
  s.setAction(todo, { owner: 'secretary', condition: resolveQuestionCondition(s, { kind: 'question_answered' as const, value: 'G' }), by: 'secretary' });
  assert.equal(s.getAction(todo)!.cond_value, '1:G');
  carryOverQuestions(s, 's2');
  say(s, 's2', 'user', '이어서');
  say(s, 's2', 'assistant', 'A(옛 G, #1). 색을 바꿀까요?\n1. 바꾼다\n2. 기타 (직접 입력)\n\nB. 글꼴은요?\n1. 굵게\n2. 기타 (직접 입력)');
  updateOpenQuestions(s, 's2');
  const fontTodo = s.remember({ kind: 'action', content: '글꼴이 정해지면 배너를 고친다', tags: ['배너', '할 일'], sourceLogId: 3 }).id;
  s.setAction(fontTodo, { owner: 'secretary', condition: resolveQuestionCondition(s, { kind: 'question_answered' as const, value: 'B' }), by: 'secretary' });
  assert.equal(s.getAction(fontTodo)!.cond_value, '3:B');
  // Saved in the new session by its new letter: the open list keeps the first row under it.
  const againTodo = s.remember({ kind: 'action', content: '색이 정해지면 안내문도 고친다', tags: ['배너', '할 일'], sourceLogId: 3 }).id;
  s.setAction(againTodo, { owner: 'secretary', condition: resolveQuestionCondition(s, { kind: 'question_answered' as const, value: 'A' }), by: 'secretary' });
  assert.equal(s.getAction(againTodo)!.cond_value, '1:A');
  // Another session asks another question as G and gets "g1": not the to-do's question.
  say(s, 's3', 'user', '시작');
  say(s, 's3', 'assistant', 'G. 다른 질문인가요?\n1. 네\n2. 기타 (직접 입력)');
  say(s, 's3', 'user', 'g1');
  assert.deepEqual(await new TodoCells(3, 6).find(s), [], 'the same letter in another session');
  say(s, 's2', 'user', 'a1');
  say(s, 's2', 'assistant', '반영했어요.');
  const cells = new TodoCells(6, 8);
  const found = await cells.find(s);
  assert.deepEqual(found.map((c) => [c.action, c.byCondition?.value ?? null]), [[todo, '1:G'], [againTodo, '1:A']], 'answered A, shown again from row 1 as G; B is not answered');
  assert.match(cells.lines(s).join('\n'), /할 일의 조건: 질문\(물은 대화 #1\) 답을 받음/);
  assert.deepEqual(cells.fill(s, [{ cell: found[0].key, close: 'done' }]), { closed: [], forgotten: [todo] });
  assert.match(s.getMemory(todo)!.invalid_reason ?? '', /조건 질문\(1:G\)에 답함\(대화 #7/);
});

// 없으면 놓치는 실수: 새 세션 첫 답이 넘어온 질문을 다시 보여 주지 않았는데 사용자가 "a1"로 답하면, 답 찾기가 세션을 빈 질문 목록에서 시작해
// 그 답을 처음 물은 대화와 잇지 못하고, 그 질문을 조건으로 기다리던 할 일이 채워지지 않는다. 대화를 지우면 그 질문의 넘어온 기록도 함께 지워져야 한다.
test('a carried question not shown again: "a1" in the new session answers the question first asked before, and fills the to-do waiting on it', async () => {
  const s = tempStore();
  say(s, 's1', 'assistant', 'G. 색을 바꿀까요?\n1. 바꾼다\n2. 기타 (직접 입력)\n\nH. 글꼴은요?\n1. 굵게\n2. 기타 (직접 입력)');
  updateOpenQuestions(s, 's1');
  const todo = s.remember({ kind: 'action', content: '색이 정해지면 배너를 고친다', tags: ['배너', '할 일'], sourceLogId: 1 }).id;
  s.setAction(todo, { owner: 'secretary', condition: resolveQuestionCondition(s, { kind: 'question_answered' as const, value: 'G' }), by: 'secretary' });
  assert.equal(s.getAction(todo)!.cond_value, '1:G');
  assert.deepEqual(carriedQuestions(s, 's2'), []);
  carryOverQuestions(s, 's2');
  assert.deepEqual(carriedQuestions(s, 's2').map((q) => [q.label, q.logId, q.formerly]), [['A', 1, ['G']], ['B', 1, ['H']]]);
  say(s, 's2', 'user', '이어서');
  say(s, 's2', 'assistant', '네, 배너 이야기를 이어 갈게요.');
  say(s, 's2', 'user', 'a1');
  say(s, 's2', 'assistant', '반영했어요.');
  const answers = labelAnswers(s, 3, 5);
  assert.deepEqual(answers.map((a) => [a.logId, a.labels]), [[4, ['A']]]);
  assert.deepEqual(answers[0].asked.A, [{ row: 1, label: 'A' }, { row: 1, label: 'G' }]);
  assert.match(answers[0].questions.A, /색을 바꿀까요/);
  const found = await new TodoCells(3, 5).find(s);
  assert.deepEqual(found.map((c) => [c.action, c.byCondition?.value ?? null]), [[todo, '1:G']]);
  // A session with no record reads as before: "a1" names nothing open.
  say(s, 's3', 'user', 'a1');
  assert.deepEqual(labelAnswers(s, 5, 6), []);
  // Deleting the row that asked takes its carried record too.
  dropQuestionsFrom(s, [1]);
  assert.deepEqual(carriedQuestions(s, 's2'), []);
});

// 없으면 놓치는 실수(2026-11-27 사용자 결정): 할 일 글에 남은 질문 알파벳을 두고 조건 칸을 비운 채 저장해 그 할 일이 닫기 칸에 오르지 못하거나,
// 남은 질문 목록에 없는 알파벳이 글자로만 저장돼 다음 세션의 다른 질문을 가리킨다. 물은 대화 번호를 직접 주는 길은 열려 있다.
test('a to-do naming an open question asks for its condition; a label the list does not know is asked back', () => {
  const s = tempStore();
  say(s, 'q', 'assistant', 'G. 색을 바꿀까요?\n1. 바꾼다\n2. 기타 (직접 입력)');
  updateOpenQuestions(s, 'q');
  assert.match(actionConditionProblem(s, '사용자가 G에 답하면 배너 색을 고친다', null), /남은 질문 G[^\n]*condition이 비어/);
  assert.equal(actionConditionProblem(s, 'PC에서 배너 색을 고친다', null), '', 'not a question label');
  assert.equal(actionConditionProblem(s, '사용자가 G에 답하면 배너 색을 고친다', { kind: 'question_answered', value: 'G' }), '');
  assert.match(actionConditionProblem(s, '배너 색을 고친다', { kind: 'question_answered', value: 'Q' }), /Q을\(를\) 남은 질문 목록[^\n]*"<대화 번호>:<알파벳>"/);
  assert.equal(actionConditionProblem(s, '배너 색을 고친다', { kind: 'question_answered', value: '1:G' }), '');
  assert.match(actionConditionProblem(s, '배너 색을 고친다', { kind: 'question_answered', value: '900999' }), /대화 #900999이 없어/);
});
