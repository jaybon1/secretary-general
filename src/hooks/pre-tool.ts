/**
 * The secretary's one PreToolUse entry for the checks that watch the same calls (.claude/settings.json): the folder-place
 * and subagent-brief guard (mistake-guards/pre-tool-hook.ts, feature 'mistake-guards') and the outside-work gate
 * (outward-gate/hook.ts, feature 'outward-gate'). Both watched shell commands, so a shell call started two node processes;
 * here the call's JSON is read once and each check runs on the calls its own matcher names (the same as when each had its
 * own line), so what each lets through, refuses and records is as before. When both refuse, the call is refused once with
 * both reasons. Each check's failure is recorded alone (core/hook-errors.ts) and lets the call through as it did.
 * Work sessions and run-jobs keep calling outward-gate/hook.ts on its own (scripts/lib/common.ps1 Get-OutwardHook).
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { AGENT_TOOLS, denyOutput as guardDeny, preToolProblem } from '../mistake-guards/pre-tool-hook.ts';
import { readGuardSettings } from '../mistake-guards/mistake-guard-settings.ts';
import { noteToolHookHit } from '../mistake-guards/tool-hook-hits.ts';
import { runGate } from '../outward-gate/hook.ts';
import type { GateInput } from '../outward-gate/gate.ts';
import { noteHookError } from '../core/hook-errors.ts';
import { FEATURE } from '../core/names.ts';

/** The calls the folder-place and brief guard reads (its own line's matcher before they were one entry). */
export const GUARD_MATCHER = 'Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell|Agent|Task';
/** The calls the outside-work gate reads: the same as the work sessions' and run-jobs' line (scripts/lib/common.ps1). */
export const OUTWARD_MATCHER = 'Bash|PowerShell|mcp__(?!secretary__|claude-code-remote__).*';
const matches = (matcher: string, tool: string) => new RegExp(`^(${matcher})$`).test(tool);

interface Decision {
  hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
}

/** What the entry writes for one call ('' to let it through). */
export async function preToolEntry(input: GateInput & { tool_input?: Record<string, unknown> }): Promise<string> {
  const tool = input.tool_name ?? '';
  const outs: string[] = [];
  if (matches(GUARD_MATCHER, tool)) {
    try {
      const s = readGuardSettings();
      const reason = s.on ? preToolProblem(input as Parameters<typeof preToolProblem>[0], s.aiRoot) : null;
      if (reason) {
        const brief = AGENT_TOOLS.test(tool);
        outs.push(guardDeny(reason, brief ? '서브에이전트 지시' : undefined));
        noteToolHookHit(input.session_id, { hook: 'PreToolUse', check: brief ? 'report-file-brief' : 'folder-place', level: 'block', tool });
      }
    } catch (err) {
      noteHookError('pre-tool', err);
    }
  }
  if (matches(OUTWARD_MATCHER, tool)) {
    try {
      const out = await runGate(input);
      if (out) outs.push(out);
    } catch (err) {
      noteHookError(FEATURE.outwardGate, err);
    }
  }
  if (outs.length < 2) return outs[0] ?? '';
  const reasons = outs.map((o) => (JSON.parse(o) as Decision).hookSpecificOutput?.permissionDecisionReason ?? '').filter(Boolean);
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reasons.join('\n\n') } });
}

async function main(): Promise<void> {
  let input: GateInput = {};
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8').replace(/^﻿/, '') || '{}') as GateInput;
  } catch {
    return;
  }
  const out = await preToolEntry(input);
  if (out) process.stdout.write(out);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => noteHookError('pre-tool', err));
}
