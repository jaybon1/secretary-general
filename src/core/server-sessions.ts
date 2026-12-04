/**
 * Whether an attached subscription's secretary server runs, told from Claude Code's session files (core/claude-sessions.ts)
 * in that account's config folder: a running server keeps at least one session of its own there (entrypoint "sdk-cli" with
 * Remote Control on, in this secretary's folder), and its watcher opens a new one within minutes when there is none.
 * Unlike the server window's command line, these files and the process ids read the same from a session without
 * administrator rights (the Claude desktop app's) while the server runs with them. Used by the session-start notice of
 * a desktop app session (hooks/session-kind.ts) and the install check's server item (setup/check-items.ts).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROJECT_ROOT } from './config.ts';
import { SCRIPTS } from './paths.ts';
import { readSessionFiles, samePath } from './claude-sessions.ts';
import { subscriptionAccounts } from './provider-accounts.ts';
import { pidAlive } from './windows-process.ts';

/** up: a server session of that account runs · down: none runs · unknown: the files can't tell (no folder, other shape). */
export type ServerState = 'up' | 'down' | 'unknown';

/** That provider's session folder: its CLAUDE_CONFIG_DIR, else the default login's (~/.claude). null: not attached. */
export function serverSessionsDir(provider: string, root = PROJECT_ROOT, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string | null {
  const a = subscriptionAccounts(root, env).find((x) => x.provider === provider);
  if (!a) return null;
  return path.join(a.configDir ?? path.join(home, '.claude'), 'sessions');
}

export function serverState(
  provider: string,
  o: { root?: string; env?: NodeJS.ProcessEnv; dir?: string | null; alive?: (pid: number) => boolean } = {},
): ServerState {
  const root = o.root ?? PROJECT_ROOT;
  const dir = o.dir !== undefined ? o.dir : serverSessionsDir(provider, root, o.env);
  // No folder: that login never ran Claude Code here, or Claude Code keeps its sessions elsewhere now.
  if (!dir || !fs.existsSync(dir)) return 'unknown';
  const files = readSessionFiles(dir);
  // A Claude Code that stopped writing the entrypoint: nothing here can be told apart.
  if (files.some((s) => !s.entrypoint)) return 'unknown';
  const alive = o.alive ?? pidAlive;
  const up = files.some((s) => s.entrypoint === 'sdk-cli' && s.bridgeSessionId && s.cwd && samePath(s.cwd, root) && alive(s.pid));
  return up ? 'up' : 'down';
}

/** `-Provider x` on the command line, as scripts/remote-server/server-lib.ps1 Get-ArgProvider reads it. */
const argProvider = (cmd: string) => /-Provider\s+"?([\w.-]+)/i.exec(cmd)?.[1] ?? '';

/**
 * The windows running this copy's remote-server.ps1 for a provider, told from the processes' command lines: the main
 * account's (no -Provider) by default, another subscription's with its name. Any remote-server.ps1 under this copy's
 * scripts folder (or one folder below it) counts, so a window started before the script moved folders is still found.
 * The install check (setup/check-items.ts serverWindow) takes the first; removing a subscription (usage/subscription-command.ts)
 * stops them all. The PowerShell side is server-lib.ps1 (Get-ArgProvider, Test-ServerScriptCommand).
 */
export function serverWindows<P extends { cmd: string | null }>(procs: P[], root: string, provider = ''): P[] {
  const want = provider === 'subscription' ? '' : provider.toLowerCase();
  const scripts = path.win32.join(root, 'scripts').toLowerCase() + '\\';
  const name = path.win32.basename(SCRIPTS.remoteServer).toLowerCase();
  return procs.filter((p) => {
    const cmd = p.cmd?.toLowerCase() ?? '';
    const at = cmd.indexOf(scripts);
    // scripts\<name> or scripts\<one folder>\<name>
    const rest = at >= 0 ? cmd.slice(at + scripts.length).split(/["\s]/)[0] : '';
    const isServer = rest === name || (rest.endsWith(`\\${name}`) && rest.split('\\').length === 2);
    return /(^|[\\/"])(powershell|pwsh)\.exe"?\s/.test(cmd) && isServer && argProvider(cmd) === want;
  });
}
