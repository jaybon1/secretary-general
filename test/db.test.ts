import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { OLD_BOARD_KEYS, SCHEMA_VERSION } from '../src/store/schema.ts';
import { ACTION_COND_KINDS, ACTION_OWNERS, ACTION_STATES, CLOSE_KINDS, evidenceOf, MEMORY_KINDS, MEMORY_ORIGINS, MISTAKE_CAUSES, MISTAKE_FINDERS, Store, WORK_EVENT_KINDS, WORK_EXECUTORS, WORK_STATUSES, WORKSPACE_KINDS } from '../src/store/store.ts';
import { STATUSES as DASHBOARD_STATUSES } from '../src/dashboard/collect.ts';
import { PAIR_VERDICTS } from '../src/memory/memory-pairs.ts';
import { tempDir, tempStore, testDb, testStore } from './helpers.ts';
import { ftsQuery, queryTerms } from '../src/store/search-terms.ts';
import { CLOSE_REASONS, readOpenQuestionState } from '../src/store/open-questions.ts';
import { deleteMistake } from '../src/store/mistake-guards.ts';

/** The schema before raw_log got AUTOINCREMENT. */
const BEFORE = 10;
/** The last schema with tasks and main_agenda (migration 28 moves them into works): the tests of the migrations that made them stop there. */
const BEFORE_WORKS = 27;

/** A DB on the old schema with what the rebuild must keep: gaps in the ids, links to rows, the block list, watermarks. */
function oldDb(): { dir: string; file: string } {
  const dir = tempDir();
  const file = path.join(dir, 'secretary.db');
  const s = testStore(file, BEFORE);
  const t0 = Date.now() - 60_000;
  s.appendLog(
    Array.from({ length: 30 }, (_, i) => ({
      session_id: i % 3 ? 's1' : 's2',
      message_uuid: `m${i + 1}`,
      role: i % 2 ? ('assistant' as const) : ('user' as const),
      content: `대화 ${i + 1} 서울에서 kiwi${i % 5} 이야기`,
      created_at: new Date(t0 + i * 1000).toISOString(),
    })),
  );
  s.remember({ kind: 'fact', content: '첫 기억', sourceLogId: 5 });
  s.remember({ kind: 'fact', content: '둘째 기억', sourceLogId: 12 });
  // The board's table had its old name then (main_agenda from 17); today's code that unlinks it sees it under the new one meanwhile.
  s.db.prepare("INSERT INTO big_work (name, state, source_log_id, created_at) VALUES ('시험 일', '진행 중', 7, ?)").run(new Date().toISOString());
  s.db.exec('ALTER TABLE big_work RENAME TO main_agenda');
  // Deleted the old way: one row in the middle, and the two newest (their ids were free again).
  s.dropLogRows([10, 29, 30], [], 'x', new Date().toISOString());
  s.db.exec('ALTER TABLE main_agenda RENAME TO big_work');
  s.markConsolidated(28);
  s.setJson('situation_board', { text: '요약: 판', lastLogId: 31, updatedAt: new Date().toISOString() });
  s.setJson('open_questions', { lastLogId: 33, open: [], defs: {} });
  s.db.close();
  return { dir, file };
}

function snapshot(db: DatabaseSync) {
  const all = (sql: string) => db.prepare(sql).all();
  const search = (q: string) => (db.prepare('SELECT rowid FROM raw_log_fts WHERE raw_log_fts MATCH ? ORDER BY rowid').all(q) as Array<{ rowid: number }>).map((r) => r.rowid);
  return {
    rows: all('SELECT id, session_id, message_uuid, role, content, created_at FROM raw_log ORDER BY id'),
    fts: ['서울', 'kiwi3', '이야'].map(search),
    joined: all('SELECT l.id, l.message_uuid FROM raw_log_fts f JOIN raw_log l ON l.id = f.rowid ORDER BY l.id'),
    memories: all('SELECT id, source_log_id FROM memories ORDER BY id'),
    // The agenda's rows: big_work, main_agenda from 17, the works history from 28 (one row each, in order).
    mainAgenda: all(`SELECT source_log_id FROM ${version(db) < 17 ? 'big_work' : version(db) < 28 ? 'main_agenda' : 'work_events'} ORDER BY id`),
    // The open questions leave meta at migration 27 (to session_questions, checked by its own test).
    // The saved situation board leaves meta at migration 31 (checked by its own test).
    meta: all("SELECT key, value FROM meta WHERE key NOT LIKE 'ingest_offset:%' AND key NOT LIKE 'open_questions%' AND key != 'situation_board' ORDER BY key"),
    purged: all('SELECT * FROM purged_log_ids ORDER BY log_id'),
  };
}

const version = (db: DatabaseSync) => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
const backups = (dir: string) => (fs.existsSync(path.join(dir, 'backups')) ? fs.readdirSync(path.join(dir, 'backups')) : []);

