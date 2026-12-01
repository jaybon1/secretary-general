/**
 * `node src/cli.ts secretary-notice …` (src/cli.ts runs it): what scripts, scheduled tasks and the watchers do with the
 * secretary's notices, and what the secretary runs to look at them and close the ones the user saw. Also the row a
 * stalled job's record adds (`job-stall record`). Each call opens the database only when it needs it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from '../core/config.ts';
import { claudeProcessRunning } from '../core/claude-sessions.ts';
import { wakeAccounts } from '../notice-wake/wake.ts';
import { formatLocal } from '../core/kst-time.ts';
import { NOTICE_SOURCE } from '../core/names.ts';
import { NOTICE_KINDS, type NoticeKind, type SecretaryNotice, type Store } from '../store/store.ts';
import { formatStall, WAKE_STREAK, type StallRecord } from '../workspace/job-stalls.ts';
import { liveWatchers } from '../workspace/watch-check.ts';
import { addSecretaryNotice, claimForWatcher, deliverNotice, noticeIdleTick } from './notices.ts';
import { stallTitle } from './sources.ts';

export interface CommandDeps {
  withStore: <T>(fn: (store: Store) => T | Promise<T>) => Promise<T>;
  usage: () => Error;
  /** Instead of the watchers' pid files (a test). */
  watchersAlive?: () => boolean;
  /** Instead of starting the delivery apart (a test). */
  launch?: (id: number) => void;
  /** Instead of Claude Code's session files (a test). */
  processRunning?: (pid: number) => boolean;
  root?: string;
}

/**
 * Whether the Claude process `pid` still runs a session on any attached subscription: a watcher started from another
 * account's session (its own config folder) has its session file there, not in this process's sessions folder.
 */
export const processRunningOnAnyAccount = (pid: number, accounts = wakeAccounts()) => accounts.some((a) => claudeProcessRunning(pid, a.sessionsDir));

