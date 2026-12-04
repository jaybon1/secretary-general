/**
 * 바깥 일 멈춤 PreToolUse 훅(기능 'outward-gate'). 비서 세션(서브에이전트 포함)은 비서 폴더 .claude/settings.json의 PreToolUse 입구(src/hooks/pre-tool.ts)가 runGate로, 업무 세션과 run-job은
 * 띄울 때 넘기는 설정(scripts/lib/common.ps1 Get-OutwardHook)이 부른다: `node src/outward-gate/hook.ts`, JSON을 표준입력으로.
 * 도구 호출이 바깥 일(classify.ts)이 아니면 DB를 열지 않고 바로 끝난다. 바깥 일이면 지금 업무와 규칙을 찾아(gate.ts) 멈춤이면 막고,
 * 무엇을 왜 막았는지와 다음에 할 일을 알린다. 규칙을 읽다가 실패하면 막는다(되돌릴 수 없는 일은 모를 때 멈춘다). 실패는 기록에 남는다.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { classify, type Outward } from './classify.ts';
import { inSecretarySession, noteToolHookHit } from '../mistake-guards/tool-hook-hits.ts';
import { extraCommands, gateOn } from './settings.ts';
import type { GateInput } from './gate.ts';
import { noteHookError } from '../core/hook-errors.ts';
import { FEATURE } from '../core/names.ts';

export function denyOutput(reason: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
}

/**
 * A refusal noted in the guards' catches, with what was read as outside work: list_mistakes counts the refusals by it, so
 * the ones the list of outside work misread can be told from the right ones. The secretary's own session notes it in the
 * per-session file its Stop hook takes (mistake-guards/tool-hook-hits.ts); a work session or a run-job has no such Stop
 * hook, so `outside` writes it to the database with the session it came from (gate.ts noteRefusalOutside). Never throws.
 */
async function noteBlock(input: GateInput, o: Outward, outside: (hit: OutwardHit) => void | Promise<void>, note?: string): Promise<void> {
  const hit: OutwardHit = { hook: 'PreToolUse', check: FEATURE.outwardGate, level: 'block', tool: input.tool_name ?? '', detail: outwardDetail(o, note) };
  if (inSecretarySession()) return noteToolHookHit(input.session_id, hit);
  try {
    await outside(hit);
  } catch {}
}
type OutwardHit = { hook: 'PreToolUse'; check: typeof FEATURE.outwardGate; level: 'block'; tool: string; detail: string };

/** "보내기: gh pr comment" (a note after it in brackets): the line the refusals are counted by. */
export const outwardDetail = (o: Outward, note?: string) => `${o.kind}: ${o.what}${note ? ` (${note})` : ''}`;

/** What the hook writes for one call ('' to let it through). The database is opened only for outside work. */
export async function runGate(input: GateInput, opts: { root?: string; dbFile?: string; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  if (!gateOn(opts.root)) return '';
  const outward = classify(input.tool_name ?? '', input.tool_input, { cwd: input.cwd || process.cwd(), extra: extraCommands(opts.root) });
  if (!outward.length) return '';
  const env = opts.env ?? process.env;
  try {
    const { openDb } = await import('../store/schema.ts');
    const { decide, noteRefusalOutside } = await import('./gate.ts');
    const db = openDb(opts.dbFile);
    try {
      const d = decide(db, input, outward, env);
      if (d.allow) return '';
      await noteBlock(input, d.blocked, (hit) => noteRefusalOutside(db, input, hit, env));
      return denyOutput(d.reason);
    } finally {
      db.close();
    }
  } catch (err) {
    noteHookError(FEATURE.outwardGate, err);
    // The database may be what failed: opened afresh for the note, and dropped if it fails again.
    await noteBlock(
      input,
      outward[0],
      async (hit) => {
        const { openDb } = await import('../store/schema.ts');
        const { noteRefusalOutside } = await import('./gate.ts');
        const db = openDb(opts.dbFile);
        try {
          noteRefusalOutside(db, input, hit, env);
        } finally {
          db.close();
        }
      },
      '규칙 읽기 실패',
    );
    return denyOutput(`[바깥 일 멈춤] ${outward[0].kind}(${outward[0].what}): 바깥 일 규칙을 읽지 못해 멈췄다(${(err as Error)?.message ?? err}). 한 번 다시 해 보고, 또 막히면 우회하지 말고 사용자에게 묻는다.`);
  }
}

async function main(): Promise<void> {
  let input: GateInput = {};
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8').replace(/^﻿/, '') || '{}') as GateInput;
  } catch {
    return;
  }
  const out = await runGate(input);
  if (out) process.stdout.write(out);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => noteHookError(FEATURE.outwardGate, err));
}
