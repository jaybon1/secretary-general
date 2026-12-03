/**
 * Where subscription usage is kept, one file per Claude account: ~/.secretary/usage/subscription-<account>.json
 * (e.g. subscription-hong.json, subscription-kim2.json). The account is the provider's login (its .claude.json,
 * core/provider-accounts.ts) before the @, and only the account names the file: whatever the provider is called
 * (subscription, subscription-<x> or another name), the same login is the same file, and two secretaries on one PC that
 * log in as different accounts never read or write each other's usage. A provider with no login (another company's CLI,
 * an API key) or one whose login can't be read keeps its plain name (antigravity.json). Its "keep going past 90%" lift
 * (usage-guard-override-<same>.json), the refresh mark (<same>.refresh) and the failed readings (<same>.fail) go by the same name.
 * Shared by the prompt hook (usage/usage-guard-override.ts, usage/subscription-routing.ts), the dashboard (dashboard/collect.ts), the
 * usage reader (usage/usage-poller.ts) and the plain-JS scripts (scripts/usage/usage-file.mjs re-exports this for the
 * status line and the usage guard). scripts/usage/usage-query.ps1 and run-job-other-cli.ps1 name the files by the same rule
 * (Get-UsageKey in scripts/lib/providers.ps1).
 */
import fs from 'node:fs';
import { join } from 'node:path';
import { readJsonFile } from '../core/json-file.ts';
import { SECRETARY_HOME, USAGE_DIR } from '../core/paths.ts';
import { providerAccount, providerForAccountUuid, sessionAccountUuid, type AccountDeps } from '../core/provider-accounts.ts';
import { PROJECT_ROOT } from '../core/config.ts';
import { labeler, readProviders } from './provider-usage.ts';

export { USAGE_DIR };

/**
 * The usage guard's off switch, made by the user: while it is there the guard (scripts/usage/usage-guard.mjs) of every
 * secretary on this PC stops nothing. ~/.secretary/usage-guard-off.
 */
export const GUARD_OFF_FILE = join(SECRETARY_HOME, 'usage-guard-off');
/** Whether the guard is switched off. */
export const guardOff = (files: string[] = [GUARD_OFF_FILE]): boolean => files.some((f) => fs.existsSync(f));

/**
 * What currentProvider() gives for a session whose account was never attached with `subscription add` (its account id
 * matches no attached login): no usage file has this name, so the usage guard stops nothing, and the session-start hook
 * says to attach it (session-account.ts).
 */
export const NOT_ADDED_PROVIDER = 'unattached-account';

/**
 * The provider this process runs on. In order: SECRETARY_PROVIDER (providers.ps1 Use-Provider, the server of another
 * subscription); else the account the session says it runs on (the desktop app's local session, a Remote Control server's
 * session: core/provider-accounts.ts sessionAccountUuid) matched to an attached subscription's login, NOT_ADDED_PROVIDER
 * when it matches none; else 'subscription' (this PC's default login). Before the account ids were read, a desktop app
 * session logged in as another account was taken for account a and stopped by a's usage.
 */
export function currentProvider(env: NodeJS.ProcessEnv = process.env, root = PROJECT_ROOT): string {
  if (env.SECRETARY_PROVIDER) return env.SECRETARY_PROVIDER;
  const uuid = sessionAccountUuid(env);
  if (uuid) {
    const p = providerForAccountUuid(uuid, root, env);
    if (p === 'unattached') return NOT_ADDED_PROVIDER;
    if (p) return p;
  }
  return 'subscription';
}

/** Whether this session runs on an account no `subscription add` attached (NOT_ADDED_PROVIDER). */
export const unattachedAccount = (provider = currentProvider()): boolean => provider === NOT_ADDED_PROVIDER;

/**
 * Whether this process runs Claude Code on a subscription login, the only kind the usage guard stops
 * (scripts/usage/usage-guard.mjs): Bedrock, Vertex, an API key or a gateway token pays per use and has no 5-hour window.
 */
export function onSubscription(env: NodeJS.ProcessEnv = process.env): boolean {
  return !env.CLAUDE_CODE_USE_BEDROCK && !env.CLAUDE_CODE_USE_VERTEX && !env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN;
}

/** Letters, digits and _ . - only (ASCII), the rest as _ (providers.ps1 Get-UsageKey: the same class). */
const safeName = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, '_');

/** What a usage file name starts with when an account names it (providers.ps1 Get-UsageKey: the same). */
const ACCOUNT_PREFIX = 'subscription-';

/**
 * The name of a provider's usage files: "subscription-<account>" for a Claude subscription whose login can be read (the
 * provider's own name is not in it), else the provider's name.
 */
export function usageKey(provider = currentProvider(), d: AccountDeps = {}): string {
  const account = providerAccount(provider, d);
  return account ? ACCOUNT_PREFIX + safeName(account) : safeName(provider);
}

export function usageFile(provider = currentProvider(), dir = USAGE_DIR, d: AccountDeps = {}): string {
  return join(dir, `${usageKey(provider, d)}.json`);
}

/** When someone last started reading the provider's usage (ms): the usage guard and the usage reader leave it. */
export function refreshFile(provider = currentProvider(), dir = USAGE_DIR, d: AccountDeps = {}): string {
  return join(dir, `${usageKey(provider, d)}.refresh`);
}