// [늘 남김] 없으면 놓치는 실수: 대화 기록 표를 다시 만들며 id·검색 색인·기억 연결이 어긋나거나, 백업 없이 옮긴다(DB 옮기기).
test('raw_log becomes AUTOINCREMENT keeping ids, search index and links; a backup is made first', () => {
  const { dir, file } = oldDb();
  const raw = new DatabaseSync(file);
  const before = snapshot(raw);
  raw.close();
  assert.deepEqual(before.fts[0].length, 27);
  assert.deepEqual(backups(dir), []);

  const db = testDb(file);
  assert.equal(version(db), SCHEMA_VERSION);
  assert.deepEqual(snapshot(db), before, 'ids, rows, search index, links, watermarks unchanged');
  assert.match((db.prepare("SELECT sql FROM sqlite_master WHERE name = 'raw_log'").get() as { sql: string }).sql, /AUTOINCREMENT/);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'raw_log_session'").get());
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
  // The counter starts above every id anything recorded (the open-questions position, 33, is the highest).
  assert.equal(Number((db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'raw_log'").get() as { seq: number }).seq), 33);

  // The backup, named as the daily ones, holds the old schema.
  const made = backups(dir);
  assert.equal(made.length, 1);
  assert.match(made[0], /^secretary-\d{8}-\d{4}\.db$/);
  const old = new DatabaseSync(path.join(dir, 'backups', made[0]), { readOnly: true });
  assert.equal(version(old), BEFORE);
  assert.equal(Number((old.prepare('SELECT count(*) AS n FROM raw_log').get() as { n: number }).n), 27);
  old.close();

  // New rows take ids above it, and the newest ids are not handed out again after a deletion.
  const s = new Store(db);
  s.appendLog([{ session_id: 's1', message_uuid: 'n1', role: 'user', content: '새 질문', created_at: new Date().toISOString() }]);
  assert.deepEqual(s.logAfter(28).map((e) => e.id), [34]);
  s.dropLogRows([34], [], 'x', new Date().toISOString());
  s.appendLog([{ session_id: 's1', message_uuid: 'n2', role: 'user', content: '또 새 질문', created_at: new Date().toISOString() }]);
  assert.deepEqual(s.logAfter(28).map((e) => e.id), [35]);
  db.close();

  // Opened again: nothing to migrate, no second backup.
  testDb(file).close();
  assert.equal(backups(dir).length, 1);
});

// [늘 남김] 없으면 놓치는 실수: 표 다시 만들기가 도중에 실패했는데 옛 표가 반쯤 바뀐 채 남아 대화 기록을 잃는다(DB 옮기기).
test('a failed rebuild leaves the old table as it was', () => {
  const { file } = oldDb();
  const raw = new DatabaseSync(file);
  const before = snapshot(raw);
  // Something in the way of the rebuild: the migration's first statement fails.
  raw.exec('CREATE TABLE raw_log_v11 (x)');
  raw.close();
  assert.throws(() => testDb(file), /raw_log_v11 already exists/);
  // The failed open let go of the file (Windows refuses to move a file that is still open).
  fs.renameSync(file, `${file}.moved`);
  fs.renameSync(`${file}.moved`, file);

  const check = new DatabaseSync(file);
  assert.equal(version(check), BEFORE);
  assert.deepEqual(snapshot(check), before);
  assert.doesNotMatch((check.prepare("SELECT sql FROM sqlite_master WHERE name = 'raw_log'").get() as { sql: string }).sql, /AUTOINCREMENT/);
  check.exec('DROP TABLE raw_log_v11');
  check.close();
  const db = testDb(file);
  assert.equal(version(db), SCHEMA_VERSION);
  db.close();
});

// [늘 남김] 없으면 놓치는 실수: 백업할 옮기기 번호를 목록으로 골라 두면, 새 옮기기를 목록에 안 넣었을 때 백업 없이 기존 DB를 바꾼다.
test('an existing DB is backed up before any migration, not only a table rebuild; an up-to-date one is not', () => {
  const dir = tempDir();
  const file = path.join(dir, 'secretary.db');
  testStore(file, 11).db.close();
  assert.deepEqual(backups(dir), []);
  // 12 rebuilds no table.
  testDb(file, 12).close();
  const made = backups(dir);
  assert.equal(made.length, 1);
  const old = new DatabaseSync(path.join(dir, 'backups', made[0]), { readOnly: true });
  assert.equal(version(old), 11);
  old.close();
  fs.rmSync(path.join(dir, 'backups'), { recursive: true });
  testDb(file, 12).close();
  assert.deepEqual(backups(dir), [], 'nothing to migrate, no backup');
});

// [늘 남김] 없으면 놓치는 실수: 비운 옮기기 자리(14번)를 배열에서 지워 버전 수가 줄어, 이미 15인 DB에서는 뒤에 더한 옮기기가 돌지 않고 13인 DB는 15를 건너뛴다.
test('an emptied migration keeps its slot: a DB at 13 still opens at the full version, which never goes below 15', () => {
  assert.ok(SCHEMA_VERSION >= 15, 'the version the real DBs already have');
  const file = path.join(tempDir(), 'secretary.db');
  testStore(file, 13).db.close();
  const db = testDb(file);
  assert.equal(version(db), SCHEMA_VERSION);
  db.close();
});

// [늘 남김] 없으면 놓치는 실수: 검수 대기를 없애며 tasks를 다시 만들 때 업무 번호·기록이 바뀌거나, 검수 대기에 남아 있던 업무가 어느 칸에도 없는 상태로 남는다.
test('migration 16: tasks keep their ids and records, a task still in review is done, and the review fields are gone; a backup is made first', () => {
  const dir = tempDir();
  const file = path.join(dir, 'secretary.db');
  const old = testStore(file, 15);
  const ws = old.createWorkspace({ kind: 'solo', name: 'video', title: '영상', purpose: '영상 제작', folder: 'C:/ws/video', agents: [] });
  const now = new Date().toISOString();
  const add = old.db.prepare(
    'INSERT INTO tasks (id, workspace_id, name, title, goal, output_dir, status, session_ref, result, created_at, updated_at, review_needed, review_since) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  add.run(7, ws.id, 'a', 'A', 'g', 'o1', 'review', 'bg:1', '보고 확인함', now, now, 1, now);
  add.run(9, ws.id, 'b', 'B', 'g', 'o2', 'running', null, null, now, now, 1, null);
  add.run(12, ws.id, 'c', 'C', 'g', 'o3', 'failed', 'bg:3', '실패', now, now, 0, null);
  old.db.close();

  const db = testDb(file, BEFORE_WORKS);
  assert.equal(version(db), BEFORE_WORKS);
  assert.deepEqual(
    db.prepare('SELECT id, workspace_id, status, session_ref, result, created_at, updated_at FROM tasks ORDER BY id').all().map((r) => ({ ...r })),
    [
      { id: 7, workspace_id: ws.id, status: 'done', session_ref: 'bg:1', result: '보고 확인함', created_at: now, updated_at: now },
      { id: 9, workspace_id: ws.id, status: 'running', session_ref: null, result: null, created_at: now, updated_at: now },
      { id: 12, workspace_id: ws.id, status: 'failed', session_ref: 'bg:3', result: '실패', created_at: now, updated_at: now },
    ],
  );
  const columns = (db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((c) => c.name);
  assert.ok(!columns.includes('review_needed') && !columns.includes('review_since'), columns.join(','));
  assert.throws(() => db.prepare("UPDATE tasks SET status = 'review' WHERE id = 9").run(), /CHECK constraint/);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'tasks_workspace'").get());
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'tasks_status'").get());
  db.close();
  assert.equal(backups(dir).length, 1, 'the old DB is copied before the rebuild');
});

// [늘 남김] 없으면 놓치는 실수: 이름 바꾸기(17)에서 기억 표를 다시 만들며 id·검색 색인·벡터·대체 연결이 어긋나거나, 'task' 기억이 새 CHECK에 걸려
// 옮기기가 멈추거나, 주요 현안 이력·실수 기록을 잃는다(2026-11-12 이름 바꾸기).
test('migration 17: big_work becomes main_agenda, memory kind task becomes action, mistakes.eval_ids goes; ids, search, vectors and links kept', () => {
  const dir = tempDir();
  const file = path.join(dir, 'secretary.db');
  const old = testStore(file, 16);
  const at = '2026-11-01T00:00:00.000Z';
  old.appendLog([{ session_id: 's', message_uuid: 'u1', role: 'user', content: '이사 계약 이야기', created_at: at }]);
  const first = old.remember({ kind: 'fact', content: '이사 날짜는 12월 1일이다', sourceLogId: 1 });
  old.remember({ kind: 'note', content: '지울 기억' });
  const action = old.remember({ kind: 'task' as never, content: '집주인에게 계약서 보내기', sourceLogId: 1 });
  const later = old.remember({ kind: 'fact', content: '이사 날짜는 12월 8일이다', supersedes: [first.id] });
  old.db.prepare('INSERT INTO memory_vectors (memory_id, model, vector) VALUES (?, ?, ?)').run(action.id, 'm', new Uint8Array([1, 2, 3]));
  const agenda = old.db.prepare('INSERT INTO big_work (name, state, note, source_log_id, created_at) VALUES (?, ?, ?, ?, ?)');
  agenda.run('이사', '진행 중', '', null, at);
  agenda.run('이사', '사용자 차례', '계약서', 1, at);
  old.recordMistake({ what: '보고를 영어로 씀', group: '영어 답', madeBy: '비서', foundBy: '장치', cause: '안 지킴', logIds: [1] });
  old.db.prepare("UPDATE mistakes SET eval_ids = 'E1'").run();
  const rows = (db: DatabaseSync, sql: string, ...params: string[]) => db.prepare(sql).all(...params).map((r) => ({ ...r }));
  // The columns migration 17 had (later migrations add their own).
  const memories = (db: DatabaseSync) => rows(db, 'SELECT id, kind, content, importance, valid_from, valid_to, superseded_by, invalid_reason, source_session, source_log_id, created_at, last_accessed_at, access_count FROM memories ORDER BY id');
  // The search index is keyed by memory id (rowid): each entry must still join to the same memory.
  // (Since migration 21 the index keeps no copy of its terms, and the tags left memories for the tag tables: compared without them.)
  const search = (db: DatabaseSync) => rows(db, 'SELECT f.rowid AS id, m.content FROM memories_fts f JOIN memories m ON m.id = f.rowid ORDER BY f.rowid');
  const before = {
    memories: memories(old.db).map(({ tags: _, ...m }) => ({ ...m, kind: m.kind === 'task' ? 'action' : m.kind })),
    search: search(old.db),
    vectors: rows(old.db, 'SELECT * FROM memory_vectors'),
    agenda: rows(old.db, 'SELECT * FROM big_work ORDER BY id'),
    mistakes: rows(old.db, 'SELECT * FROM mistakes').map(({ eval_ids: _, ...m }) => m),
  };
  old.db.close();
  assert.equal(before.search.length, 4);

  const s = testStore(file, BEFORE_WORKS);
  assert.equal(version(s.db), BEFORE_WORKS);
  assert.deepEqual(memories(s.db), before.memories, 'same ids, rows and supersede links; task is action');
  assert.equal(memories(s.db).find((m) => m.id === first.id)?.superseded_by, later.id);
  assert.deepEqual(search(s.db), before.search, 'the search index still points at the same rows');
  assert.deepEqual(s.searchMemories('계약서', { limit: 5 }).map((m) => m.id), [action.id]);
  assert.deepEqual(rows(s.db, 'SELECT * FROM memory_vectors'), before.vectors);
  assert.deepEqual(rows(s.db, 'SELECT * FROM main_agenda ORDER BY id'), before.agenda);
  assert.deepEqual(rows(s.db, "SELECT state FROM main_agenda WHERE name = '이사' ORDER BY id").map((r) => r.state), ['진행 중', '사용자 차례']);
  assert.deepEqual(rows(s.db, 'SELECT * FROM mistakes'), before.mistakes, 'eval_ids gone, the rest kept');
  assert.deepEqual(s.listMemories({ kind: 'action' }).map((m) => m.id), [action.id]);
  const names = rows(s.db, "SELECT name FROM sqlite_master WHERE name LIKE 'big_work%' OR name LIKE 'main_agenda%' OR name LIKE 'memories%' ORDER BY name").map((r) => r.name);
  assert.deepEqual(names, ['main_agenda', 'main_agenda_name', 'memories', 'memories_fts', 'memories_fts_config', 'memories_fts_data', 'memories_fts_docsize', 'memories_fts_idx', 'memories_valid', 'memories_vocab']);
  assert.throws(() => s.db.prepare("UPDATE memories SET kind = 'task' WHERE id = ?").run(action.id), /CHECK constraint/);
  assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal((s.db.prepare('PRAGMA quick_check').get() as { quick_check: string }).quick_check, 'ok');
  s.db.close();
  assert.equal(backups(dir).length, 1, 'the old DB is copied before the rebuild');
});

// [늘 남김] 없으면 놓치는 실수: 같은 실수를 네 이름으로 적어 재발로 세지 못하던 기록(근거 없는 추천·확인 없이 추천·추천 근거 안 봄·basis-unopened)이 옮기기(18) 뒤에도 갈라져 있거나, 다른 분류까지 바뀌거나, 결정 원문 표가 없어 저장이 실패한다.
test('migration 18: the four group names of recommending without checking become one, repeats counted again; decision quotes get their table', () => {
  const file = path.join(tempDir(), 'm18.db');
  const db = testDb(file, 17);
  const add = db.prepare("INSERT INTO mistakes (happened_at, what, made_by, found_by, group_name, cause, recurred, created_at) VALUES (?, 'x', '비서', '사용자', ?, '안 지킴', 0, '2026-11-13T00:00:00Z')");
  for (const [at, g] of [['2026-11-01T00:00:00Z', '추천 근거 안 봄'], ['2026-10-30T00:00:00Z', '근거 없는 추천'], ['2026-11-05T00:00:00Z', 'basis-unopened'], ['2026-11-06T00:00:00Z', '확인 없이 추천'], ['2026-11-06T00:00:00Z', '지어낸 말']]) add.run(at, g);
  db.close();
  const s = testStore(file);
  assert.equal(version(s.db), SCHEMA_VERSION);
  const rows = s.db.prepare('SELECT group_name, recurred, happened_at FROM mistakes ORDER BY id').all() as Array<{ group_name: string; recurred: number; happened_at: string }>;
  assert.deepEqual(rows.map((r) => r.group_name), ['확인 없이 추천', '확인 없이 추천', '확인 없이 추천', '확인 없이 추천', '지어낸 말']);
  // The earliest of the merged group is the first; the rest are repeats.
  assert.deepEqual(rows.map((r) => r.recurred), [1, 0, 1, 1, 0]);
  assert.ok(fs.readdirSync(path.join(path.dirname(file), 'backups')).length >= 1, 'migrated after a backup');
  const m = s.remember({ kind: 'decision', content: 'x로 정함.' });
  s.db.prepare("INSERT INTO memory_quotes (memory_id, quote, status) VALUES (?, 'x로 하자', 'pending')").run(m.id);
});

// [늘 남김] 없으면 놓치는 실수: 답 검사가 검사 id(english, path-prose·path-pair·path-link)로 적은 실수가 옮기기(22) 뒤에도 사람이 쓰던
// 분류(영어 답, 경로 표기)와 갈라져 재발로 세지 못하거나, 다른 분류까지 바뀌거나, 백업 없이 옮긴다.
test('migration 22: the answer checks\' English and path group ids join the groups people wrote, repeats counted again', () => {
  const file = path.join(tempDir(), 'm22.db');
  const db = testDb(file, 21);
  const add = db.prepare("INSERT INTO mistakes (happened_at, what, made_by, found_by, group_name, cause, recurred, created_at) VALUES (?, 'x', '비서', '장치', ?, '안 지킴', 0, '2026-11-18T00:00:00Z')");
  const rows: Array<[string, string]> = [
    ['2026-11-10T00:00:00Z', 'english'],
    ['2026-11-01T00:00:00Z', '영어 답'],
    ['2026-11-12T00:00:00Z', 'path-link'],
    ['2026-11-11T00:00:00Z', 'path-pair'],
    ['2026-11-13T00:00:00Z', 'path-prose'],
    ['2026-11-14T00:00:00Z', '경로 표기'],
    ['2026-11-02T00:00:00Z', '지어낸 말'],
  ];
  for (const [at, g] of rows) add.run(at, g);
  db.close();
  const s = testStore(file);
  assert.equal(version(s.db), SCHEMA_VERSION);
  const got = s.db.prepare('SELECT group_name, recurred FROM mistakes ORDER BY id').all() as Array<{ group_name: string; recurred: number }>;
  assert.deepEqual(got.map((r) => r.group_name), ['영어 답', '영어 답', '경로 표기', '경로 표기', '경로 표기', '경로 표기', '지어낸 말']);
  // In each group the earliest is the first and the rest are repeats; another group is left as it was.
  assert.deepEqual(got.map((r) => r.recurred), [1, 0, 1, 0, 1, 1, 0]);
  assert.ok(fs.readdirSync(path.join(path.dirname(file), 'backups')).length >= 1, 'migrated after a backup');
});

// [늘 남김] 없으면 놓치는 실수: 할 일 표·일정 표를 더하는 옮기기(19)가 기억 표를 건드려 기억·대화가 어긋나거나, 백업 없이 옮기거나, 할 일 표가
// 대화를 가리킨 채 그 대화를 지울 때 외래 키에 막혀 "비서 대화 삭제"가 실패한다.
test('migration 19: the action and calendar tables come after a backup, memories and talk untouched; deleting a cited row unlinks it', () => {
  const file = path.join(tempDir(), 'm19.db');
  const old = testStore(file, 18);
  old.appendLog([{ session_id: 's', message_uuid: 'u1', role: 'user', content: '모종 사기', created_at: new Date().toISOString() }]);
  const action = old.remember({ kind: 'action', content: '토마토 모종을 산다.', sourceLogId: 1 });
  const before = old.db.prepare('SELECT id, kind, content, source_log_id FROM memories ORDER BY id').all();
  old.db.close();
  const s = testStore(file);
  assert.equal((s.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
  assert.deepEqual(s.db.prepare('SELECT id, kind, content, source_log_id FROM memories ORDER BY id').all(), before);
  assert.ok(fs.readdirSync(path.join(path.dirname(file), 'backups')).length >= 1, 'migrated after a backup');
  s.setAction(action.id, { owner: 'user', due: '2026-11-20', condition: { kind: 'task_done', value: '3' }, by: 'test', logId: 1 });
  assert.throws(() => s.db.prepare("UPDATE memory_actions SET state = 'gone' WHERE memory_id = ?").run(action.id), /CHECK constraint/);
  s.replaceCalendarRange('2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', [{ uid: 'u', recurrence_at: '2026-11-02T01:00:00.000Z', start_at: '2026-11-02T01:00:00.000Z', end_at: null, all_day: false, title: '회의', location: null }], new Date().toISOString());
  assert.equal(s.calendarEventsBetween('2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z').length, 1);
  s.dropLogRows([1], [], 'x', new Date().toISOString());
  assert.equal(s.getAction(action.id)?.marked_log_id, null, 'the deleted row is unlinked, the action kept');
  assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(), []);
});

// [늘 남김] 없으면 놓치는 실수: 다시 볼 날·닫는 갈래를 더하는 옮기기(24)가 백업 없이 돌거나, 할 일 값을 잃거나, 이미 열린 비서 할 일 가운데
// 다시 떠오를 길이 없는 것(글 조건, 기한·조건 없음)에 다시 볼 날을 붙이지 않아 계속 묻히거나, 닫힌 할 일·사용자 할 일·기한 있는 할 일에까지 붙인다.
test('migration 24: open secretary to-dos nothing brings back get a review date 14 days after they were made, after a backup; the rest keep theirs', () => {
  const file = path.join(tempDir(), 'm24.db');
  const old = testStore(file, 23);
  const add = (content: string, values: { owner: 'user' | 'secretary'; due_at?: string; cond_kind?: string; cond_value?: string }, created: string) => {
    const id = old.remember({ kind: 'action', content }).id;
    old.db.prepare('UPDATE memories SET created_at = ? WHERE id = ?').run(created, id);
    old.db
      .prepare("INSERT INTO memory_actions (memory_id, owner, due_at, cond_kind, cond_value, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'waiting', ?, ?)")
      .run(id, values.owner, values.due_at ?? null, values.cond_kind ?? null, values.cond_value ?? null, created, created);
    return id;
  };
  // 2026-11-10 20:00 UTC is 11-11 in Korea: the date counted is the local one.
  const text = add('로고를 받으면 넣는다', { owner: 'secretary', cond_kind: 'text', cond_value: '로고 받음' }, '2026-11-10T20:00:00.000Z');
  const bare = add('폴더를 정리한다', { owner: 'secretary' }, '2026-11-12T01:00:00.000Z');
  const dated = add('보고서를 낸다', { owner: 'secretary', due_at: '2026-11-30' }, '2026-11-12T01:00:00.000Z');
  const users = add('사진을 보낸다', { owner: 'user', cond_kind: 'text', cond_value: '가게 열림' }, '2026-11-12T01:00:00.000Z');
  const closed = add('닫힌 일', { owner: 'secretary', cond_kind: 'text', cond_value: 'x' }, '2026-11-12T01:00:00.000Z');
  old.forget(closed, '끝남');
  const before = old.db.prepare('SELECT memory_id, owner, due_at, cond_kind, cond_value, state FROM memory_actions ORDER BY memory_id').all();
  old.db.close();
  const s = testStore(file);
  assert.equal(version(s.db), SCHEMA_VERSION);
  assert.ok(backups(path.dirname(file)).length >= 1, 'migrated after a backup');
  assert.deepEqual(s.db.prepare('SELECT memory_id, owner, due_at, cond_kind, cond_value, state FROM memory_actions ORDER BY memory_id').all(), before);
  const review = (id: number) => s.getAction(id)?.review_at ?? null;
  assert.deepEqual([review(text), review(bare), review(dated), review(users), review(closed)], ['2026-11-25', '2026-11-26', null, null, null]);
  assert.throws(() => s.db.prepare("INSERT INTO action_closes (memory_id, kind, closed_by, closed_at) VALUES (?, 'later', 'x', 'y')").run(closed), /CHECK constraint/);
  assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(), []);
});

// [늘 남김] 없으면 놓치는 실수: 누가 정했나·근거 목록 칸을 더하는 옮기기(26)가 백업 없이 돌거나, 기억 글·연결을 바꾸거나, 모르는 출처를
// 짐작으로 채우거나, 대체된 옛 기억의 근거 대화를 지금 기억에서 잃는다. 그 뒤 대체·합치기가 옛 근거를 옮기지 않는다.
test('migration 26: memories get who decided them and the rows they rest on, filled only where the DB tells, after a backup', () => {
  const file = path.join(tempDir(), 'm26.db');
  const old = testStore(file, 25);
  old.appendLog([1, 2, 3, 4].map((n) => ({ session_id: 's', message_uuid: `u${n}`, role: 'user' as const, content: n === 2 ? 'b1 c2' : `말 ${n}`, created_at: new Date(Date.now() - 60_000 + n).toISOString() })));
  const first = old.remember({ kind: 'decision', content: '처음 결정', sourceLogId: 1 }).id;
  const picked = old.remember({ kind: 'decision', content: '고른 결정', sourceLogId: 2, supersedes: [first] }).id;
  old.db.prepare("INSERT INTO memory_quotes (memory_id, quote, status, log_id, line, checked_at) VALUES (?, 'b1 c2', 'found', 2, 1, 'x')").run(picked);
  const said = old.remember({ kind: 'decision', content: '말한 결정', sourceLogId: 4 }).id;
  old.db.prepare("INSERT INTO memory_quotes (memory_id, quote, status, log_id, line, checked_at) VALUES (?, '말 3', 'found', 3, 1, 'x')").run(said);
  const advised = old.remember({ kind: 'note', content: '비서가 Haiku를 권함: 싸다' }).id;
  const plain = old.remember({ kind: 'fact', content: '그냥 사실', sourceLogId: 3 }).id;
  const before = old.db.prepare('SELECT id, kind, content, source_log_id, superseded_by, valid_to FROM memories ORDER BY id').all();
  old.db.close();
  const s = testStore(file);
  assert.equal(version(s.db), SCHEMA_VERSION);
  assert.ok(backups(path.dirname(file)).length >= 1, 'migrated after a backup');
  assert.deepEqual(s.db.prepare('SELECT id, kind, content, source_log_id, superseded_by, valid_to FROM memories ORDER BY id').all(), before, 'nothing else changes');
  const row = (id: number) => ({ ...(s.db.prepare('SELECT origin, evidence_log_ids FROM memories WHERE id = ?').get(id) as { origin: string | null; evidence_log_ids: string | null }) });
  assert.deepEqual(row(picked), { origin: 'user_chose', evidence_log_ids: '[1]' }, 'a labelled answer is a pick; the replaced memory\'s row is carried');
  assert.deepEqual(row(said), { origin: 'user_said', evidence_log_ids: '[3]' }, 'the quote\'s row when it is another row');
  assert.deepEqual(row(advised), { origin: 'assistant_proposed', evidence_log_ids: null });
  assert.deepEqual(row(plain), { origin: null, evidence_log_ids: null }, 'not known stays empty');
  assert.deepEqual(row(first).origin, null, 'a decision without a found quote is not guessed');
  assert.throws(() => s.db.prepare("UPDATE memories SET origin = 'guess' WHERE id = ?").run(plain), /CHECK constraint/);
  // After it: a replacement carries every row the old memory rested on.
  const next = s.remember({ kind: 'decision', content: '다시 고친 결정', sourceLogId: 4, supersedes: [picked] }).id;
  assert.deepEqual(evidenceOf(s.getMemory(next)!), [4, 1, 2]);
  assert.equal(s.getMemory(next)!.origin, null, 'the store writes only what it is given');
});

// [늘 남김] 없으면 놓치는 실수: 남은 질문을 meta에서 표로 옮기며 질문·닫힌 기록·읽은 자리를 잃거나, 기억 표를 다시 만들며 번호·연결·색인을 잃거나,
// 맨 끝 기억을 지운 뒤 그 번호가 새 기억에 다시 쓰인다(DB 옮기기).
test('migration 27: open questions move from meta to session_questions whole, memories keep every id and link and never reuse one; a backup first', () => {
  const file = path.join(tempDir(), 'm27.db');
  const old = testStore(file, 26);
  old.appendLog([1, 2].map((n) => ({ session_id: 's', message_uuid: `u${n}`, role: 'user' as const, content: `말 ${n}`, created_at: new Date(Date.now() - 60_000 + n).toISOString() })));
  const a = old.remember({ kind: 'decision', content: '첫 결정', sourceLogId: 1, tags: ['비서', '시험'] }).id;
  const b = old.remember({ kind: 'fact', content: '둘째 사실', sourceLogId: 2, supersedes: [a] }).id;
  const todo = old.remember({ kind: 'action', content: '로고를 넣는다', tags: ['비서', '할 일'] }).id;
  old.setAction(todo, { owner: 'secretary', condition: { kind: 'text', value: '로고 받음' }, by: 'test' });
  old.setAnswerReason(2, 'already_saved', b);
  const c = old.remember({ kind: 'fact', content: '맨 끝 사실' }).id;
  const at = new Date().toISOString();
  const actions = old.db.prepare('SELECT * FROM memory_actions ORDER BY memory_id').all();
  const indexed = old.db.prepare('SELECT rowid FROM memories_fts ORDER BY rowid').all();
  old.setJson('open_questions', {
    lastLogId: 2,
    open: ['A', 'B'],
    defs: { A: { text: 'A. 알림 시각은요?', session: 's', at, logId: 1, formerly: ['G'], name: '알림 시각' }, B: { text: 'B. 이름은요?', session: 's', at, logId: 2 } },
    closed: { C: { at, reason: 'answered', evidence: 2, logId: 1 }, D: { at, reason: 'not-in-list', evidence: 1 } },
  });
  const memories = old.db.prepare('SELECT * FROM memories ORDER BY id').all();
  const tags = old.db.prepare('SELECT * FROM memory_tags ORDER BY memory_id, position').all();
  const indexes = old.db.prepare("SELECT name FROM sqlite_master WHERE tbl_name = 'memories' AND type = 'index' ORDER BY name").all();
  old.db.close();
  const s = testStore(file, BEFORE_WORKS);
  assert.equal(version(s.db), BEFORE_WORKS);
  assert.ok(backups(path.dirname(file)).length >= 1, 'migrated after a backup');
  assert.deepEqual(s.db.prepare('SELECT * FROM memories ORDER BY id').all(), memories, 'every row and column as it was');
  assert.deepEqual(s.db.prepare('SELECT * FROM memory_tags ORDER BY memory_id, position').all(), tags);
  assert.deepEqual(s.db.prepare("SELECT name FROM sqlite_master WHERE tbl_name = 'memories' AND type = 'index' ORDER BY name").all(), indexes);
  assert.match((s.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'memories'").get() as { sql: string }).sql, /AUTOINCREMENT/);
  assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(s.getMemory(a)!.superseded_by, b);
  // What other tables say about memories by number still names the same ones: a to-do's values, an answer's reason, the word index.
  assert.deepEqual(s.db.prepare('SELECT * FROM memory_actions ORDER BY memory_id').all(), actions);
  assert.equal(s.getAction(todo)?.cond_value, '로고 받음');
  assert.equal(s.answerReasons([2]).get(2)?.memory_id, b);
  assert.deepEqual(s.db.prepare('SELECT rowid FROM memories_fts ORDER BY rowid').all(), indexed);
  // The open questions: the same list read back from the table, the meta value gone.
  assert.equal(s.getMeta('open_questions'), undefined);
  assert.deepEqual(readOpenQuestionState(s), {
    lastLogId: 2,
    open: ['A', 'B'],
    defs: { A: { text: 'A. 알림 시각은요?', session: 's', at, logId: 1, formerly: ['G'], name: '알림 시각' }, B: { text: 'B. 이름은요?', session: 's', at, logId: 2 } },
    closed: { C: { at, reason: 'answered', evidence: 2, logId: 1 }, D: { at, reason: 'not-in-list', evidence: 1 } },
  });
  // A memory deleted at the end does not give its id to the next one.
  s.db.prepare('DELETE FROM memory_tags WHERE memory_id = ?').run(c);
  s.db.prepare('DELETE FROM memories WHERE id = ?').run(c);
  assert.ok(s.remember({ kind: 'fact', content: '새 사실' }).id > c);
});

// [늘 남김] 없으면 놓치는 실수: 실수 기록 표를 AUTOINCREMENT로 다시 만들며 행·번호·칸·제약·색인을 잃거나, 남은 질문 표의 안 쓰는 origin 칸을 지우다
// 질문 행을 잃거나, 백업 없이 옮긴다(DB 옮기기).
test('migration 30: mistakes keep every row, id, column, constraint and index with AUTOINCREMENT; session_questions loses origin, rows kept; a backup first', () => {
  const file = path.join(tempDir(), 'm30.db');
  const old = testStore(file, 29);
  const m = (what: string, group: string) => old.recordMistake({ what, group, madeBy: '비서', foundBy: '사용자', cause: '안 지킴', logIds: [900101], happenedAt: '2026-11-06T10:00:00Z' }).id;
  m('첫 실수', '영어 답');
  const mid = m('가운데 실수', '경로 표기');
  m('셋째 실수', '영어 답');
  const end = m('끝 실수', '경로 표기');
  // A gap in the middle, kept as it is.
  old.db.prepare('DELETE FROM mistakes WHERE id = ?').run(mid);
  const add = old.db.prepare("INSERT INTO session_questions (asked_by, asked_to, session_id, label, text, origin, state, updated_at) VALUES ('secretary', 'user', 's', ?, ?, ?, ?, ?)");
  add.run('A', 'A. 알림 시각은요?', 'answer', 'open', new Date().toISOString());
  add.run('B', 'B. 이름은요?', null, 'closed', new Date().toISOString());
  const mistakes = old.db.prepare('SELECT * FROM mistakes ORDER BY id').all();
  const cols = (db: DatabaseSync, t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown; pk: number }>).map((c) => ({ ...c }));
  const mistakeCols = cols(old.db, 'mistakes');
  const questions = (old.db.prepare('SELECT * FROM session_questions ORDER BY id').all() as Array<Record<string, unknown>>).map(({ origin: _, ...r }) => r);
  const questionCols = cols(old.db, 'session_questions').filter((c) => c.name !== 'origin').map(({ cid: _, ...c }: Record<string, unknown>) => c);
  const oldSql = (old.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'mistakes'").get() as { sql: string }).sql;
  const index = old.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'mistakes_group'").get();
  old.db.close();
  const s = testStore(file, 30);
  assert.equal(version(s.db), 30);
  assert.ok(backups(path.dirname(file)).length >= 1, 'migrated after a backup');
  assert.deepEqual(s.db.prepare('SELECT * FROM mistakes ORDER BY id').all(), mistakes, 'every row and id as it was');
  assert.deepEqual(cols(s.db, 'mistakes'), mistakeCols, 'every column, type, default and NOT NULL as it was');
  const newSql = (s.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'mistakes'").get() as { sql: string }).sql;
  // The name as RENAME writes it ("mistakes") aside.
  const body = (sql: string) => sql.replace(/^CREATE TABLE\s+"?mistakes"?\s*/, '');
  assert.equal(body(newSql), body(oldSql).replace(/\bid\s+INTEGER\s+PRIMARY\s+KEY\b/, 'id INTEGER PRIMARY KEY AUTOINCREMENT'), 'the same statement (CHECKs included), only AUTOINCREMENT added');
  assert.deepEqual(s.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'mistakes_group'").get(), index);
  assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.throws(() => s.recordMistake({ what: 'x', group: 'g', madeBy: '비서', foundBy: '누군가' as '사용자', cause: '안 지킴' }), /CHECK/);
  // A last id deleted from now on is not handed out again (one deleted before has left no trace to keep).
  s.db.prepare('DELETE FROM mistakes WHERE id = ?').run(end);
  assert.ok(s.recordMistake({ what: '새 실수', group: '영어 답', madeBy: '비서', foundBy: '사용자', cause: '안 지킴' }).id > end);
  assert.deepEqual((s.db.prepare('SELECT * FROM session_questions ORDER BY id').all() as Array<Record<string, unknown>>).map((r) => ({ ...r })), questions);
  assert.deepEqual(cols(s.db, 'session_questions').map(({ cid: _, ...c }: Record<string, unknown>) => c), questionCols, 'origin gone, the rest as it was');
});

// [늘 남김] 없으면 놓치는 실수: 상황판을 프로그램이 만들게 된 뒤 옛 상황판 글(지운 대화를 담을 수 있는)이 DB에 남거나, 옮기며 다른 meta 값이나
// 새 세션의 "상황판 기다림" 표시까지 지우거나, 태그 경계 목록 표를 지우다 기억이 바뀌거나, 백업 없이 옮긴다(DB 옮기기).
test('migration 31: the situation board\'s stored keys and the tag check list go, other meta and the memories stay; a backup first', () => {
  const file = path.join(tempDir(), 'm31.db');
  const old = testStore(file, 30);
  const keep = old.remember({ kind: 'fact', content: '남을 기억', tags: ['텃밭', '할 일'] }).id;
  old.db.prepare('INSERT INTO memory_tag_checks (memory_id, tags) VALUES (?, 2)').run(keep);
  for (const key of OLD_BOARD_KEYS) old.setMeta(key, '{"text":"옛 판"}');
  old.setMeta('board_shown:s1', '{"text":"옛 판"}');
  old.setMeta('board_pending:s2', new Date().toISOString());
  old.setMeta('consolidate_job', '{"done":true}');
  const memories = old.db.prepare('SELECT * FROM memories ORDER BY id').all();
  old.db.close();
  const s = testStore(file, 31);
  assert.equal(version(s.db), 31);
  assert.ok(backups(path.dirname(file)).length >= 1, 'migrated after a backup');
  for (const key of [...OLD_BOARD_KEYS, 'board_shown:s1']) assert.equal(s.getMeta(key), undefined, key);
  assert.ok(s.getMeta('board_pending:s2'), 'a session waiting for its board keeps its flag');
  assert.equal(s.getMeta('consolidate_job'), '{"done":true}');
  assert.equal(s.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'memory_tag_checks'").get(), undefined);
  assert.deepEqual(s.db.prepare('SELECT * FROM memories ORDER BY id').all(), memories);
  assert.deepEqual(s.tagsOf(keep), ['텃밭', '할 일']);
});

// [늘 남김] 없으면 놓치는 실수: 남은 질문 표를 'condition-unmet'을 받게 다시 만들며 행·번호·칸·제약·색인을 잃거나, 지운 끝 번호를 다시
// 내주거나, 옛 닫힘 까닭을 바꾸거나, 백업 없이 옮긴다(DB 옮기기).
test('migration 32: session_questions takes condition-unmet, every row, id, column, other constraint and index kept; a backup first', () => {
  const file = path.join(tempDir(), 'm32.db');
  const old = testStore(file, 31);
  const add = old.db.prepare("INSERT INTO session_questions (asked_by, asked_to, session_id, label, text, state, close_reason, closed_at, options, updated_at) VALUES ('secretary', 'user', 's', ?, ?, ?, ?, ?, ?, ?)");
  const now = new Date().toISOString();
  add.run('A', 'A. 알림 시각은요?', 'open', null, null, '{"label":"A","options":["예"]}', now);
  add.run('B', '', 'closed', 'not-in-list', now, null, now);
  add.run('C', '', 'closed', 'answered', now, null, now);
  add.run('D', '', 'closed', 'expired', now, null, now);
  // A deleted last row: its id is not handed out again.
  old.db.prepare("DELETE FROM session_questions WHERE label = 'D'").run();
  assert.throws(() => add.run('E', '', 'closed', 'condition-unmet', now, null, now), /CHECK/);
  const rows = old.db.prepare('SELECT * FROM session_questions ORDER BY id').all();
  const cols = (db: DatabaseSync) => (db.prepare('PRAGMA table_info(session_questions)').all() as Array<Record<string, unknown>>).map((c) => ({ ...c }));
  const oldCols = cols(old.db);
  const oldSql = (old.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'session_questions'").get() as { sql: string }).sql;
  const index = old.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'session_questions_asked'").get();
  old.db.close();
  const s = testStore(file, 32);
  assert.equal(version(s.db), 32);
  assert.ok(backups(path.dirname(file)).length >= 1, 'migrated after a backup');
  assert.deepEqual(s.db.prepare('SELECT * FROM session_questions ORDER BY id').all(), rows, 'every row, id and close reason as it was');
  assert.deepEqual(cols(s.db), oldCols);
  const newSql = (s.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'session_questions'").get() as { sql: string }).sql;
  const body = (sql: string) => sql.replace(/^CREATE TABLE\s+"?session_questions"?\s*/, '');
  assert.equal(body(newSql), body(oldSql).replace("'purged')", "'purged', 'condition-unmet')"), 'only the close reason list changed');
  assert.deepEqual(s.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'session_questions_asked'").get(), index);
  s.db.prepare("INSERT INTO session_questions (asked_by, asked_to, session_id, label, text, state, close_reason, closed_at, options, updated_at) VALUES ('secretary', 'user', 's', ?, ?, ?, ?, ?, ?, ?)").run('E', '', 'closed', 'condition-unmet', now, null, now);
  const e = s.db.prepare("SELECT id FROM session_questions WHERE label = 'E'").get() as { id: number };
  assert.ok(e.id > Math.max(...(rows as Array<{ id: number }>).map((r) => r.id)) + 1, 'the deleted last id is not given again');
  assert.throws(() => s.db.prepare("INSERT INTO session_questions (asked_by, asked_to, label, state, close_reason, updated_at) VALUES ('secretary', 'user', 'F', 'closed', 'whatever', ?)").run(now), /CHECK/);
  assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(), []);
});

// [늘 남김] 없으면 놓치는 실수: 다 쓴 측정 기록을 지우는 옮기기(33)가 다른 사용량 기록까지 지우거나, 백업 없이 옮긴다(DB 옮기기).
test('migration 33: the old measurement rows of usage_log go, every other row stays; a backup first', () => {
  const file = path.join(tempDir(), 'm33.db');
  const old = testStore(file, 32);
  const add = old.db.prepare('INSERT INTO usage_log (event, tokens, detail, created_at) VALUES (?, ?, ?, ?)');
  const now = new Date().toISOString();
  for (const e of ['semantic_trial', 'auto_recall', 'board_wait', 'context_reset', 'semantic_trial']) add.run(e, 1, '{}', now);
  const kept = old.db.prepare("SELECT * FROM usage_log WHERE event NOT IN ('semantic_trial', 'board_wait') ORDER BY id").all();
  assert.equal(kept.length, 2);
  old.db.close();
  const s = testStore(file, 33);
  assert.equal(version(s.db), 33);
  assert.ok(backups(path.dirname(file)).length >= 1, 'migrated after a backup');
  assert.deepEqual(s.db.prepare('SELECT * FROM usage_log ORDER BY id').all(), kept);
});

// [늘 남김] 없으면 놓치는 실수: 같은 턴에 무른 실수 기록(deleteMistake)이 지워지지 않거나, 지운 끝 번호를 다음 실수가 다시 받아 말한 실수 번호가 다른 실수를 가리킨다(DB 옮기기).
test('deleteMistake removes the row, and a deleted last mistake id is never handed out again', () => {
  const s = tempStore();
  const rec = (what: string) => s.recordMistake({ what, group: '영어 답', madeBy: '비서', foundBy: '사용자', cause: '안 지킴' }).id;
  rec('첫 실수');
  const last = rec('끝 실수');
  assert.equal(deleteMistake(s.db, last), true);
  assert.equal(deleteMistake(s.db, last), false, 'nothing left to delete');
  assert.equal(s.db.prepare('SELECT 1 FROM mistakes WHERE id = ?').get(last), undefined);
  assert.ok(rec('새 실수') > last);
});

// [늘 남김] 없으면 놓치는 실수: 질문 대기 상태를 더하려 tasks를 다시 만드는 옮기기(20)에서 업무 번호·기록·상태가 바뀌거나, 색인을 잃거나, 백업 없이 옮기거나,
// 새 상태가 CHECK에 걸려 업무 세션의 [질문]을 기록하지 못한다.
test('migration 20: tasks keep their ids, records and statuses, after a backup; asking is a status, anything else still refused', () => {
  const dir = tempDir();
  const file = path.join(dir, 'secretary.db');
  const old = testStore(file, 19);
  const ws = old.createWorkspace({ kind: 'solo', name: 'video', title: '영상', purpose: '영상 제작', folder: 'C:/ws/video', agents: [] });
  const now = new Date().toISOString();
  const add = old.db.prepare('INSERT INTO tasks (id, workspace_id, name, title, goal, output_dir, status, session_ref, result, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  add.run(4, ws.id, 'a', 'A', 'g', 'o1', 'running', 'bg:1', null, now, now);
  add.run(8, ws.id, 'b', 'B', 'g', 'o2', 'done', 'bg:2', '보고 확인함', now, now);
  add.run(11, ws.id, 'c', 'C', 'g', 'o3', 'ready', null, null, now, now);
  const rows = (db: DatabaseSync) => db.prepare('SELECT * FROM tasks ORDER BY id').all().map((r) => ({ ...r }));
  const before = rows(old.db);
  old.db.close();

  const s = testStore(file, BEFORE_WORKS);
  assert.equal(version(s.db), BEFORE_WORKS);
  assert.deepEqual(rows(s.db), before);
  s.db.prepare("UPDATE tasks SET status = 'asking' WHERE id = 4").run();
  assert.deepEqual(s.db.prepare("SELECT id FROM tasks WHERE status = 'asking'").all().map((t) => t.id), [4]);
  assert.throws(() => s.db.prepare("UPDATE tasks SET status = 'review' WHERE id = 8").run(), /CHECK constraint/);
  assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(), []);
  for (const name of ['tasks_workspace', 'tasks_status']) assert.ok(s.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name), name);
  s.db.close();
  assert.equal(backups(dir).length, 1, 'the old DB is copied before the rebuild');
});
// [늘 남김] 없으면 놓치는 실수: 태그를 태그 표로 옮기고 단어 색인을 본문 사본 없는 방식으로 다시 만드는 옮기기(21)에서 태그·주제가 바뀌거나,
// 대화·기억 검색 결과가 달라지거나, 대화를 지워도 색인에 남거나, 백업 없이 옮긴다.
test('migration 21: tags move to the tag tables split by spaces, the word indexes keep no text copy, searches find the same; a backup first', () => {
  const dir = tempDir();
  const file = path.join(dir, 'secretary.db');
  const old = testStore(file, 20);
  const at = new Date(Date.now() - 60_000).toISOString();
  old.appendLog([
    { session_id: 's', message_uuid: 'u1', role: 'user', content: '토마토 모종을 서울에서 산다', created_at: at },
    { session_id: 's', message_uuid: 'u2', role: 'assistant', content: '서울 화원 목록을 찾았어요', created_at: at },
    { session_id: 's', message_uuid: 'u3', role: 'user', content: '감자는 다음 주에', created_at: at },
  ]);
  const a = old.remember({ kind: 'action', content: '토마토 모종을 산다.', tags: ['텃밭', '할 일'], sourceLogId: 1 }).id;
  const b = old.remember({ kind: 'decision', content: '감자는 다음 주에 심는다.', tags: ['텃밭'] }).id;
  const dup = old.remember({ kind: 'fact', content: '비서 배포판 실수를 줄인다.', tags: ['비서'] }).id;
  const gone = old.remember({ kind: 'fact', content: '옛 텃밭 위치', tags: ['텃밭', '위치'] }).id;
  old.forget(gone, '시험');
  // The old string could hold a word twice: one is kept, its index entry and vector stay as they were (searches rank as before).
  old.db.prepare("UPDATE memories SET tags = '비서 실수 비서 배포판' WHERE id = ?").run(dup);
  old.db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(dup);
  old.db.prepare("INSERT INTO memories_fts (rowid, terms) VALUES (?, '비서 배포 포판 실수')").run(dup);
  for (const id of [a, b, dup]) old.db.prepare('INSERT INTO memory_vectors (memory_id, model, vector) VALUES (?, ?, ?)').run(id, 'm', new Uint8Array([1, 2, 3, 4]));
  const logHits = (s: Store) => ['서울', '토마토', '감자'].map((q) => s.searchLog(q, { limit: 10 }).map((r) => r.id));
  // Read the same way before and after (the store's readers need the tag tables): ids in bm25 order.
  const memHits = (s: Store) => ['토마토 모종', '감자', '텃밭', '할 일'].map((q) => (s.db.prepare('SELECT rowid AS id FROM memories_fts WHERE memories_fts MATCH ? ORDER BY bm25(memories_fts), rowid').all(ftsQuery(queryTerms(q))) as Array<{ id: number }>).map((r) => r.id));
  const before = { log: logHits(old), mem: memHits(old), tags: old.db.prepare('SELECT id, tags FROM memories ORDER BY id').all().map((r) => ({ ...r })) };
  old.db.close();

  const s = testStore(file);
  assert.equal(version(s.db), SCHEMA_VERSION);
  assert.deepEqual(logHits(s), before.log, 'the conversation search finds the same rows in the same order');
  assert.deepEqual(memHits(s), before.mem, 'the memory search finds the same memories in the same order');
  // Split by spaces, joined again they read as before; the topic is the first.
  assert.deepEqual(s.tagsOf(a), ['텃밭', '할', '일']);
  assert.equal(s.getMemory(a)?.tags, '텃밭 할 일');
  assert.equal(s.getMemory(a)?.topic, '텃밭');
  assert.deepEqual(s.tagsOf(dup), ['비서', '실수', '배포판']);
  assert.equal(s.getMemory(dup)?.topic, '비서/실수', 'the secretary topic is summarised per its second tag');
  for (const r of before.tags) if (r.id !== dup) assert.equal(s.getMemory(Number(r.id))?.tags, r.tags);
  // The list of memories to check it made goes at migration 31 (the boundaries were all set).
  assert.equal(s.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'memory_tag_checks'").get(), undefined);
  s.forget(a, '시험');
  assert.deepEqual(s.searchMemories('실수', { limit: 5 }).map((m) => m.id), [dup]);
  assert.deepEqual(s.db.prepare('SELECT memory_id FROM memory_vectors ORDER BY memory_id').all().map((r) => r.memory_id), [a, b, dup]);
  const columns = (s.db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map((c) => c.name);
  assert.ok(!columns.includes('tags'), columns.join(','));
  const names = (s.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%fts%' OR name LIKE 'usage_log%' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
  assert.ok(!names.includes('raw_log_fts_content') && !names.includes('memories_fts_content'), names.join(','));
  assert.ok(names.includes('usage_log_event'), names.join(','));
  assert.match((s.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'raw_log_fts'").get() as { sql: string }).sql, /content=''.*contentless_delete=1/);
  assert.equal(s.corpusStats(['토마']).docFreq.get('토마'), 1, 'the vocabulary table reads the new index');
  // A tag of two words stays whole from now on; deleting a conversation row takes it out of the index.
  const c = s.remember({ kind: 'action', content: '고추 모종을 산다.', tags: ['텃밭', '할 일'] }).id;
  assert.deepEqual(s.tagsOf(c), ['텃밭', '할 일']);
  s.dropLogRows([1], [], 'x', new Date().toISOString());
  s.db.exec("INSERT INTO raw_log_fts (raw_log_fts) VALUES ('optimize')");
  assert.deepEqual(s.searchLog('토마토', { limit: 5 }), []);
  assert.deepEqual(s.searchLog('서울', { limit: 5 }).map((r) => r.id), [2]);
  assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal((s.db.prepare('PRAGMA quick_check').get() as { quick_check: string }).quick_check, 'ok');
  s.db.close();
  assert.equal(backups(dir).length, 1, 'the old DB is copied before the migration');
});
// 없으면 놓치는 실수: 코드 상수에만 새 값(업무 상태, 기억 종류 등)을 넣어 입력 검사는 통과하는데 DB CHECK에 걸려 저장이 실패하거나,
// 대시보드가 자기 상태 목록에 없는 업무를 조용히 빼고 보여 준다.
test('every CHECK list in the schema matches the code constant it stands for, and the dashboard shows every work status', () => {
  const s = tempStore();
  const sqlOf = (table: string) => (s.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string }).sql;
  const check = (table: string, column: string) => {
    const m = new RegExp(`${column}\\s+TEXT[^,]*CHECK \\(${column} IN \\(([^)]*)\\)\\)`).exec(sqlOf(table)) ?? new RegExp(`CHECK \\(${column} IN \\(([^)]*)\\)\\)`).exec(sqlOf(table));
    assert.ok(m, `${table}.${column} has a CHECK list`);
    return m[1].split(',').map((x) => x.trim().replace(/^'|'$/g, '')).sort();
  };
  const sorted = (xs: readonly string[]) => [...xs].sort();
  assert.deepEqual(check('works', 'status'), sorted(WORK_STATUSES));
  assert.deepEqual(check('works', 'executor'), sorted(WORK_EXECUTORS));
  assert.deepEqual(check('work_events', 'kind'), sorted(WORK_EVENT_KINDS));
  assert.deepEqual(sorted(DASHBOARD_STATUSES), sorted(WORK_STATUSES));
  assert.deepEqual(check('memories', 'kind'), sorted(MEMORY_KINDS));
  assert.deepEqual(check('memories', 'origin'), sorted(MEMORY_ORIGINS));
  assert.deepEqual(check('workspaces', 'kind'), sorted(WORKSPACE_KINDS));
  assert.deepEqual(check('memory_actions', 'owner'), sorted(ACTION_OWNERS));
  assert.deepEqual(check('memory_actions', 'cond_kind'), sorted(ACTION_COND_KINDS));
  assert.deepEqual(check('memory_actions', 'state'), sorted(ACTION_STATES));
  assert.deepEqual(check('mistakes', 'found_by'), sorted(MISTAKE_FINDERS));
  assert.deepEqual(check('mistakes', 'cause'), sorted(MISTAKE_CAUSES));
  assert.deepEqual(check('memory_pair_checks', 'verdict'), sorted(PAIR_VERDICTS));
  assert.deepEqual(check('action_closes', 'kind'), sorted(CLOSE_KINDS));
  assert.deepEqual(check('session_questions', 'close_reason'), sorted(CLOSE_REASONS));
});