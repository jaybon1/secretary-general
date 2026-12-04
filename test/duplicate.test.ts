import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkDuplicates, duplicateMessage, DUP_MIN_SIM, DUP_MIN_SIM_OPEN_ACTION } from '../src/memory/duplicate-check.ts';
import { tempStore } from './helpers.ts';

test('duplicate check: a recent active memory close in meaning stops the save; superseded, old, summary and weak hits do not', async () => {
  const s = tempStore();
  const old = s.remember({ kind: 'fact', content: '오래된 같은 사실' });
  s.db.prepare('UPDATE memories SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 5 * 86_400_000).toISOString(), old.id);
  const recent = s.remember({ kind: 'decision', content: '2026-11-05 상황판은 쉬는 시간에 미리 고쳐 쓴다.' });
  const replaced = s.remember({ kind: 'fact', content: '옛 결정' });
  const summary = s.remember({ kind: 'summary', content: '요약' });
  const weak = s.remember({ kind: 'fact', content: '관계 적은 기억' });
  const queries: string[] = [];
  const search = async (q: string) => {
    queries.push(q);
    return { median: 0.3, hits: [old.id, recent.id, replaced.id, summary.id].map((id) => ({ id, sim: 0.9 })).concat([{ id: weak.id, sim: DUP_MIN_SIM - 0.01 }]) };
  };
  const r = await checkDuplicates(s, search, { content: ' 상황판은 쉬는 시간에 갱신한다 ', tags: ['비서', ' 상황판 '], supersedes: [replaced.id] });
  assert.deepEqual(queries, ['상황판은 쉬는 시간에 갱신한다\n비서 상황판'], 'same text the server embeds memories with');
  assert.deepEqual(r.similar.map((x) => x.memory.id), [recent.id]);
  assert.equal(r.maxId, weak.id);
  assert.match(duplicateMessage(r.similar, (iso) => iso.slice(0, 10)), new RegExp(`#${recent.id} decision [^\\n]*\\(점수 0\\.900\\): 2026-11-05 상황판은[\\s\\S]*supersedes[\\s\\S]*allow_similar: true`));

  const down = await checkDuplicates(s, async () => null, { content: 'x' });
  assert.deepEqual([down.skipped, down.similar.length], [true, 0], 'helper down: nothing compared, the save goes on');
});

// 없으면 놓치는 실수(2026-11-24 사용자 결정): 같은 할 일을 상황판과 비서가 다른 길이로 적어 0.85 아래로 떨어지면 둘 다 열린 채 남는다. 낮춘 기준이
// 할 일이 아닌 기억이나 닫힌 할 일에까지 걸리거나, 열린 지 사흘 넘은 할 일을 놓친다.
test('duplicate check: a new to-do is stopped by an open to-do from the lower bar, however old; not a fact, not a closed to-do', async () => {
  const s = tempStore();
  const open = s.remember({ kind: 'action', content: '확인 없이 단정 검사를 11/27 재검토 때 본다' });
  s.db.prepare('UPDATE memories SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 10 * 86_400_000).toISOString(), open.id);
  const closed = s.remember({ kind: 'action', content: '닫힌 할 일' });
  s.forget(closed.id, '끝남');
  const fact = s.remember({ kind: 'fact', content: '비슷한 사실' });
  const sim = DUP_MIN_SIM_OPEN_ACTION + 0.01;
  const search = async () => ({ median: 0.3, hits: [open.id, closed.id, fact.id].map((id) => ({ id, sim })) });
  const asTodo = await checkDuplicates(s, search, { content: '11/27 재검토 때 확인 없이 단정하는 검사를 함께 본다', kind: 'action' });
  assert.deepEqual(asTodo.similar.map((x) => x.memory.id), [open.id]);
  const asFact = await checkDuplicates(s, search, { content: '11/27 재검토 때 확인 없이 단정하는 검사를 함께 본다', kind: 'fact' });
  assert.deepEqual(asFact.similar, [], 'below 0.85 nothing else stops a save');
  const weak = await checkDuplicates(s, async () => ({ median: 0.3, hits: [{ id: open.id, sim: DUP_MIN_SIM_OPEN_ACTION - 0.01 }] }), { content: 'x', kind: 'action' });
  assert.deepEqual(weak.similar, []);
});

// 없으면 놓치는 실수: 다른 주제(태그 [비서, 할 일, 요약, 상황판])로 저장한 나중 결정이 "비서/상황판"의 옛 결정을 바꿨는데 이어 주는 것이 없어
// 옛 결정이 살아 남고 그 주제 요약이 옛 상태를 쓴다. 반대로 헛걸림이 저장을 막으면 기억이 사라진다(같은 글로 다시 부르면 통과해야 한다).
test('cross-topic check: another topic\'s old decision sharing a tag word is shown once; events, its own topic and weak hits are not', async () => {
  const { crossTopicOld, crossTopicMessage, CrossTopicSeen, rememberChecked, CROSS_MIN_SIM, CROSS_MIN_SIM_ALONE } = await import('../src/memory/duplicate-check.ts');
  const s = tempStore();
  const old = s.remember({ kind: 'decision', content: '상황판 섹션은 여덟 개로 한다', tags: ['비서', '상황판'] });
  const event = s.remember({ kind: 'event', content: '상황판 섹션 여덟 개로 바꿈', tags: ['비서', '상황판'] });
  const own = s.remember({ kind: 'decision', content: '할 일 요약은 아침에 낸다', tags: ['비서', '할 일'] });
  const loose = s.remember({ kind: 'fact', content: '쇼핑몰 알림은 저녁에 온다', tags: ['쇼핑몰', '알림'] });
  const near = s.remember({ kind: 'preference', content: '요약은 짧게 쓴다', tags: ['노트', '문체'] });
  const hits = [
    { id: old.id, sim: CROSS_MIN_SIM + 0.01 },
    { id: event.id, sim: 0.95 },
    { id: own.id, sim: 0.95 },
    { id: loose.id, sim: CROSS_MIN_SIM_ALONE - 0.01 },
    { id: near.id, sim: CROSS_MIN_SIM_ALONE + 0.01 },
  ];
  const input = { kind: 'decision' as const, content: '상황판에서 할 일 섹션 셋을 빼 다섯 개로 한다', tags: ['비서', '할 일', '요약', '상황판'] };
  const found = crossTopicOld(s, input, hits);
  assert.deepEqual(found.map((x) => x.memory.id), [near.id, old.id], 'shared tag from CROSS_MIN_SIM, none from CROSS_MIN_SIM_ALONE; not an event, not its own topic');
  assert.deepEqual(found.find((x) => x.memory.id === old.id)!.shared, ['상황판']);
  assert.deepEqual(crossTopicOld(s, { ...input, supersedes: [old.id] }, hits).map((x) => x.memory.id), [near.id]);
  assert.deepEqual(crossTopicOld(s, { ...input, kind: 'event' as const }, hits), [], 'an event replaces nothing');
  assert.match(crossTopicMessage(found, (iso) => iso.slice(0, 10)), new RegExp(`#${old.id} decision \\[주제 비서/상황판\\][\\s\\S]*supersedes[\\s\\S]*tags에 그 주제 이름[\\s\\S]*같은 글로 그대로 다시`));

  // Below the duplicate bar: the same-text ones (0.95) would stop it as a duplicate first.
  const search = async () => ({ median: 0.3, hits: hits.filter((h) => h.sim < 0.85) });
  const seen = new CrossTopicSeen();
  const first = await rememberChecked(s, search, input, seen);
  assert.ok('crossTopic' in first, 'first save stops once');
  const again = await rememberChecked(s, search, { ...input, content: ` ${input.content} ` }, seen);
  assert.ok('saved' in again, 'the same text again goes through');
  const board = await rememberChecked(s, search, { ...input, content: '다른 글' });
  assert.ok('saved' in board, 'without CrossTopicSeen (the board, the consolidation) nothing stops');
});

// 없으면 놓치는 실수: 정리 담당의 가까운 기억 다섯은 대개 후보와 같은 주제라, 후보가 바꾼 다른 주제의 옛 결정은 목록에 없어 대체되지 않는다.
test('consolidation candidates: another topic\'s old decision is added past the closest five and marked', async () => {
  const { nearbySearch, NEARBY_MAX, CROSS_MARK, CandidateBook } = await import('../src/memory/consolidate-verdicts.ts');
  const { say } = await import('./helpers.ts');
  const s = tempStore();
  const old = s.remember({ kind: 'decision', content: '상황판 섹션은 여덟 개로 한다', tags: ['비서', '상황판'] }).id;
  const back = new Date(Date.now() - 30 * 86_400_000).toISOString();
  s.db.prepare('UPDATE memories SET created_at = ?, valid_from = ? WHERE id = ?').run(back, back, old);
  const own = Array.from({ length: NEARBY_MAX }, (_, i) => s.remember({ kind: 'decision', content: `할 일 요약 규칙 ${i}`, tags: ['비서', '할 일'], importance: 4 }).id);
  const client = () => async () => ({ median: 0.3, hits: [...own.map((id, i) => ({ id, sim: 0.9 - i * 0.01 })), { id: old, sim: 0.79 }] });
  const search = nearbySearch(client);
  const c = { content: '상황판에서 할 일 섹션 셋을 빼 다섯 개로 한다', tags: ['비서', '할 일', '상황판'] };
  const r = await search(s, { ...c, kind: 'decision' });
  assert.deepEqual(r.cross, [old]);
  assert.equal(r.memories.length, NEARBY_MAX + 1);
  assert.deepEqual((await search(s, { ...c, kind: 'event' })).cross, undefined, 'an event candidate gets no cross-topic memories');
  say(s, 'sess', 'user', '상황판에서 할 일 섹션 셋 빼고 다섯 개로 하자');
  const logId = (s.db.prepare('SELECT max(id) AS id FROM raw_log').get() as { id: number }).id;
  const book = new CandidateBook(s, search);
  const shown = await book.propose({ kind: 'fact', content: c.content, tags: c.tags, sourceLogId: logId });
  assert.match(shown, new RegExp(`#${old} [^\\n]*${CROSS_MARK.replace(/[()]/g, '\\$&')}`));
});

// 없으면 놓치는 실수: 사용자가 "끝냈어"라고 한 줄에서 비서가 이미 기억을 저장했는데, 정리 담당이 비서 답 줄을 근거로 "끝났다" 후보를 내
// 할 일을 끝내고(ends) 그 기억은 unrelated로 판정해, 같은 사실이 새 기억으로 한 번 더 저장된다(근거 줄 하나만 되물어서 놓친다).
test('consolidation candidates: a candidate that ends a to-do is asked once about the memories saved anywhere in the batch', async () => {
  const { CandidateBook } = await import('../src/memory/consolidate-verdicts.ts');
  const { say } = await import('./helpers.ts');
  const s = tempStore();
  const todo = s.remember({ kind: 'action', content: '작업용 PC BIOS에서 정전 뒤 자동 켜짐을 설정해야 한다', tags: ['pc', 'bios'] }).id;
  say(s, 'sess', 'user', '아까 바이오스 정전 후 부팅 옵션 켜놨어');
  say(s, 'sess', 'assistant', 'BIOS 정전 뒤 자동 켜짐은 끝난 일로 기억을 고쳐 두었어요');
  const [userRow, replyRow] = (s.db.prepare('SELECT id FROM raw_log ORDER BY id DESC LIMIT 2').all() as Array<{ id: number }>).map((r) => r.id).reverse();
  const done = s.remember({ kind: 'event', content: '작업용 PC BIOS에서 정전 뒤 자동 켜짐을 켰다', tags: ['pc', 'bios'], sourceLogId: userRow }).id;
  const other = s.remember({ kind: 'fact', content: '화분 물 주기 알림은 계속 돈다', sourceLogId: replyRow }).id;
  const search = async () => ({ memories: [s.getMemory(done)!, s.getMemory(todo)!] });
  const book = new CandidateBook(s, search);
  book.batchRows = () => [userRow, replyRow];
  const verdicts = (doneVerdict: string) => [
    { id: done, verdict: doneVerdict as 'unrelated' | 'repeats' },
    { id: todo, verdict: 'ends' as const },
  ];
  await book.propose({ kind: 'note', content: '비서가 BIOS 정전 뒤 자동 켜짐 할 일을 끝난 일로 고쳤다', sourceLogId: replyRow });
  const back = await book.judge('C1', { duration: 'lasting', verdicts: verdicts('unrelated'), dropped: '설정해야 한다' });
  assert.equal(back.ok, false);
  assert.match(back.text, new RegExp(`할 일 #${todo}을 끝낸다[\\s\\S]*대화 #${userRow}~#${replyRow}`));
  assert.match(back.text, new RegExp(`^#${done} event`, 'm'), 'the memory from the user\'s row is asked about');
  assert.match(back.text, new RegExp(`^#${other} fact`, 'm'));
  assert.ok(!new RegExp(`^#${todo} `, 'm').test(back.text), 'the ended to-do itself is not asked about');
  const r = await book.judge('C1', { duration: 'lasting', verdicts: [...verdicts('repeats'), { id: other, verdict: 'unrelated' }], dropped: '설정해야 한다' });
  assert.ok(r.ok, r.text);
  assert.equal(r.applied?.saved, undefined, 'no second memory of the same fact');
  assert.equal(s.getMemory(todo)!.superseded_by, done, 'the to-do is replaced by the memory that already said it');

  // Without an ended to-do only its own row is looked at, as before.
  const book2 = new CandidateBook(s, async () => ({ memories: [] }));
  book2.batchRows = () => [userRow, replyRow];
  await book2.propose({ kind: 'fact', content: '화분 물 주기 알림 결과는 아직 없다', sourceLogId: replyRow });
  const own = await book2.judge('C1', { duration: 'lasting', verdicts: [] });
  assert.equal(own.ok, false);
  assert.match(own.text, new RegExp(`근거 대화 #${replyRow}에서 이미 저장한 기억[\\s\\S]*#${other} fact`));
  assert.ok(!own.text.includes(`#${done} `), 'the other row of the batch is not asked about');
});

// 없으면 놓치는 실수: 정리 담당이 "끝났다"는 기억을 repeats로 바로 판정하고 할 일을 끝내면서도(ends), adds에 "그 할 일은 끝났다"를 넣어
// 같은 사실이 새 기억으로 한 번 더 저장된다. adds에 다른 새 사실이 있으면 그 사실은 남아야 한다.
test('consolidation candidates: adds beside a repeated memory that ends a to-do is asked about once', async () => {
  const { CandidateBook } = await import('../src/memory/consolidate-verdicts.ts');
  const { say } = await import('./helpers.ts');
  const s = tempStore();
  const setup = () => {
    const todo = s.remember({ kind: 'action', content: '작업용 PC BIOS에서 정전 뒤 자동 켜짐을 설정해야 한다', tags: ['pc', 'bios'] }).id;
    say(s, 'sess', 'user', '아까 바이오스 정전 후 부팅 옵션 켜놨어');
    const row = (s.db.prepare('SELECT max(id) AS id FROM raw_log').get() as { id: number }).id;
    const done = s.remember({ kind: 'event', content: '작업용 PC BIOS에서 정전 뒤 자동 켜짐을 켰다', tags: ['pc', 'bios'], sourceLogId: row }).id;
    const book = new CandidateBook(s, async () => ({ memories: [s.getMemory(done)!, s.getMemory(todo)!] }));
    book.batchRows = () => [row];
    const verdicts = [
      { id: done, verdict: 'repeats' as const },
      { id: todo, verdict: 'ends' as const },
    ];
    return { todo, done, row, book, verdicts };
  };

  // Only "the to-do is done" in adds: asked once, emptied, no new memory.
  const a = setup();
  await a.book.propose({ kind: 'event', content: 'BIOS 정전 뒤 자동 켜짐 할 일이 끝났다', sourceLogId: a.row });
  const first = { duration: 'lasting' as const, verdicts: a.verdicts, adds: 'BIOS 정전 뒤 자동 켜짐 할 일은 끝났다', dropped: '설정해야 한다' };
  const back = await a.book.judge('C1', first);
  assert.equal(back.ok, false);
  assert.match(back.text, new RegExp(`기억 #${a.done}을 repeats로, 할 일 #${a.todo}을 ends로[\\s\\S]*adds를 비운다`));
  const r = await a.book.judge('C1', { ...first, adds: '' });
  assert.ok(r.ok, r.text);
  assert.equal(r.applied?.saved, undefined, 'no second memory of the same fact');
  assert.equal(s.getMemory(a.todo)!.superseded_by, a.done);

  // Another new fact in adds: asked once, then kept as the second answer gives it.
  const b = setup();
  await b.book.propose({ kind: 'event', content: 'BIOS 정전 뒤 자동 켜짐을 켰고 부팅 순서도 바꿨다', sourceLogId: b.row });
  const again = { duration: 'lasting' as const, verdicts: b.verdicts, adds: 'BIOS 부팅 순서를 USB 먼저로 바꿨다', dropped: '설정해야 한다' };
  assert.equal((await b.book.judge('C1', again)).ok, false);
  const kept = await b.book.judge('C1', again);
  assert.ok(kept.ok, kept.text);
  assert.equal(s.getMemory(kept.applied!.saved!)!.content, 'BIOS 부팅 순서를 USB 먼저로 바꿨다');
  assert.equal(s.getMemory(b.todo)!.superseded_by, b.done);
});
