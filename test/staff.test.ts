import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { PROJECT_ROOT } from '../src/core/config.ts';
import { workspaceRootOf } from '../src/workspace/secretary-link.ts';
import { readStaff, sharesStaffFolder, STAFF_NAMES, STAFF_DIR, staffConfigProblems, staffFolder } from '../src/staff/staff.ts';
import { sessionIdOf } from '../src/staff/launch.ts';
import { archiveStaffTranscripts, pruneTranscripts, TRANSCRIPT_KEEP_DAYS, TRANSCRIPT_MAX_MB } from '../src/staff/transcript-archive.ts';
import { REVIEW_LOG_KEEP_DAYS, REVIEW_LOG_MAX_MB } from '../src/memory/consolidate-review.ts';
import { tempDir } from './helpers.ts';
import { BATCH_TOKENS_ENV, consolidateBatchTokens } from '../src/memory/consolidate-settings.ts';

// Without it: a worker file with a typo (a tool name, a missing time limit) is found only when the unattended run fails.
test('every worker file in src/staff is listed and right, its instructions are there, and its folder is _staff/<its name>', () => {
  const files = fs.readdirSync(path.join(PROJECT_ROOT, ...STAFF_DIR.split('/'))).filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5));
  assert.deepEqual(files.sort(), [...STAFF_NAMES].sort());
  for (const name of STAFF_NAMES) {
    const w = readStaff(name);
    if (w.instructions) assert.ok(fs.existsSync(path.join(PROJECT_ROOT, ...w.instructions.split('/'))), w.instructions);
    assert.equal(w.name, name);
    assert.equal(staffFolder(w), path.join(workspaceRootOf(PROJECT_ROOT), '_staff', name));
  }
  const c = readStaff('memory-consolidation');
  assert.equal(c.memory, 'write');
  assert.ok(c.mcpTools.includes('mark_consolidated') && c.deniedTools.includes('Bash'));
  // Without it: the memory consolidation changes the works or the main agenda itself (it only proposes; the user decides the main agenda).
  assert.ok(c.mcpTools.includes('list_works') && !c.mcpTools.some((t) => /^(?:create|update)_work$|agenda/.test(t)), c.mcpTools.join(', '));
  const { name: _c, ...cFile } = c;
  assert.deepEqual(staffConfigProblems(cFile), []);
  assert.deepEqual(staffConfigProblems({ ...cFile, instructions: '', retryAfterFailMinutes: 0 }), ['instructions는 파일 경로(없으면 키를 뺀다)', 'retryAfterFailMinutes는 양수(없으면 키를 뺀다)']);
  // Without it: a folder written in the file drifts from the one the code and run-job use (_staff/<name>).
  assert.deepEqual(staffConfigProblems({ ...cFile, tools: ['Bad Tool'], timeoutMinutes: 0, folder: '_consolidate' }), ['folder 키는 쓰지 않음(폴더는 _staff/<담당자 이름>)', 'tools는 도구 이름 목록', 'timeoutMinutes는 양수']);
});

// Without it: a consolidation's transcript is lost when Claude Code removes it after 30 days, or the copy takes other
// things in the transcript folder, or a session id is not read from run-job's last line.
test('staff transcripts are copied with their session folders, again only when changed, and the session id is read', () => {
  const src = tempDir();
  const dest = path.join(tempDir(), 'transcripts');
  const id = '00000000-0000-4000-8000-000000000002';
  fs.writeFileSync(path.join(src, `${id}.jsonl`), '{}\n');
  fs.mkdirSync(path.join(src, id, 'tool-results'), { recursive: true });
  fs.writeFileSync(path.join(src, id, 'tool-results', 'r.txt'), 'x');
  fs.mkdirSync(path.join(src, 'memory'));
  fs.writeFileSync(path.join(src, 'memory', 'MEMORY.md'), 'x');
  fs.writeFileSync(path.join(src, 'notes.txt'), 'x');
  const w = { name: 'memory-consolidation' };
  assert.deepEqual(archiveStaffTranscripts(w, { sources: [src], dest }).copied.sort(), [`${id}.jsonl`, `${id}/tool-results/r.txt`]);
  assert.deepEqual(archiveStaffTranscripts(w, { sources: [src], dest }).copied, []);
  fs.appendFileSync(path.join(src, `${id}.jsonl`), '{}\n');
  assert.deepEqual(archiveStaffTranscripts(w, { sources: [src], dest }).copied, [`${id}.jsonl`]);
  // A copy stays when the original is gone.
  fs.rmSync(path.join(src, `${id}.jsonl`));
  archiveStaffTranscripts(w, { sources: [src], dest });
  assert.ok(fs.existsSync(path.join(dest, `${id}.jsonl`)));
  assert.equal(sessionIdOf(`보고\n(새 세션) 세션: ${id}`), id);
  assert.equal(sessionIdOf('보고'), undefined);
});

