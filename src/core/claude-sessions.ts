/**
 * Claude Code's running sessions as it lists them on disk: one file per running session, <config>/sessions/<pid>.json
 * (pid, sessionId, cwd, kind "interactive" | …, name, status, updatedAt; bridgeSessionId when Remote Control is on). A
 * session that ends takes its file away; a file whose process is gone is left from a crash. Read by the end notice's tap
 * address (phone-push/ntfy.ts) and by the wake of a secretary session (notice-wake/), and asked from the scripts through
 * `node src/cli.ts secretary-notice alive <session id>` (whether the session that started a watcher still runs).
 * `claude agents --json` reads the same files; reading them here starts no process.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJson } from './json-file.ts';
import { pidAlive } from './windows-process.ts';

export interface ClaudeSessionFile {
  pid: number;
  sessionId: string;
  cwd: string;
  kind: string;
  name: string;
  status: string;
  /** ms since epoch: the file's updatedAt, else its startedAt, else 0. */
  updatedMs: number;
  bridgeSessionId?: string;
  /** How it was started: "sdk-cli" (a Remote Control server's session), "claude-desktop", "cli"…; '' when the file has none. */
  entrypoint?: string;
}

/** Where Claude Code keeps one file per running session. */
export function sessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions');
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** Every session file in `dir` that reads (a broken one is passed over). */
export function readSessionFiles(dir = sessionsDir()): ClaudeSessionFile[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => /^\d+\.json$/.test(n));
  } catch {
    return [];
  }
  const out: ClaudeSessionFile[] = [];
  for (const n of names) {
    const r = readJson<Record<string, unknown>>(path.join(dir, n));
    if (!r.ok || !r.value || typeof r.value !== 'object') continue;
    const v = r.value;
    const pid = Number(v.pid ?? n.replace(/\.json$/, ''));
    if (!Number.isInteger(pid) || pid <= 0 || !str(v.sessionId)) continue;
    out.push({
      pid,
      sessionId: str(v.sessionId),
      cwd: str(v.cwd),
      kind: str(v.kind),
      name: str(v.name),
      status: str(v.status),
      updatedMs: Number(v.updatedAt) || Number(v.startedAt) || 0,
      entrypoint: str(v.entrypoint),
      ...(str(v.bridgeSessionId) ? { bridgeSessionId: str(v.bridgeSessionId) } : {}),
    });
  }
  return out;
}

/** The same folder, whatever the case and slashes (Windows paths). */
export const samePath = (a: string, b: string) => path.resolve(a).replace(/[\\/]+$/, '').toLowerCase() === path.resolve(b).replace(/[\\/]+$/, '').toLowerCase();

/** Whether the session runs: its file is there and its process is alive. */
export function sessionRunning(sessionId: string, dir = sessionsDir(), alive: (pid: number) => boolean = pidAlive): boolean {
  if (!sessionId) return false;
  return readSessionFiles(dir).some((s) => s.sessionId === sessionId && alive(s.pid));
}

/**
 * The session the Claude process `pid` runs now ('' when `pid` runs none: another CLI, a wrapper process, a crash). An MCP
 * server gives its parent (process.ppid): Claude Code starts the server itself, and the file is read again each call since
 * a /clear goes on in the same process under a new session id.
 */
export function sessionOfProcess(pid: number, dir = sessionsDir()): string {
  if (!Number.isInteger(pid) || pid <= 0) return '';
  return readSessionFiles(dir).find((s) => s.pid === pid)?.sessionId ?? '';
}

/**
 * Whether the Claude process `pid` still runs a session (its file is there and the process is alive). A background command
 * knows its session's process (CLAUDE_PID): after a /clear the same process goes on under a new session id and still gets
 * the command's end, so the process, not the session id, says whether anyone will read it.
 */
export function claudeProcessRunning(pid: number, dir = sessionsDir(), alive: (pid: number) => boolean = pidAlive): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  return readSessionFiles(dir).some((s) => s.pid === pid) && alive(pid);
}
