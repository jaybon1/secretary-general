// The answer tool (feature answer-compose, src/answer-compose/): the fields checked (refused with where to go back to, or
// passed with warnings, review items and the program's values), the Markdown kept with them, the turn the prompt hook
// gives, the Stop hook holding the answer against the passed fields, and the display hook.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { say, tempDir, testStore } from './helpers.ts';
import { PROJECT_ROOT } from '../src/core/config.ts';
import { composeAnswer, composeWithMemory, type ComposeDeps } from '../src/answer-compose/compose.ts';
import type { ComposeInput } from '../src/answer-compose/schema.ts';
import { parseComposeInput } from '../src/answer-compose/schema.ts';
import { askedBackOfTurn, closeTurn, composeOn, flushAnswerReasons, flushLeftTurns, handledAnswerRows, openTurn, questionShapes, readTurn, startTurn, turnIdIn, turnNotice } from '../src/answer-compose/turns.ts';
import { sourceShort } from '../src/answer-compose/render.ts';
import { composeView, COMPOSE_TOOL, missingFromAnswer } from '../src/answer-compose/stop-compare.ts';
import { dateWords } from '../src/answer-compose/user-words.ts';
import { displayFor, HIDDEN_LINE } from '../src/answer-compose/display-hook.ts';
import { guardWarnNotice, stopGuard, type ComposeView } from '../src/mistake-guards/stop-guard.ts';
import { DEFAULT_LEVELS, type GuardSettings } from '../src/mistake-guards/mistake-guard-settings.ts';
import type { Turn } from '../src/mistake-guards/last-turn.ts';
import { contextNudgeLines, NUDGE_START } from '../src/hooks/context-size-nudge.ts';
import { consolidateState, saveConsolidateReport } from '../src/memory/consolidate-notice.ts';
import { questionAnswered, readOpenQuestionState, updateOpenQuestions, writeOpenQuestionState } from '../src/store/open-questions.ts';
import { optionsFor } from '../src/answer-compose/turn-items.ts';
import { quoteOf } from '../src/memory/source-quote.ts';
import { checkPaths } from '../src/mistake-guards/answer-checks.ts';
import { addStructuredMessage, getStructuredMessage } from '../src/store/structured-messages.ts';
import type { Store } from '../src/store/store.ts';
import { sessionOfProcess } from '../src/core/claude-sessions.ts';
import type { TurnItemDraft } from '../src/core/turn-items.ts';
import { workEventsNotice } from '../src/workspace/work-events-notice.ts';
import { applyWorkUpdate } from '../src/workspace/work-update.ts';

const AI = path.join(os.tmpdir(), 'compose-results');
const deps: ComposeDeps = { roots: { aiRoot: AI, otherPcRoot: 'Y:\\results', phoneRoot: 'https://pc.example.ts.net/share/results', secretaryDir: null }, todoSummary: false };
const settings: GuardSettings = { on: true, levels: { ...DEFAULT_LEVELS }, aiRoot: AI, otherPcRoot: null, phoneRoot: null };

/** Fields that pass the checks every turn asks for: the review of the conclusion and what became of the user's words. */
const BASE: Partial<ComposeInput> = {
  conclusion: '결론이에요.',
  next: 'none',
  review: { answers_question: { ok: true, why: '물은 것에 바로 답함' }, already_decided: { ok: true, why: '기억에 없음' } },
  user_words: { not_saved: { kind: 'nothing_to_keep', why: '확인 요청' } },
};
const compose = (store: Store, input: Partial<ComposeInput>) => composeAnswer(store, { ...BASE, ...input } as ComposeInput, deps);
const turnOf = (answer: string, extra: Partial<Turn> = {}): Turn => ({ startUuid: 'u1', startText: 'q', tools: [], answer, synthetic: false, lastUuid: 'a1', ...extra });
const line = (o: object) => JSON.stringify({ timestamp: new Date().toISOString(), ...o });

// ---- passing --------------------------------------------------------------------------------------------------------

// 없으면 놓치는 실수: 통과한 결과에 초안이 다시 실리거나, 비서가 직접 쓸 수 없는 값(질문 알파벳·남은 질문 단계·다른 PC 경로·폰 링크)이 빠지거나,
// 저장용 마크다운에서 "> 이어서:"가 두 번 붙고 한 일 목록이 섹션과 질문 사이에 끼고 next의 남은 질문 단계가 1번과 겹친다.
test('compose: a pass hands back the review and the program\'s values, never a draft; the kept Markdown is in order', () => {
  const store = testStore();
  writeOpenQuestionState(store, { lastLogId: 0, open: ['A', 'B'], defs: { A: { text: 'A. 알림 시각을 바꿀까요?', session: 's', at: new Date().toISOString(), name: '알림 시각' }, B: { text: 'B. 색을 바꿀까요?', session: 's', at: new Date().toISOString() } } });
  const turn = startTurn(store, 's', 'a1 그리고 정리해 줘');
  store.setJson('question_labels:s', { next: 2 });
  const job = store.createWork({ title: '정리', executor: 'run-job', status: '진행' }).work.id;
  const result = compose(store, {
    turn: turn.id,
    conclusion: '정리했어요.',
    continuing: '> 이어서: 어제 알림 이야기를 이어요',
    done: [{ kind: 'file', text: '메모를 정리했어요' }],
    support: ['d1'],
    sections: [{ title: '배경', blocks: [{ p: '설명이에요.' }, { list: ['하나', { text: '둘', sure: 'guess', no_source: '써 봐야 앎' }] }] }, { title: '표', blocks: [{ table: { head: ['이름', '값'], rows: [['a', '1']] } }] }],
    questions: [
      {
        short: '저장 위치',
        text: '어디에 둘까요',
        origin: 'secretary',
        after_section: 1,
        options: [{ text: '노트', recommended: true, basis: { kind: 'checked', text: '노트 폴더가 있어요', sources: [{ seen: 't1', lines: '3-5' }, { memory: 900001 }] } }, { text: '기억' }],
      },
    ],
    paths: [{ name: '결과', path: path.join(AI, 'workspaces', 'w', 'output', 'R.md') }],
    open_questions: [{ label: 'B', do: 'keep', why: '색은 아직 답을 기다림' }],
    next: { steps: [{ text: '남은 질문에 답해 주세요: B' }, { text: '기다리기', wait: { work: job }, eta: '10분' }] },
  });
  assert.ok(result.ok, result.text);
  assert.ok(!result.text.includes('**정리했어요.**'), 'no draft in the result');
  assert.match(result.text, /통과 #\d+/);
  assert.match(result.text, /재검토[^]*결론 한 줄이[^]*적은 판단: 참/);
  assert.match(result.text, /질문 알파벳: C\(저장 위치\)/);
  assert.match(result.text, /다음 행동 및 순서 1번: 남은 질문에 답해 주세요: B\(색을 바꿀까요\), C\(저장 위치\)/);
  assert.ok(result.text.includes('다른 PC 경로 Y:\\results\\workspaces\\w\\output\\R.md'));
  assert.ok(result.text.includes('[https://pc.example.ts.net/share/results/workspaces/w/output/R.md](https://pc.example.ts.net/share/results/workspaces/w/output/R.md)'));
  assert.match(result.text, /\[JSON\] next에 넣은 "남은 질문에 답해 주세요" 단계는 뺐다/);
  // The kept Markdown: one "> 이어서:", the done list under its heading right after the conclusion, the remaining step once.
  const md = result.ok ? result.markdown : '';
  const lines = md.split('\n');
  assert.equal(lines[0], '> 이어서: 어제 알림 이야기를 이어요');
  assert.equal(lines[2], '**정리했어요.**');
  assert.equal(lines[4], '**한 일**');
  assert.ok(md.indexOf('C. 어디에 둘까요?') < md.indexOf('### 표'), 'after the section it names');
  assert.ok(md.includes('1. 노트 (추천)\n   > 근거: 노트 폴더가 있어요 (t1 3~5줄 · 기억 #900001)\n2. 기억\n3. 기타 (직접 입력)'));
  assert.ok(md.endsWith(`다음 행동 및 순서:\n1. 남은 질문에 답해 주세요: B(색을 바꿀까요), C(저장 위치)\n2. 업무${job}(정리) 결과 기다리기 (끝나면 비서가 알려 드려요. 그동안 다른 일이 있으면 말씀해 주세요) (약 10분)`), md);
  // The call is kept, and the turn knows it passed (the Stop hook compares with it).
  assert.deepEqual(readTurn(store, turn.id)?.passed?.labels, ['C']);
  // The kept fields carry the steps as the answer shows them (the situation board reads them): the program's ones included.
  const shown = JSON.parse(getStructuredMessage(store.db, result.ok ? result.draftId : 0)!.json).shown;
  assert.deepEqual(shown, { labels: ['C'], steps: md.split('다음 행동 및 순서:\n')[1].split('\n').map((l) => l.replace(/^\d+\. /, '')) });
  writeOpenQuestionState(store, { lastLogId: 0, open: [], defs: {} });
  const short = compose(store, {});
  assert.ok(short.ok && short.markdown === '**결론이에요.**\n\n다음 행동 및 순서: 없음');
  assert.match(short.text, /남은 질문 없음/);
});

// ---- refusing -------------------------------------------------------------------------------------------------------

// 없으면 놓치는 실수: 글 칸으로 형식을 우회하거나, 영어 답, 근거 없는 추천, 이 턴에 없는 커밋, 이 대화에서 안 연 출처, 출처 없는 지금 상태 문단,
// 사용자 말 처리·일정 처리·재검토가 빠진 칸이 통과하고, 문제마다 돌아갈 곳이 빠진다.
test('compose: refuses with where to go back to; evidence is held against the transcript, the user\'s words need their outcome', () => {
  const store = testStore();
  const dir = tempDir('compose-');
  const transcript = path.join(dir, 't.jsonl');
  const kept = store.remember({ kind: 'fact', content: '알림은 아침 9시에 온다.', tags: ['비서', '알림'] }).id;
  const savedNow = store.remember({ kind: 'decision', content: '알림은 저녁 8시로 바꾼다.', tags: ['비서', '알림'] }).id;
  fs.writeFileSync(
    transcript,
    [
      line({ type: 'user', uuid: 'u1', message: { role: 'user', content: '고쳐 줘' } }),
      line({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'PowerShell', input: { command: 'git log --oneline -1' } }] } }),
      line({ type: 'user', uuid: 'r1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'abc1234 고침' }] } }),
      line({ type: 'assistant', uuid: 'a2', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: 'C:\\w\\src\\paths.ts' } }] } }),
      line({ type: 'user', uuid: 'r2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: '1\texport const A = 1;' }] } }),
      line({ type: 'assistant', uuid: 'a3', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't3', name: 'mcp__secretary__remember', input: { content: '알림은 저녁 8시로 바꾼다.' } }] } }),
      line({ type: 'user', uuid: 'r3', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't3', content: [{ type: 'text', text: `기억 #${savedNow} 저장` }] }] } }),
    ].join('\n') + '\n',
  );
  const turn = startTurn(store, 's', '고쳐 줘', transcript);
  let calls = 0;
  const refused = (input: Partial<ComposeInput>, re: RegExp) => {
    const r = compose(store, { turn: turn.id, ...input });
    calls++;
    assert.equal(r.ok, false, JSON.stringify(input));
    assert.match(r.text, re);
  };
  const passes = (input: Partial<ComposeInput>) => {
    const r = compose(store, { turn: turn.id, ...input });
    assert.ok(r.ok, r.text);
    return r;
  };
  refused({ sections: [{ blocks: [{ p: 'B. 이렇게 할까요?' }] }] }, /\[JSON\] [^\n]*질문 줄/);
  refused({ sections: [{ blocks: [{ p: '```\n코드\n```' }] }] }, /\[JSON\] [^\n]*코드 울타리/);
  refused({ sections: [{ blocks: [{ p: '다음 행동 및 순서: 없음' }] }] }, /다음 행동/);
  refused({ conclusion: 'Everything is fine and the tests passed.' }, /영어/);
  const q = (basis: object) => ({ questions: [{ short: '방법', text: '어떻게 할까요', origin: 'secretary' as const, options: [{ text: '이것', recommended: true as const, basis }, { text: '저것' }] }] }) as Partial<ComposeInput>;
  // A guess is no ground for a recommendation.
  refused(q({ kind: 'guess', no_source: '써 봐야 앎' }), /\[확인\] [^\n]*짐작 근거\(guess\)뿐인 선택지에는 추천을 붙이지 않는다/);
  refused({ questions: [{ short: '방법', text: '어떻게 할까요', origin: 'secretary', options: [{ text: '이것', recommended: true }, { text: '저것' }] }] }, /\[확인\] [^\n]*basis/);
  refused({ questions: [{ short: '보고', text: '이대로 갈까요', origin: 'report', options: [{ text: '예' }, { text: '아니오' }] }] }, /judgment/);
  refused({ done: [{ kind: 'commit', text: '커밋했어요', ref: 'fff9999' }] }, /커밋 fff9999이 이 턴 도구 출력에 없다/);
  // Sources: one the conversation never opened is refused back to a look; the file read and the command run pass.
  refused(q({ kind: 'checked', text: '설정에 있어요', sources: [{ seen: 't9' }] }), /\[확인\] [^\n]*t9는 이 대화의 번호 목록에 없다/);
  passes({ ...q({ kind: 'checked', text: '코드에 있어요', sources: [{ seen: 't2', lines: '1' }, { seen: 't1' }] }), done: [{ kind: 'commit', text: '커밋했어요', ref: 'abc1234' }], support: ['d1'] });
  // A paragraph saying how things are now says how it is known; a checked one names sources, and they were opened.
  refused({ sections: [{ blocks: [{ p: '지금 서버가 켜져 있어요.' }] }] }, /\[확인\] [^\n]*지금 상태를 말하는 글/);
  refused({ sections: [{ blocks: [{ p: { text: '서버가 켜져 있어요.', sure: 'checked' } }] }] }, /sources/);
  refused({ sections: [{ blocks: [{ p: { text: '서버가 켜져 있어요.', sure: 'checked', sources: [{ seen: 't9' }] } }] }] }, /출처가 맞지 않는다/);
  passes({ support: ['s1.1'], sections: [{ blocks: [{ p: { text: '서버 창이 떠 있는지는 확인하지 못했어요.', sure: 'unchecked', unable: { what: { screen: '서버 창' }, why: { kind: 'user_must_see', detail: '화면은 비서가 볼 수 없음' } } } }, { p: '이 방식은 나중에 바꿀 수 있어요.' }] }] });
  refused({ relay: [{ from: 'subagent', name: '조사', checked: ['보고가 맞아요'] }], review: { ...BASE.review, report_cross_checked: { ok: true, why: '봤음' } } }, /보고에서 비서가 직접 연 자리/);
  // The user's words: their outcome is needed; a memory said saved is live and saved by this turn.
  refused({ user_words: undefined }, /\[실행\] [^\n]*사용자 말이 있다/);
  refused({ user_words: { saved: [kept] } }, /\[실행\] [^\n]*이 턴에 저장한 기억이 아니다/);
  refused({ user_words: { saved: [900999] } }, /\[확인\] [^\n]*없다/);
  refused({ user_words: { not_saved: { kind: 'already_saved', why: '있음' } } }, /memory_id/);
  passes({ user_words: { saved: [savedNow] } });
  passes({ user_words: { not_saved: { kind: 'already_saved', why: '있음', memory_id: kept } } });
  // The review: each item the turn needs is there; one judged false sends back where it points.
  refused({ review: undefined }, /\[JSON\] review\.answers_question가 없다/);
  refused({ review: { ...BASE.review, answers_question: { ok: false, why: '다른 걸 답함' } } }, /\[턴 처음\]/);
  assert.equal(readTurn(store, turn.id)?.refused, calls, 'each refusal counted on the turn');
  assert.ok(readTurn(store, turn.id)?.backs?.some((b) => b.includes('restart')), 'where each refusal sent back is kept');
  // A missing path only warns.
  const warned = passes({ paths: [{ name: '없는 파일', path: path.join(dir, 'none.md') }] });
  assert.match(warned.text, /알림[^]*\[확인\] [^\n]*경로가 이 PC에 없다/);
  assert.equal(compose(store, { turn: 't-unknown' }).ok, false, 'an unknown turn id is said');
  // A date in the user's words needs the calendar's outcome; an event id is one the turn's tools showed.
  const dated = startTurn(store, 's2', '내일 오후 3시에 치과 예약했어', transcript);
  assert.match(compose(store, { turn: dated.id }).text, /\[실행\] [^\n]*날짜 표현\(내일/);
  assert.match(compose(store, { turn: dated.id, user_words: { ...BASE.user_words, calendar: { event_id: 'evt900001' } } }).text, /일정 id|event_id/);
  assert.ok(compose(store, { turn: dated.id, user_words: { ...BASE.user_words, calendar: { not_event: '지난 일 이야기' } } }).ok);
  assert.deepEqual(dateWords('다음 주 화요일 12/5 3시 반에'), ['다음 주', '화요일', '12/5', '3시 반']);
  assert.deepEqual(dateWords('1시간 걸리는 시험'), []);
  // The schema itself: a conclusion is needed, unknown fields are refused.
  assert.equal(parseComposeInput({ next: 'none' }).success, false);
  assert.equal(parseComposeInput({ conclusion: '결론', next: 'none', memo: [] }).success, false);
});

// 없으면 놓치는 실수: 같은 문제가 계속 거절돼 비서가 턴을 못 끝내거나, 세 번째에 질문으로 넘기라는 안내가 없다.
test('compose: the same problem three calls in a row says to stop and ask; after that it only warns', () => {
  const store = testStore();
  const turn = startTurn(store, 's', '정리해 줘');
  const stuck = { turn: turn.id, sections: [{ blocks: [{ p: '지금 서버가 켜져 있어요.' }] }] } as Partial<ComposeInput>;
  assert.doesNotMatch(compose(store, stuck).text, /연속/);
  assert.doesNotMatch(compose(store, stuck).text, /연속/);
  assert.match(compose(store, stuck).text, /3번 연속 걸렸다[^]*질문 하나로/);
  // After three, the answer asks: without a question it is refused, with one it passes.
  assert.match(compose(store, stuck).text, /\[JSON\] 같은 문제로 3번 막혀[^\n]*질문을 questions에/);
  const fourth = compose(store, { ...stuck, questions: [{ short: '서버 상태', text: '서버 창을 봐 주실 수 있나요', origin: 'secretary', options: [{ text: '봐 줄게' }, { text: '나중에' }] }], review: { ...BASE.review } });
  assert.ok(fourth.ok, fourth.text);
  assert.match(fourth.text, /3번 연속 걸려 막지 않음/);
  assert.deepEqual(readTurn(store, turn.id)?.streak, {}, 'a pass starts the streaks again');
});

// ---- the turn -----------------------------------------------------------------------------------------------------------

// 없으면 놓치는 실수: 턴 중간에 들어온 말이 새 턴을 만들어 앞 칸을 못 찾거나, 끝난 턴의 id가 다음 턴에 남는다. 턴 중간 사용자 말이 처리 대상에서 빠진다.
test('turn: a prompt during the turn keeps its id and adds its words, a Stop closes it; the notices\' lines are read for the tool to add', async () => {
  const store = testStore();
  const block = turnNotice(store, 's', '알림 바꿔 줘');
  const id = turnIdIn(block);
  assert.match(id, /^t-/);
  assert.match(block, /사용자 질문 · 사용자 말 처리\(user_words\) 필수/);
  assert.doesNotMatch(block, /calendar/);
  // Only what this turn alone can say: its answer file, the call, the edit on a refusal, how a source is named (the rest
  // of the flow is the tool's description and AGENTS.md's).
  const { answerFilePath } = await import('../src/answer-compose/answer-file.ts');
  assert.ok(block.includes(answerFilePath(id)), block);
  for (const k of ['Write', 'compose_answer(file=', 'Edit', '[출처 t3]', '{ "seen": "t3" }']) assert.ok(block.includes(k), k);
  assert.doesNotMatch(block, /마크다운 답을 직접|재검토/);
  assert.equal(startTurn(store, 's', 'b2 그리고 하나 더').id, id, 'the same turn');
  assert.ok(readTurn(store, id)?.answered.includes('B'), 'the labels it answered are added');
  assert.deepEqual(readTurn(store, id)?.said, ['알림 바꿔 줘', 'b2 그리고 하나 더']);
  closeTurn(store, 's');
  assert.equal(openTurn(store, 's'), undefined);
  assert.notEqual(startTurn(store, 's', '다음 질문').id, id);
  const notified = startTurn(store, 's2', '<task-notification><summary>Agent "x" completed</summary></task-notification>');
  assert.equal(notified.kind, 'notification');
  assert.equal(notified.said, undefined, 'a notification is not the user\'s words');
  assert.match(turnNotice(store, 's4', '모레 회의 넣어 줘'), /날짜 표현 "모레": user_words\.calendar 필수/);
  // The lines come as values from the functions that make them (no notice text read back), so rewording a notice loses none.
  const nudge = contextNudgeLines(store, 's', NUDGE_START + 10_000)!;
  saveConsolidateReport(store, { at: new Date().toISOString(), ok: true, by: 'idle', text: '끝', fromLogId: 0, throughLogId: 1 });
  const attach = { contextSize: { none: nudge.none, steps: nudge.steps }, consolidate: consolidateState(store, 's', '안녕').line };
  assert.equal(attach.contextSize?.none.length, 3);
  assert.equal(attach.contextSize?.steps.length, 2);
  assert.match(attach.consolidate ?? '', /기억 정리 확인/);
  const t = startTurn(store, 's3', '정리해 줘');
  store.setJson(`answer_turn:${t.id}`, { ...t, attach });
  const none = compose(store, { turn: t.id });
  assert.ok(none.ok && none.markdown.includes('/clear') && none.markdown.includes('기억 정리 확인'));
});

