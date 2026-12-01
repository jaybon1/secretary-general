/**
 * The secretary's notices (decided 2026-11-26): what scheduled tasks, scripts and the hooks' records have to tell the
 * secretary, one row each in the secretary DB (secretary_notices, store/secretary-notices.ts), so nothing is lost when the
 * session that started a watcher is gone, and what the user should find after being away is still there.
 *
 * Two kinds:
 * - wake: the secretary has to answer (the user's call is needed, or a result must be waiting when they are back). The
 *   most recently active secretary session, of whichever subscription account, is woken (notice-wake/wake.ts); its answer
 *   goes to the phone through the Stop hook as any answer does, so a wake sends nothing to the phone itself. With no
 *   secretary session running, or when the wake could not go (the usage guard of that session's account at its limit, the
 *   sender failing), the row is 'failed': the idle jobs try once more
 *   after the usage is free (only one more try: a wake costs a whole conversation's reading), and a wake that still fails
 *   (or found no session) goes to the phone channels and waits for the next question ("escalated").
 * - notify: the next question's prompt hook attaches it (render.ts), and only the sources the phone-push settings pick
 *   (channel-settings.ts noticeSources: the main PC's stalled jobs) also go to the phone.
 * needs_ack: a row the user must say they saw (a DB backup gone stale, the same hook failure three times in a week, and
 * the like). It is attached again on every question until `secretary-notice ack <id>` closes it, which the
 * secretary runs once the user answered the lettered question it asked about it.
 *
 * Who writes rows: `secretary-notice add …` (node src/cli.ts) (scripts, scheduled tasks, a watcher whose session is gone),
 * `job-stall record` (a stalled job; twice in a row is a wake), the memory consolidation's report, and the prompt hook's
 * reading of the records that are files (sources.ts: tool update table, db-backup.jsonl, hook-errors.jsonl).
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { PROJECT_ROOT } from '../core/config.ts';
import { featureOn, readFeatures } from '../core/features.ts';
import { CLI, FEATURE } from '../core/names.ts';
import { NO_MODEL_ENV } from '../core/no-model-calls.ts';
import { formatLocal } from '../core/kst-time.ts';
import type { NewNotice, SecretaryNotice, Store } from '../store/store.ts';
import { channelsFor, noticeSources, readPushSection, type Section } from '../phone-push/channel-settings.ts';
import { sendPush, type PushResult } from '../phone-push/channels.ts';
import { CLAUDE_CODE_URL, logLine, type Notice } from '../phone-push/ntfy.ts';
import { pickWakeTarget, runSender, secretarySessions, wakeLine, type SendResult, type WakeSession } from '../notice-wake/wake.ts';
import type { ClaudeSessionFile } from '../core/claude-sessions.ts';
import { guardHit } from '../usage/usage-files.ts';

/** A wake is tried this many times (the first, and one more after the usage is free) before it goes to the phone. */
export const WAKE_ATTEMPTS = 2;
/** A deliverer that took a row and died lets it go after this long. */
export const CLAIM_STALE_MS = 5 * 60_000;
/** A wake still pending this long is delivered by the idle jobs (the detached deliverer died, or a watcher did not claim it). */
export const PENDING_WAIT_MS = 4 * 60_000;
/** A notify row for the phone is tried by the idle jobs again within this long of being made. */
const PUSH_RETRY_WITHIN_MS = 24 * 3600_000;

export interface DeliverDeps {
  root?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  /** Instead of the running secretary sessions of every account. */
  sessions?: () => WakeTarget[];
  /** Instead of the Haiku sender (a test). */
  send?: (target: WakeTarget, line: string) => Promise<SendResult>;
  /** Instead of the usage guard's reading for the account (provider) of the session to wake. */
  guard?: (provider: string) => { label: string; pct: number; resetsAt?: string } | null;
  /** Instead of the phone channels (a test). */
  push?: (message: Notice) => Promise<PushResult>;
  /** Instead of this PC's phone-push section. */
  section?: Section | null;
  /** Whether the wake feature is on (default: features.json). */
  wakeOn?: boolean;
}

