import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { SemanticSearch } from '../src/semantic-search/client.ts';

// The server's files sit next to SECRETARY_DB, read once when core/config.ts loads: point it at a temp folder
// before anything imports core/config.ts (helpers.ts does too), so these tests never touch the real server's files.
const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'secretary-test-')), 'test.db');
process.env.SECRETARY_DB = dbPath;
// The model folder too: the fingerprint test writes a fake model file there.
const modelDir = path.join(path.dirname(dbPath), 'models');
process.env.SECRETARY_SEMANTIC_SEARCH_MODEL_DIR = modelDir;
// Plenty of free memory unless a test says otherwise, so a "memory suspected" guess never depends on this PC.
process.env.SECRETARY_TEST_FREE_MB = '8000';
const { keepTidy, tempStore } = await import('./helpers.ts');
keepTidy(path.dirname(dbPath));
const {
  FAILURE_LOG,
  outageNotice,
  ensureServer,
  noteFailure,
  readDown,
  createSearchServer,
  missLogFile,
  queueStatus,
  queueWaitMs,
  SearchQueue,
  searchWith,
  semanticClient,
} = await import('../src/semantic-search/client.ts');
const { promptContext } = await import('../src/hooks/prompt-memory.ts');
const STATE = `${dbPath}.semantic-search-server.json`;
const DOWN = `${dbPath}.semantic-search-server-down.json`;
const MEMORY = `${dbPath}.semantic-search-server-memory.json`;
assert.equal((await import('../src/core/config.ts')).DB_PATH, dbPath);

/** helpers.ts turns semantic search off for every test; these tests need it on, without a real server. */
function fresh(): void {
  delete process.env.SECRETARY_SEMANTIC_SEARCH;
  process.env.SECRETARY_TEST_FREE_MB = '8000';
  for (const f of [STATE, DOWN, FAILURE_LOG, MEMORY, `${dbPath}.semantic-search-misses.json`]) fs.rmSync(f, { force: true });
}

/** A fake start: "spawns" a server that is this (live) process, and counts, noting which starts download the model first. */
function counter() {
  const c = { starts: 0, refetches: [] as boolean[], start: (refetch: boolean) => (c.starts++, c.refetches.push(refetch), process.pid) };
  return c;
}

test('a gone server is started at once, and only once while it is starting', () => {
  fresh();
  const c = counter();
  assert.equal(ensureServer(Date.now(), c.start).status, 'started');
  // The state file is the lock: a second prompt sees a server starting, not a missing one.
  assert.equal(ensureServer(Date.now(), c.start).status, 'loading');
  assert.equal(c.starts, 1);
  // Starting it is not a failure: no notice, no log.
  assert.equal(readDown(), null);
  assert.equal(fs.existsSync(FAILURE_LOG), false);
});

// [늘 남김] 없으면 놓치는 실수: 의미 검색 서버의 고장 기록 파일이 깨졌을 때 질문 훅이 죽어 기억 주입이 통째로 빠진다(기억 주입).
test('a broken down file never breaks the prompt hook', () => {
  fresh();
  fs.writeFileSync(DOWN, JSON.stringify({ since: 1, told: null }));
  assert.equal(outageNotice('A'), '');
  fs.writeFileSync(DOWN, '{half');
  assert.equal(outageNotice('A'), '');
});

