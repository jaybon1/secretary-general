/**
 * The TypeScript side of scripts/lib/providers.ps1: which Claude accounts this PC has. Providers are listed in
 * scripts/lib/providers.json; each subscription after the first keeps CLAUDE_CONFIG_DIR=<its config folder> in the keys
 * folder's <provider>.env (subscription-<x>: ~/.claude-<x>; `node src/cli.ts subscription add` writes it).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROJECT_ROOT } from './config.ts';
import { scriptPath, SECRETARY_HOME } from './paths.ts';
import { readJsonFile, readJsonStrict } from './json-file.ts';

export function keysDir(env = process.env): string {
  return env.SECRETARY_KEYS_DIR || path.join(SECRETARY_HOME, 'keys');
}

/** CLAUDE_CONFIG_DIR from a key file (only that line is read), %VARS% expanded; undefined if none. */
export function keyFileConfigDir(file: string): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const m = /^\s*CLAUDE_CONFIG_DIR\s*=\s*(.*?)\s*$/m.exec(text);
  if (!m) return undefined;
  return m[1].replace(/^"|"$/g, '').replace(/%([^%]+)%/g, (all, name: string) => process.env[name] ?? all);
}

/** A Claude subscription attached here: its provider name and its config folder (null: this PC's default login, ~/.claude). */
export interface SubscriptionAccount {
  provider: string;
  configDir: string | null;
  /** providers.json's personalDataAllowed is true (the only accounts a program hands the secretary's own work to). */
  personalData: boolean;
}

/**
 * Every Claude subscription attached here, one per login: account a (provider 'subscription', the default login unless its
 * key file names a folder) first, then each other "claude-subscription" in scripts/lib/providers.json whose keys-folder
 * <provider>.env names CLAUDE_CONFIG_DIR (`node src/cli.ts subscription add` writes both), in the file's order. One without
 * that line runs on the default login (providers.ps1 Use-Provider), the same account as a, so it is not listed again; nor is
 * a second provider on a folder already listed. With one subscription the list is account a alone.
 */
export function subscriptionAccounts(root = PROJECT_ROOT, env = process.env, keys = keysDir(env)): SubscriptionAccount[] {
  const config = readJsonFile<{ providers?: Record<string, { type?: string; personalDataAllowed?: unknown }> }>(scriptPath('providers', root));
  const providers = config?.providers ?? {};
  const out: SubscriptionAccount[] = [];
  const seen = new Set<string>();
  const add = (provider: string, configDir: string | null) => {
    const key = path.resolve(configDir ?? path.join(os.homedir(), '.claude')).replace(/[\\/]+$/, '').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ provider, configDir, personalData: providers[provider]?.personalDataAllowed === true });
  };
  const dirOf = (name: string) => keyFileConfigDir(path.join(keys, `${name}.env`)) || null;
  add('subscription', dirOf('subscription'));
  for (const [name, p] of Object.entries(providers)) {
    if (name === 'subscription' || p?.type !== 'claude-subscription') continue;
    const dir = dirOf(name);
    if (dir) add(name, dir);
  }
  // Account a with no providers.json entry (an unreadable file): still this PC's login; personal data as the shipped entry says.
  if (!providers.subscription) out[0].personalData = true;
  return out;
}

/**
 * Config folders of every Claude account here: the current process's, ~/.claude (account a), and each
 * subscription provider's own (Get-AccountConfigDirs in providers.ps1 lists the same places).
 */
export function accountConfigDirs(root = PROJECT_ROOT, env = process.env): string[] {
  const extra = subscriptionAccounts(root, env).map((a) => a.configDir);
  return [...new Set([env.CLAUDE_CONFIG_DIR, path.join(os.homedir(), '.claude'), ...extra].filter(Boolean) as string[])];
}

/**
 * The home folder whose .claude.json is this PC's default login (~/.claude.json). SECRETARY_TEST_LOGIN_HOME moves it: the
 * tests point it at their temp folder (test/env.ts) so they never read this PC's login. scripts/lib/providers.ps1 does the same.
 */
export const loginHome = (env = process.env): string => env.SECRETARY_TEST_LOGIN_HOME || os.homedir();

export interface AccountDeps {
  /** The secretary folder whose scripts/lib/providers.json says which providers are Claude subscriptions. */
  root?: string;
  keysDir?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * Read the login as the provider's own clean environment would (Clear-HostClaudeEnv + Use-Provider): its key file's
   * CLAUDE_CONFIG_DIR, else the default login, never this process's CLAUDE_CONFIG_DIR (providers.ps1 Get-UsageKey -Clean: the same).
   */
  clean?: boolean;
}

/**
 * Where a provider's login is kept (.claude.json), for a Claude subscription only (null for any other provider: an API
 * key, a gateway or another company's CLI has no such login). The folder Use-Provider (providers.ps1) runs it with:
 * CLAUDE_CONFIG_DIR from its key file; else, for the provider this process runs on (SECRETARY_PROVIDER), this process's
 * CLAUDE_CONFIG_DIR; else the default login (~/.claude.json). Claude Code keeps .claude.json inside CLAUDE_CONFIG_DIR.
 * The PowerShell side: Get-ProviderLoginFile in scripts/lib/providers.ps1 (same rule).
 */