// [늘 남김] 없으면 놓치는 실수: 훅이 턴을 연 세션에서 turn을 비워 불러 Stop 대조 없이 통과하거나, 거꾸로 다른 세션(업무 세션·다른 비서 세션)에
// 열린 턴, 세션을 모르는 호출(훅 없는 CLI), 끝났거나 오래 남은 턴 때문에 turn 없는 호출이 잘못 막힌다.
test('compose: an empty turn is refused only when the calling session has a turn the hook opened', () => {
  const store = testStore();
  const own = startTurn(store, 'mine', '정리해 줘');
  startTurn(store, 'other', '다른 세션 질문');
  const call = (session: string | undefined, now?: number) => composeAnswer(store, { ...BASE } as ComposeInput, { ...deps, ...(session !== undefined ? { session: () => session } : {}), ...(now ? { now } : {}) });
  const refused = call('mine');
  assert.equal(refused.ok, false);
  // A subagent shares the session: the refusal keeps the open turn's id out so it cannot pass under the parent's turn.
  assert.ok(!refused.text.includes(own.id), 'leaves the open turn id out');
  assert.ok(refused.text.includes('서브에이전트'), 'tells a subagent to report instead');
  assert.ok(call('other-session-with-no-turn').ok, 'another session\'s open turn does not refuse');
  assert.ok(call('').ok, 'a caller whose session is unknown passes');
  assert.ok(call(undefined).ok, 'no session given (no hooks) passes');
  assert.ok(call('mine', Date.now() + 3 * 3600 * 1000).ok, 'a turn left open for hours (a crash) does not refuse');
  closeTurn(store, 'mine');
  assert.ok(call('mine').ok, 'a closed turn does not refuse');
  // The session comes from the parent process's session file; a pid with no file (another CLI) gives none.
  const dir = tempDir('sessions-');
  fs.writeFileSync(path.join(dir, '4242.json'), JSON.stringify({ pid: 4242, sessionId: 'mine', cwd: dir, kind: 'interactive' }));
  assert.equal(sessionOfProcess(4242, dir), 'mine');
  assert.equal(sessionOfProcess(4343, dir), '');
});

// 없으면 놓치는 실수: 한 턴에 마감 도구를 여러 번 통과하면 앞 통과의 질문 알파벳이 덮여 사라진다(마지막 통과로 하는 Stop 대조는 그대로).
test('compose: every pass of a turn keeps its question labels; the last pass stays the one compared', () => {
  const store = testStore();
  const turn = startTurn(store, 's', '정리해 줘');
  const first = compose(store, { turn: turn.id, questions: [{ short: '저장 위치', text: '어디에 둘까요', origin: 'secretary', options: [{ text: '노트' }, { text: '기억' }] }] });
  assert.ok(first.ok, first.text);
  const second = compose(store, { turn: turn.id });
  assert.ok(second.ok, second.text);
  const t = readTurn(store, turn.id);
  assert.deepEqual(t?.passes, [{ id: first.ok ? first.draftId : 0, labels: ['A'] }, { id: second.ok ? second.draftId : 0, labels: [] }]);
  assert.equal(t?.passed?.id, second.ok ? second.draftId : 0);
  assert.deepEqual(t?.passed?.labels, []);
});

