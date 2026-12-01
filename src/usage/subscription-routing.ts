/**
 * Several subscriptions (feature multi-subscription, "다중 구독"): the prompt hook's line (notice 'subscription-routing') showing the secretary
 * every subscription's 5-hour % and the account work goes to (the -Provider to pass when that is not the default), and the account `auto` resolves to for run-job and work sessions
 * (`node src/cli.ts subscription-pick`, called by Use-Provider in scripts/lib/providers.ps1), and the account a run the
 * secretary's programs start goes to (runAccount: the memory consolidation, a regular job's model step).
 * Account a ('subscription') is the chat account. Every other "claude-subscription" in scripts/lib/providers.json (b, c, …)
 * is one work can be handed to; the one with the most room is picked (pickSubscription). With one such account (a and b only)
 * everything is as it was before there could be more: b is always the one, and the line reads the same. With none (account a
 * alone, e.g. after another account is given up), the line shows a's numbers only and auto stays on a: no account is assumed.
 * Usage files (usage/usage-files.ts, one per login account) are written by the status line and scripts/usage/usage-query.ps1.
 */
import { readJsonFile } from '../core/json-file.ts';
import { scriptPath } from '../core/paths.ts';
import { PROJECT_ROOT } from '../core/config.ts';
import { subscriptionAccounts, type AccountDeps, type SubscriptionAccount } from '../core/provider-accounts.ts';
import { chatProvider, guardHit, readUsage, USAGE_DIR, type UsageState } from './usage-files.ts';
import { providerLabel, readProviders, type ProviderInfo } from './provider-usage.ts';
import { TAG } from '../core/names.ts';
import { autoPickTypes } from './cli-types.ts';

/** The chat account: never handed to (it is the one being spared). */
export const CHAT_ACCOUNT = 'subscription';

/** The provider name that means "pick the account with the most room" (providers.json default, or -Provider auto). */
export const AUTO_PROVIDER = 'auto';

/** The usage guard's limit (scripts/usage/usage-guard.mjs reads the same variable): an account at it is not picked. */
export function pauseLimit(env = process.env): number {
  // SECRETARY_USAGE_GUARD_PCT.
  const n = Number(env.SECRETARY_USAGE_GUARD_PCT ?? 90);
  return Number.isFinite(n) ? n : 90;
}

/** The usage file's fields this reads (usage-query.ps1 writes the week ones; the status line may leave them out). */
type Usage = UsageState & { week_pct?: number | null; week_resets_at?: string | null };

const isReset = (resetsAt: string | null | undefined, now: number) => !!resetsAt && now >= Date.parse(resetsAt);

function currentPct(s: Usage | null, now: number): number {
  if (!s || isReset(s.resets_at, now)) return 0;
  return s.five_hour_pct;
}

/** At the guard's limit in its 5 hours or its week (not yet reset): the guard would stop work there at once. */
function isFull(s: Usage | null, now: number, limit: number): boolean {
  if (!s) return false;
  return currentPct(s, now) >= limit || (!isReset(s.week_resets_at, now) && (s.week_pct ?? 0) >= limit);
}

function describe(name: string, s: Usage | null, now: number): string {
  if (!s) return `${name} 기록 없음`;
  if (isReset(s.resets_at, now)) return `${name} 초기화됨`;
  const age = Math.round((now - Date.parse(s.updated_at)) / 60000);
  return `${name} ${Math.round(s.five_hour_pct)}%${age > 10 ? `(${age}분 전 기록)` : ''}`;
}

/** The short name in a note: "b" for 계정 b, else the label itself. */
const shortId = (label: string) => /^계정\s*(\S+)$/.exec(label)?.[1] ?? label;

/**
 * The accounts work can be handed to: every provider in providers.json but account a whose kind auto may pick
 * (scripts/lib/cli-types.json autoPick: a Claude Code subscription, a kind whose usage can be read), in the file's order: a
 * kind with no usage reading (Codex, Copilot) could not be compared, so it is never picked. Only what the file lists: none listed
 * (or the file unreadable) is none, so an account that was removed is not shown or picked.
 */
export function routingTargets(list: ProviderInfo[], kinds = autoPickTypes()): ProviderInfo[] {
  return list.filter((p) => kinds.has(p.type) && p.name !== CHAT_ACCOUNT);
}