// [늘 남김] 없으면 놓치는 실수: 의미 검색 서버가 멈췄다는 안내가 관련 기억 뒤에 묻히거나 질문마다 되풀이된다.
test('the prompt hook puts the notice ahead of the memories, once', async () => {
  fresh();
  // A server "loading" (this live process), so the hook starts no real one.
  fs.writeFileSync(STATE, JSON.stringify({ pid: process.pid, port: null }));
  noteFailure('boom');
  const s = tempStore();
  s.remember({ kind: 'fact', content: '사용자는 치과 예약을 했다.' });
  // The searches themselves are not under test here (waiting: below): they give nothing and report no miss.
  const quiet = () => [async () => null, async () => null] as [SemanticSearch, SemanticSearch];
  const first = await promptContext(s, '치과 예약', 'S1', undefined, quiet);
  assert.match(first, /^<secretary-semantic-search-server>.*<\/secretary-semantic-search-server>\n<secretary-memory>/);
  const second = await promptContext(s, '치과 예약 언제였지', 'S1', undefined, quiet);
  assert.doesNotMatch(second, /secretary-semantic-search-server/);
  // With nothing to recall, the notice still goes out, ahead of the empty memory block.
  assert.match(await promptContext(s, '아무 상관 없는 말', 'S2', undefined, quiet), /^<secretary-semantic-search-server>.*<\/secretary-semantic-search-server>\n<secretary-memory>새로 붙일 관련 기억 없음[^<]*<\/secretary-memory>$/);
});

// 없으면 놓치는 실수(2026-11-24·12-04 사용자 결정): 여러 에이전트가 의미 검색 서버를 함께 쓸 때 줄 서는 시간까지 30초에 넣어 뒤 요청이 기억 없이 끝나거나,
// 서버가 살아 있는데 시간 초과로 단어 검색으로 바꾸거나, 다시 기다리며 줄 맨 뒤로 가거나, 끊고 간 요청이 줄을 차지해 뒤 요청을 늦추거나, 기다리는
// 동안 꺼진 서버를 끝없이 기다리거나, 실패 기록에 대기열 때문인지가 안 남거나, 질문 훅이 살아 있는 서버를 다시 켤지 묻는 엉뚱한 안내를 붙인다.
test('searches wait for a live server until it answers, on the same request; one hung up is passed over; a server gone meanwhile ends the wait', async () => {
  fresh();
  assert.deepEqual([queueWaitMs(30_000, 0), queueWaitMs(30_000, 2), queueWaitMs(30_000, 9)], [30_000, 90_000, 150_000]);
  const queue = new SearchQueue();
  const ran: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const server = createSearchServer(async (q) => {
    ran.push(q.query);
    if (q.query === '먼저') await gate;
    return { median: 0.1, hits: [{ id: 1, sim: 0.9 }] };
  }, () => {}, queue);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  fs.writeFileSync(STATE, JSON.stringify({ pid: process.pid, port }));
  try {
    assert.deepEqual(await queueStatus(port), { busy: false, runningMs: 0, waiting: 0 });
    // One search holds the server; the next callers find it busy.
    const first = semanticClient(60_000, '시험(먼저)')('먼저', { limit: 5 });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await queueStatus(port))?.busy, true);
    // The caller's own time runs out (the prompt hook's budget) with the server still up: a miss the line caused, said
    // to be a live server's, recorded so, then hung up.
    const misses: Array<{ why: string; queue: boolean; alive?: boolean }> = [];
    const held = await semanticClient(500, '시험(줄)', (why, info) => misses.push({ why, queue: info.queue, alive: info.alive }), { budgetMs: () => 0 })('기다림', { limit: 5 });
    assert.equal(held, null);
    assert.match(misses[0]?.why ?? '', /^대기열 때문에 시간 초과\(1초 기다림, 대기 1개\)$/);
    assert.deepEqual([misses[0]?.queue, misses[0]?.alive], [true, true]);
    const line = fs.readFileSync(missLogFile(), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).reverse().find((l) => l.feature === '시험(줄)');
    assert.deepEqual([line?.queue, line?.waiting], [true, 1]);
    // The server goes away while a search waits: the wait ends after the window instead of going on.
    const gone: string[] = [];
    const down = semanticClient(500, '시험(꺼짐)', (why) => gone.push(why), { budgetMs: () => 1000 })('꺼짐', { limit: 5 });
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(STATE, { force: true });
    assert.equal(await down, null);
    assert.match(gone[0] ?? '', /^기다리는 동안 서버가 꺼짐/);
    fs.writeFileSync(STATE, JSON.stringify({ pid: process.pid, port }));
    // Another waits window after window (each 1 s here) on the same request while the server is up: let go during its
    // third window, it is answered, and searched once.
    const again = semanticClient(500, '시험(다시)', undefined, { budgetMs: () => 1000 })('다시', { limit: 5 });
    setTimeout(release, 2500);
    assert.deepEqual((await again)?.hits, [{ id: 1, sim: 0.9 }]);
    assert.ok(await first);
    assert.deepEqual(ran, ['먼저', '다시'], 'the hung-up searches were passed over, the one waiting again ran once');
    assert.equal(queue.skipped, 2);
  } finally {
    server.close();
    fs.rmSync(STATE, { force: true });
  }
  // The prompt hook, its search missed for the line: it tells the secretary to recall again, not to restart the server.
  const s = tempStore();
  const byLine = (onMiss: (why: string, info: { queue: boolean; waiting?: number }) => void) =>
    [async () => (onMiss('대기열 때문에 시간 초과(150초 기다림, 대기 4개)', { queue: true, waiting: 4 }), null), async () => null] as [SemanticSearch, SemanticSearch];
  const told = await promptContext(s, '치과 예약', 'S3', undefined, byLine);
  assert.match(told, /^<secretary-semantic-search-server>[^<]*살아 있지만[^<]*recall[^<]*<\/secretary-semantic-search-server>/);
  assert.doesNotMatch(told, /watch-semantic-search-server/);
  // A live server slow by itself (not the line) when the hook's time ran out: the same, no question about the server.
  const slow = (onMiss: (why: string, info: { queue: boolean; alive?: boolean }) => void) =>
    [async () => (onMiss('시간 초과(300초 기다림, 서버는 살아 있음)', { queue: false, alive: true }), null), async () => null] as [SemanticSearch, SemanticSearch];
  assert.doesNotMatch(await promptContext(s, '치과 예약 언제', 'S4', undefined, slow), /watch-semantic-search-server/);
});

