import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '../src/store/schema.ts';
import { renderMainAgenda, type Store } from '../src/store/store.ts';
import { GROUP_USER_TURN, restoreWork, workState } from '../src/store/works.ts';
import { tempDir, tempStore, testStore } from './helpers.ts';
import { applyWorkUpdate, openSubtree, planLines, workLine } from '../src/workspace/work-update.ts';
import { mainAgendaBlock } from '../src/hooks/session-start.ts';
import { worksShown } from '../src/answer-compose/compose.ts';

/** The schema before the works table (tasks and main_agenda still there). */
const BEFORE_WORKS = 27;

const version = (db: DatabaseSync) => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
const rows = (db: DatabaseSync, sql: string, ...params: Array<string | number>) => db.prepare(sql).all(...params).map((r) => ({ ...r }));
const backups = (dir: string) => (fs.existsSync(path.join(dir, 'backups')) ? fs.readdirSync(path.join(dir, 'backups')) : []);

// [늘 남김] 없으면 놓치는 실수: 업무 표를 works로 옮기며 업무 번호·기록·상태를 잃거나 바꾸고, 주요 현안의 안건과 그 이력·메모(보류 조건)를
// 버리거나, 지금 보이던 주요 현안이 꺼지거나 끝난 안건이 켜지거나, 묶음 행 번호가 옛 업무 번호와 겹쳐 대화의 "업무 N"이 다른 업무를 가리키거나,
// 할 일의 업무 조건이 엉뚱한 업무를 보거나, 백업 없이 옮긴다(DB 옮기기).
test('migration 28: tasks keep their ids as works, each agenda item becomes one row with its history; the old tables go; a backup first', () => {
  const dir = tempDir();
  const file = path.join(dir, 'secretary.db');
  const old = testStore(file, BEFORE_WORKS);
  const ws = old.createWorkspace({ kind: 'solo', name: 'video', title: '영상', purpose: '영상 제작', folder: 'C:/ws/video', agents: [] });
  old.appendLog([
    { session_id: 's', message_uuid: 'u1', role: 'user', content: '이사 준비 시작하자', created_at: '2026-11-01T00:00:00.000Z' },
    { session_id: 's', message_uuid: 'u2', role: 'user', content: '블로그는 잠깐 미루자', created_at: '2026-11-02T00:00:00.000Z' },
  ]);
  const at = (d: number) => `2026-11-${String(d).padStart(2, '0')}T00:00:00.000Z`;
  const task = old.db.prepare('INSERT INTO tasks (id, workspace_id, name, title, goal, output_dir, status, session_ref, result, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  task.run(2, ws.id, 'a', '첫 영상', 'g1', 'output/research/a', 'done', 'bg:aaaa1111', '보고 확인함', at(1), at(2));
  task.run(5, ws.id, 'b', '둘째 영상', 'g2', 'output/research/b', 'cancelled', null, null, at(3), at(3));
  task.run(9, ws.id, 'c', '셋째 영상', 'g3', 'output/research/c', 'failed', 'bg:cccc3333', '렌더 실패', at(4), at(5));
  task.run(11, ws.id, 'd', '넷째 영상', 'g4', 'output/research/d', 'running', 'bg:dddd4444', null, at(6), at(6));
  task.run(12, ws.id, 'e', '다섯째 영상', 'g5', 'output/research/e', 'asking', 'bg:eeee5555', null, at(6), at(7));
  task.run(13, ws.id, 'f', '여섯째 영상', 'g6', 'output/research/f', 'ready', null, null, at(8), at(8));
  const agenda = old.db.prepare('INSERT INTO main_agenda (name, state, note, source_log_id, created_at) VALUES (?, ?, ?, ?, ?)');
  agenda.run('이사 준비', '진행 중', '', 1, at(1));
  agenda.run('블로그', '운영 중', '', null, at(1));
  agenda.run('이사 준비', '사용자 차례', '계약서 확인', null, at(2));
  agenda.run('블로그', '보류', '광고 승인되면 다시', 2, at(3));
  agenda.run('텃밭', '진행 중', '', null, at(3));
  agenda.run('텃밭', '끝남', '수확 끝', null, at(4));
  agenda.run('잘못 넣은 일', '진행 중', '', null, at(4));
  agenda.run('잘못 넣은 일', '지움', '', null, at(5));
  agenda.run('메모 없는 보류', '보류', '', null, at(5));
  const action = old.remember({ kind: 'action', content: '첫 영상 끝나면 썸네일 고르기' }).id;
  old.db.prepare("INSERT INTO memory_actions (memory_id, owner, cond_kind, cond_value, created_at, updated_at) VALUES (?, 'user', 'task_done', '2', ?, ?)").run(action, at(1), at(1));
  old.db.close();
  assert.deepEqual(backups(dir), []);

  const s = testStore(file);
  assert.equal(version(s.db), SCHEMA_VERSION);
  // Every task under its own id, its record kept, its status in the new words; a failed one is cancelled with its failure in the history.
  assert.deepEqual(
    rows(s.db, "SELECT id, status, executor, workspace_id, name, title, goal, output_dir, session_ref, result, evidence, created_at, updated_at FROM works WHERE executor = '업무 세션' ORDER BY id"),
    [
      { id: 2, status: '완료', executor: '업무 세션', workspace_id: ws.id, name: 'a', title: '첫 영상', goal: 'g1', output_dir: 'output/research/a', session_ref: 'bg:aaaa1111', result: '보고 확인함', evidence: '옛 tasks에서 옮김', created_at: at(1), updated_at: at(2) },
      { id: 5, status: '취소', executor: '업무 세션', workspace_id: ws.id, name: 'b', title: '둘째 영상', goal: 'g2', output_dir: 'output/research/b', session_ref: null, result: null, evidence: '옛 tasks에서 옮김', created_at: at(3), updated_at: at(3) },
      { id: 9, status: '취소', executor: '업무 세션', workspace_id: ws.id, name: 'c', title: '셋째 영상', goal: 'g3', output_dir: 'output/research/c', session_ref: 'bg:cccc3333', result: '렌더 실패', evidence: '옛 tasks에서 옮김(실패로 끝난 업무)', created_at: at(4), updated_at: at(5) },
      { id: 11, status: '진행', executor: '업무 세션', workspace_id: ws.id, name: 'd', title: '넷째 영상', goal: 'g4', output_dir: 'output/research/d', session_ref: 'bg:dddd4444', result: null, evidence: null, created_at: at(6), updated_at: at(6) },
      { id: 12, status: '사용자 차례', executor: '업무 세션', workspace_id: ws.id, name: 'e', title: '다섯째 영상', goal: 'g5', output_dir: 'output/research/e', session_ref: 'bg:eeee5555', result: null, evidence: null, created_at: at(6), updated_at: at(7) },
      { id: 13, status: '할 일', executor: '업무 세션', workspace_id: ws.id, name: 'f', title: '여섯째 영상', goal: 'g6', output_dir: 'output/research/f', session_ref: null, result: null, evidence: null, created_at: at(8), updated_at: at(8) },
    ],
  );
  assert.deepEqual(rows(s.db, "SELECT work_id, kind, text FROM work_events WHERE kind = '실패'"), [{ work_id: 9, kind: '실패', text: '렌더 실패' }]);
  // One row per agenda item, numbered after the last task in order of first appearance, with its latest state.
  assert.deepEqual(
    rows(s.db, 'SELECT id, title, status, executor, defer_condition, evidence, main_agenda, meta, source_log_id, created_at, updated_at FROM works WHERE executor IS NULL ORDER BY id'),
    [
      { id: 14, title: '이사 준비', status: '사용자 차례', executor: null, defer_condition: null, evidence: null, main_agenda: 1, meta: '{"note":"계약서 확인"}', source_log_id: 1, created_at: at(1), updated_at: at(2) },
      { id: 15, title: '블로그', status: '미룸', executor: null, defer_condition: '광고 승인되면 다시', evidence: null, main_agenda: 1, meta: null, source_log_id: null, created_at: at(1), updated_at: at(3) },
      { id: 16, title: '텃밭', status: '완료', executor: null, defer_condition: null, evidence: '옛 주요 현안에서 옮김(끝남): 수확 끝', main_agenda: 0, meta: null, source_log_id: null, created_at: at(3), updated_at: at(4) },
      { id: 17, title: '잘못 넣은 일', status: '취소', executor: null, defer_condition: null, evidence: '옛 주요 현안에서 옮김(지움)', main_agenda: 0, meta: null, source_log_id: null, created_at: at(4), updated_at: at(5) },
      { id: 18, title: '메모 없는 보류', status: '미룸', executor: null, defer_condition: '옛 주요 현안에서 보류(다시 꺼낼 조건이 적혀 있지 않음)', evidence: null, main_agenda: 1, meta: null, source_log_id: null, created_at: at(5), updated_at: at(5) },
    ],
  );
  // Every agenda row is in the history, its state in the new words, its note and its conversation row kept.
  assert.deepEqual(rows(s.db, "SELECT work_id, status, text, source_log_id, created_at FROM work_events WHERE kind = '상태' AND work_id IN (14, 15) ORDER BY id"), [
    { work_id: 14, status: '진행', text: '', source_log_id: 1, created_at: at(1) },
    { work_id: 15, status: '운영 중', text: '', source_log_id: null, created_at: at(1) },
    { work_id: 14, status: '사용자 차례', text: '계약서 확인', source_log_id: null, created_at: at(2) },
    { work_id: 15, status: '미룸', text: '광고 승인되면 다시', source_log_id: 2, created_at: at(3) },
  ]);
  assert.equal(rows(s.db, "SELECT 1 FROM work_events WHERE kind = '상태'").length, 9, 'one history row per agenda row');
  assert.equal(rows(s.db, 'SELECT 1 FROM work_events WHERE handled_at IS NULL').length, 0, 'what was moved needs nothing more');
  assert.deepEqual(s.mainAgenda().map((w) => w.id), [14, 15, 18], 'the items on the board before are on the main agenda, the ended ones are not');
  // The old tables are gone; a to-do waiting on a task now waits on the work of the same number.
  assert.deepEqual(rows(s.db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('tasks', 'main_agenda')"), []);
  assert.equal(s.getAction(action)?.work_id, null);
  assert.equal(s.getWork(Number(s.getAction(action)?.cond_value))?.title, '첫 영상');
  // New rows take numbers after every moved one.
  assert.equal(s.createWork({ title: '새 일' }).work.id, 19);
  assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal((s.db.prepare('PRAGMA quick_check').get() as { quick_check: string }).quick_check, 'ok');
  s.db.close();
  const made = backups(dir);
  assert.equal(made.length, 1, 'the old DB is copied before the migration');
  const copy = new DatabaseSync(path.join(dir, 'backups', made[0]), { readOnly: true });
  assert.equal(version(copy), BEFORE_WORKS);
  assert.equal(rows(copy, 'SELECT 1 FROM tasks').length, 6);
  copy.close();
});

// [늘 남김] 없으면 놓치는 실수: 사용자가 고른 업무 규칙(미룸은 조건, 완료·취소는 근거, 하위가 다 끝나야 상위 완료)이 코드를 거치지 않는 쓰기(SQL)로
// 깨진다.
test('works triggers: deferring needs a condition, closing needs evidence, a work is done only with every row under it closed', () => {
  const s = tempStore();
  const parent = s.createWork({ title: '목표' }, { steps: [{ title: '단계 1' }, { title: '단계 2' }] });
  const [a, b] = parent.steps;
  const sql = (q: string, ...p: Array<string | number>) => s.db.prepare(q).run(...p);
  assert.throws(() => sql("UPDATE works SET status = '미룸' WHERE id = ?", a.id), /조건/);
  assert.throws(() => sql("UPDATE works SET status = '완료' WHERE id = ?", a.id), /근거/);
  assert.throws(() => sql("UPDATE works SET status = '취소', evidence = '  ' WHERE id = ?", a.id), /근거/);
  assert.throws(() => sql("INSERT INTO works (title, status, created_at, updated_at) VALUES ('x', '미룸', 'n', 'n')"), /조건/);
  sql("UPDATE works SET status = '완료', evidence = '보고 확인' WHERE id = ?", a.id);
  assert.throws(() => sql("UPDATE works SET status = '완료', evidence = 'e' WHERE id = ?", parent.work.id), /하위 업무가 모두/);
  sql("UPDATE works SET status = '취소', evidence = '안 하기로 함' WHERE id = ?", b.id);
  sql("UPDATE works SET status = '완료', evidence = 'e' WHERE id = ?", parent.work.id);
  // Under a done work nothing open is added or reopened.
  assert.throws(() => sql("INSERT INTO works (parent_id, title, status, created_at, updated_at) VALUES (?, 'y', '할 일', 'n', 'n')", parent.work.id), /상위 업무가 완료/);
  assert.throws(() => sql("UPDATE works SET status = '진행' WHERE id = ?", b.id), /상위 업무가 완료/);
  assert.throws(() => sql("UPDATE works SET status = '보고 옴' WHERE id = ?", parent.work.id), /CHECK/);
});

// 없으면 놓치는 실수: 계획 단계가 순서 없이 쌓이거나, 중간에 끼운 단계 뒤 형제 순서가 겹치거나, 옮긴 자리에 빈칸이 남거나, 업무를 자기 아래로 옮겨
// 고리가 생긴다.
test('works: steps made at once in order, one put in between pushes the later ones, moving closes the gap; no work under itself', () => {
  const s = tempStore();
  const { work, steps } = s.createWork({ title: '소개 페이지', executor: '비서' }, { steps: [{ title: '자료 모으기', executor: '서브에이전트' }, { title: '시안', executor: '업무 세션' }, { title: '검수' }] });
  const order = (id: number) => s.childWorks(id).map((c) => [c.position, c.title]);
  assert.deepEqual(order(work.id), [[1, '자료 모으기'], [2, '시안'], [3, '검수']]);
  const extra = s.createWork({ title: '문구 정하기', parentId: work.id, position: 2 }).work;
  assert.deepEqual(order(work.id), [[1, '자료 모으기'], [2, '문구 정하기'], [3, '시안'], [4, '검수']]);
  s.updateWork(steps[2].id, { position: 1 });
  assert.deepEqual(order(work.id), [[1, '검수'], [2, '자료 모으기'], [3, '문구 정하기'], [4, '시안']]);
  // Moved under another work: the gap closes where it left, it goes last where it lands.
  const other = s.createWork({ title: '다른 목표' }).work;
  s.updateWork(extra.id, { parentId: other.id });
  assert.deepEqual(order(work.id), [[1, '검수'], [2, '자료 모으기'], [3, '시안']]);
  assert.deepEqual(order(other.id), [[1, '문구 정하기']]);
  assert.throws(() => s.updateWork(work.id, { parentId: steps[0].id }), /자기 아래/);
  assert.deepEqual(s.ancestorWorks(extra.id).map((w) => w.id), [other.id]);
  assert.throws(() => s.createWork({ title: '고아', parentId: 999999 }), /없어요/);
});

// 없으면 놓치는 실수: 상태가 바뀌어도 이력에 남지 않거나, 근거 없이 닫히거나, 다시 연 업무에 옛 근거가 남거나, 주요 현안 올림·내림이 이력에 없고
// 비서가 쓴 것과 감시 프로그램이 쓴 것(처리할 것)을 가리지 못한다.
test('works: every status change and main agenda change is in the history, closing needs evidence, reopening clears it', () => {
  const s = tempStore();
  const w = s.createWork({ title: '이사 준비', executor: '비서' }).work;
  assert.throws(() => s.updateWork(w.id, { status: '완료' }), /근거/);
  assert.throws(() => s.updateWork(w.id, { status: '미룸' }), /조건/);
  s.updateWork(w.id, { status: '미룸', condition: '집주인 답이 오면' });
  s.updateWork(w.id, { status: '진행' });
  assert.equal(s.getWork(w.id)?.defer_condition, null, 'leaving 미룸 clears its condition (it stays in the history)');
  s.updateWork(w.id, { status: '완료', evidence: '계약서 받음 #900001' });
  s.updateWork(w.id, { status: '진행' });
  assert.equal(s.getWork(w.id)?.evidence, null);
  s.updateWork(w.id, { mainAgenda: true, event: { kind: '보고', text: '중개사 연락 옴' } });
  s.updateWork(w.id, { status: '사용자 차례' }, '감시 프로그램');
  assert.deepEqual(
    s.workEvents(w.id).map((e) => [e.kind, e.status, e.text, e.actor, e.handled_at !== null]),
    [
      ['상태', '할 일', '만듦', '비서', true],
      ['상태', '미룸', '집주인 답이 오면', '비서', true],
      ['상태', '진행', '', '비서', true],
      ['상태', '완료', '계약서 받음 #900001', '비서', true],
      ['상태', '진행', '', '비서', true],
      ['주요 현안', null, '올림', '비서', true],
      ['보고', null, '중개사 연락 옴', '비서', true],
      ['상태', '사용자 차례', '', '감시 프로그램', false],
    ],
  );
  // Put back as it was (the answer tool taking back what a key did): the change is in the history too.
  const before = workState(s.getWork(w.id)!);
  s.updateWork(w.id, { status: '취소', evidence: '안 하기로 함', mainAgenda: false });
  restoreWork(s.db, w.id, before);
  assert.deepEqual([s.getWork(w.id)?.status, s.getWork(w.id)?.main_agenda, s.getWork(w.id)?.evidence], ['사용자 차례', 1, null]);
  assert.equal(s.workEvents(w.id).at(-1)?.text, '올림(무름)');
});

// 없으면 놓치는 실수(2026-12-01 사용자 규칙): 완료·취소한 업무가 주요 현안에 남아, "기억 정리 확인"의 할 일 보기와 세션 시작 현안에 끝난 일이 계속 보인다.
test('works: closing a work (완료·취소) takes it off the main agenda in the same change, with a history row', () => {
  const s = tempStore();
  const done = s.createWork({ title: '이사 준비', executor: '비서', mainAgenda: true }).work;
  s.updateWork(done.id, { status: '완료', evidence: '이사 끝남 #900002' });
  assert.equal(s.getWork(done.id)?.main_agenda, 0);
  assert.deepEqual(s.workEvents(done.id).slice(-2).map((e) => [e.kind, e.status, e.text]), [['상태', '완료', '이사 끝남 #900002'], ['주요 현안', null, '내림(완료·취소)']]);
  const dropped = s.createWork({ title: '텃밭', executor: '비서', mainAgenda: true }).work;
  s.updateWork(dropped.id, { status: '취소', evidence: '안 하기로 함 #900003' });
  assert.equal(s.mainAgenda().length, 0);
  // Raising a closed work does nothing; reopened, it can go up again.
  s.updateWork(dropped.id, { mainAgenda: true });
  assert.equal(s.getWork(dropped.id)?.main_agenda, 0);
  s.updateWork(dropped.id, { status: '진행', mainAgenda: true });
  assert.equal(s.getWork(dropped.id)?.main_agenda, 1);
});

// 없으면 놓치는 실수: 묶음 행(담당자가 빈 행)이 사용자 차례가 되어 하위가 다 끝난 뒤에도 '답 기다림'으로 남는다(만들 때든 고칠 때든, 사용자 차례인 행을
// 묶음으로 바꿀 때든). 이 규칙 전에 이미 사용자 차례인 묶음 행은 다른 칸을 고치거나 다른 상태로 옮길 수 있어야 한다.
test('works: a group row never takes the user\'s turn; one already there can still be changed and moved on', () => {
  const s = tempStore();
  const refused = (e: unknown) => (e as Error).message === GROUP_USER_TURN;
  assert.throws(() => s.createWork({ title: '카페 열기', status: '사용자 차례' }), refused);
  const group = s.createWork({ title: '카페 열기', status: '진행' }).work.id;
  assert.throws(() => applyWorkUpdate(s, { id: group, status: '사용자 차례' }), refused, 'update_work and the answer tool\'s task');
  const own = s.createWork({ title: '간판 시안', executor: '비서', status: '사용자 차례' }).work.id;
  assert.throws(() => s.updateWork(own, { executor: null }), refused, 'made a group row while at the user\'s turn');
  assert.equal(s.updateWork(own, { executor: null, status: '진행' })?.executor, null);
  // A group row left at the user's turn before the rule: other fields change, and it moves on.
  s.db.prepare("UPDATE works SET status = '사용자 차례' WHERE id = ?").run(group);
  assert.equal(s.updateWork(group, { meta: { note: '시안 고르기' } })?.status, '사용자 차례');
  assert.equal(s.updateWork(group, { status: '미룸', condition: '개업일이 정해지면' })?.status, '미룸');
});

test('main agenda: the works marked for it, oldest first, with a deferred one\'s condition or the short note', () => {
  const s = tempStore();
  assert.deepEqual(s.mainAgenda(), []);
  const a = s.createWork({ title: '카페 메뉴판', mainAgenda: true, meta: { note: '시안 고르기' } }).work;
  s.createWork({ title: '안 올린 일' });
  const b = s.createWork({ title: '블로그', status: '미룸', condition: '광고 승인되면', mainAgenda: true }).work;
  const text = renderMainAgenda(s.mainAgenda());
  assert.match(text, new RegExp(`^- \\[#${a.id}\\] 카페 메뉴판 — 할 일 \\(시안 고르기\\) · \\d{2}-\\d{2} 갱신\\n- \\[#${b.id}\\] 블로그 — 미룸 \\(광고 승인되면\\) · `));
  s.updateWork(a.id, { mainAgenda: false });
  assert.deepEqual(s.mainAgenda().map((w) => w.id), [b.id]);
  assert.deepEqual(s.listWorks({ mainAgenda: true }).map((w) => w.id), [b.id]);
  assert.deepEqual(s.listWorks({ open: false }).map((w) => w.id), []);
});

// [늘 남김] 없으면 놓치는 실수: 옛 DB(v8)에 뒤 옮기기들(주요 현안 표, 업무 장부)을 더하다가 이미 있던 자료를 건드린다(DB 옮기기).
test('a v8 database takes every later migration, the main agenda table and the works table, without touching its data', () => {
  const file = path.join(tempDir(), 'v8.db');
  // A real v8 database (made by the first eight migrations): none of the tables later migrations add.
  const v8 = testStore(file, 8);
  v8.updateProfile('옛 프로필', 'v8');
  v8.db.close();
  const s: Store = testStore(file);
  assert.equal(s.getProfile()?.content, '옛 프로필');
  assert.deepEqual(s.mainAgenda(), []);
  s.createWork({ title: '새 일', mainAgenda: true });
  assert.equal(s.mainAgenda().length, 1);
});

// [늘 남김] 없으면 놓치는 실수: 안건 상태 '사용자 차례'로 이름을 바꾸면서 옛 DB(상태 값이 사용자 이름으로 된 CHECK)의 줄을 안 옮기거나, 배포판 DB(이미 '사용자 차례')에서 옮기기가 깨진다.
test('migration 15: the user\'s-turn state takes the name 사용자 차례, from an old named value or already so, keeping ids and history', () => {
  for (const old of ['홍길동님 차례', '사용자 차례']) {
    const file = path.join(tempDir(), 'v14.db');
    const v14 = testStore(file, 14);
    v14.appendLog([{ session_id: 's', message_uuid: 'u1', role: 'user', content: '이사 계약은 내가 볼게', created_at: '2026-11-01T00:00:00.000Z' }]);
    v14.db.close();
    // The table as a DB made before had it: its user's-turn value in the CHECK (a release DB's was already 사용자 차례).
    const raw = new DatabaseSync(file);
    // Its table had its old name then (main_agenda from 17).
    raw.exec(`DROP TABLE big_work;
      CREATE TABLE big_work (id INTEGER PRIMARY KEY, name TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('진행 중', '${old}', '보류', '운영 중', '끝남', '지움')),
        note TEXT NOT NULL DEFAULT '', source_log_id INTEGER REFERENCES raw_log (id), created_at TEXT NOT NULL);
      CREATE INDEX big_work_name ON big_work (name, id);`);
    const add = raw.prepare('INSERT INTO big_work (name, state, note, source_log_id, created_at) VALUES (?, ?, ?, ?, ?)');
    add.run('이사 계약', '진행 중', '', null, '2026-11-01T00:00:00.000Z');
    add.run('이사 계약', old, '집주인 답 확인', 1, '2026-11-02T00:00:00.000Z');
    add.run('블로그', '운영 중', '', null, '2026-11-03T00:00:00.000Z');
    raw.close();
    // Read at the last schema with the agenda table (migration 28 moves it into works).
    const s = testStore(file, BEFORE_WORKS);
    assert.deepEqual(rows(s.db, "SELECT id, state, note, source_log_id FROM main_agenda WHERE name = '이사 계약' ORDER BY id"), [
      { id: 1, state: '진행 중', note: '', source_log_id: null },
      { id: 2, state: '사용자 차례', note: '집주인 답 확인', source_log_id: 1 },
    ], old);
    // The new CHECK: the old name is refused, today's is taken.
    assert.throws(() => s.db.prepare("INSERT INTO main_agenda (name, state, created_at) VALUES ('x', '홍길동님 차례', 'now')").run(), /CHECK/);
    s.db.prepare("INSERT INTO main_agenda (name, state, created_at) VALUES ('블로그', '사용자 차례', '2026-11-04T00:00:00.000Z')").run();
    s.db.close();
  }
});

// 없으면 놓치는 실수: 평소 답에 계획 전체가 실려 글이 늘거나, 새 세션·보고·계획을 다시 짤 때 남은 단계가 안 보여 계획 항목이 하나씩 떨어져 나간다.
test('works shown: the work at hand in one line; a plan\'s remaining works under its top, finished ones left out; the main agenda block carries them', () => {
  const s = testStore();
  const top = s.createWork({ title: '소개 페이지', status: '진행', mainAgenda: true }, { steps: [{ title: '문구', executor: '비서' }, { title: '시안', executor: '업무 세션' }, { title: '올리기', executor: '비서' }] });
  const [copy, draft] = top.steps;
  s.updateWork(copy.id, { status: '완료', evidence: '대화 #900001' });
  s.createWork({ title: '사진 고르기', executor: '비서', parentId: draft.id });
  assert.equal(workLine(draft), `업무${draft.id}(시안) [할 일]`);
  const plan = planLines(s, draft.id);
  assert.equal(plan[0], `- 업무${top.work.id}(소개 페이지) [진행]`);
  assert.ok(!plan.some((l) => l.includes('(문구)')), 'a finished step is left out');
  assert.ok(plan.some((l) => /^ {4}- 업무\d+\(사진 고르기\)/.test(l)), plan.join('\n'));
  assert.deepEqual(openSubtree(s, top.work.id, '', 1), [`- 업무${draft.id}(시안) [할 일]`, '- … 외 2개']);
  const block = mainAgendaBlock(s);
  assert.match(block, new RegExp(`\\[#${top.work.id}\\] 소개 페이지[^\\n]*\\n  - 업무${draft.id}\\(시안\\)`));
  const shown = worksShown(s, { conclusion: 'x', next: { steps: [{ text: '시안 보기', kind: 'continue', work: draft.id }] } });
  assert.deepEqual(shown, ['다루는 업무:', `- 업무${draft.id}(시안) [할 일]`]);
  const report = worksShown(s, { conclusion: 'x', next: 'none', relay: [{ from: 'work-session', name: '시안', work: draft.id, checked: ['봄'] }] });
  // A reported work's tree sits under the same heading as the works dealt with.
  assert.equal(report[0], '다루는 업무:');
  assert.ok(report.includes(`- 업무${top.work.id}(소개 페이지) [진행]`));
});
