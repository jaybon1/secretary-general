/**
 * Waking a secretary session (feature 'notice-wake', decided 2026-11-26): a notice that needs the secretary to answer, or a
 * result the user must find when back, is handed to the most recently active secretary session as a message from another
 * session, so it answers on its own (and the Stop hook sends that answer's first line to the phone, as for any answer).
 *
 * How (the same as the work-session sender, scripts/worker/worker-lib.ps1 Send-WorkerMessage): a short
 * `claude -p` on Haiku whose only tools are ListAgents and SendMessage, told the exact session name to send one line to.
 * The line names the notice ("[비서 알림 #12] …"); the woken session's prompt hook sees the number and attaches the row in
 * full (secretary-notices/render.ts), so Haiku never copies a long text.
 *
 * Which session (pickWakeTarget): the code picks it, not Haiku. Candidates are Claude Code's running-session files
 * (core/claude-sessions.ts) of an interactive session whose folder is this secretary's and whose process is alive, in the
 * sessions folder of every Claude subscription attached here (core/provider-accounts.ts subscriptionAccounts: account a's
 * default login, and each other account's own config folder). Among them the one with the newest conversation row in the
 * secretary DB (every account's sessions log to the same DB; the Stop hook logs every turn), then the newest file update
 * (a session that has not finished a turn yet). Haiku gets that session's name, the name ListAgents shows.
 *
 * The sender runs in run-job's home folder (workspaces/_run-job-home): a session holds a message from a sender in an
 * untrusted folder, and the secretary folder would run the secretary's own hooks (logging Haiku's turn, a phone notice).
 * It inherits no CLAUDE_… or ANTHROPIC_… variables (a watcher inside a session carries that session's), as the scripts'
 * Clear-HostClaudeEnv does, and runs on the login of the account the picked session belongs to: ListAgents lists only the
 * running sessions of its own login, so a session of another account is reached by a sender started with that account's
 * CLAUDE_CONFIG_DIR (and none for account a's default login). With one subscription that is always the default login.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROJECT_ROOT, WORKSPACE_ROOT } from '../core/config.ts';
import { readSessionFiles, samePath, sessionsDir, type ClaudeSessionFile } from '../core/claude-sessions.ts';
import { CLI } from '../core/names.ts';
import { assertModelCallsAllowed } from '../core/no-model-calls.ts';
import { subscriptionAccounts } from '../core/provider-accounts.ts';
import { pidAlive } from '../core/windows-process.ts';
import { RUN_JOB_HOME } from '../workspace/secretary-link.ts';

/** How long the sender may take. */
export const WAKE_TIMEOUT_MS = 120_000;

/** The environment of the sender and of the session list it is matched with: no CLAUDE_… or ANTHROPIC_… variable. */
export function cleanEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/i.test(k)));
}

/** A Claude login whose running sessions may be woken: its provider, its config folder (null: the default login) and its sessions folder. */
export interface WakeAccount {
  provider: string;
  configDir: string | null;
  sessionsDir: string;
}

/** A running secretary session and the account (login) it runs on. */
export type WakeSession = ClaudeSessionFile & { provider: string; configDir: string | null };

/** Every subscription's sessions folder (account a's default login first). */
export function wakeAccounts(root = PROJECT_ROOT): WakeAccount[] {
  return subscriptionAccounts(root).map((a) => ({ provider: a.provider, configDir: a.configDir, sessionsDir: a.configDir ? path.join(a.configDir, 'sessions') : sessionsDir(cleanEnv()) }));
}

/** The running secretary sessions of every account: interactive, in this secretary's folder, process alive. */
export function secretarySessions(root = PROJECT_ROOT, accounts: WakeAccount[] = wakeAccounts(root), alive: (pid: number) => boolean = pidAlive): WakeSession[] {
  const out: WakeSession[] = [];
  for (const a of accounts) {
    for (const s of readSessionFiles(a.sessionsDir)) {
      if ((s.kind === 'interactive' || !s.kind) && s.cwd && samePath(s.cwd, root) && alive(s.pid)) out.push({ ...s, provider: a.provider, configDir: a.configDir });
    }
  }
  return out;
}

/**
 * The session to wake: the newest conversation row in the DB (`lastLogAt` by session id), then the newest file update; null
 * when none runs.
 */
export function pickWakeTarget<T extends ClaudeSessionFile>(sessions: T[], lastLogAt: (ids: string[]) => Map<string, string>): T | null {
  if (!sessions.length) return null;
  const logged = lastLogAt(sessions.map((s) => s.sessionId));
  const at = (s: ClaudeSessionFile) => Date.parse(logged.get(s.sessionId) ?? '') || 0;
  return [...sessions].sort((a, b) => at(b) - at(a) || b.updatedMs - a.updatedMs)[0];
}