// 없으면 놓치는 실수: 같은 턴에 다시 통과할 때 고정 머리말·재검토 목록·같은 프로그램 값을 통째로 다시 실어 대화가 커지거나, 거꾸로 바뀐 질문 알파벳·
// 남은 질문 단계·새 알림을 빠뜨린다.
test('compose: a later pass of the turn hands back only what changed since the pass before it', () => {
  const store = testStore();
  const turn = startTurn(store, 'g1', '정리해 줘');
  const first = compose(store, { turn: turn.id });
  assert.ok(first.ok, first.text);
  assert.match(first.text, /초안은 주지 않는다[^]*재검토[^]*남은 질문 없음/);
  const same = compose(store, { turn: turn.id });
  assert.ok(same.ok, same.text);
  assert.match(same.text, new RegExp(`^\\[compose_answer\\] 통과 #${same.draftId}\\(앞 통과 #${first.draftId}에서 바뀐 값만`));
  assert.ok(!/재검토\(|초안은 주지 않는다|돌아갈 곳/.test(same.text), same.text);
  assert.match(same.text, /프로그램이 정한 값: 앞 통과와 같음/);
  // A question added: its label and the remaining step are handed back, the value they replace said gone; a new warning is told.
  const asked = compose(store, { turn: turn.id, questions: [{ short: '색', text: '색을 바꿀까요', origin: 'secretary', options: [{ text: '예' }, { text: '아니오' }] }], next: { steps: [{ text: '남은 질문에 답해 주세요: A' }] } });
  assert.ok(asked.ok, asked.text);
  assert.match(asked.text, /새 알림:\n- \[JSON\] next에 넣은 "남은 질문에 답해 주세요" 단계는 뺐다/);
  assert.match(asked.text, /바뀐 프로그램 값\(답에 그대로 쓴다\):\n- 질문 알파벳: A\(색\)\n- 다음 행동 및 순서 1번: 남은 질문에 답해 주세요: A\(색\)\n- 없어짐: 남은 질문 없음/);
  assert.ok(asked.text.length < first.text.length + 80, `${asked.text.length} vs ${first.text.length}`);
});

// ---- the Stop hook ------------------------------------------------------------------------------------------------------

// 없으면 놓치는 실수: 통과한 JSON의 질문 알파벳·선택지·추천 근거 줄·비서 판단 줄·다음 행동 단계를 빠뜨린 답을 Stop 훅이 놓치거나, 말만 바꾼 답을 걸어 헛알림이 난다.
test('stop compare: the pieces of the passed fields an answer leaves out, wording aside', () => {
  const input = {
    conclusion: '정리했어요.',
    questions: [
      { short: '저장 위치', text: '어디에 둘까요', origin: 'secretary', options: [{ text: '노트 폴더', recommended: true, basis: { kind: 'unable', what: 'a', why: 'b' } }, { text: '기억에만' }] },
      { short: '보고 질문', text: '이대로 갈까요', origin: 'report', judgment: '같음', options: [{ text: '그대로 간다' }, { text: '멈춘다' }] },
    ],
    next: { steps: [{ text: '파일을 열어 봐 주세요' }] },
  } as ComposeInput;
  const full = [
    '**정리했어요.**',
    'C. 저장은 어디에 둘까요?',
    '1. 노트 폴더 (추천)',
    '   > 근거: 자료 있음, 못 봄(a, 이유: b)',
    '2. 기억에만',
    '3. 기타 (직접 입력)',
    'D. 이대로 갈까요?',
    '> 비서 판단: 같음',
    '1. 그대로 간다',
    '2. 멈춘다',
    '다음 행동 및 순서:',
    '1. 남은 질문에 답해 주세요: C(저장 위치), D(보고 질문)',
    '2. 파일을 열어 봐 주세요',
  ].join('\n');
  assert.deepEqual(missingFromAnswer(full, input, ['C', 'D'], ['C(저장 위치)', 'D(보고 질문)']), []);
  const thin = full.replace('   > 근거: 자료 있음, 못 봄(a, 이유: b)\n', '').replace('> 비서 판단: 같음\n', '').replace('2. 멈춘다\n', '').replace('1. 남은 질문에 답해 주세요: C(저장 위치), D(보고 질문)\n', '');
  assert.deepEqual(missingFromAnswer(thin, input, ['C', 'D'], ['C(저장 위치)']), ['C의 추천 근거 줄', 'D의 선택지(2개 중 1개만 있음)', 'D의 비서 판단 줄', '남은 질문 단계', '다음 행동 단계(2개 중 1개만 있음)']);
  // Reworded options and steps with their sense kept are not caught.
  const reworded = full.replace('1. 노트 폴더 (추천)', '1. 노트 폴더에 둔다 (추천)').replace('2. 멈춘다', '2. 여기서 멈춘다').replace('2. 파일을 열어 봐 주세요', '2. 그 파일을 열어 주세요');
  assert.deepEqual(missingFromAnswer(reworded, input, ['C', 'D'], ['C(저장 위치)', 'D(보고 질문)']), []);
  assert.deepEqual(missingFromAnswer(full.replace(' (추천)', ''), input, ['C', 'D'], ['C(저장 위치)', 'D(보고 질문)']), ['C의 추천 표시']);
  assert.deepEqual(missingFromAnswer('**정리했어요.**', input, ['C', 'D'], []), ['질문 C(저장 위치) 줄', '질문 D(보고 질문) 줄', '"다음 행동 및 순서" 줄']);
});

// [늘 남김] 없으면 놓치는 실수: Stop 훅이 턴을 막거나(통과한 JSON과 어긋난 답, 도구를 안 거친 답), 어긋난 답·도구를 안 거친 답을 알림·실수 기록에서
// 놓친다. 서브에이전트·도구 서버 오류 턴·훅이 턴을 주지 않은 세션에는 compose-missing을 걸지 않는다.
test('stop: never sends a turn back; an answer leaving out passed pieces is caught, one made without the tool is caught', async () => {
  const store = testStore();
  const draft = '**결론**\n\n설명이에요.\n\n다음 행동 및 순서: 없음';
  const view = (v: Partial<ComposeView>) => () => ({ called: true, refused: 0, turnId: 't-1', draft: { id: 7, markdown: draft }, ...v });
  const run = (session: string, answer: string, v: Partial<ComposeView> | undefined, input: object = {}, extra: Partial<Turn> = {}) =>
    stopGuard(store, { session_id: session, ...input }, { settings, turn: turnOf(answer, { tools: [COMPOSE_TOOL], ...extra }), seen: null, compose: v ? view(v) : () => undefined });
  const checks = (v: { caught?: Array<{ check: string; level: string }> }) => (v.caught ?? []).map((c) => `${c.check}:${c.level}`);
  // The kept Markdown as it is (whitespace aside): nothing else read.
  const same = run('s1', `  **결론**  \r\n\r\n\r\n설명이에요.\t\n\n다음 행동 및 순서: 없음\n`, {});
  assert.ok(!('block' in same));
  assert.deepEqual(same.composed, { draftId: 7, same: true });
  assert.deepEqual(same.findings, []);
  // Written in its own words with every piece: no catch; the usual checks still read it.
  const own = run('s2', '**결론이에요**\n\n다르게 쓴 설명이에요.\n\n다음 행동 및 순서: 없음', {});
  assert.deepEqual(own.composed, { draftId: 7, same: false });
  assert.deepEqual(own.findings, []);
  assert.deepEqual(checks(run('s2b', 'I polished it into English, which the checks still catch.', {})), ['english:block']);
  // From passed fields the checks the pass held already are not run again (a pick without a basis line is compose-mismatch's
  // to tell, from the fields); only those the fields cannot see (language, how paths are written).
  const noBasis = '**결론이에요**\n\nA. 이대로 갈까요?\n1. 예 (추천)\n2. 기타 (직접 입력)\n\n다음 행동 및 순서: 없음';
  assert.deepEqual(checks(run('s2d', noBasis, {})), []);
  assert.deepEqual(checks(run('s2e', noBasis, { draft: undefined })), ['compose-unpassed:warn', 'recommend-basis:block']);
  const { ANSWER_CHECKS } = await import('../src/mistake-guards/answer-check-table.ts');
  const covered = Object.entries(ANSWER_CHECKS as Record<string, { covered?: string }>).filter(([, c]) => c.covered).map(([id]) => id).sort();
  assert.deepEqual(covered, ['basis-old-form', 'basis-unopened', 'dependent-question', 'invented-word', 'recommend-basis', 'report-judgment']);
  // Leaving out passed pieces: caught, told on the next prompt, recorded; the turn still ends.
  const thin = run('s2c', '**결론**', { missing: ['질문 C(저장 위치) 줄', '"다음 행동 및 순서" 줄'] });
  assert.deepEqual(checks(thin), ['compose-mismatch:block']);
  assert.match(guardWarnNotice(store, 's2c'), /통과한 마감 JSON\(#7\)의 질문 C\(저장 위치\) 줄/);
  // Made without the tool: caught (told next prompt, recorded), and the usual checks run too; the turn still ends.
  const missing = run('s3', 'I wrote this without the tool.\nSecond line.', { called: false, draft: undefined }, {}, { tools: ['Read'] });
  assert.deepEqual(checks(missing), ['compose-missing:block', 'english:block']);
  assert.match(guardWarnNotice(store, 's3'), /compose_answer를 거치지 않았다/);
  // compose-missing never: inside a subagent, on the app's own line, a turn whose tool calls never passed (server down), a session with no turn.
  assert.deepEqual(checks(run('s4', '다른 답이에요.', { called: false, draft: undefined }, { agent_id: 'sub' })), []);
  assert.deepEqual(checks(run('s5', "You've hit your limit", { called: false, draft: undefined }, {}, { synthetic: true, tools: [] })), []);
  // Called but never passed with the turn's id (all refused, an earlier turn's id, a server down): told, warn only.
  assert.deepEqual(checks(run('s6', '도구가 실패해 직접 쓴 답이에요.', { draft: undefined })), ['compose-unpassed:warn']);
  assert.deepEqual(checks(run('s7', '훅이 턴을 주지 않은 답이에요.', undefined, {}, { tools: [] })), []);
  // The refusals and where they sent back go into the turn record only.
  run('s9', draft, { refused: 2, backs: [['check', 'json'], ['check']] });
  const hits = store.turnTools({ sessionId: 's9' })[0].guard;
  assert.equal(hits.filter((g) => g.check === 'compose-refused').length, 2);
  assert.equal(hits.filter((g) => g.check === 'compose-back-check').length, 2);
  assert.equal(hits.filter((g) => g.check === 'compose-back-json').length, 1);
  assert.equal(store.listMistakes().filter((m) => /compose-refused|compose-back/.test(m.group_name)).length, 0);
  // list_mistakes: counted by name under the hooks' catches, never as a warning waiting to be set right.
  const { guardSections } = await import('../src/mcp/mistake-tools.ts');
  const shown = guardSections(store).join('\n');
  assert.match(shown, /마감 도구 거절\(compose-refused, 횟수만\): 2번/);
  assert.match(shown, /마감 도구 거절 뒤 돌아간 곳\(확인하고 다시\)\(compose-back-check/);
  assert.ok(!store.warnPrecision('2000-01-01T00:00:00Z').some((r) => /^compose-(refused|back-)/.test(r.check)));
});

// [늘 남김] 없으면 놓치는 실수: 통과한 칸으로 쓴 답이 대화 기록에 저장되지 않거나, 칸이 대화 줄과 이어지지 않거나, 같은 글이 DB에 두 벌 남거나, 끝난 턴이 열린 채 남는다(대화 저장).
test('stop hook end to end: the answer is logged, the passed fields tied to its row, the turn closed', { skip: !composeOn() && 'feature answer-compose is off here' }, () => {
  const dir = tempDir();
  const db = path.join(dir, 'hook.db');
  const transcript = path.join(dir, 't.jsonl');
  const env = { ...process.env, SECRETARY_DB: db, SECRETARY_SEMANTIC_SEARCH: 'off' };
  const store = testStore(db);
  const turn = startTurn(store, 's1', '정리해 줘', transcript);
  const r = compose(store, { turn: turn.id, sections: [{ blocks: [{ p: '정리한 내용이에요.' }] }] });
  assert.ok(r.ok, r.text);
  const at = (o: object) => JSON.stringify({ sessionId: 's1', timestamp: new Date(Date.now() - 60_000).toISOString(), ...o });
  fs.writeFileSync(
    transcript,
    [
      at({ type: 'user', uuid: 'u1', message: { role: 'user', content: '정리해 줘' } }),
      at({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', model: 'claude-x', content: [{ type: 'tool_use', id: 'c1', name: COMPOSE_TOOL, input: {} }] } }),
      at({ type: 'user', uuid: 'r1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: r.text }] } }),
      at({ type: 'assistant', uuid: 'a2', message: { role: 'assistant', model: 'claude-x', content: [{ type: 'text', text: `${r.ok ? r.markdown : ''}\n` }] } }),
    ].join('\n') + '\n',
  );
  const out = execFileSync(process.execPath, ['--no-warnings', path.join(PROJECT_ROOT, 'src', 'cli.ts'), 'hook', 'stop'], { input: JSON.stringify({ session_id: 's1', transcript_path: transcript }), encoding: 'utf8', env });
  assert.equal(out, '', 'not sent back');
  const rows = store.logAfter(0);
  assert.deepEqual(rows.map((e) => e.role), ['user', 'assistant']);
  assert.ok(rows[1].content.includes('정리한 내용이에요.'));
  const kept = getStructuredMessage(store.db, r.ok ? r.draftId : 0)!;
  assert.equal(kept.raw_log_id, rows[1].id);
  assert.equal(kept.markdown, '', 'the row holds the text');
  assert.ok(JSON.parse(kept.json).conclusion, 'the fields stay');
  assert.equal(openTurn(store, 's1'), undefined);
  assert.ok(readOpenQuestionState(store), 'the open questions were read from the answer');
});

// ---- the display hook ---------------------------------------------------------------------------------------------------

// [늘 남김] 없으면 놓치는 실수: 도구를 거친 답, 되돌려 보낸 뒤 다시 쓴 답, 짧은 진행 줄, 서브에이전트 글을 화면에서 가려 사용자가 답을 못 본다(훅이 턴을 잘못 막음).
test('display: a multi-line answer made without the tool is shown as one line; one made with it, the retry, a short line, a subagent\'s are shown', () => {
  const start = [line({ type: 'attachment', attachment: { type: 'hook_additional_context', content: ['<secretary-turn id="t-1">이번 턴</secretary-turn>'] } }), line({ type: 'user', uuid: 'u1', message: { role: 'user', content: '정리해 줘' } })];
  const long = '첫 줄\n둘째 줄\n셋째 줄';
  assert.equal(displayFor({ delta: long, index: 0, final: true }, () => start), HIDDEN_LINE);
  assert.equal(displayFor({ delta: '더 오는 글', index: 1, final: false }, () => start), '', 'later pieces of a hidden message show nothing');
  assert.equal(displayFor({ delta: '진행 한 줄', index: 0, final: true }, () => start), undefined);
  assert.equal(displayFor({ delta: long, index: 0, final: true, agent_id: 'sub' }, () => start), undefined);
  const called = [...start, line({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'c', name: COMPOSE_TOOL, input: {} }] } })];
  assert.equal(displayFor({ delta: long, index: 0, final: true }, () => called), undefined);
  const sentBack = [...start, line({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: long }] } }), line({ type: 'user', uuid: 'f1', message: { role: 'user', content: [{ type: 'text', text: 'Stop hook feedback:\n[답변 검사·Stop 훅] …' }] } })];
  assert.equal(displayFor({ delta: long, index: 0, final: true }, () => sentBack), undefined);
  assert.equal(displayFor({ delta: long, index: 0, final: true }, () => start.slice(1)), undefined, 'no turn block: the feature gave the turn nothing');
  assert.equal(composeView(testStore(), 'none', turnOf('x')), undefined);
});

// ---- the numbered sources and the holes they close ------------------------------------------------------------------

/** A turn whose transcript holds a refused answer-tool call, a Read, a failed read, a subagent's report, a git log and a background test. */
function holesTurn(store: Store, session: string) {
  const dir = tempDir('compose-holes-');
  const transcript = path.join(dir, 't.jsonl');
  const exists = path.join(dir, 'exists.txt');
  const locked = path.join(dir, 'locked.txt');
  fs.writeFileSync(exists, 'x');
  fs.writeFileSync(locked, 'x');
  const use = (id: string, name: string, input: object) => line({ type: 'assistant', uuid: `a-${id}`, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
  const result = (id: string, content: string, extra: object = {}) => line({ type: 'user', uuid: `r-${id}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...extra }] } });
  fs.writeFileSync(
    transcript,
    [
      line({ type: 'user', uuid: 'u1', message: { role: 'user', content: '보고 확인해 줘' } }),
      use('c0', COMPOSE_TOOL, { conclusion: '앞 호출', done: [{ kind: 'commit', text: 'x', ref: 'dead9999' }], sources: ['src/secret.ts'] }),
      result('c0', '[compose_answer] 통과하지 못했다 dead9999 src/secret.ts', { is_error: true }),
      use('k1', 'Read', { file_path: exists, offset: 10, limit: 11 }),
      result('k1', Array.from({ length: 11 }, (_, i) => `${10 + i}\tline`).join('\n')),
      use('k2', 'PowerShell', { command: `Get-Content ${locked}` }),
      result('k2', 'Access to the path is denied.', { is_error: true }),
      use('k3', 'Agent', { description: '조사', prompt: '조사해' }),
      result('k3', '보고: 테스트 12개 통과'),
      use('k5', 'PowerShell', { command: 'git log --oneline -1' }),
      result('k5', 'abc1234 고침'),
      use('k6', 'PowerShell', { command: 'npm test', run_in_background: true }),
      result('k6', 'Command running in background with ID: b1'),
    ].join('\n') + '\n',
  );
  return { turn: startTurn(store, session, '보고 확인해 줘', transcript), transcript, exists, locked };
}

// 없으면 놓치는 실수: 마감 도구 자신의 호출(앞서 거절된 것 포함)이 연 것으로 세어져 아무 출처·커밋이나 통과하거나, 번호 목록의 번호가
// 압축 전까지 흔들리거나, 보고·띄움·오류가 구분되지 않는다.
test('seen list: numbered from the window, the answer tool\'s own calls left out; a refusal hands the list back', async () => {
  const store = testStore();
  const { turn, transcript } = holesTurn(store, 'n0');
  const { readSeenList, listText, commandRange } = await import('../src/answer-compose/seen-list.ts');
  // A shell read without line numbers: the lines its command prints.
  assert.deepEqual(commandRange("cd x; sed -n '120,150p' src/a.ts"), [120, 150]);
  assert.deepEqual(commandRange('(Get-Content src/a.ts)[119..149]'), [120, 150]);
  assert.deepEqual(commandRange('Get-Content a.ts | Select-Object -Skip 119 -First 31'), [120, 150]);
  assert.equal(commandRange('git log --oneline -3'), undefined);
  const list = readSeenList(transcript)!;
  assert.deepEqual(list.entries.slice(0, 5).map((e) => `${e.id}:${e.tool}:${e.kind}`), ['t1:Read:opened', 't2:PowerShell:opened', 't3:Agent:report', 't4:PowerShell:opened', 't5:PowerShell:launch']);
  assert.deepEqual(list.entries[0].range, [10, 20]);
  assert.equal(list.entries[1].error, true);
  assert.equal(list.reportReceived, true);
  assert.ok(!list.entries.some((e) => e.input.includes('secret.ts')), 'the answer tool\'s input is no source');
  assert.match(listText(list), /\[t1\] Read [^\n]*exists\.txt 10-20[^\n]*\[t3\] Agent "조사" \[보고\]/);
  // A refusal not about sources carries no list (each result was told its number as it came back); one about sources does.
  const r = compose(store, { turn: turn.id, done: [{ kind: 'commit', text: '커밋', ref: 'dead9999' }] });
  assert.match(r.text, /커밋 dead9999이 이 턴 도구 출력에 없다/);
  assert.ok(!r.text.includes('출처 번호 목록'), r.text);
  const s = compose(store, { turn: turn.id, sections: [{ blocks: [{ p: { text: '설정에 있어요', sure: 'checked', sources: [{ seen: 't1', lines: '30-40' }] } }] }] });
  assert.match(s.text, /출처 번호 목록[^]*\[t4\] PowerShell git log/);
});

// 없으면 놓치는 실수: 웹 페이지를 대신 읽는 서브에이전트(web-fetch)의 결과를 보고로 세어, 비서가 낸 질문에 "비서 판단" 줄을 요구한다.
test('seen list: a web-fetch subagent is a page read, not a report', async () => {
  const { seenList } = await import('../src/answer-compose/seen-list.ts');
  const lines = (type: string) => [
    line({ type: 'user', message: { role: 'user', content: '문서 읽어 줘' } }),
    line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'w1', name: 'Agent', input: { subagent_type: type, description: '문서 읽기', prompt: 'https://example.com 읽어' } }] } }),
    line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'w1', content: '페이지 요약: 설정 이름은 X다' }] } }),
  ];
  assert.equal(seenList(lines('web-fetch')).reportReceived, false);
  assert.equal(seenList(lines('general-purpose')).reportReceived, true);
});

// 없으면 놓치는 실수: 업무 상태만 본 get_work를 보고로 세어 relay·report_cross_checked를 요구하거나(마감 도구와 Stop 훅 모두), 보고서를 실은 get_work를 놓친다.
// 또는 run-job 이름이 든 파일을 읽기만 한 명령($p='…run-job-result.ts'; ReadAllText)을 보고로 세고, 실제로 스크립트를 돌린 명령은 놓친다.
test('seen list: get_work is a report only with the work session\'s report; a shell call is one only when it runs the script', async () => {
  const { seenList } = await import('../src/answer-compose/seen-list.ts');
  const { runsReportCommand } = await import('../src/mistake-guards/seen-sources.ts');
  const call = (name: string, input: object, result: string) => [
    line({ type: 'user', message: { role: 'user', content: '업무 어때?' } }),
    line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'g1', name, input }] } }),
    line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'g1', content: [{ type: 'text', text: result }] }] } }),
  ];
  const details = call('mcp__secretary__get_work', { id: 3 }, '#3 [진행] 소개 페이지\n이력(최근 1개):\n  2026-12-04 10:00 시작');
  const report = call('mcp__secretary__get_work', { id: 3 }, '#3 [진행] 소개 페이지\n--- REPORT.md ---\n# 보고\n끝났어요');
  // The answer tool's list and the Stop hook read it by one walk (mistake-guards/transcript-window.ts).
  assert.equal(seenList(details).reportReceived, false);
  assert.equal(seenList(details).entries[0].kind, 'opened');
  assert.equal(seenList(report).reportReceived, true);
  // Running the script, in each shape the rules use, is a report; reading a file whose name has it is not.
  for (const c of [
    String.raw`scripts\run-job\wait-job.ps1 -Id 7`,
    'powershell -NoProfile -ExecutionPolicy Bypass -File scripts/worker/start-worker.ps1 -Folder w',
    String.raw`& "C:\s\bin\wait-job.ps1" -Id 7`,
    String.raw`powershell -File "C:\a b\scripts\worker\worker-logs.ps1" -Id 2`,
    String.raw`pwsh -Command "& 'C:\s\bin\run-job.ps1' -Id 3"`,
    'MSYS_NO_PATHCONV=1 bin/wait-job.ps1 -Id 4',
    String.raw`cd C:\s; .\scripts\run-job\run-job.ps1 -PromptFile a.txt -Detach`,
    'node src/cli.ts worker-status',
  ])
    assert.equal(runsReportCommand(c), true, c);
  for (const c of [
    String.raw`$p='src\workspace\run-job-result.ts'; [IO.File]::ReadAllText($p)`,
    'grep -n Detach scripts/run-job/run-job.ps1',
    String.raw`Get-Content scripts\run-job\run-job.ps1 | Select-Object -First 20`,
    'git log -- scripts/run-job/run-job.ps1',
    String.raw`ls C:\ai\workspaces\_run-job-home\output`,
    `node -e "console.log('run-job.ps1')"`,
    'powershell -File scripts/other.ps1 run-job.ps1',
    'node src/cli.ts stats',
  ])
    assert.equal(runsReportCommand(c), false, c);
  const read = call('PowerShell', { command: String.raw`$p='src\workspace\run-job-result.ts'; [IO.File]::ReadAllText($p)` }, 'export function x() {}');
  assert.equal(seenList(read).reportReceived, false);
});

// 없으면 놓치는 실수: 도구 결과에 붙이는 출처 번호가 마감 도구가 대조하는 번호와 어긋나거나(동시 호출, 훅 안내·알림, 번호 훅 자신의 줄,
// 압축 뒤), 서브에이전트·마감 도구 호출에도 번호를 붙이거나, 출처 문제 거절이 앞 턴 목록을 늘 다시 싣는다.
test('number hook: each result is told the number the list checks it by; the hook\'s own line is no entry; the earlier turns\' list only when a wrong source needs it', async () => {
  const { seenList, readSeenList, numberNote, listText } = await import('../src/answer-compose/seen-list.ts');
  const { runNumberHook } = await import('../src/answer-compose/seen-number-hook.ts');
  const dir = tempDir('compose-number-');
  const transcript = path.join(dir, 't.jsonl');
  const use = (ids: string[], name = 'PowerShell') => line({ type: 'assistant', message: { role: 'assistant', content: ids.map((id) => ({ type: 'tool_use', id, name, input: { command: `echo ${id}` } })) } });
  const result = (id: string) => line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `out ${id}` }] } });
  const hook = (event: string, content: string[], toolUseID = 'x') => line({ type: 'attachment', attachment: { type: 'hook_additional_context', content, hookEvent: event, toolUseID } });
  const write = (lines: string[]) => fs.writeFileSync(transcript, lines.join('\n') + '\n');
  const told = async (id: string) => runNumberHook({ transcript_path: transcript, tool_use_id: id, tool_name: 'PowerShell' }, { tries: 1 });
  // An earlier turn, then this turn: the prompt hook's text, two calls side by side, a repeat note merged with a number line.
  const lines = [
    line({ type: 'user', message: { role: 'user', content: '앞 질문' } }),
    use(['p1']),
    result('p1'),
    hook('PostToolUse', ['[출처 t1]'], 'p1'),
    line({ type: 'user', message: { role: 'user', content: '이번 질문' } }),
    hook('UserPromptSubmit', ['<secretary-memory>기억</secretary-memory>']),
    use(['k1', 'k2']),
    result('k1'),
    hook('PostToolUse', ['[출처 t3] · 앞서 온 안내·알림: [t2] 훅 안내 secretary-memory'], 'k1'),
    result('k2'),
    hook('PostToolUse', ['[반복 작업 알림] 같은 조작을 10번', '[출처 t4]'], 'k2'),
    use(['k3']),
    result('k3'),
    use(['c1'], COMPOSE_TOOL),
  ];
  write(lines);
  const list = readSeenList(transcript)!;
  assert.deepEqual(list.entries.map((e) => `${e.id}:${e.tool}`), ['t1:PowerShell', 't2:훅 안내', 't3:PowerShell', 't4:PowerShell', 't5:훅 안내', 't6:PowerShell']);
  assert.equal(list.entries[4].result, '[반복 작업 알림] 같은 조작을 10번', 'the merged note keeps the other hook\'s words only');
  assert.equal(await told('k1'), '[출처 t3] · 앞서 온 안내·알림: [t2] 훅 안내 secretary-memory');
  assert.equal(await told('k2'), '[출처 t4]');
  assert.match(await told('k3'), /^\[출처 t6\] · 앞서 온 안내·알림: \[t5\] 훅 안내 \[반복 작업 알림\]/);
  for (const e of list.entries.filter((x) => x.toolUseId)) assert.ok(numberNote(list, e.toolUseId!).startsWith(`[출처 ${e.id}]`), e.id);
  // No line for the answer tool's own call, a subagent's, or a call the transcript lacks.
  assert.equal(await runNumberHook({ transcript_path: transcript, tool_use_id: 'c1', tool_name: COMPOSE_TOOL }, { tries: 1 }), '');
  assert.equal(await runNumberHook({ transcript_path: transcript, tool_use_id: 'k3', tool_name: 'PowerShell', agent_id: 'a1' }, { tries: 1 }), '');
  assert.equal(await told('nope'), '');
  // A call line written a moment after the hook starts is found on a later read.
  setTimeout(() => fs.appendFileSync(transcript, `${use(['k4'])}\n`), 30);
  assert.match(await runNumberHook({ transcript_path: transcript, tool_use_id: 'k4', tool_name: 'PowerShell' }, { tries: 5, waitMs: 40 }), /^\[출처 t7\]/);
  // After a compaction the numbers begin again: the first call says so, the next does not.
  write([...lines, line({ type: 'system', subtype: 'compact_boundary' }), line({ type: 'user', message: { role: 'user', content: '요약' } }), use(['m1']), result('m1'), use(['m2'])]);
  assert.match(await told('m1'), /^\[출처 t1\] · \(압축 뒤라 번호를 t1부터 다시 매겼다/);
  assert.equal(await told('m2'), '[출처 t2]');
  // The refusal's list: this turn's entries; the earlier turns' only when asked.
  const two = seenList(lines);
  assert.match(listText(two), /이 턴: \[t3\][^\n]*\n이 턴 안내·알림: \[t2\][^\n]*\n앞 턴: 1개/);
  assert.match(listText(two, 40), /앞 턴\(최근 1개\): \[t1\] PowerShell echo p1/);
  const store = testStore();
  write(lines);
  const turn = startTurn(store, 'nh', '이번 질문', transcript);
  const cite = (seen: string, lines?: string) => compose(store, { turn: turn.id, sections: [{ blocks: [{ p: { text: '출력이 그래요', sure: 'checked', sources: [{ seen, ...(lines ? { lines } : {}) }] } }] }] });
  const thisTurn = cite('t3', '5-9');
  assert.ok(!thisTurn.ok && /출처 번호 목록/.test(thisTurn.text) && !/앞 턴\(최근/.test(thisTurn.text), thisTurn.text);
  const earlier = cite('t1', '5-9');
  assert.ok(!earlier.ok && /앞 턴\(최근 1개\): \[t1\]/.test(earlier.text), earlier.text);
  const missing = cite('t99');
  assert.ok(!missing.ok && /앞 턴\(최근 1개\)/.test(missing.text), missing.text);
  // Registered for every tool's result and failure (the hook itself skips the answer tool).
  const settings = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, '.claude', 'settings.json'), 'utf8')) as { hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>> };
  for (const ev of ['PostToolUse', 'PostToolUseFailure']) assert.ok(settings.hooks[ev].some((h) => !h.matcher && h.hooks.some((x) => x.command.includes('seen-number-hook.ts'))), ev);
});

// 없으면 놓치는 실수: 확인 안 됨·짐작으로 열 수 있는 자료를 넘기거나, 보고만 출처로 둔 항목을 "확인함"으로 전하거나, 표 칸·세부 항목·결론으로
// 확인 안 한 상태를 말하거나, 지난 턴 id·없는 해시·안 돌린 push·짐작 판단 값이 통과한다(마감 도구 구멍 막기).
test('compose holes: unable, guess, relay, claims in every field, support, judgment, hashes, push, labels', () => {
  const store = testStore();
  const { turn, exists, locked } = holesTurn(store, 'n1');
  writeOpenQuestionState(store, { lastLogId: 0, open: ['A'], defs: { A: { text: 'A. 알림 시각을 바꿀까요?', session: 'n1', at: new Date().toISOString() } } });
  const work = store.createWork({ title: '조사', executor: '서브에이전트', status: '진행' }).work.id;
  const relay = { from: 'subagent' as const, name: '조사', work, checked: [{ text: '파일 12~18줄이 보고와 같아요', sure: 'checked' as const, sources: [{ seen: 't1', lines: '12-18' }] }], reported: ['테스트 12개 통과'] };
  const ok: Partial<ComposeInput> = {
    turn: turn.id,
    relay: [relay],
    support: ['r1.c1'],
    memory: [{ key: 'w1', task: { id: work, event: { kind: '보고', text: '조사 보고 옴' } } }],
    open_questions: [{ label: 'A', do: 'keep', why: '답을 기다림' }],
    next: { steps: [{ text: '테스트 결과 기다리기', wait: { work } }] },
    review: { ...BASE.review, report_cross_checked: { ok: true, why: '파일을 열어 봄' } },
  };
  // The task action as the memory run kept it (composeWithMemory runs it; here only its record).
  const memory = { lines: [], failed: [], records: { w1: { kind: 'task' as const, hash: '', id: work } } };
  const at = (input: Partial<ComposeInput>) => composeAnswer(store, { ...BASE, ...ok, ...input } as ComposeInput, { ...deps, memory });
  const refused = (input: Partial<ComposeInput>, re: RegExp) => {
    const r = at(input);
    assert.equal(r.ok, false, JSON.stringify(input));
    assert.match(r.text, re);
  };
  const pass = at({});
  assert.ok(pass.ok, pass.text);
  assert.ok(pass.ok && pass.markdown.includes('- 보고에 따르면 테스트 12개 통과'));
  refused({ relay: undefined, support: undefined }, /\[JSON\] 이 턴에 보고를 받았는데 relay가 비었다/);
  // Relay: opened places only, not the report alone; not unchecked or guessed.
  refused({ relay: [{ ...relay, checked: [{ text: '테스트 통과', sure: 'checked', sources: [{ seen: 't3' }] }] }] }, /출처가 보고·안내·사용자 말뿐이다/);
  refused({ relay: [{ ...relay, checked: [{ text: '보고대로 고쳐졌어요', sure: 'unchecked' }] }] }, /relay\.checked에는 비서가 열어 본 자리만/);
  refused({ relay: [{ ...relay, checked: [{ text: '고쳐졌을 거예요', sure: 'guess', no_source: '모름' }] }] }, /relay\.checked에는 비서가 열어 본 자리만/);
  refused({ relay: [{ ...relay, checked: [{ ...relay.checked[0], sources: [{ seen: 't1', lines: '15-25' }] }] }] }, /보여 준 줄은 10-20/);
  refused({ relay: [{ ...relay, unchecked: [{ text: '설정', unable: { what: { file: exists }, why: { kind: 'rule_forbidden', detail: '규칙' } } }] }] }, /backups\/error 안의 파일에만/);
  // Unchecked: what could not be opened and why; something that can be opened stands only on a reason the conversation shows.
  const p = (t: object) => ({ sections: [{ blocks: [{ p: t }] }], support: ['s1.1'] }) as Partial<ComposeInput>;
  refused(p({ text: '설정이 그래요', sure: 'unchecked' }), /unable\(못 본 자료 what과 못 연 이유 why\)/);
  refused(p({ text: '설정이 그래요', sure: 'unchecked', unable: { what: { file: exists }, why: { kind: 'not_found', detail: '없음' } } }), /열 수 있는 자료다\(이 PC에 있는 파일\)/);
  refused(p({ text: '설정이 그래요', sure: 'unchecked', unable: { what: { file: locked }, why: { kind: 'tool_failed', detail: '거부' } } }), /why\.seen에 그 일이 난 이 턴 번호/);
  refused(p({ text: '설정이 그래요', sure: 'unchecked', unable: { what: { file: locked }, why: { kind: 'tool_failed', detail: '거부', seen: 't4' } } }), /결과에 오류가 없다/);
  assert.ok(at(p({ text: '설정이 그래요', sure: 'unchecked', unable: { what: { file: locked }, why: { kind: 'tool_failed', detail: '권한 거부', seen: 't2' } } })).ok);
  refused(p({ text: '바뀔 거예요', sure: 'guess' }), /no_source\(확인할 자료가 원래 없는 까닭\)/);
  // Every field the answer shows is a claim: a table's cell, an option's detail.
  refused({ sections: [{ blocks: [{ table: { head: ['항목', '상태'], rows: [['서버', '설치됨']] } }] }] }, /s1\.1 표 1행 2칸: 지금 상태를 말하는 글/);
  refused({ questions: [{ short: '방법', text: '어떻게 할까요', origin: 'secretary', options: [{ text: '이것', details: ['이미 켜져 있어요'] }, { text: '저것' }] }] }, /details\[0\]: 지금 상태를 말하는 글/);
  // The conclusion names what it rests on.
  refused({ support: undefined }, /\[JSON\] conclusion이 기대는 항목을 support에 번호로[^\n]*r1\.c1/);
  refused({ support: ['s9.1'] }, /support의 "s9\.1": 없는 항목/);
  // A list's block number alone names its items with sure; a list with none is refused as such.
  const listed = { sections: [{ blocks: [{ list: ['그냥 설명', { text: '둘', sure: 'guess', no_source: '써 봐야 앎' }] }, { list: ['설명만'] }] }] } as Partial<ComposeInput>;
  assert.ok(at({ ...listed, support: ['s1.1'] }).ok);
  assert.ok(at({ ...listed, support: ['s1.1.2'] }).ok);
  refused({ ...listed, support: ['s1.2'] }, /support의 "s1\.2": sure를 단 항목이 없는 목록이다/);
  refused({ ...listed, support: ['s1.1.1'] }, /support의 "s1\.1\.1": sure를 단 문단·목록 항목이 아니다/);
  // A report question's judgment has sources that stand.
  refused({ questions: [{ short: '보고', text: '이대로 갈까요', origin: 'report', judgment: { text: '같음', sources: [{ seen: 't9' }] }, options: [{ text: '예' }, { text: '아니오' }] }] }, /judgment: 출처가 맞지 않는다/);
  // A hash a tool never showed, a push never run.
  refused({ conclusion: '커밋 fe12ab34로 넣었어요.' }, /fe12ab34가 이 대화의 도구 출력에 없다/);
  assert.ok(at({ conclusion: '커밋 abc1234로 넣었어요.' }).ok);
  refused({ sections: [{ blocks: [{ p: '그리고 push했어요.' }] }] }, /git push를 돌린 기록이 없다/);
  // A guess may show a downside on an option not recommended.
  assert.ok(at({ questions: [{ short: '방법', text: '어떻게 할까요', origin: 'secretary', options: [{ text: '이것' }, { text: '저것', basis: { kind: 'guess', no_source: '써 봐야 앎' } }] }] }).ok);
  // Labels: a new question's is the next free one or an open one asked again; settled takes open ones only.
  refused({ questions: [{ label: 'Z', short: '방법', text: '어떻게 할까요', origin: 'secretary', options: [{ text: '이것' }, { text: '저것' }] }] }, /label Z은 다음 빈 알파벳/);
  assert.ok(at({ questions: [{ label: 'A', short: '알림 시각', text: '알림 시각을 바꿀까요', origin: 'secretary', options: [{ text: '예' }, { text: '아니오' }] }] }).ok);
  // The old settled field is no field of the schema: read as open_questions' close, where a label not open is refused.
  const old = parseComposeInput({ ...BASE, settled: [{ label: 'q', why: '필요 없음' }] });
  assert.ok(old.success && !('settled' in old.data), JSON.stringify(old));
  assert.deepEqual(old.data.open_questions, [{ label: 'Q', do: 'close', why: '필요 없음' }]);
  refused(old.data, /open_questions\[0\]\(Q\): Q은 열린 질문이 아니다/);
  // Started and left running, no wait: told only.
  assert.match(at({ next: 'none' }).text, /알림[^]*이 턴에 띄운 일[^\n]*기다리기 단계\(wait\)가 없다/);
  // An earlier turn's id is refused.
  startTurn(store, 'n1', '다음 질문');
  closeTurn(store, 'n1');
  startTurn(store, 'n1', '그다음 질문');
  assert.match(at({}).text, /지난 턴의 id다/);
});

// 없으면 놓치는 실수: 형식 오류 문구가 고칠 칸과 바른 모양을 말하지 않아 비서가 짐작으로 다시 부른다.
test('schema: a wrong shape names the field and a right shape', () => {
  const r = parseComposeInput({ conclusion: '결론', next: { step: [] } });
  assert.equal(r.success, false);
  assert.ok(!r.success && r.error.issues.some((i) => i.path[0] === 'next' && /바른 모양: "none" 또는 \{ "steps"/.test(i.message)), JSON.stringify(!r.success && r.error.issues));
  const s = parseComposeInput({ conclusion: '결론', next: 'none', sections: [{ blocks: [{ p: { text: 'x', sure: 'maybe' } }] }] });
  assert.ok(!s.success && s.error.issues.some((i) => /바른 모양/.test(i.message)));
});

// 없으면 놓치는 실수: 거절문·근거 원문·칸 모양 오류가 sections 자리를 0부터 세는 sections[0].blocks[1].list[3]로 말해, 1부터 세는 support 번호(s1.2.4)와 어긋난다.
test('section places: refusals and shape errors name a section\'s place from 1, as support does', async () => {
  const { sectionPlace, blockRef } = await import('../src/answer-compose/schema.ts');
  const { fieldPath } = await import('../src/answer-compose/answer-file.ts');
  assert.equal(blockRef(0, 1, 3), 's1.2.4');
  assert.equal(sectionPlace(['sections', 0, 'blocks', 1, 'list', 3]), 's1.2.4');
  assert.equal(sectionPlace(['sections', 1, 'blocks', 0, 'table', 'rows', 0, 1]), 's2.1 표 1행 2칸');
  assert.equal(sectionPlace(['sections', 0, 'blocks', 2, 'sub', 0, 1]), 's1.3.1 아래 2');
  assert.equal(sectionPlace(['questions', 0]), undefined);
  const bad = parseComposeInput({ conclusion: '결론', next: 'none', sections: [{ blocks: [{ p: 'a' }, { list: ['x', { text: 'y', sure: 'maybe' }] }] }] });
  assert.ok(!bad.success && bad.error.issues.some((i) => fieldPath(i.path).startsWith('s1.2')), JSON.stringify(!bad.success && bad.error.issues.map((i) => i.path)));
  assert.equal(fieldPath(['questions', 0, 'options', 1]), 'questions[0].options[1]');
});

// 없으면 놓치는 실수: 상황판이 "(#1234)"·"(#1234, 날짜)" 모양으로 보여 준 대화 번호를 출처로 달면 "search_log로 본 적이 없다"로 거절되거나, 거꾸로 도구 결과에 그렇게 적힌 아무 번호나 본 것으로 통과한다.
test('evidence: a row the situation board named in brackets is seen; the same form in a tool result is not', async () => {
  const { seenList } = await import('../src/answer-compose/seen-list.ts');
  const { EvidenceIndex } = await import('../src/answer-compose/evidence.ts');
  const board = '<secretary-board>\n- 사용자의 마지막 말:\n  - (#900101) "알림 바꿔 줘"\n- 비서의 마지막 답 (#900102, 2026-12-04 05:47):\n</secretary-board>';
  const lines = [
    line({ type: 'attachment', attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: [board] } }),
    line({ type: 'user', message: { role: 'user', content: '이어서 해 줘' } }),
    line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'x1', name: 'PowerShell', input: { command: 'type notes.txt' } }] } }),
    line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x1', content: '메모 (#900103) 참고' }] } }),
  ];
  const ev = new EvidenceIndex({ list: seenList(lines), injectedIds: new Set(), userTexts: [] });
  assert.equal(ev.problem({ log: 900101 }), '');
  assert.equal(ev.problem({ log: 900102 }), '');
  assert.match(ev.problem({ log: 900103 }), /search_log로 본 적이 없다/);
  assert.match(ev.problem({ log: 900104 }), /search_log로 본 적이 없다/);
});

// 없으면 놓치는 실수: 여러 칸이 함께 쓰는 정의(출처·글·못 연 이유 등)가 도구 스키마에 칸마다 통째로 풀려, 세션 시작과 압축 뒤마다 스키마가 두 배로 실린다.
test('schema: the shared pieces are written once under definitions and referred to', async () => {
  const { z } = await import('zod');
  const { toJsonSchemaCompat } = await import('@modelcontextprotocol/sdk/server/zod-json-schema-compat.js');
  const { COMPOSE_SHAPE } = await import('../src/answer-compose/schema.ts');
  const json = toJsonSchemaCompat(z.object(COMPOSE_SHAPE), { strictUnions: true, pipeStrategy: 'input' }) as { definitions?: Record<string, unknown> };
  assert.deepEqual(Object.keys(json.definitions ?? {}).sort(), ['Basis', 'Source', 'Text', 'Unable', 'What', 'Why']);
  const text = JSON.stringify(json);
  assert.ok(text.length < 35_000, `inputSchema ${text.length} chars`);
  assert.match(text, /"\$ref":"#\/definitions\/Source"/);
});

// 없으면 놓치는 실수: 스키마가 사용자 답 항목(handled)에도 nothing_to_keep을 받아 비서가 그 까닭을 적었다가 검사에서 거절당하거나,
// 사용자 답이 아닌 말(user_words)에서 nothing_to_keep이 빠진다.
test('schema: a user-answer item takes the four reasons the check takes; user_words keeps nothing_to_keep', () => {
  const at = (kind: string) => parseComposeInput({ ...BASE, handled: [{ item: 1, not_saved: { kind, why: 'x' } }] });
  assert.equal(at('nothing_to_keep').success, false);
  for (const kind of ['question_back', 'one_off', 'already_saved', 'changed_later']) assert.ok(at(kind).success, kind);
  assert.ok(parseComposeInput(BASE).success, 'user_words with nothing_to_keep');
});

// 없으면 놓치는 실수: 근거 줄의 출처 이름(긴 파일 경로)을 앞에서 잘라 끝의 파일 이름이 안 보인다.
test('source short: a long label is clipped from the front so the file name stays', () => {
  const label = 'Read C:\\Users\\someone\\Documents\\very-long-folder-name\\another-folder\\src\\answer-compose\\render.ts';
  const short = sourceShort({ seen: 't3', lines: '60-70' }, () => label);
  assert.match(short, /^…/);
  assert.match(short, /render\.ts 60~70줄$/);
  assert.equal(sourceShort({ seen: 't4' }, () => 'Read src/x.ts'), 'src/x.ts', 'a short one as it is');
});

// 없으면 놓치는 실수: 폰으로 가는 첫 줄을 결론과 다르게 쓰거나, 통과하지 않은 질문을 더하거나, "확인 안 됨"·"짐작"을 JSON보다 많이 단 답을 Stop 훅이 놓친다.
test('stop compare: what the answer adds — a first line other than the conclusion, a label the fields lack, more uncertain marks', async () => {
  const { addedToAnswer } = await import('../src/answer-compose/stop-compare.ts');
  const input = { conclusion: '정리했어요.', next: 'none' } as ComposeInput;
  const md = '**정리했어요.**\n\n설명 (짐작: 써 봐야 앎)\n\n다음 행동 및 순서: 없음';
  assert.deepEqual(addedToAnswer('> 이어서: 어제 일\n\n**정리했어요.**\n\n설명이에요 (짐작)\n\n다음 행동 및 순서: 없음', input, [], ['A(알림)'], md), []);
  const bad = addedToAnswer('**다 고쳤어요.**\n\nB. 이것도 할까요?\n1. 예\n\n이건 (확인 안 됨)\n사용자가 "그건 (확인 안 됨)이야"라고 했어요\n\n다음 행동 및 순서: 없음', input, [], ['A(알림)'], md);
  assert.equal(bad.length, 3, bad.join(' | '));
  assert.match(bad.join(' | '), /첫 줄[^|]*결론[^|]*\| 통과한 JSON에 없는 질문 B \| "\(확인 안 됨\)" 1개\(JSON 0개\)/);
});

// ---- the turn's list: the notices' items and the user's answers ---------------------------------------------------------

// 없으면 놓치는 실수: 훅 안내(지난 답 검사·비서 할 일)가 턴 목록에 모이지 않거나, 마감 도구가 빠진 번호, 항목에 맞지 않는 처리, 실제로 안 된 처리
// (닫았다는데 열린 할 일, 바로잡았다는데 바로잡음 줄 없음)를 통과시킨다. 턴 중간 사용자 말이 같은 항목을 두 번 더한다. 나중으로 미룬 할 일이 같은 맥락에서 또 알려진다.
test('turn list: the notices\' items are numbered in the turn block, each is answered in handled and held against the database', async () => {
  const { PROMPT_NOTICES, promptNotices } = await import('../src/hooks/prompt-notices.ts');
  const { NOTICE } = await import('../src/core/names.ts');
  const { addGuardWarnings } = await import('../src/mistake-guards/stop-guard.ts');
  const store = testStore();
  const s = 'list';
  addGuardWarnings(store, s, ['[지어낸 말] 답 칸이라는 말을 풀지 않았다.']);
  const todo = store.remember({ kind: 'action', content: '로고를 받으면 소개 페이지에 넣는다.', tags: ['비서', '할 일'] }).id;
  store.setAction(todo, { owner: 'secretary', condition: { kind: 'text', value: '로고 받음' }, state: 'maybe_met', by: 'consolidation' });
  const other = store.remember({ kind: 'action', content: '내려받기 폴더를 정리한다.', tags: ['비서', '정리'] }).id;
  store.setAction(other, { owner: 'secretary', condition: { kind: 'text', value: '주말' }, state: 'maybe_met', by: 'consolidation' });
  const notices = PROMPT_NOTICES.filter((n) => ([NOTICE.answerCheckWarn, NOTICE.todoSummary, NOTICE.answerTurn] as string[]).includes(n.name));
  const out = await promptNotices({ store, prompt: '정리해 줘', sessionId: s }, notices);
  const id = turnIdIn(out);
  assert.match(out, /처리할 것\(3개/);
  assert.match(out, /1\. \[지난 답 검사\] \[지어낸 말\][^\n]*→ correct \/ dismiss/);
  assert.match(out, new RegExp(`\\[비서 할 일\\] #${todo} [^\\n]*→ close / review / unmark / later`));
  const n = (ref: number) => readTurn(store, id)!.items!.find((i) => i.ref === ref)!.n;
  // A prompt during the turn: the same to-dos come again as the notice's pending line, and are not added twice.
  const again = await promptNotices({ store, prompt: '하나 더 있어', sessionId: s }, notices);
  assert.equal(turnIdIn(again), id);
  assert.equal(readTurn(store, id)!.items!.length, 3, 'the same items once');
  const call = (input: Partial<ComposeInput>) => compose(store, { turn: id, ...input });
  const refused = (input: Partial<ComposeInput>, re: RegExp) => {
    const r = call(input);
    assert.equal(r.ok, false, JSON.stringify(input));
    assert.match(r.text, re);
  };
  refused({}, /\[실행\] 처리할 것 목록에서 handled에 빠진 번호가 있다[^\n]*1\. \[지난 답 검사\]/);
  refused({ handled: [{ item: 1, do: 'close' }] }, /do는 correct \/ dismiss 가운데 하나다/);
  refused({ handled: [{ item: 9, do: 'told' }] }, /목록에 9번이 없다/);
  refused({ handled: [{ item: 1, do: 'correct' }] }, /corrections에 \{ "label": "지어낸 말"/);
  refused({ handled: [{ item: n(todo), do: 'close' }] }, new RegExp(`\\[실행\\] [^\\n]*할 일 #${todo}이 아직 열려 있다`));
  refused({ handled: [{ item: n(other), do: 'later' }] }, /why\(한 줄 까닭\)/);
  refused({ handled: [{ item: n(other), do: 'unmark' }] }, /표시가 그대로다/);
  store.forget(todo, '로고를 넣었다', { kind: 'done', by: 'secretary' });
  const passed = call({
    corrections: [{ label: '지어낸 말', text: '"답 칸"은 compose_answer의 칸이라는 뜻이었다' }],
    handled: [
      { item: 1, do: 'correct' },
      { item: n(todo), do: 'close' },
      { item: n(other), do: 'later', why: '주말에 사용자와 같이 본다' },
    ],
  });
  assert.ok(passed.ok, passed.text);
  // Put off with a reason: not listed again in this context, and the to-do notice's pending line leaves it out.
  closeTurn(store, s);
  const next = await promptNotices({ store, prompt: '다음 이야기', sessionId: s }, notices);
  assert.doesNotMatch(next, /처리할 것/);
  assert.doesNotMatch(next, new RegExp(`미처리[^\\n]*#${other}`));
});

// 없으면 놓치는 실수: 사용자가 알파벳으로 답한 선택지를 비서가 글로 다시 짐작하거나(새 세션에서 알파벳이 다시 붙은 질문 포함), 답마다 저장했는지·왜
// 안 했는지 없이 통과하거나, 저장 안 한 까닭이 빠진 결정 검사의 표에 들어가지 않아 같은 답을 기억 정리가 또 묻는다.
test('user answers: picks are said with their option\'s words; each needs saved or a reason, and the reason goes on the answer\'s row', () => {
  const store = testStore();
  const at = new Date().toISOString();
  store.appendLog([{ session_id: 'old', message_uuid: 'q1', role: 'assistant', content: '설명이에요.\n\nG. 알림은 몇 시에 받을까요?\n1. 아침 9시 (추천)\n   > 근거: 기억 #900001\n2. 저녁 8시\n3. 기타 (직접 입력)', created_at: at }]);
  const asked = store.sessionTail('old', 1, 'assistant')[0].id;
  addStructuredMessage(store.db, { kind: 'secretary_answer', schemaVersion: 4, sessionId: 's0', turnId: 't-x', source: 'test', json: { conclusion: 'c', next: 'none', questions: [{ short: '저장 위치', text: '결과를 어디에 둘까요', origin: 'secretary', options: [{ text: '노트 폴더' }, { text: '기억에만' }] }] }, markdown: '' });
  writeOpenQuestionState(store, {
    lastLogId: 0,
    open: ['A', 'B', 'C', 'D'],
    defs: {
      A: { text: 'A. 알림은 몇 시에 받을까요?', session: 'old', at, logId: asked, formerly: ['G'], name: '알림 시각' },
      B: { text: 'B. 결과를 어디에 둘까요?', session: 's0', at },
      C: { text: 'C. 색을 바꿀까요? 1. 파랑 (추천) > 근거: 기억 #900002 2. 빨강 3. 기타 (직접 입력)', session: 's1', at, name: '색' },
      D: { text: 'D. 이름을 바꿀까요? 1. 예 2. 아니오 3. 기타 (직접 입력)', session: 's1', at, name: '이름' },
    },
  });
  const words = 'a2 b1 c1\nd - 둘 다 별로예요';
  const block = turnNotice(store, 'ua', words);
  assert.match(block, /\[사용자 답\] A2 → "저녁 8시" \(질문 A: 알림 시각\)/, 'a carried question: from the row that asked it');
  assert.match(block, /\[사용자 답\] B1 → "노트 폴더"/, 'from the kept fields');
  assert.match(block, /\[사용자 답\] C1 → "파랑" \(질문 C: 색\)/, 'from the kept block');
  assert.match(block, /\[사용자 답\] D → 기타\(직접 입력\): "a2 b1 c1 d - 둘 다 별로예요"/);
  assert.match(block, /사용자 답은 처리할 것의 항목마다/);
  const id = turnIdIn(block);
  const kept = store.remember({ kind: 'decision', content: '색은 파랑으로 한다.', tags: ['비서', '색'] }).id;
  const call = (handled: ComposeInput['handled']) => composeAnswer(store, { ...BASE, turn: id, user_words: undefined, handled } as ComposeInput, deps);
  assert.match(call([]).text, /handled에 빠진 번호/);
  assert.match(call([{ item: 1, do: 'told' }]).text, /do 대신 saved/);
  // The schema refuses it already; the check still does for a call that skips the schema.
  assert.match(call([{ item: 3, not_saved: { kind: 'nothing_to_keep' as 'one_off', why: '없음' } }]).text, /question_back\(되물음\)/);
  assert.match(call([{ item: 3, not_saved: { kind: 'already_saved', why: '있음' } }]).text, /memory_id/);
  const ok = call([
    { item: 1, not_saved: { kind: 'one_off', why: '이번 알림만' } },
    { item: 2, not_saved: { kind: 'one_off', why: '이번 결과만' } },
    { item: 3, not_saved: { kind: 'already_saved', why: '이미 있음', memory_id: kept } },
    { item: 4, not_saved: { kind: 'question_back', why: '다른 안을 묻는 말' } },
  ]);
  assert.ok(ok.ok, ok.text);
  // The Stop hook logs the row, then the reason goes on it (one per row).
  store.appendLog([{ session_id: 'ua', message_uuid: 'u-ua', role: 'user', content: words, created_at: new Date().toISOString() }]);
  const row = store.sessionTail('ua', 1, 'user')[0].id;
  assert.equal(flushAnswerReasons(store, 'ua'), 1);
  assert.equal(store.answerReasons([row]).get(row)?.reason, 'one_off');
  assert.equal(flushAnswerReasons(store, 'ua'), 0, 'written once');
  // The remaining step: A·B·C were dealt with (one_off, already_saved), D's words asked back, so only D stays.
  assert.match(ok.text, /다음 행동 및 순서 1번: 남은 질문에 답해 주세요: D\(이름\)$/m);
  // A short go-ahead after an answer that recommended: an item too; instruction-like words are only told.
  store.appendLog([{ session_id: 'sp', message_uuid: 'a-sp', role: 'assistant', content: 'E. 바꿀까요?\n1. 바꾼다 (추천)\n2. 둔다', created_at: at }]);
  assert.match(turnNotice(store, 'sp', '그걸로 진행해'), /\[사용자 말\] 앞 답의 추천·물음을 받은 듯: "그걸로 진행해"/);
  const told = turnNotice(store, 'dv', '앞으로는 표로 보여 줘');
  assert.match(told, /지시·선호 같은 말\("앞으로는"\)/);
  const keepAll = ['A', 'B', 'C', 'D'].map((label) => ({ label, do: 'keep' as const, why: '답을 기다림' }));
  const warned = composeAnswer(store, { ...BASE, turn: turnIdIn(told), open_questions: keepAll } as ComposeInput, deps);
  assert.ok(warned.ok, warned.text);
  assert.match(warned.text, /알림[^]*지시·선호 같은 말이 있는데 이 턴에 저장한 기억이 없다/);
});

// 없으면 놓치는 실수: "다음 행동 및 순서: 없음"인 답의 할 일 요약을 마감 도구가 돌려주지 않거나, 답에서 빠져도 Stop 훅이 놓친다.
test('to-do summary: a pass with nothing next hands back the summary with the closing lines; the Stop hook finds it missing', () => {
  const store = testStore();
  const t = startTurn(store, 'ts', '정리해 줘');
  const r = composeAnswer(store, { ...BASE, turn: t.id } as ComposeInput, { ...deps, todoSummary: true });
  assert.ok(r.ok, r.text);
  assert.match(r.text, /답 끝\("다음 행동 및 순서" 줄 바로 위\)에 그대로 붙일 줄[^]*할 일 요약/);
  assert.match(readTurn(store, t.id)?.passed?.todoSummary ?? '', /할 일 요약/);
  const input = { conclusion: '정리했어요.', next: 'none' } as ComposeInput;
  const summary = '할 일 요약\n- 남은 질문\n  - A(알림 시각)';
  const answer = '**정리했어요.**\n\n할 일 요약\n- 남은 질문\n  - A(알림 시각)\n\n다음 행동 및 순서: 없음';
  assert.deepEqual(missingFromAnswer(answer, input, [], [], summary), []);
  assert.deepEqual(missingFromAnswer('**정리했어요.**\n\n다음 행동 및 순서: 없음', input, [], [], summary), ['할 일 요약 블록']);
  assert.deepEqual(missingFromAnswer(answer.replace('  - A(알림 시각)\n', ''), input, [], [], summary), ['할 일 요약의 "A(알림 시각)"']);
});

// 없으면 놓치는 실수: 이번 턴에 답했거나 이 답이 닫는 질문이, Stop 훅이 닫기 전 DB를 그대로 읽은 할 일 요약에 '남은 질문'으로 남는다.
test('to-do summary: a question this answer settles is not listed as left, though the DB still has it open', () => {
  const store = testStore();
  const at = new Date().toISOString();
  writeOpenQuestionState(store, { lastLogId: 0, open: ['A'], defs: { A: { text: 'A. 알림 시각을 바꿀까요?', session: 'sq', at, name: '알림 시각' } } });
  const t = startTurn(store, 'sq', '정리해 줘');
  const r = composeAnswer(store, { ...BASE, turn: t.id, open_questions: [{ label: 'A', do: 'close', why: '말로 답을 받음' }] } as ComposeInput, { ...deps, todoSummary: true });
  assert.ok(r.ok, r.text);
  const summary = readTurn(store, t.id)?.passed?.todoSummary ?? '';
  assert.match(summary, /할 일 요약/, 'an answer with nothing next still gets the summary');
  assert.ok(!/A\(알림 시각\)/.test(summary), summary);
});

// 없으면 놓치는 실수(2026-12-01 사용자 결정): "기억 정리 확인" 답에 할 일이 보고 안 [할 일] 칸과 답 끝 할 일 요약으로 두 번 붙는다.
test('"기억 정리 확인": the to-do notice is one line and the answer tool adds no summary; another prompt gets the summary', async () => {
  const { PROMPT_NOTICES, promptNotices } = await import('../src/hooks/prompt-notices.ts');
  const { NOTICE } = await import('../src/core/names.ts');
  const store = testStore();
  const notices = PROMPT_NOTICES.filter((n) => ([NOTICE.memoryConsolidation, NOTICE.todoSummary, NOTICE.answerTurn] as string[]).includes(n.name));
  const out = await promptNotices({ store, prompt: '기억 정리 확인', sessionId: 'rep' }, notices);
  assert.match(out, /<secretary-consolidate-report>/);
  assert.match(out, /<secretary-todo>할 일 요약: 기억 정리 확인에서 표시됨\./);
  assert.equal(readTurn(store, turnIdIn(out))?.attach.todoSummary, undefined);
  closeTurn(store, 'rep');
  const other = await promptNotices({ store, prompt: '안녕', sessionId: 'rep2' }, notices);
  assert.doesNotMatch(other, /기억 정리 확인에서 표시됨/);
  assert.ok(readTurn(store, turnIdIn(other))?.attach.todoSummary);
});

// 없으면 놓치는 실수: 이 턴에 저장한 기억으로 끝난 열린 할 일을 알리지 않거나, 의미 검색이 느릴 때 마감 도구가 기다린다.
test('near to-dos: open to-dos close in meaning to a memory saved this turn are told; a slow or absent search is skipped', async () => {
  const { nearTodoLines } = await import('../src/answer-compose/near-todos.ts');
  const store = testStore();
  const todo = store.remember({ kind: 'action', content: '소개 페이지에 로고를 넣는다.', tags: ['소개', '할 일'] }).id;
  const far = store.remember({ kind: 'action', content: '폴더를 정리한다.', tags: ['정리', '할 일'] }).id;
  const fact = store.remember({ kind: 'event', content: '소개 페이지에 로고를 넣었다.', tags: ['소개'] }).id;
  const search = async () => ({ median: 0.2, hits: [{ id: fact, sim: 1 }, { id: todo, sim: 0.82 }, { id: far, sim: 0.4 }] });
  const lines = await nearTodoLines(store, [fact], search);
  assert.equal(lines.length, 1);
  assert.match(lines[0], new RegExp(`할 일 #${todo} [^\\n]*기억 #${fact}`));
  assert.deepEqual(await nearTodoLines(store, [fact], () => new Promise(() => {}), 30), [], 'a search that never answers');
  assert.deepEqual(await nearTodoLines(store, [fact], null), []);
  assert.deepEqual(await nearTodoLines(store, [todo], search), [], 'a to-do saved this turn is no news about another');
});

// ---- memory actions (the turn's memory work in the same call) ----------------------------------------------------------

const memDeps: ComposeDeps = { ...deps, search: null };
const withMemory = (store: Store, input: Partial<ComposeInput>) => composeWithMemory(store, { ...BASE, ...input } as ComposeInput, memDeps);
const plusDays = (n: number) => new Date(Date.now() + n * 86_400_000 + 9 * 3600_000).toISOString().slice(0, 10);

// 없으면 놓치는 실수: 마감 도구를 다시 부를 때 같은 기억이 두 번 저장되거나, 고친 내용이 새 줄로 쌓이거나, 뺀 처리가 그대로 남거나(대체한 옛 기억도 죽은 채),
// 처리 하나가 틀려 나머지까지 안 되거나, handled가 key로 저장한 것을 "이 턴에 저장 안 함"으로 거절한다.
test('memory actions: run at the call; the same key is skipped, a changed one rewritten in its row, a dropped one taken back; one failing is refused alone', async () => {
  const store = testStore();
  const at = new Date().toISOString();
  writeOpenQuestionState(store, { lastLogId: 0, open: ['B'], defs: { B: { text: 'B. 결과를 어디에 둘까요? 1. 노트 폴더 (추천) 2. 기억에만 3. 기타 (직접 입력)', session: 's', at, name: '저장 위치' } } });
  const old = store.remember({ kind: 'decision', content: '결과는 기억에만 둔다.', tags: ['비서', '저장 위치'] }).id;
  const turn = startTurn(store, 'mem', 'b1');
  const block = turnNotice(store, 'mem', 'b1');
  assert.equal(turnIdIn(block), turn.id);
  const answer = (memory: ComposeInput['memory'], handled: ComposeInput['handled'] = [{ item: 1, saved: ['k1'] }]) => withMemory(store, { turn: turn.id, user_words: undefined, memory, handled });
  const k1 = { key: 'k1', remember: { kind: 'decision' as const, content: '결과는 노트 폴더에 두기로 정함.', tags: ['비서', '저장 위치'], supersedes: [old] } };
  const first = await answer([k1]);
  assert.ok(first.ok, first.text);
  const id = readTurn(store, turn.id)!.memory!.k1.made!;
  assert.match(first.text, new RegExp(`기억 처리\\(이 호출에서 실행\\):\\n- k1 기억 #${id} 저장 · 무효 처리 #${old}`));
  assert.equal(quoteOf(store, id)?.quote, 'b1', "a user answer's decision without a quote takes the answer's words");
  assert.ok(first.saved.includes(id), 'what was saved goes to the near to-dos');
  // The same key and fields: skipped, nothing saved twice.
  const max = store.maxMemoryId();
  const again = await answer([k1]);
  assert.ok(again.ok, again.text);
  assert.match(again.text, /k1 그대로/);
  assert.equal(store.maxMemoryId(), max);
  // Changed words, and the old memory no longer replaced: the same row written again, the old one live again.
  const rewritten = await answer([{ key: 'k1', remember: { ...k1.remember, content: '결과는 노트 폴더의 비서 칸에 두기로 정함.', supersedes: [] } }]);
  assert.ok(rewritten.ok, rewritten.text);
  assert.match(rewritten.text, new RegExp(`k1 기억 #${id} 고쳐 씀 · 되살림 #${old}`));
  assert.equal(store.getMemory(id)?.content, '결과는 노트 폴더의 비서 칸에 두기로 정함.');
  assert.equal(store.getMemory(old)?.valid_to, null);
  assert.equal(store.maxMemoryId(), max, 'no new row');
  // A key handled names that saved nothing; a failing action is refused alone, the others run.
  const work = store.createWork({ title: '마감 도구 시험' }).work.id;
  const bad = await answer(
    [
      { key: 'k1', remember: { ...k1.remember, content: '결과는 노트 폴더의 비서 칸에 두기로 정함.', supersedes: [] } },
      { key: 'g1', agenda: { id: work, on: true } },
      { key: 't1', task: { id: work, status: '진행' } },
      { key: 'f1', forget: { id: 900999, reason: '없는 기억' } },
      { key: 'w1', remember: { kind: 'fact', content: 'B1로 답함.', tags: ['비서', '시험'] } },
    ],
    [{ item: 1, saved: ['k9'] }],
  );
  assert.equal(bad.ok, false);
  assert.match(bad.text, /\[JSON\] memory f1\(forget\) 처리 못 함: #900999: 없거나 이미 무효 처리된 기억/);
  assert.match(bad.text, /memory w1\(remember\) 처리 못 함: content에 뜻 모를 말/);
  assert.match(bad.text, /key "k9"로 저장한 기억이 없다/);
  assert.match(bad.text, new RegExp(`기억 처리\\(실행됨[^]*g1 업무 #${work} 마감 도구 시험 주요 현안 올림[^]*t1 업무 #${work} \\[진행\\] 마감 도구 시험`));
  assert.ok(store.mainAgenda().some((r) => r.id === work), 'the agenda action ran though the call was refused');
  assert.equal(store.getWork(work)?.status, '진행');
  // Keys left out: the memory ends (not deleted), the work goes back to what it was before each key (off the main agenda, 할 일).
  const dropped = await answer([], [{ item: 1, not_saved: { kind: 'one_off', why: '시험' } }]);
  assert.ok(dropped.ok, dropped.text);
  assert.match(dropped.text, new RegExp(`k1 무름: 기억 #${id} 무효 처리`));
  assert.match(dropped.text, new RegExp(`g1 무름: 업무 #${work} 주요 현안 되돌림\\(내림\\)`));
  assert.match(dropped.text, new RegExp(`t1 무름: 업무 #${work} 되돌림\\(할 일\\)`));
  assert.notEqual(store.getMemory(id)?.valid_to, null);
  assert.ok(!store.mainAgenda().some((r) => r.id === work));
  assert.equal(store.getWork(work)?.status, '할 일');
  assert.deepEqual(readTurn(store, turn.id)!.memory, {});
  // A decision whose quote is not in this turn's words is refused (one from an earlier turn names its row).
  const quoted = await answer([{ key: 'q1', remember: { kind: 'decision', content: '결과는 노트 폴더에 둔다.', tags: ['비서', '저장 위치'], quote: '노트 폴더로 해 줘' } }], [{ item: 1, saved: ['q1'] }]);
  assert.match(quoted.text, /memory q1\(remember\) 처리 못 함: quote "노트 폴더로 해 줘"가 이번 턴의 사용자 말에 글자 그대로 없다/);
  // A direct composeAnswer call cannot carry memory actions it would not run.
  assert.equal(composeAnswer(store, { ...BASE, turn: turn.id, memory: [k1] } as ComposeInput, memDeps).ok, false);
});

// 없으면 놓치는 실수: 할 일 항목을 memory 처리로 했는데 handled 대조가 통과시키지 않거나(또는 다른 항목의 처리를 key로 대도 통과), 뺀 다시 볼 날·알림 확인이 되돌아가지 않는다.
test('memory actions: a handled item names the key it was done by; review and notice ack are taken back with their key', async () => {
  const store = testStore();
  const todo = store.remember({ kind: 'action', content: '소개 페이지 문구를 다시 본다.', tags: ['비서', '할 일'] }).id;
  store.setAction(todo, { owner: 'secretary', condition: { kind: 'text', value: '문구 받음' }, by: 'secretary' });
  const before = store.getAction(todo)!.review_at;
  const notice = store.addNotice({ kind: 'notify', source: 'test', title: '새 버전', body: '본문', needsAck: true }).notice.id;
  const turn = startTurn(store, 'hk', '정리해 줘');
  const { addTurnItems } = await import('../src/answer-compose/turns.ts');
  addTurnItems(store, turn.id, [
    { kind: 'todo-due', key: `todo:${todo}`, text: `#${todo} 다시 볼 날`, ref: todo },
    { kind: 'notice', key: `notice:${notice}`, text: `#${notice} 새 버전`, ref: notice },
  ]);
  const review = plusDays(5);
  const memory: ComposeInput['memory'] = [
    { key: 'r1', todo_review: { id: todo, review } },
    { key: 'n1', notice_ack: { id: notice } },
  ];
  const wrong = await withMemory(store, { turn: turn.id, memory, handled: [{ item: 1, do: 'review', key: 'n1' }, { item: 2, do: 'ack', key: 'n1' }] });
  assert.equal(wrong.ok, false);
  assert.match(wrong.text, /review는 todo_review 처리로 한다\(key "n1"는 notice_ack\)/);
  const r = await withMemory(store, { turn: turn.id, memory, handled: [{ item: 1, do: 'review', key: 'r1' }, { item: 2, do: 'ack', key: 'n1' }] });
  assert.ok(r.ok, r.text);
  assert.equal(store.getAction(todo)?.review_at, review);
  assert.equal(store.getNotice(notice)?.status, 'acked');
  const back = await withMemory(store, { turn: turn.id, memory: [], handled: [{ item: 1, do: 'later', why: '내일 본다' }, { item: 2, do: 'told' }] });
  assert.ok(back.ok, back.text);
  assert.equal(store.getAction(todo)?.review_at, before, 'the review date as it was');
  assert.notEqual(store.getNotice(notice)?.status, 'acked');
  // Without a turn (a CLI with no hooks) the actions run and nothing is kept.
  const loose = await composeWithMemory(store, { ...BASE, memory: [{ key: 'x1', remember: { kind: 'fact', content: '마감 도구 시험용 사실이다.', tags: ['비서', '시험'] } }] } as ComposeInput, memDeps);
  assert.ok(loose.ok, loose.text);
  assert.match(loose.text, /x1 기억 #\d+ 저장/);
});

// 없으면 놓치는 실수: 마감 도구로 저장한 결정이 그 결정을 말한 줄(끼어든 말 포함)이 아니라 턴의 마지막 사용자 줄에 이어지거나, Stop이 돌지 않은 턴의 기억이 끝내 근거 대화 없이 남는다.
test('memory links: the Stop hook puts a memory on the row its quote or answer stands in, a word typed during the turn too; a turn whose Stop never ran is done later', async () => {
  const store = testStore();
  const turn = startTurn(store, 'ln', '정리해 줘');
  startTurn(store, 'ln', '그리고 토큰이 좀 더 들더라도 이번에 다 넣자');
  const r = await withMemory(store, {
    turn: turn.id,
    user_words: { saved: ['d1', 'f1'] },
    memory: [
      { key: 'd1', remember: { kind: 'decision', content: '마감 도구 2단계는 토큰이 더 들어도 한 번에 넣기로 정함.', tags: ['비서', '마감 도구'], quote: '토큰이 좀 더 들더라도' } },
      { key: 'f1', remember: { kind: 'fact', content: '마감 도구 시험 세션은 정리부터 시작했다.', tags: ['비서', '시험'] } },
    ],
  });
  assert.ok(r.ok, r.text);
  const [decision, fact] = ['d1', 'f1'].map((k) => readTurn(store, turn.id)!.memory![k].made!);
  // The Stop hook logs the rows (the prompt, then the words typed during the turn), then the memories go on them.
  say(store, 'ln', 'user', '정리해 줘');
  say(store, 'ln', 'user', '[끼어든 말] 그리고 토큰이 좀 더 들더라도 이번에 다 넣자');
  const [prompt, queued] = store.sessionTail('ln', 2, 'user').map((x) => x.id);
  flushAnswerReasons(store, 'ln');
  assert.equal(store.getMemory(decision)?.source_log_id, queued, 'the row its quote stands in');
  assert.equal(quoteOf(store, decision)?.status, 'found');
  assert.equal(store.getMemory(fact)?.source_log_id, prompt, "no quote: the turn's prompt");
  closeTurn(store, 'ln');
  // A turn whose Stop never ran: left while it is live; later, once its rows are logged, done.
  const left = startTurn(store, 'lf', '이것도 기억해 줘');
  const l = await withMemory(store, { turn: left.id, user_words: { saved: ['n1'] }, memory: [{ key: 'n1', remember: { kind: 'note', content: '마감 도구 시험의 늦은 턴 기억이다.', tags: ['비서', '시험'] } }] });
  assert.ok(l.ok, l.text);
  const late = readTurn(store, left.id)!.memory!.n1.made!;
  flushLeftTurns(store);
  assert.equal(store.getMemory(late)?.source_log_id, null, 'a live turn is left to its own Stop');
  say(store, 'lf', 'user', '이것도 기억해 줘');
  assert.equal(flushLeftTurns(store, Date.now() + 3 * 3600_000), 1);
  assert.equal(store.getMemory(late)?.source_log_id, store.sessionTail('lf', 1, 'user')[0].id);
  assert.equal(flushLeftTurns(store, Date.now() + 3 * 3600_000), 0, 'done once');
});

// 없으면 놓치는 실수: 기타(직접 입력) 답("b - …")을 saved나 되물음이 아닌 까닭으로 처리해도 그 질문이 남은 질문 단계에 계속 남거나,
// 되물음(question_back)으로 처리한 숫자 선택 답이 남은 질문에서 빠진다.
test('user answers: handled closes a question by words or pick unless it asked back; the next answer leaves it out', () => {
  const store = testStore();
  const at = new Date().toISOString();
  const def = (l: string, name: string) => ({ text: `${l}. ${name}을 바꿀까요? 1. 예 2. 아니오 3. 기타 (직접 입력)`, session: 's1', at, name, logId: 900001 + 'ABCDE'.indexOf(l) });
  writeOpenQuestionState(store, { lastLogId: 0, open: ['A', 'B', 'C', 'D', 'E'], defs: { A: def('A', '색'), B: def('B', '표시 칸'), C: def('C', '이름'), D: def('D', '글꼴'), E: def('E', '순서') } });
  const words = 'a1 d2\nb - 1번이면 너무 많아지니 따로 컬럼을 두자\nc - 그게 무슨 뜻이에요?\ne - 이번만 그렇게 해';
  const block = turnNotice(store, 'hc', words);
  const n = (re: RegExp) => Number(new RegExp(`(\\d+)\\. \\[사용자 답\\] ${re.source}`).exec(block)?.[1]);
  const id = turnIdIn(block);
  const memory = [{ key: 'b-col', remember: { kind: 'decision' as const, content: '표시 칸은 1번 대신 따로 컬럼을 둔다.', tags: ['비서', '표시 칸'] } }];
  return composeWithMemory(store, {
    ...BASE,
    turn: id,
    user_words: undefined,
    memory,
    handled: [
      { item: n(/A1/), not_saved: { kind: 'one_off', why: '이번 색만' } },
      { item: n(/D2/), not_saved: { kind: 'question_back', why: '고른 뒤 다른 안을 물음' } },
      { item: n(/B → 기타/), saved: ['b-col'] },
      { item: n(/C → 기타/), not_saved: { kind: 'question_back', why: '뜻을 되물음' } },
      { item: n(/E → 기타/), not_saved: { kind: 'one_off', why: '이번만' } },
    ],
  } as ComposeInput, { ...deps, search: null }).then((r) => {
    assert.ok(r.ok, r.text);
    assert.match(r.text, /다음 행동 및 순서 1번: 남은 질문에 답해 주세요: C\(이름\), D\(글꼴\)$/m);
    // Saved words close it without settled; asked-back words and an asked-back pick stay.
    assert.ok(!/남은 질문에 답해 주세요:[^\n]*B\(/.test(r.text));
    // The Stop hook: the questions handled closed by words close as answered on the user's row, so a to-do waiting on
    // them is met; the ones asked back stay open.
    say(store, 'hc', 'user', words);
    const row = store.sessionTail('hc', 1, 'user')[0].id;
    say(store, 'hc', 'assistant', '결론이에요.\n\n다음 행동 및 순서:\n1. 남은 질문에 답해 주세요: C(이름), D(글꼴)');
    const rows = handledAnswerRows(store, 'hc');
    assert.deepEqual(rows, { A: row, B: row, E: row });
    assert.deepEqual(askedBackOfTurn(store, 'hc').sort(), ['C', 'D']);
    updateOpenQuestions(store, 'hc', Date.now(), {}, rows, askedBackOfTurn(store, 'hc'));
    const closed = store.db.prepare("SELECT label, close_reason, answered_log_id FROM session_questions WHERE state = 'closed' ORDER BY label").all() as Array<{ label: string; close_reason: string; answered_log_id: number | null }>;
    assert.deepEqual(closed.map((c) => [c.label, c.close_reason, c.answered_log_id]), [['A', 'answered', row], ['B', 'answered', row], ['E', 'answered', row]]);
    assert.deepEqual(readOpenQuestionState(store)!.open, ['C', 'D']);
    assert.equal(questionAnswered(store, '900002:B'), true, 'a "question answered" condition on B is met');
    assert.equal(questionAnswered(store, '900003:C'), false);
  });
});

// 없으면 놓치는 실수: 사용자가 말로 답한 열린 질문을 비서가 닫지 않고 넘어가도 마감 도구가 통과시켜 질문이 계속 남거나, 턴 안내에 판단할 열린 질문이
// 안 보이거나(사용자 답 항목과 겹치거나), 보류한 질문이 비서 할 일로 남지 않거나 다시 부를 때 두 번 저장되거나, 닫거나 보류한 질문이 남은 질문 단계에 남는다.
test('open questions: each one open at the turn\'s start is kept, closed or deferred; a defer saves a to-do; only kept ones stay', async () => {
  const store = testStore();
  say(store, 'oq', 'assistant', 'A. 알림 시각을 바꿀까요?\n1. 예\n2. 아니오');
  const asked = store.sessionTail('oq', 1, 'assistant')[0].id;
  const at = new Date().toISOString();
  const def = (l: string, text: string, name: string) => ({ text: `${l}. ${text} 1. 예 2. 아니오 3. 기타 (직접 입력)`, session: 'oq', at, logId: asked, name });
  writeOpenQuestionState(store, {
    lastLogId: asked,
    open: ['A', 'B', 'C', 'D', 'E'],
    defs: { A: def('A', '알림 시각을 바꿀까요?', '알림 시각'), B: def('B', '색을 바꿀까요?', '색'), C: def('C', '이름을 바꿀까요?', '이름'), D: def('D', '글꼴을 바꿀까요?', '글꼴'), E: def('E', '순서를 바꿀까요?', '순서') },
  });
  store.setJson('question_labels:oq', { next: 5 });
  // The turn's block lists the open questions to judge, less the one the user picked (a user-answer item already).
  const block = turnNotice(store, 'oq', 'b1');
  assert.match(block, /열린 질문\(4개[^\n]*open_questions[^\n]*keep[^\n]*close[^\n]*defer/);
  assert.match(block, new RegExp(`- A\\(#${asked}에서 물음\\) 알림 시각을 바꿀까요\\?\\n- C`));
  assert.ok(!/^- B/m.test(block), 'B is the user-answer item, not listed twice');
  const id = turnIdIn(block);
  const item = Number(/(\d+)\. \[사용자 답\] B1/.exec(block)?.[1]);
  const reask = { label: 'E', short: '순서', text: '순서를 바꿀까요', origin: 'secretary' as const, options: [{ text: '예' }, { text: '아니오' }] };
  const base = { ...BASE, turn: id, user_words: undefined, handled: [{ item, not_saved: { kind: 'one_off' as const, why: '이번 색만' } }], questions: [reask] } as ComposeInput;
  const call = (open_questions?: ComposeInput['open_questions'], extra: Partial<ComposeInput> = {}) => composeWithMemory(store, { ...base, ...(open_questions ? { open_questions } : {}), ...extra } as ComposeInput, { ...deps, search: null });
  // None judged: refused with the missing ones' labels, rows and sentences (E is asked again, B answered: neither needed).
  const missing = await call();
  assert.equal(missing.ok, false);
  assert.match(missing.text, new RegExp(`\\[JSON\\] 열린 질문 3개의 판단이 빠졌다: A\\(#${asked}에서 물음\\) 알림 시각을 바꿀까요\\? / C[^\\n]* / D`));
  assert.ok(!/빠졌다:[^\n]*(?:B|E)\(#/.test(missing.text));
  // A defer names its condition; a closed question is not asked again in the same answer; only open labels.
  const keepA = { label: 'A', do: 'keep' as const, why: '아직 답을 기다림' };
  const closeC = { label: 'C', do: 'close' as const, why: '사용자가 말로 답함' };
  const deferD = { label: 'D', do: 'defer' as const, why: '지금 일과 이어지지 않음', condition: '글꼴 작업을 다시 시작할 때' };
  assert.match((await call([keepA, closeC, { label: 'D', do: 'defer', why: '나중' }])).text, /open_questions\[2\]\(D\): defer\(보류\)에는 condition/);
  assert.match((await call([keepA, closeC, deferD, { label: 'E', do: 'close', why: '필요 없음' }])).text, /E을 닫는다면서 같은 답의 questions에서 다시 묻는다/);
  assert.match((await call([keepA, closeC, deferD, { label: 'Q', do: 'close', why: '필요 없음' }])).text, /Q은 열린 질문이 아니다/);
  // Judged: passes; D's to-do is saved once (a call made again skips it); only A (kept) and E (asked again) remain.
  const ok = await call([keepA, closeC, deferD]);
  assert.ok(ok.ok, ok.text);
  assert.match(ok.text, /다음 행동 및 순서 1번: 남은 질문에 답해 주세요: A\(알림 시각\), E\(순서\)$/m);
  // Saved on the first call that deferred D (memory actions run before the checks, a refused call too), once.
  const made = readTurn(store, id)!.memory!['defer-question:D'].made!;
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM memories WHERE kind = 'action'").get()!.n, 1);
  const memory = store.getMemory(made)!;
  assert.equal(memory.kind, 'action');
  assert.match(memory.content, new RegExp(`글꼴을 바꿀까요\\?[^]*#${asked}[^]*알파벳 D[^]*글꼴 작업을 다시 시작할 때[^]*지금 일과 이어지지 않음`));
  const action = store.getAction(made)!;
  assert.deepEqual([action.owner, action.cond_kind, action.cond_value], ['secretary', 'text', '글꼴 작업을 다시 시작할 때']);
  const again = await call([keepA, closeC, deferD]);
  assert.ok(again.ok && /defer-question:D 그대로/.test(again.text), again.text);
  // The defer taken back (kept on the next call): its to-do ends, and D stays in the remaining step.
  const kept = await call([keepA, closeC, { label: 'D', do: 'keep', why: '다시 보니 지금 필요함' }]);
  assert.ok(kept.ok, kept.text);
  assert.notEqual(store.getMemory(made)!.valid_to, null);
  assert.match(kept.text, /남은 질문에 답해 주세요: A\(알림 시각\), D\(글꼴\), E\(순서\)$/m);
  // An answer file with the old settled field (no field of the schema now) is read with it as a close, not refused.
  const parsed = parseComposeInput({ ...base, open_questions: [keepA, deferD], settled: [{ label: 'C', why: '말로 답함' }] });
  assert.ok(parsed.success, JSON.stringify(parsed));
  const legacy = await composeWithMemory(store, parsed.data, { ...deps, search: null });
  assert.ok(legacy.ok, legacy.text);
  assert.match(legacy.text, /남은 질문에 답해 주세요: A\(알림 시각\), E\(순서\)$/m);
});

// 없으면 놓치는 실수: 되물음(question_back)으로 처리한 숫자 선택 답("d2")을 Stop 훅이 답으로 읽어, 남은 질문 단계가 없는 답 뒤에 그 질문이 answered로 닫힌다.
test('a pick the pass handled as asked back does not close its question as answered', () => {
  const run = (askedBack: string[]) => {
    const store = testStore();
    writeOpenQuestionState(store, { lastLogId: 0, open: ['D'], defs: { D: { text: 'D. 글꼴을 바꿀까요? 1. 예 2. 아니오', session: 'qb', at: new Date().toISOString(), logId: 900004 } } });
    say(store, 'qb', 'user', 'd2');
    // No closing list: the earlier questions stay, less those the user answered.
    say(store, 'qb', 'assistant', '2번이면 무엇이 달라지는지 먼저 설명할게요.');
    updateOpenQuestions(store, 'qb', Date.now(), {}, {}, askedBack);
    return readOpenQuestionState(store)!;
  };
  assert.deepEqual(run(['D']).open, ['D']);
  assert.equal(run([]).closed?.D?.reason, 'answered', 'a pick not asked back still answers');
});

// 없으면 놓치는 실수: 통과한 질문의 선택지를 남은 질문 표에 남기지 않아, 다음 턴 "b1"을 답 글에서 다시 짐작하다가 선택지를 못 찾는다.
test('question shapes: the Stop hook keeps a passed question with its options; a later pick reads them first', async () => {
  const store = testStore();
  const kept = store.remember({ kind: 'fact', content: '노트 폴더가 있다.', tags: ['비서', '노트'] }).id;
  const turn = startTurn(store, 'qs', '어디에 둘까?');
  const r = composeAnswer(store, {
    ...BASE,
    turn: turn.id,
    questions: [{ short: '저장 위치', text: '결과를 어디에 둘까요', origin: 'secretary', options: [{ text: '노트 폴더', recommended: true, basis: { kind: 'checked', text: '노트 폴더가 있다', sources: [{ memory: kept }] } }, { text: '기억에만' }] }],
  } as ComposeInput, deps);
  assert.ok(r.ok, r.text);
  const shapes = questionShapes(store, 'qs');
  assert.deepEqual(shapes.A, { label: 'A', short: '저장 위치', text: '결과를 어디에 둘까요', options: ['노트 폴더', '기억에만'], recommended: 1, origin: 'secretary' });
  // The answer as written: the block's options on one line (they cannot be read from it), the shape still kept.
  say(store, 'qs', 'assistant', '결론이에요.\n\nA. 결과를 어디에 둘까요? 노트 폴더 아니면 기억에만\n\n다음 행동 및 순서:\n1. 남은 질문에 답해 주세요: A(저장 위치)');
  updateOpenQuestions(store, 'qs', Date.now(), shapes);
  const row = store.db.prepare("SELECT options FROM session_questions WHERE label = 'A' AND state = 'open'").get() as { options: string | null };
  assert.equal(JSON.parse(row.options ?? '{}').options[1], '기억에만');
  const def = readOpenQuestionState(store)!.defs.A;
  assert.deepEqual(optionsFor(store, 'A', def), ['노트 폴더', '기억에만', '기타 (직접 입력)']);
});

// 없으면 놓치는 실수: 결과물 폴더 값이 빈 채 들어오면(시험·미리보기) 경로 검사가 TypeError로 마감 도구 전체를 멈춘다.
test('paths: an empty results folder skips the path checks instead of throwing', () => {
  assert.deepEqual(checkPaths('본문 C:\\a\\b.md\n```\nC:\\a\\b.md\n```', { aiRoot: null as unknown as string, otherPcRoot: 'Y:\\r', phoneRoot: 'https://pc.example.ts.net/share/r' }), []);
  const store = testStore();
  const r = composeAnswer(store, { ...BASE, sections: [{ blocks: [{ p: 'C:\\a\\b.md에 두었어요.' }] }], paths: [{ name: '결과', path: 'C:\\a\\b.md' }] } as ComposeInput, { roots: { aiRoot: '' as string, otherPcRoot: null, phoneRoot: null, secretaryDir: null } });
  assert.ok(r.ok, r.text);
});

// 없으면 놓치는 실수: 답의 섹션 제목이 질문 알파벳으로 시작하면("**D. …**") 그 줄을 질문 줄로 잡아, 아래 실제 질문의 선택지·추천 근거 줄이 없다고 헛걸린다.
test('stop compare: a heading starting with a question\'s label is not taken for the question', () => {
  const input = { ...BASE, questions: [{ short: '저장 위치', text: '어디에 둘까요', origin: 'secretary', options: [{ text: '노트 폴더', recommended: true, basis: { kind: 'checked', text: '있음', sources: [{ seen: 't1' }] } }, { text: '기억에만' }] }] } as ComposeInput;
  const answer = '**결론이에요.**\n\n**D. 무엇이 남았는지**\n\n설명이에요.\n\nD. 어디에 둘까요?\n1. 노트 폴더 (추천)\n   > 근거: 있음\n2. 기억에만\n3. 기타 (직접 입력)\n\n다음 행동 및 순서:\n1. 남은 질문에 답해 주세요: D(저장 위치)';
  assert.deepEqual(missingFromAnswer(answer, input, ['D'], ['D(저장 위치)']), []);
});


// 없으면 놓치는 실수: 글 칸에 앞 질문 알파벳을 뜻 없이 써도("A로 정하셨어요", "A1대로") 알림이 없거나, 아무 대문자 낱말(API·PC)·경로·따옴표 속
// 사용자 말·"Plan B"를 질문 알파벳으로 잡아 헛알림을 낸다.
test('bare labels: an earlier question named without its meaning warns; other capitals, paths, quotes and a label once explained do not', async () => {
  const { bareLabels } = await import('../src/answer-compose/checks.ts');
  const names = { A: '알림 시각', B: '', AU: '저장 위치' };
  const at = (text: string) => bareLabels([{ at: 'p', text }], names).map((b) => b.label);
  assert.deepEqual(at('A로 정하셨어요. AU2대로 할게요.'), ['A', 'AU2']);
  assert.deepEqual(at('A(알림 시각)로 정하셨고, A대로 바꿨어요.'), [], 'explained once, then free');
  assert.deepEqual(at('A1(저녁 8시)로 고르셨어요.'), []);
  assert.deepEqual(at('API와 PC, C 드라이브, `A` 코드, 사용자 말 "a1 B2", Plan B, A/B 시험, B안, C:\\a 경로, 옛 A'), []);
  assert.deepEqual(at('Q로 하자'), [], 'only the labels given');
  // A two-letter label that is also a common English abbreviation is read as the abbreviation unless a pick number follows.
  const twoLetter = (text: string) => bareLabels([{ at: 'p', text }], { AI: '모델', PC: '기기' }).map((b) => b.label);
  assert.deepEqual(twoLetter('AI로 정리하고 PC에서 열어요'), []);
  assert.deepEqual(twoLetter('AI2로 고르셨어요'), ['AI2']);
  // Through the tool: the open questions and the user's answers are the labels looked for; warned, not refused.
  const store = testStore();
  writeOpenQuestionState(store, { lastLogId: 0, open: ['A'], defs: { A: { text: 'A. 알림 시각을 바꿀까요?', session: 'b1', at: new Date().toISOString(), name: '알림 시각' } } });
  const turn = startTurn(store, 'b1', '확인해 줘');
  const keepA = [{ label: 'A', do: 'keep' as const, why: '답을 기다림' }];
  const r = compose(store, { turn: turn.id, open_questions: keepA, sections: [{ blocks: [{ p: 'A는 그대로 둘게요.' }] }] });
  assert.ok(r.ok, r.text);
  assert.match(r.text, /알림:[^]*\[JSON\] 글 칸에 질문 알파벳을 뜻 없이 썼다: s1\.1 "A는 그대로[^"]*"[^\n]*"A\(알림 시각\)"/);
  const fine = compose(store, { turn: turn.id, open_questions: keepA, sections: [{ blocks: [{ p: 'A(알림 시각)는 그대로 둘게요.' }] }] });
  assert.ok(fine.ok && !/뜻 없이/.test(fine.text), fine.ok ? fine.text : '');
});

// 없으면 놓치는 실수: 통과 글에 추천 근거·확인함 주장의 출처 원문이 붙지 않거나(비서가 원문을 다시 보지 않음), 대화에 이미 있는 도구 결과를 여러 줄 다시 싣거나, 무효 기억을 근거로 쓴 것이 드러나지 않거나,
// 같은 출처가 여러 번 붙거나, 거절 글에도 붙어 회전마다 길어지거나, 80줄 한도를 넘는다.
test('source quotes: a pass ends with each source\'s own words beside its claims, once each, within the limit; a refusal has none', async () => {
  const { sourceQuotes, QUOTE_LINES_TOTAL } = await import('../src/answer-compose/source-quotes.ts');
  const { EvidenceIndex } = await import('../src/answer-compose/evidence.ts');
  const { seenList } = await import('../src/answer-compose/seen-list.ts');
  const store = testStore();
  const old = store.remember({ kind: 'fact', content: '알림은 아침 9시에 온다.', tags: ['비서', '알림'] }).id;
  const now = store.remember({ kind: 'fact', content: '알림은 저녁 8시에 온다.', tags: ['비서', '알림'], supersedes: [old] }).id;
  say(store, 'q1', 'user', '알림 시각은 저녁 8시가 좋아요. 그리고 나머지는 그대로 두세요.');
  const row = (store.db.prepare('SELECT max(id) AS id FROM raw_log').get() as { id: number }).id;
  const dir = tempDir('compose-quotes-');
  const transcript = path.join(dir, 't.jsonl');
  const file = path.join(dir, 'a.ts');
  fs.writeFileSync(file, 'x');
  const use = (id: string, name: string, input: object) => line({ type: 'assistant', uuid: `a-${id}`, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
  const result = (id: string, content: string) => line({ type: 'user', uuid: `r-${id}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } });
  fs.writeFileSync(
    transcript,
    [
      line({ type: 'user', uuid: 'u1', message: { role: 'user', content: '알림 시각은 저녁 8시가 좋아요. 그리고 나머지는 그대로 두세요.' } }),
      use('k1', 'Read', { file_path: file, offset: 10, limit: 30 }),
      result('k1', Array.from({ length: 30 }, (_, i) => `${10 + i}\t내용 ${10 + i}`).join('\n')),
      use('k2', 'PowerShell', { command: 'git log --oneline -1' }),
      result('k2', 'abc1234 알림 시각 고침'),
      use('k3', 'mcp__secretary__recall', { query: '알림' }),
      result('k3', `#${old} fact(비서) 알림은 아침 9시에 온다.\n#${now} fact(비서) 알림은 저녁 8시에 온다.`),
      use('k4', 'mcp__secretary__search_log', { log_id: row }),
      result('k4', `[#${row} user] 알림 시각은 저녁 8시가 좋아요.`),
    ].join('\n') + '\n',
  );
  const turn = startTurn(store, 'q1', '알림 시각은 저녁 8시가 좋아요. 그리고 나머지는 그대로 두세요.', transcript);
  const ask = {
    short: '알림 시각',
    text: '알림을 저녁 8시로 바꿀까요',
    origin: 'secretary' as const,
    options: [
      { text: '바꾼다', recommended: true as const, basis: { kind: 'checked' as const, text: '설정 12~14줄이 아침 9시예요', sources: [{ seen: 't1', lines: '12-14' }, { memory: old }, { user: '저녁 8시가 좋아요' }] } },
      { text: '둔다', basis: { kind: 'checked' as const, text: '커밋에 이미 반영', sources: [{ seen: 't2' }, { seen: 't1', lines: '12-14' }] } },
    ],
  };
  const input: Partial<ComposeInput> = {
    turn: turn.id,
    questions: [ask],
    sections: [{ blocks: [{ p: { text: '대화에서 그렇게 말씀하셨어요', sure: 'checked', sources: [{ log: row }, { memory: now }] } }] }],
    support: ['s1.1'],
    user_words: { not_saved: { kind: 'question_back', why: '질문으로 되물음' }, calendar: { not_event: '시각 설정 이야기' } },
  };
  const r = compose(store, input);
  assert.ok(r.ok, r.text);
  const part = r.text.slice(r.text.indexOf('근거 원문(비서만 봄'));
  assert.ok(part.length > 0 && r.text.trimEnd().endsWith(part.trimEnd()), 'at the end of the pass');
  // The recommendation's basis first; the lines its range names; an ended memory says what replaced it; the user's line; the row's start.
  const lines = part.split('\n');
  // A numbered source is only its pairs with the claims, by their place (the conversation holds the whole result).
  assert.equal(lines[1], '- [t1] 12~14줄 ← A 선택지 1 근거 · A 선택지 2 근거');
  assert.ok(!part.includes('내용 12') && !part.includes('a.ts'), 'no line or label of a numbered source');
  assert.match(part, new RegExp(`기억 #${old} ← [^\\n]*\\n    무효\\(대체 #${now}\\): 알림은 아침 9시에 온다\\.`));
  assert.match(part, /사용자 말 "저녁 8시가 좋아요" ← [^\n]*\n    알림 시각은 저녁 8시가 좋아요\. 그리고 나머지는/);
  assert.match(part, /^- \[t2\] ← A 선택지 2 근거$/m);
  assert.ok(!part.includes('abc1234'), 'a command source shows none of its output');
  // A memory, a row and the user's words keep their excerpt, and their claims by place and words (from 1: s1.1).
  assert.match(part, new RegExp(`대화 #${row} ← s1\\.1 "대화에서[^\\n]*\\n    \\[user\\] 알림 시각은 저녁 8시가`));
  assert.equal(part.split('[t1] 12~14줄').length - 1, 1, 'a source shown once');
  // A refusal carries none (fixed each round, it would grow every time).
  const refused = compose(store, { ...input, review: undefined });
  assert.ok(!refused.ok && !refused.text.includes('근거 원문'), refused.text);
  // A pass made again in the same turn quotes only the claims an earlier pass did not: a new or changed one.
  const again = compose(store, input);
  assert.ok(again.ok, again.text);
  assert.ok(!again.text.includes('근거 원문'), 'nothing new to quote: no part at all');
  const changed = compose(store, { ...input, sections: [{ blocks: [{ p: { text: '대화에서 저녁 8시라고 하셨어요', sure: 'checked', sources: [{ log: row }, { memory: now }] } }] }] });
  assert.ok(changed.ok, changed.text);
  assert.match(changed.text, /근거 원문\(새로 생기거나 바뀐 주장만, 앞 통과에서 본 2개는 뺌\):\n- 대화 #\d+ ← s1\.1 "대화에서 저녁 8시라고/);
  assert.ok(!changed.text.includes('[t1] 12~14줄'), 'the unchanged basis is not quoted again');
  // Within the limit: many long sources end with how many were left.
  const list = seenList(fs.readFileSync(transcript, 'utf8').split('\n').filter(Boolean));
  const evidence = new EvidenceIndex({ list, injectedIds: new Set(), userTexts: [] });
  const many = { ...BASE, sections: [{ blocks: Array.from({ length: 120 }, (_, i) => ({ p: { text: `주장 ${i}`, sure: 'checked' as const, sources: [{ seen: 't1', lines: `${10 + i}-${21 + i}` }] } })) }] } as ComposeInput;
  const q = sourceQuotes(many, [], { evidence, memory: () => undefined, log: () => undefined });
  assert.ok(q.length - 1 <= QUOTE_LINES_TOTAL, String(q.length));
  assert.match(q.at(-1)!, /^- 더 있음 \d+개/);
});

// 없으면 놓치는 실수: 기다리기·이어서 할 단계가 장부에 없거나 끝난 업무를 가리키고, 보고를 전하는 답이 그 업무를 고치지 않고, 맡긴 업무가 보고 확인 없이
// 완료되고, 감시 프로그램이 쓴 업무 이력이 처리할 것에 오르지 않거나 처리해도 처리 전으로 남는다.
test('works: waits and continued steps name an open work, a relay deals with its work, completion only with its relay, program rows are turn items', async () => {
  const store = testStore();
  const open = store.createWork({ title: '소개 페이지', executor: '업무 세션', status: '진행' }).work.id;
  const done = store.createWork({ title: '끝난 일', executor: '비서', status: '완료', evidence: '대화 #900001' }).work.id;
  const turn = startTurn(store, 'w1', '어떻게 됐어?');
  const at = (input: Partial<ComposeInput>) => compose(store, { turn: turn.id, ...input });
  assert.match(at({ next: { steps: [{ text: '기다리기', wait: { work: 900999 } }] } }).text, /업무 #900999이 업무 장부에 없다\. create_work로 먼저 적고/);
  assert.match(at({ next: { steps: [{ text: '기다리기', wait: { work: done } }] } }).text, /이미 완료다/);
  assert.match(at({ next: { steps: [{ text: '답해 주시면 이어 갈게요', kind: 'continue' }] } }).text, /kind continue\)에는 그 업무 번호\(work\)/);
  const cont = at({ next: { steps: [{ text: '시안 보고 답해 주기', kind: 'continue', work: open }] } });
  assert.ok(cont.ok, cont.text);
  assert.ok(cont.text.includes(`다루는 업무:\n  - 업무${open}(소개 페이지) [진행]`) || cont.text.includes(`다루는 업무:\n- 업무${open}(소개 페이지) [진행]`), cont.text);
  assert.match(at({ next: { steps: [{ text: '다음 턴에 이어서 정리할게요' }] } }).text, /알림[^]*kind "continue"와 그 업무 번호/);

  // A relayed report names its work, and the same call deals with it.
  const relay = { from: 'work-session' as const, name: '소개 페이지', report_path: 'C:\\x\\REPORT.md', checked: [{ text: '보고서를 열어 봄', sure: 'checked' as const, sources: [{ log: 1 }] }] };
  const rv: Partial<ComposeInput> = { support: ['r1.c1'], review: { ...BASE.review, report_cross_checked: { ok: true, why: '보고서를 열어 봄' } } };
  assert.match(at({ ...rv, relay: [relay] }).text, /보고에는 그 업무 번호\(work\)를 넣는다/);
  assert.match(at({ ...rv, relay: [{ ...relay, work: open }] }).text, /보고의 업무 #\d+\(소개 페이지\) 처리가 없다/);

  // Completing a handed-off work: refused before anything changes unless the same call relays its report.
  const close = { key: 'k1', task: { id: open, status: '완료' as const, evidence: 'REPORT.md 확인', event: { kind: '보고' as const, text: '끝남' } } };
  const call = (input: Partial<ComposeInput>) => composeWithMemory(store, { ...BASE, turn: turn.id, ...rv, ...input } as ComposeInput, { ...deps, search: null });
  const early = await call({ memory: [close], support: undefined, review: BASE.review });
  assert.equal(early.ok, false);
  assert.match(early.text, /맡긴 업무라 완료는 비서가 보고를 확인한 뒤에만/);
  assert.equal(store.getWork(open)?.status, '진행');
  const closed = await call({ relay: [{ ...relay, work: open }], memory: [close] });
  assert.ok(closed.ok, closed.text);
  assert.equal(store.getWork(open)?.status, '완료');
  assert.ok(closed.text.includes('다루는 업무:') && !closed.text.includes('남은 업무('), closed.text);

  // A row a watcher wrote is an item of the turn's list until handled (put off: still waiting; told: handled).
  const asking = store.createWork({ title: '영상', executor: '업무 세션', status: '진행' }).work.id;
  store.updateWork(asking, { status: '사용자 차례' }, '감시 프로그램');
  assert.equal(store.unhandledWorkEvents().length, 1);
  const listed = (session: string) => {
    const items: TurnItemDraft[] = [];
    workEventsNotice(store, (i) => items.push(i));
    return turnNotice(store, session, '알림 왔어?', undefined, items);
  };
  assert.match(listed('w2'), new RegExp(`1\\. \\[업무 이력\\] 업무${asking}\\(영상\\) 상태 → 사용자 차례 \\(감시 프로그램, [^)]+\\) → told / ask / update / later`));
  const t2 = openTurn(store, 'w2')!;
  assert.match(compose(store, { turn: t2.id, handled: [{ item: 1, do: 'update' }] }).text, /update는 memory의 task/);
  assert.ok(compose(store, { turn: t2.id, handled: [{ item: 1, do: 'later', why: '답을 보낸 뒤 본다' }] }).ok);
  assert.equal(store.unhandledWorkEvents().length, 1, 'put off: still waiting');
  listed('w3');
  const t3 = openTurn(store, 'w3')!;
  assert.ok(compose(store, { turn: t3.id, handled: [{ item: 1, do: 'told' }] }).ok);
  assert.equal(store.unhandledWorkEvents().length, 0, 'told: handled');
});

// 없으면 놓치는 실수: 턴에서 마지막 열린 하위를 닫았는데(마감 도구 task로든 update_work로든) 상위 업무 상태를 아무도 정하지 않아 낡은 줄로 남거나,
// 상위 상태를 바꾸지 않은 task를 update로 받거나, 이미 닫힌 상위나 같은 턴에 상태를 고친 상위까지 처리할 것에 올린다.
test('children done: a work whose last open row closed this turn is a turn item, decided by a status change or kept with why', async () => {
  const store = testStore();
  const old = () => store.db.prepare("UPDATE work_events SET created_at = '2026-01-01T00:00:00.000Z'").run();
  const cafe = store.createWork({ title: '카페 열기', status: '진행' }, { steps: [{ title: '메뉴판', executor: '비서' }, { title: '간판', executor: '비서' }] });
  store.updateWork(cafe.steps[0].id, { status: '완료', evidence: '대화 #900001' });
  old();
  const turn = startTurn(store, 'cd1', '간판 끝났어');
  const call = (input: Partial<ComposeInput>) => composeWithMemory(store, { ...BASE, turn: turn.id, ...input } as ComposeInput, { ...deps, search: null });
  const close = { key: 'k1', task: { id: cafe.steps[1].id, status: '완료' as const, evidence: '대화 #900002' } };
  const first = await call({ memory: [close] });
  assert.equal(first.ok, false);
  assert.match(first.text, new RegExp(`\\[상위 업무\\] 업무${cafe.work.id}\\(카페 열기\\) \\[진행\\] 하위 2개가 모두 끝났다\\(완료 2\\)[^\\n]*→ update / keep`));
  assert.match((await call({ memory: [close], handled: [{ item: 1, do: 'keep' }] })).text, /그대로 둠\(why\)에는 why/);
  const noted = { key: 'k2', task: { id: cafe.work.id, event: { kind: '보고' as const, text: '하위가 다 끝남' } } };
  assert.match((await call({ memory: [close, noted], handled: [{ item: 1, do: 'update', key: 'k2' }] })).text, /상태를 바꾸지 않았다/);
  const defer = { key: 'k2', task: { id: cafe.work.id, status: '미룸' as const, condition: '개업일이 정해지면' } };
  const passed = await call({ memory: [close, defer], handled: [{ item: 1, do: 'update', key: 'k2' }] });
  assert.ok(passed.ok, passed.text);
  assert.equal(store.getWork(cafe.work.id)?.status, '미룸');

  // Closed by update_work (the same input as the tool): listed the same, kept with a reason.
  old();
  const move = store.createWork({ title: '이사', executor: '비서', status: '사용자 차례' }, { steps: [{ title: '계약', executor: '비서' }] });
  const t2 = startTurn(store, 'cd2', '계약은 안 하기로 했어');
  applyWorkUpdate(store, { id: move.steps[0].id, status: '취소', evidence: '대화 #900003' });
  assert.match(compose(store, { turn: t2.id }).text, new RegExp(`1\\. \\[상위 업무\\] 업무${move.work.id}\\(이사\\) \\[사용자 차례\\] 하위 1개가 모두 끝났다\\(취소 1\\)`));
  assert.ok(compose(store, { turn: t2.id, handled: [{ item: 1, do: 'keep', why: '다른 집을 찾는다' }] }).ok);

  // update with no key: passes once update_work changed the work above's status in this turn, refused before.
  old();
  const shop = store.createWork({ title: '가게', executor: '비서', status: '진행' }, { steps: [{ title: '간판', executor: '비서' }] });
  const t2b = startTurn(store, 'cd2b', '간판 됐어');
  applyWorkUpdate(store, { id: shop.steps[0].id, status: '완료', evidence: '대화 #900007' });
  assert.match(compose(store, { turn: t2b.id, handled: [{ item: 1, do: 'update' }] }).text, /update는 memory의 task/);
  applyWorkUpdate(store, { id: shop.work.id, status: '운영 중' });
  const viaTool = compose(store, { turn: t2b.id, handled: [{ item: 1, do: 'update' }] });
  assert.ok(viaTool.ok, viaTool.text);

  // A work above already closed, or its status changed in the same turn: not listed.
  old();
  const shut = store.createWork({ title: '정리', executor: '비서' }, { steps: [{ title: '하나', executor: '비서' }] });
  store.updateWork(shut.work.id, { status: '취소', evidence: '대화 #900004' });
  const live = store.createWork({ title: '블로그', executor: '비서', status: '진행' }, { steps: [{ title: '첫 글', executor: '비서' }] });
  old();
  const t3 = startTurn(store, 'cd3', '둘 다 끝');
  store.updateWork(live.work.id, { status: '운영 중' });
  store.updateWork(shut.steps[0].id, { status: '완료', evidence: '대화 #900005' });
  store.updateWork(live.steps[0].id, { status: '완료', evidence: '대화 #900006' });
  const r3 = compose(store, { turn: t3.id });
  assert.ok(r3.ok, r3.text);
  assert.deepEqual(readTurn(store, t3.id)?.items ?? [], []);
});
// ---- one table of rules for the answer tool and the Stop hook (answer-rules.ts) ------------------------------------------

// 없으면 놓치는 실수: 마감 도구가 쓰는 줄(추천 표시·근거 줄·비서 판단 줄·조건부 질문 줄)과 Stop 훅이 읽는 줄이 어긋나, 통과한 답을 그대로 써도
// Stop 훅이 근거 없는 추천·못 연 이유 없음·비서 판단 없음·딸린 질문·JSON과 어긋남으로 건다.
test('rules: what the pass renders, the Stop hook reads back as right, whatever the basis kind', async () => {
  const { renderAnswer } = await import('../src/answer-compose/render.ts');
  const { unbackedPicks, readBases, questionsWithoutJudgment, dependentQuestions, inventedWordsIn } = await import('../src/mistake-guards/answer-checks.ts');
  const input = {
    ...BASE,
    questions: [
      { short: '저장 위치', text: '어디에 둘까요', origin: 'report', judgment: { text: '담당자 추천과 같음', sources: [{ memory: 1 }] }, options: [{ text: '노트 폴더', recommended: true, basis: { kind: 'unable', what: { thing: '다른 PC 폴더' }, why: { kind: 'try_to_know', detail: '열어 봐야 안다' } } }, { text: '기억에만', basis: { kind: 'guess', no_source: '취향' } }] },
      { short: '이름', text: '이름은 무엇으로 할까요', origin: 'secretary', depends_on: { label: 'A', option: 1 }, options: [{ text: '날짜', recommended: true, basis: { kind: 'checked', text: '폴더가 날짜로 되어 있다', sources: [{ memory: 1 }] } }, { text: '주제' }] },
    ],
  } as ComposeInput;
  const md = renderAnswer(input, { labels: ['A', 'B'], remaining: [], roots: { aiRoot: AI, otherPcRoot: null, phoneRoot: null } });
  assert.match(md, /^B\(A가 1일 때만\)\. 이름은 무엇으로 할까요\?$/m);
  assert.deepEqual(unbackedPicks(md), []);
  assert.deepEqual(readBases(md), []);
  assert.deepEqual(questionsWithoutJudgment(md), ['B']);
  assert.deepEqual(dependentQuestions(md), []);
  assert.deepEqual(missingFromAnswer(md, input, ['A', 'B'], []), []);
  // The condition left off the line: compose-mismatch tells it.
  assert.deepEqual(missingFromAnswer(md.replace('B(A가 1일 때만).', 'B.'), input, ['A', 'B'], []), ['B의 조건 표시("B(A가 1일 때만)")']);
  // A made-up word in an unable basis's words: the pass warns as the Stop hook's deciding lines would catch.
  const store = testStore();
  const { addInventedWords } = await import('../src/mistake-guards/invented-words.ts');
  addInventedWords(store, ['자리표']);
  const withWord = { ...input, questions: [{ ...input.questions![0], options: [{ ...input.questions![0].options[0], basis: { kind: 'unable', what: { thing: '자리표 파일' }, why: { kind: 'try_to_know', detail: '열어 봐야 안다' } } }, input.questions![0].options[1]] }] } as ComposeInput;
  const r = composeAnswer(store, withWord, deps);
  assert.ok(r.ok, r.text);
  assert.match(r.text, /풀이 없는 지어낸 말이 있다: 자리표/);
  assert.deepEqual(inventedWordsIn(renderAnswer(withWord, { labels: ['A'], remaining: [], roots: { aiRoot: AI, otherPcRoot: null, phoneRoot: null } }), ['자리표']).map((w) => w.word), ['자리표']);
});

// ---- conditional questions (depends_on) -------------------------------------------------------------------------------

// 없으면 놓치는 실수: 다른 질문의 답에 기대는 질문을 같은 답에서 물을 때 조건을 칸으로 받지 않아, 글("A1이면")로만 기대거나 없는 질문·선택지를
// 조건으로 적어도 통과하고, 질문 줄에 조건이 빠져 사용자가 조건 없는 질문으로 읽는다.
test('conditional questions: depends_on names a question of the answer and its option; words leaning without it are refused', () => {
  const store = testStore();
  const a = { short: '저장 위치', text: '어디에 둘까요', origin: 'secretary' as const, options: [{ text: '노트 폴더' }, { text: '기억에만' }] };
  const b = { short: '이름', text: '이름은 무엇으로 할까요', origin: 'secretary' as const, options: [{ text: '날짜' }, { text: '주제' }] };
  const ok = compose(store, { questions: [a, { ...b, depends_on: { label: 'A', option: 1 } }] });
  assert.ok(ok.ok, ok.text);
  assert.match(ok.text, /조건부 질문 줄 머리\(그대로 쓴다\): B\(A가 1일 때만\)\. …\?/);
  assert.match((ok as { markdown: string }).markdown, /^B\(A가 1일 때만\)\. 이름은/m);
  // The question itself, an option the question lacks (or its "기타"), a label neither asked here nor open.
  assert.match(compose(store, { questions: [a, { ...b, depends_on: { label: 'B', option: 1 } }] }).text, /depends_on이 이 질문 자신\(B\)/);
  assert.match(compose(store, { questions: [a, { ...b, depends_on: { label: 'A', option: 3 } }] }).text, /선택지 3번이 질문 A에 없다/);
  // Leaning in words alone: refused, to write the condition.
  const leaning = compose(store, { questions: [a, { ...b, options: [{ text: 'A1이면 날짜' }, { text: '주제' }] }] });
  assert.equal(leaning.ok, false);
  assert.match(leaning.text, /같은 답의 질문 A의 답에 기댄다[^\n]*depends_on에 \{ "label": "A", "option": 선택지 번호/);
  assert.ok(compose(store, { questions: [a, { ...b, options: [{ text: 'A1이면 날짜' }, { text: '주제' }], depends_on: { label: 'A', option: 1 } }] }).ok);
  // The old bare-label depends_on: sent back with the right shape.
  const old = parseComposeInput({ ...BASE, questions: [a, { ...b, depends_on: 'A' }] });
  assert.equal(old.success, false);
  assert.match(JSON.stringify(old.error?.issues), /depends_on[^]*바른 모양: \{ \\"label\\": \\"A\\", \\"option\\": 1 \}/);
});

// 없으면 놓치는 실수: 앞 질문이 다른 선택지로 답해졌는데 조건부 질문이 열린 채 남아 다음 답이 그 질문을 계속 묻거나, 기타(직접 입력)·말로
// 답해 조건을 가릴 수 없는데 프로그램이 닫아 버리거나, 앞 질문 없이 조건부 질문만 답한 것을 알리지 않는다.
test('conditional questions: an answer that misses the condition closes it (and those leaning on it); words or 기타 leave it to the secretary', () => {
  const at = new Date().toISOString();
  const shape = (label: string, dependsOn?: { label: string; option: number }) => ({ label, short: label, text: `${label} 질문`, options: ['하나', '둘'], recommended: null, origin: 'secretary', ...(dependsOn ? { dependsOn } : {}) });
  const def = (l: string, dependsOn?: { label: string; option: number }) => ({ text: `${l}. ${l} 질문? 1. 하나 2. 둘`, session: 'cq', at, logId: 900010, shape: shape(l, dependsOn) });
  const fresh = () => {
    const store = testStore();
    writeOpenQuestionState(store, { lastLogId: 0, open: ['A', 'B', 'C', 'D'], defs: { A: def('A'), B: def('B', { label: 'A', option: 1 }), C: def('C', { label: 'B', option: 2 }), D: def('D') } });
    return store;
  };
  // A answered 2: B (A가 1일 때만) closes, and C leaning on B with it; D stays. The turn's block says so and lists neither.
  let store = fresh();
  const block = turnNotice(store, 'cq', 'a2');
  assert.deepEqual(readOpenQuestionState(store)!.open, ['A', 'D']);
  assert.match(block, /\[조건부 질문\] B\(A가 1일 때만\): A를 2번으로 답해 조건이 안 맞아 프로그램이 닫았다/);
  assert.match(block, /\[조건부 질문\] C\(B가 2일 때만\): 기대는 질문 B가 조건 안 맞음으로 닫혀/);
  assert.ok(!/^- B\(|^- C\(/m.test(block));
  // A answered 1: the condition is met, B stays open, nothing told.
  store = fresh();
  assert.ok(!/조건부 질문/.test(turnNotice(store, 'cq', 'a1')));
  assert.deepEqual(readOpenQuestionState(store)!.open, ['A', 'B', 'C', 'D']);
  // A answered with "기타 (직접 입력)" (3) or in words: the program cannot tell, B stays for the secretary.
  store = fresh();
  assert.match(turnNotice(store, 'cq', 'a3 직접 정할게'), /B\(A가 1일 때만\): A를 기타\(직접 입력\)로 답해 조건을 프로그램이 가릴 수 없다/);
  assert.deepEqual(readOpenQuestionState(store)!.open, ['A', 'B', 'C', 'D']);
  store = fresh();
  assert.match(turnNotice(store, 'cq', 'a - 상황 봐서요'), /B\(A가 1일 때만\): A를 말로 답해/);
  // B answered while A is still open: taken, its condition to check.
  store = fresh();
  const early = turnNotice(store, 'cq', 'b1');
  assert.match(early, /B\(A가 1일 때만\): A가 아직 답이 없는데 B에 답했다/);
  assert.match(early, /\[사용자 답\] B1/);
});

// 없으면 놓치는 실수: 새 세션이 질문 알파벳을 다시 붙일 때 조건부 질문의 조건이 옛 알파벳을 가리켜, 앞 질문의 답으로 닫지 못한다.
test('conditional questions: a new session relabels the condition with the questions', async () => {
  const { carryOverQuestions } = await import('../src/store/open-questions.ts');
  const store = testStore();
  const at = new Date().toISOString();
  const shape = { label: 'H', short: 'H', text: 'H 질문', options: ['하나', '둘'], recommended: null, origin: 'secretary', dependsOn: { label: 'G', option: 1 } };
  writeOpenQuestionState(store, { lastLogId: 0, open: ['G', 'H'], defs: { G: { text: 'G. G 질문? 1. 하나 2. 둘', session: 'old', at, logId: 900011 }, H: { text: 'H(G가 1일 때만). H 질문? 1. 하나 2. 둘', session: 'old', at, logId: 900011, shape } } });
  carryOverQuestions(store, 'new');
  assert.deepEqual(readOpenQuestionState(store)!.defs.B.shape?.dependsOn, { label: 'A', option: 1 });
  // One whose question is no longer open loses its condition: its old letter may name another carried question now.
  const other = testStore();
  writeOpenQuestionState(other, { lastLogId: 0, open: ['H', 'K'], defs: { H: { text: 'H(G가 1일 때만). H 질문? 1. 하나 2. 둘', session: 'old', at, logId: 900011, shape }, K: { text: 'K. K 질문? 1. 하나', session: 'old', at, logId: 900012 } } });
  carryOverQuestions(other, 'new');
  assert.equal(readOpenQuestionState(other)!.defs.A.shape?.dependsOn, undefined);
});

// 없으면 놓치는 실수: 조건에 선택지를 하나만 받아, "A가 1이나 2일 때만" 묻는 질문을 둘로 나눠 묻거나, 여럿을 받더라도 줄 머리·Stop 대조·닫기
// 판정 가운데 하나가 첫 선택지만 보고 2번 답에 질문을 닫는다.
test('conditional questions: a condition of several options is asked, rendered, compared and settled by every one of them', async () => {
  const { renderAnswer } = await import('../src/answer-compose/render.ts');
  const store = testStore();
  const a = { short: '저장 위치', text: '어디에 둘까요', origin: 'secretary' as const, options: [{ text: '노트 폴더' }, { text: '기억에만' }, { text: '둘 다' }] };
  const b = { short: '이름', text: '이름은 무엇으로 할까요', origin: 'secretary' as const, options: [{ text: '날짜' }, { text: '주제' }] };
  const ok = compose(store, { questions: [a, { ...b, depends_on: { label: 'A', option: [1, 3] } }] });
  assert.ok(ok.ok, ok.text);
  assert.match(ok.text, /조건부 질문 줄 머리\(그대로 쓴다\): B\(A가 1이나 3일 때만\)\. …\?/);
  assert.match(compose(store, { questions: [a, { ...b, depends_on: { label: 'A', option: [2, 4] } }] }).text, /선택지 4번이 질문 A에 없다/);
  // A list of one is the number itself.
  assert.match(compose(store, { questions: [a, { ...b, depends_on: { label: 'A', option: [2] } }] }).text, /B\(A가 2일 때만\)\. …\?/);
  const input = { ...BASE, questions: [a, { ...b, depends_on: { label: 'A', option: [1, 2] } }] } as ComposeInput;
  const md = renderAnswer(input, { labels: ['A', 'B'], remaining: [], roots: { aiRoot: AI, otherPcRoot: null, phoneRoot: null } });
  assert.match(md, /^B\(A가 1이나 2일 때만\)\. 이름은 무엇으로 할까요\?$/m);
  assert.deepEqual(missingFromAnswer(md, input, ['A', 'B'], []), []);
  assert.deepEqual(missingFromAnswer(md.replace('B(A가 1이나 2일 때만).', 'B(A가 1일 때만).'), input, ['A', 'B'], []), ['B의 조건 표시("B(A가 1이나 2일 때만)")']);
  // Settled: 2 meets it (stays open), 3 does not (closed as condition-unmet).
  const at = new Date().toISOString();
  const fresh = () => {
    const s = testStore();
    const shape = (label: string, dependsOn?: { label: string; option: number | number[] }) => ({ label, short: label, text: `${label} 질문`, options: ['하나', '둘', '셋'], recommended: null, origin: 'secretary', ...(dependsOn ? { dependsOn } : {}) });
    writeOpenQuestionState(s, { lastLogId: 0, open: ['A', 'B'], defs: { A: { text: 'A. A 질문?', session: 'mo', at, logId: 900013, shape: shape('A') }, B: { text: 'B(A가 1이나 2일 때만). B 질문?', session: 'mo', at, logId: 900013, shape: shape('B', { label: 'A', option: [1, 2] }) } } });
    return s;
  };
  let s = fresh();
  assert.ok(!/조건부 질문/.test(turnNotice(s, 'mo', 'a2')));
  assert.deepEqual(readOpenQuestionState(s)!.open, ['A', 'B']);
  s = fresh();
  assert.match(turnNotice(s, 'mo', 'a3'), /\[조건부 질문\] B\(A가 1이나 2일 때만\): A를 3번으로 답해 조건이 안 맞아 프로그램이 닫았다/);
  assert.equal(readOpenQuestionState(s)!.closed?.B?.reason, 'condition-unmet');
});

// [늘 남김] 없으면 놓치는 실수: 조건이 안 맞아 닫은 조건부 질문을 'not-in-list'(비서가 뺀 것)로 남기거나, 그 질문의 답을 기다리던 할 일이
// 오지 않을 답을 끝없이 기다린다(비서에게 알리지 않는다).
test('conditional questions: one closed because its condition is unmet keeps condition-unmet, and a to-do waiting on it is told', async () => {
  const { dueNotice } = await import('../src/todo-summary/todo-summary.ts');
  const { questionUnmet } = await import('../src/store/open-questions.ts');
  const store = testStore();
  const at = new Date().toISOString();
  const shape = (label: string, dependsOn?: { label: string; option: number }) => ({ label, short: label, text: `${label} 질문`, options: ['하나', '둘'], recommended: null, origin: 'secretary', ...(dependsOn ? { dependsOn } : {}) });
  writeOpenQuestionState(store, { lastLogId: 0, open: ['A', 'B'], defs: { A: { text: 'A. A 질문?', session: 'cu', at, logId: 900014, shape: shape('A') }, B: { text: 'B(A가 1일 때만). B 질문?', session: 'cu', at, logId: 900014, shape: shape('B', { label: 'A', option: 1 }) } } });
  const todo = store.remember({ kind: 'action', content: 'B 답을 받으면 이름을 정한다.', tags: ['비서', '할 일'] }).id;
  store.setAction(todo, { owner: 'secretary', condition: { kind: 'question_answered', value: '900014:B' }, by: 'secretary' });
  assert.equal(dueNotice(store, 'cu'), '', 'nothing to tell while B is open');
  turnNotice(store, 'cu', 'a2');
  const row = store.db.prepare("SELECT close_reason FROM session_questions WHERE label = 'B' AND state = 'closed'").get() as { close_reason: string };
  assert.equal(row.close_reason, 'condition-unmet');
  assert.equal(questionAnswered(store, '900014:B'), false, 'no answer came');
  assert.equal(questionUnmet(store, '900014:B'), true);
  assert.equal(questionUnmet(store, '900014:A'), false);
  assert.match(dueNotice(store, 'cu'), new RegExp(`#${todo} [^\\n]*조건이 안 맞아 닫힘`));
});

// 없으면 놓치는 실수: 앞 질문이 사용자 답 없이(비서가 닫음·보류, 7일 지남, 대화 지움) 닫혔는데 거기 기댄 조건부 질문이 열린 채 남아, 오지 않을
// 조건을 기다리며 계속 묻거나, 닫혔다는 것을 비서에게 알리지 않는다.
test('conditional questions: one whose question left without an answer closes with it, and the next turn tells it once', async () => {
  const { dropQuestionsFrom } = await import('../src/store/open-questions.ts');
  const shape = (label: string, dependsOn?: { label: string; option: number }) => ({ label, short: label, text: `${label} 질문`, options: ['하나', '둘'], recommended: null, origin: 'secretary', ...(dependsOn ? { dependsOn } : {}) });
  const setUp = (at = new Date().toISOString(), logs: [number, number] = [900015, 900016]) => {
    const store = testStore();
    writeOpenQuestionState(store, {
      lastLogId: 0,
      open: ['A', 'B', 'C'],
      defs: {
        A: { text: 'A. A 질문?', session: 'cc', at, logId: logs[0], shape: shape('A') },
        B: { text: 'B(A가 1일 때만). B 질문?', session: 'cc', at, logId: logs[1], shape: shape('B', { label: 'A', option: 1 }) },
        C: { text: 'C(B가 2일 때만). C 질문?', session: 'cc', at, logId: logs[1], shape: shape('C', { label: 'B', option: 2 }) },
      },
    });
    return store;
  };
  // The secretary closed A (left out of the remaining step) but kept B and C: both close as condition-unmet.
  let store = setUp();
  say(store, 'cc', 'assistant', '결론이에요.\n\n다음 행동 및 순서:\n1. 남은 질문에 답해 주세요: B(이름), C(색)');
  updateOpenQuestions(store, 'cc');
  let state = readOpenQuestionState(store)!;
  assert.deepEqual(state.open, []);
  assert.deepEqual([state.closed?.A?.reason, state.closed?.B?.reason, state.closed?.C?.reason], ['not-in-list', 'condition-unmet', 'condition-unmet']);
  const block = turnNotice(store, 'cc', '다음');
  assert.match(block, /\[조건부 질문\] B\(A가 1일 때만\): 기대는 질문 A가 답 없이 닫혀\(비서가 닫거나 보류함\)/);
  assert.match(block, /\[조건부 질문\] C\(B가 2일 때만\): 기대는 질문 B가 조건 안 맞음으로 닫혀/);
  closeTurn(store, 'cc');
  assert.ok(!/조건부 질문/.test(turnNotice(store, 'cc', '또')), 'told once');
  // A answered by the user: B and C are settleConditions' (by the pick), never closed here.
  store = setUp();
  say(store, 'cc', 'user', 'a1');
  say(store, 'cc', 'assistant', '결론이에요.\n\n다음 행동 및 순서:\n1. 남은 질문에 답해 주세요: B(이름), C(색)');
  updateOpenQuestions(store, 'cc');
  assert.deepEqual(readOpenQuestionState(store)!.open, ['B', 'C']);
  // A expired with B asked later (still young): B closes with it.
  store = testStore();
  const old = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
  writeOpenQuestionState(store, { lastLogId: 0, open: ['A', 'B'], defs: { A: { text: 'A. A 질문?', session: 'cc', at: old, logId: 900015, shape: shape('A') }, B: { text: 'B(A가 1일 때만). B 질문?', session: 'cc', at: new Date().toISOString(), logId: 900016, shape: shape('B', { label: 'A', option: 1 }) } } });
  say(store, 'cc', 'assistant', '짧은 설명이에요.');
  updateOpenQuestions(store, 'cc');
  state = readOpenQuestionState(store)!;
  assert.deepEqual([state.closed?.A?.reason, state.closed?.B?.reason], ['expired', 'condition-unmet']);
  assert.match(turnNotice(store, 'cc', '다음'), /B\(A가 1일 때만\): 기대는 질문 A가 답 없이 닫혀\(7일 지나 저절로 닫힘\)/);
  // The talk that asked A deleted: B (asked in a kept row) goes with it.
  store = setUp();
  assert.deepEqual(dropQuestionsFrom(store, [900015]), ['A']);
  state = readOpenQuestionState(store)!;
  assert.deepEqual(state.open, []);
  assert.deepEqual([state.closed?.A?.reason, state.closed?.B?.reason, state.closed?.C?.reason], ['purged', 'condition-unmet', 'condition-unmet']);
  assert.match(turnNotice(store, 'cc', '다음'), /B\(A가 1일 때만\): 기대는 질문 A가 답 없이 닫혀\(물은 대화를 지움\)/);
});

// 없으면 놓치는 실수: 비서가 앞 질문을 닫거나 보류하고 거기 기댄 조건부 질문은 keep으로 적으면, 마감 도구가 그 질문을 남은 질문 단계에 그대로
// 실어 물을 수 없는 질문을 다시 묻게 하거나, Stop 훅이 빠진 그 질문을 not-in-list로 닫아 까닭이 어긋나고 다음 턴에 또 알린다.
test('conditional questions: kept while the question it leans on is closed or deferred, the answer tool closes it too, as the Stop hook does', () => {
  const shape = (label: string, dependsOn?: { label: string; option: number }) => ({ label, short: label, text: `${label} 질문`, options: ['하나', '둘'], recommended: null, origin: 'secretary', ...(dependsOn ? { dependsOn } : {}) });
  for (const doA of ['close', 'defer'] as const) {
    const store = testStore();
    const at = new Date().toISOString();
    writeOpenQuestionState(store, {
      lastLogId: 0,
      open: ['A', 'B', 'C', 'D'],
      defs: {
        A: { text: 'A. A 질문?', session: 'gw', at, logId: 900017, shape: shape('A') },
        B: { text: 'B(A가 1일 때만). B 질문?', session: 'gw', at, logId: 900017, shape: shape('B', { label: 'A', option: 1 }) },
        C: { text: 'C(B가 2일 때만). C 질문?', session: 'gw', at, logId: 900017, shape: shape('C', { label: 'B', option: 2 }) },
        D: { text: 'D. 색을 바꿀까요?', session: 'gw', at, logId: 900017, shape: shape('D') },
      },
    });
    const keep = (label: string) => ({ label, do: 'keep' as const, why: '답을 기다림' });
    const a = doA === 'close' ? { label: 'A', do: 'close' as const, why: '필요 없어짐' } : { label: 'A', do: 'defer' as const, why: '지금 일과 이어지지 않음', condition: '글꼴 작업을 다시 시작할 때' };
    const r = compose(store, { open_questions: [a, keep('B'), keep('C'), keep('D')] });
    assert.ok(r.ok, r.text);
    assert.match(r.text, /조건부 질문 B도 함께 닫음\(앞 질문 A를 닫아서\)/);
    assert.match(r.text, /조건부 질문 C도 함께 닫음\(앞 질문 B를 닫아서\)/);
    assert.match(r.text, /다음 행동 및 순서 1번: 남은 질문에 답해 주세요: D\(색을 바꿀까요\)$/m);
    // The answer as passed goes out: the Stop hook closes B and C as condition-unmet (not not-in-list), told no more.
    say(store, 'gw', 'assistant', r.ok ? r.markdown : '');
    updateOpenQuestions(store, 'gw');
    const state = readOpenQuestionState(store)!;
    assert.deepEqual(state.open, ['D']);
    assert.deepEqual([state.closed?.A?.reason, state.closed?.B?.reason, state.closed?.C?.reason], ['not-in-list', 'condition-unmet', 'condition-unmet']);
    assert.ok(!/조건부 질문/.test(turnNotice(store, 'gw', '다음')), 'the pass told it: the next turn does not again');
  }
});

// 없으면 놓치는 실수: 턴 안내가 열린 질문마다 keep·close·defer 풀이를 통째로 다시 실어, 도구 설명과 같은 글이 매 턴 컨텍스트를 채운다.
test('turn notice: the open questions line keeps the letters and the three words; what they do is in the tool description only', async () => {
  const store = testStore();
  writeOpenQuestionState(store, { lastLogId: 0, open: ['A'], defs: { A: { text: 'A. 색을 바꿀까요? 1. 예 2. 아니오', session: 'tn', at: new Date().toISOString(), logId: 900012 } } });
  const block = turnNotice(store, 'tn', '안녕');
  assert.match(block, /열린 질문\(1개[^\n]*open_questions[^\n]*keep·close·defer\):\n- A\(#900012에서 물음\) 색을 바꿀까요\?/);
  assert.ok(!/필요 없어짐|나중에 다시 물음/.test(block));
  const { COMPOSE_SHAPE } = await import('../src/answer-compose/schema.ts');
  assert.match(COMPOSE_SHAPE.open_questions.description ?? '', /keep[^]*close[^]*defer[^]*condition/);
});