/**
 * The last readings that failed in a row ({ at, count, reason }): usage-query.ps1 writes it when /usage gives no usage
 * (an API key login, a provider with no such command, no claude), and deletes it when a reading works; the usage reader
 * writes it when the script failed before it could. The usage guard and the usage reader then wait failureWaitMs before
 * the next try instead of starting one every 5 minutes for ever.
 */
export function failFile(provider = currentProvider(), dir = USAGE_DIR, d: AccountDeps = {}): string {
  return join(dir, `${usageKey(provider, d)}.fail`);
}

export interface UsageFailure {
  at: string;
  count: number;
  reason?: string;
}

/** The wait after `count` failures in a row: 5 minutes, doubling, at most 6 hours. */
export function failureWaitMs(count: number): number {
  return Math.min(5 * 60_000 * 2 ** Math.max(0, count - 1), 6 * 3600_000);
}

export function readFailure(provider = currentProvider(), dir = USAGE_DIR, d: AccountDeps = {}): UsageFailure | null {
  const j = readJsonFile<UsageFailure>(failFile(provider, dir, d));
  return j && typeof j.at === 'string' && Number.isFinite(Date.parse(j.at)) ? { ...j, count: Math.max(1, Number(j.count) || 1) } : null;
}

/** How long until the provider's next reading may start (ms; 0: now): failures in a row put it off (failureWaitMs). */
export function failureWait(provider = currentProvider(), dir = USAGE_DIR, now = Date.now(), d: AccountDeps = {}): number {
  const f = readFailure(provider, dir, d);
  return f ? Math.max(0, Date.parse(f.at) + failureWaitMs(f.count) - now) : 0;
}

/** One more failure in a row (usage-query.ps1 Save-UsageFailure writes the same shape). */
export function recordFailure(provider: string, reason: string, dir = USAGE_DIR, now = Date.now(), d: AccountDeps = {}): UsageFailure {
  const f: UsageFailure = { at: new Date(now).toISOString(), count: (readFailure(provider, dir, d)?.count ?? 0) + 1, reason: reason.slice(0, 200) };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(failFile(provider, dir, d), JSON.stringify(f));
  return f;
}

/** "Keep going past 90%": the usage guard is lifted for this provider's account until the `until` time in this file. */
export function overrideFile(provider = currentProvider(), dir = USAGE_DIR, d: AccountDeps = {}): string {
  return join(dir, `usage-guard-override-${usageKey(provider, d)}.json`);
}

const untilOf = (file: string): number => {
  const j = readJsonFile<{ until?: string }>(file);
  return Date.parse(j?.until ?? '') || 0;
};

/** Until when the usage guard is lifted for the provider's account (ms; 0: not lifted). */
export function readOverrideUntil(provider = currentProvider(), dir = USAGE_DIR, d: AccountDeps = {}): number {
  return untilOf(overrideFile(provider, dir, d));
}

export interface UsageState {
  five_hour_pct: number;
  resets_at?: string;
  updated_at: string;
}

/** The provider's usage. */
export function readUsage(provider: string, dir = USAGE_DIR, d: AccountDeps = {}): UsageState | null {
  return readJsonFile<UsageState>(usageFile(provider, dir, d));
}

/**
 * Whether the usage guard (scripts/usage/usage-guard.mjs) would stop work on `provider` now, and why: the same rule read
 * from the same files (a subscription login, not switched off or lifted, a reading under 30 minutes old, the week or the
 * 5 hours at the limit and not yet reset). For a program that starts a model run itself (the secretary's wake,
 * secretary-notices) and must not start one the guard would stop; it never lifts the guard. null: not stopped.
 */
export function guardHit(
  provider = currentProvider(),
  o: { now?: number; dir?: string; env?: NodeJS.ProcessEnv; offFiles?: string[]; account?: AccountDeps } = {},
): { label: '주간' | '5시간'; pct: number; resetsAt?: string } | null {
  const env = o.env ?? process.env;
  const now = o.now ?? Date.now();
  const dir = o.dir ?? USAGE_DIR;
  if (!onSubscription(env) || guardOff(o.offFiles)) return null;
  if (now < readOverrideUntil(provider, dir, o.account)) return null;
  const s = readUsage(provider, dir, o.account) as (UsageState & { week_pct?: number | null; week_resets_at?: string | null }) | null;
  if (!s || !(now - Date.parse(s.updated_at) < 30 * 60_000)) return null;
  const limit = Number(env.SECRETARY_USAGE_GUARD_PCT ?? 90);
  const over = (pct: number, resetsAt?: string | null) => pct >= limit && !(resetsAt && now >= Date.parse(resetsAt));
  if (over(s.week_pct ?? 0, s.week_resets_at)) return { label: '주간', pct: s.week_pct ?? 0, ...(s.week_resets_at ? { resetsAt: s.week_resets_at } : {}) };
  if (over(s.five_hour_pct, s.resets_at)) return { label: '5시간', pct: s.five_hour_pct, ...(s.resets_at ? { resetsAt: s.resets_at } : {}) };
  return null;
}

/** Provider this session runs on; the b server (remote-server.ps1 -Provider) passes it down as SECRETARY_PROVIDER. */
export function chatProvider(env = process.env): string {
  return currentProvider(env);
}

/** The provider's display name (usage/provider-usage.ts: its label in providers.json, else 계정 a / 계정 b / its name). */
export function accountLabel(provider: string): string {
  if (provider === NOT_ADDED_PROVIDER) return '비서에 붙이지 않은 계정';
  return labeler(readProviders())(provider);
}