/** The one line the woken session gets. */
export function wakeLine(id: number, title: string): string {
  return `[비서 알림 #${id}] ${title.replace(/\s+/g, ' ').trim()} (내용은 질문 훅이 붙인다. 안 붙었으면 node src/cli.ts ${CLI.secretaryNotice} show ${id})`;
}

/**
 * Haiku's instructions: the exact name to send to, the line between <msg> tags, and the two answers. Only the name: ListAgents
 * shows its own short id, not the session file's sessionId, so giving that id made Haiku answer '못 찾음' for the right session.
 */
export function senderPrompt(target: Pick<ClaudeSessionFile, 'name'>, line: string): string {
  return [
    `ListAgents로 세션 목록을 보고, 이름이 정확히 ${target.name} 인 세션을 찾아라.`,
    '그 세션에 SendMessage로 아래 <msg> 안의 한 줄을 글자 그대로 보내라.',
    "보냈으면 '보냄'이라고만, 못 찾았으면 '못 찾음'이라고만 답하라.",
    `<msg>${line}</msg>`,
  ].join(' ');
}

/** Haiku's answer means sent: '보냄' alone (a full stop allowed); '못 보냄' and the like are not. */
export const saidSent = (out: string) => /^보냄[.!。]?$/.test(out.trim());

/** The claude executable: on PATH, else the native installer's place. */
export function claudeExe(env: NodeJS.ProcessEnv = process.env): string {
  for (const d of (env.Path ?? env.PATH ?? '').split(path.delimiter)) {
    if (!d) continue;
    for (const n of ['claude.exe', 'claude']) {
      const f = path.join(d, n);
      try {
        if (fs.statSync(f).isFile()) return f;
      } catch {}
    }
  }
  return path.join(os.homedir(), '.local', 'bin', 'claude.exe');
}

export interface SendResult {
  sent: boolean;
  /** Haiku's answer, or why it did not run. */
  out: string;
}

/**
 * The sender's environment for the session's account: no CLAUDE_… or ANTHROPIC_…, then that account's CLAUDE_CONFIG_DIR
 * (none for the default login: set, Claude Code would look for the login inside the folder instead of ~/.claude.json) and
 * SECRETARY_PROVIDER (the usage guard in that folder reads that account's usage, as Use-Provider sets it).
 */
export function senderEnv(target: Partial<Pick<WakeSession, 'provider' | 'configDir'>>, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out = cleanEnv(env);
  delete out.SECRETARY_PROVIDER;
  if (target.configDir) out.CLAUDE_CONFIG_DIR = target.configDir;
  if (target.provider) out.SECRETARY_PROVIDER = target.provider;
  return out;
}

/** Runs the sender once on the session's account (never in a test: core/no-model-calls.ts). */
export function runSender(target: ClaudeSessionFile & Partial<Pick<WakeSession, 'provider' | 'configDir'>>, line: string, o: { cwd?: string; exe?: string; timeoutMs?: number } = {}): Promise<SendResult> {
  assertModelCallsAllowed('notice-wake sender');
  const env = senderEnv(target);
  const cwd = o.cwd ?? path.join(WORKSPACE_ROOT, RUN_JOB_HOME);
  const args = ['-p', '--model', 'haiku', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--tools', 'ListAgents,SendMessage', '--allowedTools', 'ListAgents,SendMessage', '--permission-mode', 'auto'];
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    const finish = (r: SendResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    let child: ReturnType<typeof spawn>;
    try {
      if (!fs.existsSync(cwd)) return finish({ sent: false, out: `보낼 폴더가 없음: ${cwd}` });
      child = spawn(o.exe ?? claudeExe(env), args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return finish({ sent: false, out: `claude를 못 띄움: ${(e as Error).message}` });
    }
    const timer = setTimeout(() => {
      child.kill();
      finish({ sent: false, out: `전달용 Haiku 시간 초과(${Math.round((o.timeoutMs ?? WAKE_TIMEOUT_MS) / 1000)}초)` });
    }, o.timeoutMs ?? WAKE_TIMEOUT_MS);
    child.stdout?.on('data', (b: Buffer) => (out += b.toString('utf8')));
    child.stderr?.on('data', (b: Buffer) => (err += b.toString('utf8')));
    child.on('error', (e) => finish({ sent: false, out: `claude를 못 띄움: ${e.message}` }));
    child.on('close', (code) => {
      const text = out.trim();
      if (code !== 0) return finish({ sent: false, out: `전달용 Haiku 종료 코드 ${code}: ${(err.trim() || text).split('\n').slice(-2).join(' / ').slice(0, 300)}` });
      finish({ sent: saidSent(text), out: text.slice(0, 300) || '(빈 답)' });
    });
    child.stdin?.end(senderPrompt(target, line), 'utf8');
  });
}
