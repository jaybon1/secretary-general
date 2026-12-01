/**
 * The prompt hook's notice 'secretary-notices': the rows of the secretary's notices the secretary has not been shown yet,
 * attached in full to this question and marked seen (with this session), and one short line for each row still waiting
 * for the user's "seen" (needs_ack), on every question until it is acked. Shown in full:
 * - notify rows still pending (the memory consolidation's own rows excepted: its line goes where the consolidation notice
 *   puts it, memory/consolidate-notice.ts);
 * - a wake this session was woken for (its "[비서 알림 #N]" line in a message from another session);
 * - a wake that failed (no session, the usage guard, the sender), one pending too long, or one sent that no session showed
 *   within SENT_FALLBACK_MS (the next question is where it is found).
 * What each source asks of the secretary is in .agents/hook-notices/ (the source's own file, or secretary-notices.md).
 */
import { backupStaleTodo } from '../core/backup-record.ts';
import { hookErrorTodo } from '../core/hook-errors.ts';
import { hookNoticeText } from '../core/hook-notice-text.ts';
import { formatLocal } from '../core/kst-time.ts';
import { CLI, NOTICE, NOTICE_SOURCE, TAG } from '../core/names.ts';
import { promptSource } from '../core/prompt-sender.ts';
import type { SecretaryNotice, Store } from '../store/store.ts';
import { hookErrorKind, syncFileSources } from './sources.ts';
import type { ItemSink } from '../core/turn-items.ts';

