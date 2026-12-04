/**
 * The delegation checks (scripts/delegate-check, feature 'mistake-guards') as create_work and get_work attach them: the brief
 * check on a new TASK.md, the report check on a REPORT.md. The secretary used to run the same command itself for every work
 * and could forget it; attached to the tool's answer it always runs once and the table is there to read.
 * Run as its own process: the script sits above the MCP tools in the import layers (test/import-graph.ts), and it opens the
 * memory DB read-only on its own.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { PROJECT_ROOT } from '../core/config.ts';
import { featureEnabled } from '../core/features.ts';
import { FEATURE } from '../core/names.ts';
import { scriptPath } from '../core/paths.ts';

/** The check's own output (its table and the line on what to do), or why it did not run; null when its feature is off or the script is missing. */
export function runDelegateCheck(args: string[], root = PROJECT_ROOT): string | null {
  if (!featureEnabled(FEATURE.mistakeGuards, root)) return null;
  const script = scriptPath('delegateCheck', root);
  if (!fs.existsSync(script)) return null;
  const r = spawnSync(process.execPath, ['--no-warnings', script, ...args], { encoding: 'utf8', timeout: 60_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  const out = (r.stdout ?? '').trim();
  // 0: nothing caught, 1: something caught (both print the table); anything else is a failure to show as it is.
  if (r.status === 0 || r.status === 1) return out;
  return `(대조를 못 돌림${r.error ? `: ${r.error.message}` : `, 종료 코드 ${r.status}`}${out || r.stderr ? `: ${(out || r.stderr).trim().slice(0, 300)}` : ''}. 직접 돌린다: node bin/delegate-check.mjs ${args.join(' ')})`;
}