const featureIsOn = (id: string, root: string) => {
  const f = (readFeatures(root) ?? []).find((x) => x.id === id);
  return !f || featureOn(f);
};

/** Whether rows of `source` also go to the phone. */
export function pushesSource(source: string, section: Section | null): boolean {
  return noticeSources(section).includes(source) && channelsFor(section, 'notice').length > 0;
}

/** The phone message for a row: its title and the body's first line. */
export function pushMessage(n: SecretaryNotice, lead = ''): Notice {
  const first = n.body.split(/\r?\n/).find((l) => l.trim()) ?? '';
  const message = [lead, n.title, first && first !== n.title ? first : ''].filter(Boolean).join(' · ').slice(0, 300);
  return { title: '비서 알림', message, click: CLAUDE_CODE_URL };
}

async function push(n: SecretaryNotice, lead: string, d: DeliverDeps): Promise<PushResult> {
  const msg = pushMessage(n, lead);
  return (d.push ?? ((m: Notice) => sendPush('notice', m, { root: d.root, env: d.env, ...(d.section !== undefined ? { section: d.section } : {}) })))(msg);
}

/**
 * A wake that will not be tried again: told on the phone channels (when set) and left 'failed' for the next question's
 * prompt hook. Returns the row.
 */
async function escalate(store: Store, n: SecretaryNotice, reason: string, d: DeliverDeps): Promise<SecretaryNotice> {
  const now = new Date(d.now ?? Date.now()).toISOString();
  const r = await push(n, '못 전한 알림', d).catch((e: Error) => ({ sent: [], failed: [String(e.message)], skipped: '' }) as PushResult);
  return store.updateNotice(n.id, { status: 'failed', last_error: reason.slice(0, 500), escalated_at: now, claimed_at: null, ...(r.sent.length ? { pushed_at: now } : {}) }, now)!;
}

/** One failed try: tried again later (idle jobs) until WAKE_ATTEMPTS, then escalated. `final`: no point in trying again (no session). */
async function failed(store: Store, n: SecretaryNotice, reason: string, d: DeliverDeps, final = false): Promise<SecretaryNotice> {
  const now = new Date(d.now ?? Date.now()).toISOString();
  const attempts = n.attempts + 1;
  const row = store.updateNotice(n.id, { status: 'failed', attempts, last_error: reason.slice(0, 500), claimed_at: null }, now)!;
  return final || attempts >= WAKE_ATTEMPTS ? escalate(store, row, reason, d) : row;
}

export type DeliverOutcome = 'sent' | 'failed' | 'escalated' | 'pushed' | 'nothing' | 'busy';

/** A session a wake may go to; one with no provider runs on account a's default login. */
export type WakeTarget = ClaudeSessionFile & Partial<Pick<WakeSession, 'provider' | 'configDir'>>;

/** Account a: the default login, and the account the guard is read for when no session runs (as before there could be more). */
const DEFAULT_ACCOUNT = 'subscription';
const accountOf = (t: WakeTarget | null) => t?.provider || DEFAULT_ACCOUNT;

/** The usage guard of a provider's account, read as its own clean environment would (not this process's CLAUDE_CONFIG_DIR). */
const accountGuard = (provider: string) => guardHit(provider, { account: { clean: true } });

/** The session a wake goes to now: the most recently active one among every account's (null: none runs). */
function wakeTarget(store: Store, d: DeliverDeps): WakeTarget | null {
  return pickWakeTarget((d.sessions ?? (() => secretarySessions(d.root ?? PROJECT_ROOT)))(), (ids) => store.lastLogAtBySession(ids));
}

/**
 * Delivers one row now: a wake to the most recent secretary session (or failed / escalated, as above), a notify row of a
 * phone source to the phone channels. A row taken by another deliverer, or with nothing left to do, is left as it is.
 */