export function providerLoginFile(provider: string, d: AccountDeps = {}): string | null {
  const env = d.env ?? process.env;
  const config = readJsonFile<{ providers?: Record<string, { type?: string }> }>(scriptPath('providers', d.root ?? PROJECT_ROOT));
  if (config?.providers?.[provider]?.type !== 'claude-subscription') return null;
  const dir =
    keyFileConfigDir(path.join(d.keysDir ?? keysDir(env), `${provider}.env`)) ||
    (!d.clean && (env.SECRETARY_PROVIDER || 'subscription') === provider ? env.CLAUDE_CONFIG_DIR : undefined);
  return dir ? path.join(dir, '.claude.json') : path.join(loginHome(env), '.claude.json');
}

/** Each login file is read again only when it changed (the prompt hook asks on every question; the dashboard keeps running). */
const accountCache = new Map<string, { mtimeMs: number; account: string | null; uuid: string | null }>();

function readLogin(file: string): { account: string | null; uuid: string | null } {
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return { account: null, uuid: null };
  }
  const hit = accountCache.get(file);
  if (hit && hit.mtimeMs === mtimeMs) return hit;
  let account: string | null = null;
  let uuid: string | null = null;
  try {
    const o = readJsonStrict<{ oauthAccount?: { emailAddress?: unknown; accountUuid?: unknown } } | null>(file)?.oauthAccount;
    if (typeof o?.emailAddress === 'string') account = o.emailAddress.split('@')[0].trim() || null;
    if (typeof o?.accountUuid === 'string') uuid = o.accountUuid.trim() || null;
  } catch {}
  const entry = { mtimeMs, account, uuid };
  accountCache.set(file, entry);
  return entry;
}

/** The account in a login file: its oauthAccount.emailAddress before the @. null when the file or the address is not there. */
export function loginAccount(file: string): string | null {
  return readLogin(file).account;
}

/** A subscription's server name after "비서-" (scripts/remote-server/remote-server.ps1 names the window the same way). */
export const serverAccountPart = (provider: string): string => provider.replace(/^subscription-/, '');

/** A provider's server name as the app lists it: account a's is 비서, another's 비서-<x> (scripts/remote-server/server-lib.ps1 Get-ServerName). */
export const serverName = (provider: string): string => (provider === 'subscription' ? '비서' : `비서-${serverAccountPart(provider)}`);

/** A provider's server log folder in the records folder: server-a for account a, else server-<x> (server-lib.ps1 Get-ServerLogDir). */
export const serverLogFolder = (provider: string): string => `server-${provider === 'subscription' ? 'a' : serverAccountPart(provider)}`;

/** The account's id in a login file (oauthAccount.accountUuid), or null. */
export function loginAccountUuid(file: string): string | null {
  return readLogin(file).uuid;
}

/**
 * The variables Claude Code sets with the account a session really runs on, whatever login file it was started with:
 * the desktop app's local session (CLAUDE_CODE_ACCOUNT_UUID) and a Remote Control server's session (the server's owner).
 * Neither is set by a plain terminal claude; scripts/lib/common.ps1 Clear-HostClaudeEnv drops both (all CLAUDE*), so a
 * child started for another provider never takes its parent's account.
 */
export const SESSION_ACCOUNT_UUID_ENVS = ['CLAUDE_CODE_ACCOUNT_UUID', 'CLAUDE_CODE_BRIDGE_OWNER_ACCOUNT_UUID'] as const;

/** The account id the session says it runs on, or undefined. */
export function sessionAccountUuid(env = process.env): string | undefined {
  for (const k of SESSION_ACCOUNT_UUID_ENVS) if (env[k]?.trim()) return env[k]!.trim();
  return undefined;
}

/**
 * Which attached subscription a session's account id belongs to: the provider whose login file has that accountUuid;
 * 'unattached' when the logins of the attached subscriptions could be read and none has it (an account never added with
 * `subscription add`); null when none of their logins could be read (nothing to compare with: keep the old default).
 */
export function providerForAccountUuid(uuid: string, root = PROJECT_ROOT, env = process.env): string | 'unattached' | null {
  let readable = false;
  for (const a of subscriptionAccounts(root, env)) {
    const file = a.configDir ? path.join(a.configDir, '.claude.json') : path.join(loginHome(env), '.claude.json');
    const id = loginAccountUuid(file);
    if (!id) continue;
    readable = true;
    if (id === uuid) return a.provider;
  }
  return readable ? 'unattached' : null;
}

/** The account a provider logs in as (e.g. hong for hong@example.com), or null: not a Claude subscription, or its login can't be read. */
export function providerAccount(provider: string, d: AccountDeps = {}): string | null {
  const file = providerLoginFile(provider, d);
  return file ? loginAccount(file) : null;
}
