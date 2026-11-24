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