export async function deliverNotice(store: Store, id: number, d: DeliverDeps = {}): Promise<{ outcome: DeliverOutcome; notice?: SecretaryNotice; detail?: string }> {
  const root = d.root ?? PROJECT_ROOT;
  const env = d.env ?? process.env;
  const now = d.now ?? Date.now();
  let n = store.getNotice(id);
  if (!n) return { outcome: 'nothing', detail: `#${id} 없음` };
  if (n.kind === 'notify') {
    const section = d.section !== undefined ? d.section : readPushSection(root);
    if (n.pushed_at || n.attempts >= WAKE_ATTEMPTS || !pushesSource(n.source, section)) return { outcome: 'nothing', notice: n };
    if (!store.claimNotice(n.id, CLAIM_STALE_MS, now)) return { outcome: 'busy', notice: n };
    const r = await push(n, '', { ...d, section });
    const at = new Date(now).toISOString();
    n = store.updateNotice(n.id, { attempts: n.attempts + 1, claimed_at: null, ...(r.sent.length ? { pushed_at: at } : { last_error: `폰 통로 실패: ${r.failed.join(', ') || r.skipped}` }) }, at)!;
    return { outcome: r.sent.length ? 'pushed' : 'failed', notice: n };
  }
  const open = n.status === 'pending' || (n.status === 'failed' && !n.escalated_at);
  if (!open) return { outcome: 'nothing', notice: n };
  if (!store.claimNotice(n.id, CLAIM_STALE_MS, now)) return { outcome: 'busy', notice: n };
  if (env[NO_MODEL_ENV] && !d.send) return { outcome: 'nothing', notice: store.updateNotice(n.id, { claimed_at: null })!, detail: 'test run' };
  if (!(d.wakeOn ?? featureIsOn(FEATURE.noticeWake, root))) {
    n = await escalate(store, n, '깨우기 기능(notice-wake)이 꺼져 있어 다음 질문에 붙임', d);
    return { outcome: 'escalated', notice: n };
  }
  // The session first (every account's), then the usage guard of the account it runs on: the sender would run there.
  const target = wakeTarget(store, d);
  const hit = (d.guard ?? accountGuard)(accountOf(target));
  if (hit) {
    const until = hit.resetsAt ? `, 초기화 ${formatLocal(hit.resetsAt)}` : '';
    const who = target && accountOf(target) !== DEFAULT_ACCOUNT ? `${accountOf(target)} ` : '';
    n = await failed(store, n, `사용량 정지 장치(${who}${hit.label} ${Math.round(hit.pct)}%${until}): 사용량이 풀린 뒤 한 번 더 보냄`, d);
    return { outcome: n.escalated_at ? 'escalated' : 'failed', notice: n };
  }
  if (!target) {
    n = await failed(store, n, '깨울 비서 세션이 없음: 다음 비서 세션의 첫 질문에 붙임', d, true);
    return { outcome: 'escalated', notice: n };
  }
  let r: SendResult;
  try {
    r = await (d.send ?? runSender)(target, wakeLine(n.id, n.title));
  } catch (err) {
    r = { sent: false, out: `전달 실패: ${(err as Error).message}` };
  }
  if (r.sent) {
    // The woken session's prompt hook can mark the row 'seen' while the sender is still finishing: keep that.
    const seen = store.getNotice(n.id)?.status === 'seen';
    n = store.updateNotice(n.id, { ...(seen ? {} : { status: 'sent' as const }), attempts: n.attempts + 1, delivered_session: target.sessionId, claimed_at: null, last_error: null }, new Date(now).toISOString())!;
    return { outcome: 'sent', notice: n, detail: target.name };
  }
  n = await failed(store, n, `전달용 Haiku가 못 보냄(${target.name}): ${r.out}`, d);
  return { outcome: n.escalated_at ? 'escalated' : 'failed', notice: n };
}