// 없으면 놓치는 실수: 의미 검색 서버가 벡터를 메모리에 들고 있다가 새로 저장한 기억을 못 찾거나, 무효가 된 기억을 계속 내거나, 글을 고쳐
// 다시 만든 벡터 대신 옛 벡터로 찾는다.
test('the server holds the vectors between searches and still sees memories saved, ended or rewritten since', async () => {
  const s = tempStore();
  // A made-up embedding: one axis per word it knows, so a query finds the memory with its word.
  const axes = ['치과', '이사', '차', '집'];
  const embedded: string[] = [];
  const embed = async (texts: string[]) => {
    embedded.push(...texts);
    return texts.map((t) => Float32Array.from(axes.map((w) => (t.includes(w) ? 1 : 0))));
  };
  const top = async (q: string, includeInvalid = false) => (await searchWith(s, embed, q, { limit: 1, includeInvalid })).hits[0]?.id;
  const dentist = s.remember({ kind: 'fact', content: '치과 예약을 했다' }).id;
  assert.equal(await top('치과'), dentist);
  const move = s.remember({ kind: 'fact', content: '이사를 했다' }).id;
  assert.equal(await top('이사'), move, 'a memory saved after the first search is found');
  s.forget(move, '틀림');
  assert.notEqual(await top('이사'), move, 'a memory marked untrue drops out');
  assert.equal(await top('이사', true), move, 'and stays for a search of the old ones too');
  // Its words written again (its vector dropped to be made again, from another process here the same store).
  s.db.prepare("UPDATE memories SET content = '차를 바꿨다' WHERE id = ?").run(dentist);
  s.db.prepare('DELETE FROM memory_vectors WHERE memory_id = ?').run(dentist);
  assert.equal(await top('차'), dentist, 'the new vector is used, not the one held');
  assert.ok(embedded.includes('차를 바꿨다'));
});