export interface AccountUsage {
  provider: string;
  label: string;
  usage: Usage | null;
}

/**
 * The account to hand work to, among `accounts` (routingTargets with their usage): the lowest 5-hour % among those not at
 * the guard's limit (5 hours or week) that have a reading; an account with no reading yet only when none has one (it may
 * not be logged in); ties to `prefer` (providers.json default), then the file's order. When every one is at the limit, the
 * lowest of them anyway (the line says so; the delegate skill asks before going elsewhere). null only for an empty list.
 */
export function pickSubscription(accounts: AccountUsage[], now = Date.now(), limit = pauseLimit(), prefer?: string): AccountUsage | null {
  const rank = (a: AccountUsage, i: number) => [isFull(a.usage, now, limit) ? 1 : 0, a.usage ? 0 : 1, currentPct(a.usage, now), a.provider === prefer ? 0 : 1, i];
  const ranked = accounts.map((a, i) => ({ a, r: rank(a, i) }));
  ranked.sort((x, y) => {
    for (let k = 0; k < x.r.length; k++) if (x.r[k] !== y.r[k]) return x.r[k] - y.r[k];
    return 0;
  });
  return ranked[0]?.a ?? null;
}

export interface RoutingDeps {
  /** Where the usage files are (~/.secretary/usage). */
  dir?: string;
  /** How each provider's login account is found (its usage file's name). */
  account?: AccountDeps;
  /** providers.json as read; else read from account.root. */
  providers?: ProviderInfo[];
  /** providers.json's default; else read from account.root. */
  defaultProvider?: string;
  limit?: number;
}

function readDefault(root = PROJECT_ROOT): string | undefined {
  const d = readJsonFile<{ default?: unknown }>(scriptPath('providers', root))?.default;
  return typeof d === 'string' ? d : undefined;
}

function load(deps: RoutingDeps) {
  const dir = deps.dir ?? USAGE_DIR;
  const list = deps.providers ?? readProviders(deps.account?.root);
  const def = deps.defaultProvider ?? readDefault(deps.account?.root);
  const read = (p: { name: string; label: string }): AccountUsage => ({ provider: p.name, label: p.label, usage: readUsage(p.name, dir, deps.account) as Usage | null });
  const label = list.find((p) => p.name === CHAT_ACCOUNT)?.label ?? providerLabel(CHAT_ACCOUNT);
  return { list, def, a: read({ name: CHAT_ACCOUNT, label }), targets: routingTargets(list).map(read) };
}

/**
 * The provider `auto` resolves to: this session's own account when it chats on one of the accounts handed to (a b server:
 * work stays on b, as the line says), else the one pickSubscription picks, else account a when there is no other subscription.
 */
export function subscriptionPick(now = Date.now(), provider = chatProvider(), deps: RoutingDeps = {}): string {
  const { list, def, targets } = load(deps);
  if (!targets.length) return CHAT_ACCOUNT;
  if (targets.some((t) => t.provider === provider)) return provider;
  return pickSubscription(targets, now, deps.limit ?? pauseLimit(), def)?.provider ?? CHAT_ACCOUNT;
}

/** Why a program's model run did not start: every subscription it may go to is at the usage guard's limit. */
export const ALL_ACCOUNTS_FULL = '모든 구독 계정이 사용량 정지 장치에 걸려 있어 시작하지 않음(사용량이 풀리면 다시 돎)';

export interface RunAccountDeps {
  /** The secretary folder whose providers.json says which subscriptions are attached. */
  root?: string;
  keysDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Where the usage files are (~/.secretary/usage). */
  dir?: string;
  /** Instead of the attached subscriptions (core/provider-accounts.ts subscriptionAccounts). */
  accounts?: SubscriptionAccount[];
  /** Whether the usage guard would stop work on a provider now (default usage-files.ts guardHit, read clean). */
  guard?: (provider: string) => unknown;
  /** A provider's usage, to pick the one with the most room (default its usage file). */
  usage?: (provider: string) => Usage | null;
  now?: number;
}