export interface AddInput extends NewNotice {
  /** Start the delivery in a detached process (a wake, a phone source); default true. */
  deliver?: boolean;
}

/** Adds a row and, for a wake or a phone source, starts its delivery apart (the caller does not wait for Haiku or the network). */
export function addSecretaryNotice(store: Store, input: AddInput, d: { root?: string; launch?: (id: number) => void; section?: Section | null } = {}): { notice: SecretaryNotice; added: boolean } {
  const r = store.addNotice(input);
  if (!r.added || input.deliver === false) return r;
  const wants = input.kind === 'wake' || pushesSource(input.source, d.section !== undefined ? d.section : readPushSection(d.root ?? PROJECT_ROOT));
  if (wants) (d.launch ?? ((id: number) => launchDeliver(id, d.root)))(r.notice.id);
  return r;
}

/** `node src/cli.ts secretary-notice deliver --id <id>` apart from the caller; never in a test. */
export function launchDeliver(id: number, root = PROJECT_ROOT): void {
  if (process.env[NO_MODEL_ENV]) return;
  try {
    const child = spawn(process.execPath, ['--no-warnings', path.join(root, 'src', 'cli.ts'), CLI.secretaryNotice, 'deliver', '--id', String(id)], { detached: true, stdio: 'ignore', windowsHide: true, cwd: root });
    child.on('error', (err) => logLine(`알림 #${id} 전달 프로세스 실패: ${err.message}`));
    child.unref();
  } catch (err) {
    logLine(`알림 #${id} 전달 프로세스 실패: ${(err as Error).message}`);
  }
}

/**
 * A watcher whose own session is alive takes the pending wakes of `source` it will wake that session for by ending
 * (scripts/worker/watch-worker.ps1 on a job that stalled twice in a row): they become 'sent' to it, so the idle jobs do
 * not wake a session for them a second time. Returns the rows taken.
 */
export function claimForWatcher(store: Store, source: string, sessionId: string, now = Date.now()): number[] {
  const taken: number[] = [];
  for (const n of store.noticesWithStatus(['pending'])) {
    if (n.kind !== 'wake' || n.source !== source) continue;
    if (!store.claimNotice(n.id, CLAIM_STALE_MS, now)) continue;
    store.updateNotice(n.id, { status: 'sent', delivered_session: sessionId, claimed_at: null, attempts: n.attempts + 1 }, new Date(now).toISOString());
    taken.push(n.id);
  }
  return taken;
}

/**
 * The idle jobs' part (every 5 minutes): pending wakes nobody delivered, failed wakes once the usage guard lets them go,
 * phone rows whose push failed. Returns one word per row it did something with.
 */
export async function noticeIdleTick(store: Store, d: DeliverDeps = {}): Promise<string[]> {
  const now = d.now ?? Date.now();
  const did: string[] = [];
  const guard = d.guard ?? accountGuard;
  // Whether the account a wake would go to now is at the usage guard's limit: read once a tick, only when a failed wake waits.
  let held: boolean | undefined;
  const blocked = () => (held ??= !!guard(accountOf(wakeTarget(store, d))));
  for (const n of store.noticesWithStatus(['pending', 'failed'])) {
    const age = now - Date.parse(n.updated_at);
    if (n.kind === 'wake') {
      if (n.status === 'pending' && age < PENDING_WAIT_MS) continue;
      if (n.status === 'failed' && (n.escalated_at || blocked())) continue;
    } else if (n.pushed_at || n.attempts >= WAKE_ATTEMPTS || (n.attempts === 0 && age < PENDING_WAIT_MS) || now - Date.parse(n.created_at) > PUSH_RETRY_WITHIN_MS) continue;
    const r = await deliverNotice(store, n.id, { ...d, guard });
    if (r.outcome !== 'nothing' && r.outcome !== 'busy') did.push(`notice#${n.id}-${r.outcome}`);
  }
  return did;
}