/** The value after `name`, undefined when it is not there. */
const opt = (args: string[], name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

/** One row as a list line. */
export function noticeLine(n: SecretaryNotice): string {
  const wait = n.needs_ack && n.status !== 'acked' ? ' · 확인 기다림' : '';
  const err = n.status === 'failed' && n.last_error ? ` · ${n.last_error.slice(0, 80)}` : '';
  return `#${n.id} ${formatLocal(n.created_at)} [${n.kind}/${n.status}${wait}] ${n.source}: ${n.title}${err}`;
}

/** Whether `dir` is this secretary's folder or inside it (a watcher started by a secretary session, not a work session). */
const insideSecretary = (dir: string, root: string) => {
  const rel = path.relative(path.resolve(root), path.resolve(dir));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/**
 * A stalled job's row: a stall that is twice in a row is a wake, the others notify (attached to the next question, sent
 * to the phone). A wake waits for a live watcher to take it (it ends and wakes its own session: claim); with no watcher
 * alive it is delivered at once. null when the row was already there.
 */
export function addStallNotice(store: Store, rec: StallRecord, d: Pick<CommandDeps, 'watchersAlive' | 'launch' | 'root'> = {}): { id: number; kind: NoticeKind; claimable: boolean } | null {
  const kind: NoticeKind = rec.streak >= WAKE_STREAK ? 'wake' : 'notify';
  const claimable = kind === 'wake' && (d.watchersAlive ?? (() => liveWatchers().length > 0))();
  const r = addSecretaryNotice(
    store,
    { kind, source: NOTICE_SOURCE.jobStall, title: stallTitle(rec.streak), body: formatStall(rec), dedupeKey: `stall:${rec.at}:${rec.key}`, deliver: !claimable },
    { root: d.root, launch: d.launch },
  );
  // A wake sends nothing to the phone itself: the woken session's answer goes there through the Stop hook.
  return r.added ? { id: r.notice.id, kind, claimable } : null;
}

/** The command; lines to print and the exit code (0, or 2 for "none" / "not running"). */
export async function secretaryNoticeCommand(args: string[], d: CommandDeps): Promise<{ out: string[]; code: number }> {
  const [what, ...rest] = args;
  const root = d.root ?? PROJECT_ROOT;
  switch (what) {
    case 'add': {
      const kind = opt(rest, '--kind') as NoticeKind | undefined;
      const source = opt(rest, '--source');
      const title = opt(rest, '--title');
      const bodyFile = opt(rest, '--body-file');
      if (!kind || !NOTICE_KINDS.includes(kind) || !source || !title) throw d.usage();
      const launcher = opt(rest, '--if-launcher-gone');
      if (launcher !== undefined) {
        const from = opt(rest, '--from-dir');
        if (!from || !insideSecretary(from, root)) return { out: [JSON.stringify({ skipped: '비서 폴더 밖에서 띄운 감시(업무 세션 등)라 넣지 않음' })], code: 0 };
        if ((d.processRunning ?? claudeProcessRunning)(Number(launcher))) return { out: [JSON.stringify({ skipped: '띄운 비서 세션이 살아 있어 넣지 않음(그 세션이 결과를 받는다)' })], code: 0 };
      }
      const body = bodyFile ? fs.readFileSync(bodyFile, 'utf8').replace(/^﻿/, '') : (opt(rest, '--body') ?? '');
      const key = opt(rest, '--key');
      const r = await d.withStore((store) =>
        addSecretaryNotice(store, { kind, source, title, body, needsAck: rest.includes('--needs-ack'), ...(key ? { dedupeKey: key } : {}), deliver: !rest.includes('--no-deliver') }, { root, launch: d.launch }),
      );
      return { out: [JSON.stringify({ id: r.notice.id, added: r.added, kind: r.notice.kind, status: r.notice.status })], code: 0 };
    }
    case 'list':
      return d.withStore((store) => {
        const rows = store.listNotices({ open: rest.includes('--open'), source: opt(rest, '--source'), limit: Number(opt(rest, '--n')) || 20 });
        return { out: rows.length ? rows.map(noticeLine) : ['(알림 없음)'], code: 0 };
      });
    case 'show': {
      const id = Number(rest[0]);
      if (!Number.isInteger(id) || id <= 0) throw d.usage();
      return d.withStore((store) => {
        const n = store.getNotice(id);
        if (!n) return { out: [`#${id} 없음`], code: 2 };
        const extra = [n.delivered_session ? `전한 세션 ${n.delivered_session}` : '', n.attempts ? `시도 ${n.attempts}번` : '', n.last_error ? `마지막 오류: ${n.last_error}` : ''].filter(Boolean);
        return { out: [noticeLine(n), ...(extra.length ? [extra.join(' · ')] : []), '', n.body], code: 0 };
      });
    }
    case 'ack': {
      const ids = rest.map(Number);
      if (!ids.length || ids.some((i) => !Number.isInteger(i) || i <= 0)) throw d.usage();
      return d.withStore((store) => {
        const at = new Date().toISOString();
        const out = ids.map((id) => {
          const n = store.getNotice(id);
          if (!n) return `#${id} 없음`;
          if (n.status === 'acked') return `#${id} 이미 확인함`;
          store.updateNotice(id, { status: 'acked', acked_at: at, ...(n.seen_at ? {} : { seen_at: at }) }, at);
          return `#${id} 확인함: ${n.title}`;
        });
        return { out, code: 0 };
      });
    }
    case 'deliver': {
      const id = opt(rest, '--id');
      return d.withStore(async (store) => {
        if (id === undefined) return { out: [(await noticeIdleTick(store, { root })).join(', ') || '할 일 없음'], code: 0 };
        const r = await deliverNotice(store, Number(id), { root });
        return { out: [`#${id} ${r.outcome}${r.detail ? ` (${r.detail})` : ''}`], code: 0 };
      });
    }
    case 'claim': {
      const source = opt(rest, '--source');
      const session = opt(rest, '--session');
      if (!source || !session) throw d.usage();
      return d.withStore((store) => {
        const ids = claimForWatcher(store, source, session);
        return { out: [ids.length ? `가져감: ${ids.map((i) => `#${i}`).join(' ')}` : '가져갈 알림 없음'], code: ids.length ? 0 : 2 };
      });
    }
    case 'alive': {
      const pid = Number(rest[0]);
      if (!Number.isInteger(pid) || pid <= 0) throw d.usage();
      const on = (d.processRunning ?? processRunningOnAnyAccount)(pid);
      return { out: [on ? 'alive' : 'gone'], code: on ? 0 : 2 };
    }
    default:
      throw d.usage();
  }
}