/**
 * The subscription a run the secretary's programs start goes to (the memory consolidation, a regular job's model step):
 * `preferred` (the staff member's provider, the job's own) while the usage guard lets work go there, else the attached
 * subscription with the most room of those it lets through (pickSubscription), account a included: a program's run is not
 * the chat being spared, and it should not stop while another account has room. Only Claude subscriptions that may get
 * personal data (the secretary's memory goes with these runs); an API key, a gateway or another company's CLI is never
 * picked, and a `preferred` that is not such a subscription is kept as it is (chosen on purpose). null: every one is at the
 * limit, so nothing starts (as before, when the guard stopped the run on its one account). With one subscription: `preferred`
 * or null, as before.
 */
export function runAccount(preferred: string = CHAT_ACCOUNT, d: RunAccountDeps = {}): string | null {
  const env = d.env ?? process.env;
  const accounts = (d.accounts ?? subscriptionAccounts(d.root ?? PROJECT_ROOT, env, d.keysDir)).filter((a) => a.personalData);
  if (!accounts.some((a) => a.provider === preferred)) return preferred;
  // Each account's login read as its own clean environment would (its key file's folder, else the default login).
  const account: AccountDeps = { root: d.root, keysDir: d.keysDir, env, clean: true };
  const dir = d.dir ?? USAGE_DIR;
  const guard = d.guard ?? ((p: string) => guardHit(p, { dir, env, account, ...(d.now !== undefined ? { now: d.now } : {}) }));
  if (!guard(preferred)) return preferred;
  const open = accounts.filter((a) => a.provider !== preferred && !guard(a.provider));
  const usage = d.usage ?? ((p: string) => readUsage(p, dir, account) as Usage | null);
  const picked = pickSubscription(
    open.map((a) => ({ provider: a.provider, label: providerLabel(a.provider), usage: usage(a.provider) })),
    d.now ?? Date.now(),
    Number.POSITIVE_INFINITY,
  );
  return picked?.provider ?? null;
}

/**
 * The usage line (2026-11-12: only the numbers and where work goes; the routing levels and what to hand off at each are gone,
 * AGENTS.md "비싼 작업은 run-job으로" says what to hand off). '' when the chat's own account has no reading.
 */
export function routingContext(now = Date.now(), provider = chatProvider(), deps: RoutingDeps = {}): string {
  const { def, a, targets } = load(deps);
  const limit = deps.limit ?? pauseLimit();
  // Chatting on an account handed to (a ran out): no cheaper account to hand off to, so work sessions and run-job stay on it.
  const self = targets.find((t) => t.provider === provider);
  if (self) {
    if (!self.usage) return '';
    const others = [a, ...targets.filter((t) => t !== self)].map((t) => describe(t.label, t.usage, now)).join(' · ');
    return `<${TAG.usage}>이 세션은 ${self.label}. 5시간 사용량: ${describe(self.label, self.usage, now)} · ${others} → 보내는 일도 ${shortId(self.label)}</${TAG.usage}>`;
  }
  if (!a.usage) return '';
  const all = [a, ...targets].map((t) => describe(t.label, t.usage, now)).join(' · ');
  // No other subscription listed: account a's numbers only (nothing to pick, nothing handed to is full).
  if (!targets.length) return `<${TAG.usage}>5시간 사용량: ${all}</${TAG.usage}>`;
  // Every account handed to at the guard's limit: ask before going to another account or provider (the delegate skill's order).
  const full = targets.every((t) => isFull(t.usage, now, limit)) ? `보낼 구독 모두 ${limit}% 이상, 다른 계정·공급자로 돌릴지 먼저 묻는다` : '';
  // One account to hand to (a and b): the numbers. More: which one was picked, and how to reach it.
  if (targets.length < 2) return `<${TAG.usage}>5시간 사용량: ${all}${full ? ` → ${full}` : ''}</${TAG.usage}>`;
  const picked = pickSubscription(targets, now, limit, def) ?? targets[0];
  const how = def === AUTO_PROVIDER || def === picked.provider ? '' : ` (run-job·업무 세션은 기본 공급자 ${def ?? '(없음)'}로 도니 -Provider ${picked.provider}를 준다)`;
  return `<${TAG.usage}>5시간 사용량: ${all} → ${picked.label}로 보냄${full ? `(${full})` : ''}${how}</${TAG.usage}>`;
}