// 없으면 놓치는 실수: 기억 정리의 배치 크기를 재려고 환경변수로 준 값이 무시되거나, 설정 파일 값 대신 옛 기본값으로 돈다.
test('consolidation batch size: the environment first (a measurement), else the staff file', () => {
  assert.equal(consolidateBatchTokens(PROJECT_ROOT, { [BATCH_TOKENS_ENV]: '95000' }), 95000);
  assert.equal(consolidateBatchTokens(PROJECT_ROOT, {}), readStaff('memory-consolidation').batchTokens ?? 6000);
});

// 없으면 놓치는 실수: 정리·검수 담당의 대화 사본이 끝없이 쌓이거나, 보관 기준이 검수 기록과 어긋나거나, 원본이 아직 있는 세션을 지워
// 다음 실행이 다시 복사하거나, 세션 기록만 지우고 그 폴더(tool-results)를 남긴다.
test('staff transcript copies are kept by the review record rule: old or over the size go, oldest first, but not while the original is there', () => {
  assert.deepEqual([TRANSCRIPT_KEEP_DAYS, TRANSCRIPT_MAX_MB], [REVIEW_LOG_KEEP_DAYS, REVIEW_LOG_MAX_MB]);
  const dir = tempDir();
  const now = Date.parse('2026-12-04T00:00:00Z');
  const day = 86_400_000;
  const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const make = (n: number, ageDays: number, bytes: number) => {
    const f = path.join(dir, `${id(n)}.jsonl`);
    fs.writeFileSync(f, 'x'.repeat(bytes));
    fs.mkdirSync(path.join(dir, id(n), 'tool-results'), { recursive: true });
    fs.writeFileSync(path.join(dir, id(n), 'tool-results', 'r.txt'), 'y');
    const t = new Date(now - ageDays * day);
    fs.utimesSync(f, t, t);
  };
  make(1, 120, 10);
  make(2, 100, 10);
  make(3, 50, 10);
  make(4, 10, 10);
  // Session 2 is past the days but its original is still there: it stays.
  assert.deepEqual(pruneTranscripts(dir, new Set([id(2)]), now), [id(1)]);
  assert.ok(!fs.existsSync(path.join(dir, id(1))) && fs.existsSync(path.join(dir, `${id(2)}.jsonl`)));
  // Over the size (11 bytes a session here): the oldest go until it fits.
  assert.deepEqual(pruneTranscripts(dir, new Set([id(2)]), now, 90, 25), [id(3)]);
  assert.deepEqual(fs.readdirSync(dir).sort(), [id(2), `${id(2)}.jsonl`, id(4), `${id(4)}.jsonl`]);
});

// 없으면 놓치는 실수: 작업 사본(git worktree)에서 시험으로 돌린 정리가 실제 정리 담당 폴더에 사본마다 실행 기록 파일을 하나씩 남긴다.
test('a work copy (a worktree sharing the real staff folder) records no staff run', () => {
  const copy = tempDir();
  fs.writeFileSync(path.join(copy, '.git'), 'gitdir: elsewhere');
  assert.equal(sharesStaffFolder(copy, {}), true);
  assert.equal(sharesStaffFolder(copy, { SECRETARY_WORKSPACE_ROOT: path.join(copy, 'workspaces') }), false, 'an evaluation with its own folder still records');
  const main = tempDir();
  fs.mkdirSync(path.join(main, '.git'));
  assert.equal(sharesStaffFolder(main, {}), false);
});
