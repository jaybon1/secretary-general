import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { PROJECT_ROOT } from '../src/core/config.ts';
import { workspaceRootOf } from '../src/workspace/secretary-link.ts';
import { readStaff, STAFF_NAMES, STAFF_DIR, staffConfigProblems, staffFolder } from '../src/staff/staff.ts';
import { sessionIdOf } from '../src/staff/launch.ts';
import { archiveStaffTranscripts } from '../src/staff/transcript-archive.ts';
import { tempDir } from './helpers.ts';
import { BATCH_END, readNotes, runRounds } from '../src/staff/compact-turns.ts';
import { BATCH_TOKENS_ENV, batchEndText, COMPACT_ENV, consolidateBatchTokens, consolidateCompact } from '../src/memory/consolidate-settings.ts';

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

// 없으면 놓치는 실수: 배치마다 compact하는 정리가 compact 뒤 절차를 다시 받지 못해 요약에 남은 절차만으로 이어 가거나, compact가 실패했는데
// 그 세션을 그대로 이어 쓰거나, compact 비용이 정리 비용에 섞여 따로 보이지 않는다. 안내 파일의 두 절 이름이 바뀌어도 시험 전에는 모른다.
test('compact turns: after a batch-end answer the run is compacted and given the prompt again; the compacts are recorded apart', async () => {
  const notes = readNotes(fs.readFileSync(path.join(PROJECT_ROOT, readStaff('memory-consolidation').compactNotes!), 'utf8'));
  assert.ok(notes.keep && notes.next);
  const sent: string[] = [];
  let cost = 0;
  const answers = [`a ${BATCH_END}`, '', `b ${BATCH_END}`, '', '마지막 보고'];
  const send = async (text: string) => {
    sent.push(text);
    cost += 0.1;
    const result = { type: 'result', result: answers[sent.length - 1], total_cost_usd: Number(cost.toFixed(2)), num_turns: 3 };
    return text.startsWith('/compact') ? { result, compact: { pre_tokens: 9000, post_tokens: 900, duration_ms: 5 } } : { result };
  };
  const out = await runRounds('절차', 'focused', notes, send, () => 1234);
  assert.deepEqual(sent, ['절차', `/compact ${notes.keep}`, `절차\n\n${notes.next}`, `/compact ${notes.keep}`, `절차\n\n${notes.next}`]);
  assert.equal(out.result, '마지막 보고');
  assert.equal(out.compact_cost_usd, 0.2);
  assert.equal((out.compacts as Array<{ preTokens: number }>)[0].preTokens, 9000);
  assert.equal(out.max_context, 1234);
  sent.length = 0;
  const plain = await runRounds('절차', 'plain', notes, async (text) => {
    sent.push(text);
    return { result: { type: 'result', result: text === '절차' ? BATCH_END : '', total_cost_usd: 1 } };
  }, () => 0);
  assert.deepEqual(sent, ['절차', '/compact'], 'no compact boundary: stops there');
  assert.equal(plain.is_error, true);
  // The settings: the environment first (a measurement), else the staff file.
  assert.equal(consolidateCompact(PROJECT_ROOT, { [COMPACT_ENV]: 'plain' }), 'plain');
  assert.equal(consolidateBatchTokens(PROJECT_ROOT, { [BATCH_TOKENS_ENV]: '95000' }), 95000);
  assert.equal(consolidateBatchTokens(PROJECT_ROOT, {}), readStaff('memory-consolidation').batchTokens ?? 6000);
  assert.match(batchEndText(0), new RegExp(`"\\${BATCH_END.slice(0, -1)}\\]"[^\\n]*4-1부터`));
});
