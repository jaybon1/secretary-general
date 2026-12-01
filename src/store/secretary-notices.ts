/**
 * The secretary's notices table (migration 25, secretary_notices) and the record files' read positions
 * (secretary_notice_cursors): rows in, status changes, lists. What a row means and who writes it is in
 * src/secretary-notices/notices.ts; Store (store/store.ts) wraps these as methods.
 */
import type { DatabaseSync } from 'node:sqlite';
import { nowIso } from '../core/kst-time.ts';
import { atomic } from './schema.ts';

export const NOTICE_KINDS = ['wake', 'notify'] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];
/** pending (not delivered yet), sent (a wake handed to a session), failed (a wake not handed over), seen, acked. */
export const NOTICE_STATUSES = ['pending', 'sent', 'failed', 'seen', 'acked'] as const;
export type NoticeStatus = (typeof NOTICE_STATUSES)[number];

export interface SecretaryNotice {
  id: number;
  kind: NoticeKind;
  source: string;
  title: string;
  body: string;
  status: NoticeStatus;
  needs_ack: number;
  attempts: number;
  last_error: string | null;
  dedupe_key: string | null;
  delivered_session: string | null;
  claimed_at: string | null;
  escalated_at: string | null;
  pushed_at: string | null;
  seen_at: string | null;
  acked_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface NewNotice {
  kind: NoticeKind;
  source: string;
  title: string;
  body?: string;
  needsAck?: boolean;
  /** One row per (source, key): a second add with the same key returns the first row and adds nothing. */
  dedupeKey?: string;
  /** A row made already past what it waits for (an event an older marker had already told): 'seen' or 'acked'. */
  status?: NoticeStatus;
  /** For a test. */
  now?: string;
}

const TITLE_MAX = 200;
const BODY_MAX = 20_000;

function byId(db: DatabaseSync, id: number): SecretaryNotice | undefined {
  return db.prepare('SELECT * FROM secretary_notices WHERE id = ?').get(id) as SecretaryNotice | undefined;
}

/** Adds a row; with a dedupe key already used by the source, the row already there (added: false). */
export function addNotice(db: DatabaseSync, n: NewNotice): { notice: SecretaryNotice; added: boolean } {
  if (!NOTICE_KINDS.includes(n.kind)) throw new Error(`kind는 ${NOTICE_KINDS.join('|')}: ${n.kind}`);
  if (!n.source.trim()) throw new Error('source가 비었음');
  if (!n.title.trim()) throw new Error('title이 비었음');
  const status = n.status ?? 'pending';
  if (!NOTICE_STATUSES.includes(status)) throw new Error(`status는 ${NOTICE_STATUSES.join('|')}: ${status}`);
  const now = n.now ?? nowIso();
  return atomic(db, () => {
    if (n.dedupeKey !== undefined) {
      const had = db.prepare('SELECT * FROM secretary_notices WHERE source = ? AND dedupe_key = ?').get(n.source, n.dedupeKey) as SecretaryNotice | undefined;
      if (had) return { notice: had, added: false };
    }
    const r = db
      .prepare(
        `INSERT INTO secretary_notices (kind, source, title, body, status, needs_ack, dedupe_key, seen_at, acked_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        n.kind,
        n.source.trim(),
        n.title.trim().slice(0, TITLE_MAX),
        (n.body ?? '').slice(0, BODY_MAX),
        status,
        n.needsAck ? 1 : 0,
        n.dedupeKey ?? null,
        status === 'seen' || status === 'acked' ? now : null,
        status === 'acked' ? now : null,
        now,
        now,
      );
    return { notice: byId(db, Number(r.lastInsertRowid))!, added: true };
  });
}

export function getNotice(db: DatabaseSync, id: number): SecretaryNotice | undefined {
  return byId(db, id);
}

/** Newest first; `open`: rows not acked that still wait on someone (pending, sent, failed, or seen with needs_ack). */
export function listNotices(db: DatabaseSync, opts: { open?: boolean; source?: string; limit?: number } = {}): SecretaryNotice[] {
  const where: string[] = [];
  const args: Array<string | number> = [];
  if (opts.open) where.push(`(status IN ('pending', 'sent', 'failed') OR (status = 'seen' AND needs_ack = 1))`);
  if (opts.source) (where.push('source = ?'), args.push(opts.source));
  const sql = `SELECT * FROM secretary_notices ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
  return db.prepare(sql).all(...args, opts.limit ?? 50) as unknown as SecretaryNotice[];
}

/** Rows with these statuses, oldest first. */
export function noticesWithStatus(db: DatabaseSync, statuses: NoticeStatus[]): SecretaryNotice[] {
  if (!statuses.length) return [];
  return db.prepare(`SELECT * FROM secretary_notices WHERE status IN (${statuses.map(() => '?').join(', ')}) ORDER BY id`).all(...statuses) as unknown as SecretaryNotice[];
}

/** Only the given fields change (updated_at always); returns the row, undefined when there is none. */
export function updateNotice(
  db: DatabaseSync,
  id: number,
  patch: Partial<Pick<SecretaryNotice, 'status' | 'attempts' | 'last_error' | 'delivered_session' | 'claimed_at' | 'escalated_at' | 'pushed_at' | 'seen_at' | 'acked_at'>>,
  now = nowIso(),
): SecretaryNotice | undefined {
  const keys = Object.keys(patch) as Array<keyof typeof patch>;
  if (patch.status !== undefined && !NOTICE_STATUSES.includes(patch.status)) throw new Error(`status는 ${NOTICE_STATUSES.join('|')}: ${patch.status}`);
  const sets = [...keys.map((k) => `${k} = ?`), 'updated_at = ?'];
  db.prepare(`UPDATE secretary_notices SET ${sets.join(', ')} WHERE id = ?`).run(...keys.map((k) => (patch[k] ?? null) as string | number | null), now, id);
  return byId(db, id);
}

/**
 * Takes a row for delivery: true only for the one caller that set claimed_at (none set, or older than `staleMs`), so two
 * deliverers (the detached one after an add, an idle tick) never send the same wake twice.
 */
export function claimNotice(db: DatabaseSync, id: number, staleMs: number, now = Date.now()): boolean {
  const cut = new Date(now - staleMs).toISOString();
  const r = db
    .prepare(`UPDATE secretary_notices SET claimed_at = ?, updated_at = ? WHERE id = ? AND (claimed_at IS NULL OR claimed_at < ?)`)
    .run(new Date(now).toISOString(), new Date(now).toISOString(), id, cut);
  return Number(r.changes) === 1;
}

/** How far a record file was read into rows (an ISO time or a byte place, as its reader keeps it), or undefined. */
export function getCursor(db: DatabaseSync, source: string): string | undefined {
  return (db.prepare('SELECT through FROM secretary_notice_cursors WHERE source = ?').get(source) as { through: string } | undefined)?.through;
}

export function setCursor(db: DatabaseSync, source: string, through: string): void {
  db.prepare(
    `INSERT INTO secretary_notice_cursors (source, through, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (source) DO UPDATE SET through = excluded.through, updated_at = excluded.updated_at`,
  ).run(source, through, nowIso());
}