/** The words of this notice (.agents/hook-notices/secretary-notices.md). */
export const NOTICE_FILE = NOTICE.secretaryNotices;
/** In full per question at most; the rest come on the next questions. */
export const MAX_FULL = 5;
/** Waiting-for-"seen" lines per question at most. */
const MAX_WAITING = 10;
/** A wake still pending this long is shown (its deliverer died, nobody claimed it). */
export const PENDING_STALE_MS = 10 * 60_000;
/** A wake sent this long ago that no session showed is shown on the next question. */
export const SENT_FALLBACK_MS = 30 * 60_000;
/** The line a woken session gets (notice-wake/wake.ts wakeLine). */
const WAKE_REF = /\[비서 알림 #(\d+)\]/g;

/** The sources whose rows another notice shows. */
const SHOWN_ELSEWHERE = new Set<string>([NOTICE_SOURCE.memoryConsolidation]);

/** What the secretary does with a row of this source, '' when its body says it. */
function sourceTodo(n: SecretaryNotice): string {
  switch (n.source) {
    case NOTICE_SOURCE.jobStall:
      return hookNoticeText(NOTICE_SOURCE.jobStall, 'notice');
    case NOTICE_SOURCE.dbBackup:
      return backupStaleTodo();
    case NOTICE_SOURCE.hookError:
      return hookErrorTodo(hookErrorKind(n.dedupe_key));
    case NOTICE_SOURCE.workerWatch:
    case NOTICE_SOURCE.waitJob:
      return hookNoticeText(NOTICE_FILE, 'watch-orphan');
    default:
      return '';
  }
}

/** The ids of the wakes this prompt carries ("[비서 알림 #N]" in a message from another session). */
export function wokenIds(prompt: string): number[] {
  if (promptSource(prompt) !== 'machine') return [];
  return [...prompt.matchAll(WAKE_REF)].map((m) => Number(m[1]));
}

function kindWords(n: SecretaryNotice, woken: boolean): string {
  if (n.kind === 'notify') return n.needs_ack ? '알림 · 확인 필요' : '알림';
  if (woken) return '깨우기';
  return n.status === 'failed' ? `깨우기 못 함: ${n.last_error ?? '이유 모름'}` : '깨우기 아직 안 됨';
}

function fullText(n: SecretaryNotice, woken: boolean): string {
  const todo = [
    n.kind === 'wake' ? hookNoticeText(NOTICE_FILE, woken ? 'woken' : 'wake-failed') : '',
    sourceTodo(n),
    n.needs_ack ? hookNoticeText(NOTICE_FILE, 'ack').replaceAll('{id}', String(n.id)).replaceAll('{cli}', CLI.secretaryNotice) : '',
  ].filter(Boolean);
  return [`[#${n.id} · ${formatLocal(n.created_at)} · ${n.source} · ${kindWords(n, woken)}] ${n.title}`, n.body.trim(), ...todo.map((t) => `→ ${t}`)].filter(Boolean).join('\n');
}

/** The rows to show in full now, oldest first. */
export function rowsToShow(store: Store, prompt: string, now = Date.now()): { rows: SecretaryNotice[]; woken: Set<number> } {
  const woken = new Set(wokenIds(prompt));
  const age = (n: SecretaryNotice) => now - Date.parse(n.updated_at);
  const rows = store.noticesWithStatus(['pending', 'sent', 'failed']).filter((n) => {
    if (SHOWN_ELSEWHERE.has(n.source)) return false;
    if (n.kind === 'notify') return n.status === 'pending';
    if (woken.has(n.id)) return true;
    if (n.status === 'failed') return true;
    if (n.status === 'pending') return age(n) >= PENDING_STALE_MS;
    return age(n) >= SENT_FALLBACK_MS;
  });
  // A wake this session was woken for first: it is why this turn started.
  rows.sort((a, b) => Number(woken.has(b.id)) - Number(woken.has(a.id)) || a.id - b.id);
  return { rows, woken };
}

/** The prompt hook's notice; '' when there is nothing. Rows shown in full become 'seen' with this session. */
export function secretaryNoticesContext(store: Store, sessionId: string | undefined, prompt: string, now = Date.now(), sink?: ItemSink): string {
  const { rows, woken } = rowsToShow(store, prompt, now);
  const shown = rows.slice(0, MAX_FULL);
  const at = new Date(now).toISOString();
  for (const n of shown) store.updateNotice(n.id, { status: 'seen', seen_at: at, claimed_at: null, ...(sessionId ? { delivered_session: sessionId } : {}) }, at);
  const shownIds = new Set(shown.map((n) => n.id));
  const waiting = store
    .listNotices({ open: true, limit: 100 })
    .filter((n) => n.status === 'seen' && n.needs_ack === 1 && !shownIds.has(n.id))
    .reverse();
  if (!shown.length && !waiting.length) return '';
  // Each row is an item of the turn's list (answer-compose/turn-items.ts): told, asked, acked or put off.
  for (const n of shown) sink?.({ kind: 'notice', key: `notice:${n.id}`, ref: n.id, text: `#${n.id} ${n.title} (${n.source} · ${kindWords(n, woken.has(n.id))})` });
  for (const n of waiting.slice(0, MAX_WAITING)) sink?.({ kind: 'notice', key: `notice:${n.id}`, ref: n.id, text: `#${n.id} ${n.title} (${n.source} · 사용자 확인 기다림)` });
  const parts = [`<${TAG.notice}>`];
  if (shown.length) {
    parts.push(hookNoticeText(NOTICE_FILE, 'attach'));
    for (const n of shown) parts.push(fullText(n, woken.has(n.id)));
    if (rows.length > shown.length) parts.push(`(남은 ${rows.length - shown.length}개는 다음 질문에 붙는다. 지금 보려면 node src/cli.ts ${CLI.secretaryNotice} list --open)`);
  }
  if (waiting.length) {
    parts.push(hookNoticeText(NOTICE_FILE, 'waiting').replaceAll('{cli}', CLI.secretaryNotice));
    for (const n of waiting.slice(0, MAX_WAITING)) parts.push(`- #${n.id} ${n.title} (${formatLocal(n.created_at)}, ${n.source})`);
    if (waiting.length > MAX_WAITING) parts.push(`(그 밖에 ${waiting.length - MAX_WAITING}개: node src/cli.ts ${CLI.secretaryNotice} list --open)`);
  }
  parts.push(`</${TAG.notice}>`);
  return parts.join('\n');
}

/**
 * The prompt hook's run: the file records read into rows first (sources.ts: DB backup, hook failures, stalled jobs told the
 * old way), then the rows to attach.
 */
export function secretaryNoticesNotice(store: Store, sessionId: string | undefined, prompt: string, now = Date.now(), sink?: ItemSink): string {
  syncFileSources(store, { now });
  return secretaryNoticesContext(store, sessionId, prompt, now, sink);
}