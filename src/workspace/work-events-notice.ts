/**
 * The works' history rows a program wrote (a watcher that saw a [질문], the idle jobs that found a repeated work failing)
 * wait for the secretary: their handled_at is empty. Each goes into the turn's list (answer-compose/turn-items.ts, kind
 * work-event) until the answer tool's handled deals with it (told, ask, update with the work's own change); then the row
 * is marked handled. Put off ("later"), it stays unhandled and comes back in a later context. Nothing is written into the
 * prompt itself: the turn block lists the items.
 */
import type { ItemSink } from '../core/turn-items.ts';
import { formatLocal } from '../core/kst-time.ts';
import type { Store } from '../store/store.ts';

/** How many waiting rows one turn lists (the oldest first; more come in later turns). */
export const WORK_EVENTS_MAX = 10;

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** One waiting row as an item line: "업무N(소개 페이지) 상태 → 사용자 차례 (감시 프로그램, 11-30 14:03)". */
export function workEventText(e: { work_id: number; title: string; kind: string; status: string | null; text: string; actor: string; created_at: string }): string {
  const what = e.kind === '상태' ? `상태 → ${e.status ?? ''}` : e.kind;
  return `업무${e.work_id}(${clip(e.title, 20)}) ${what}${e.text ? `: ${clip(e.text, 60)}` : ''} (${e.actor}, ${formatLocal(e.created_at).slice(5)})`;
}

export function workEventsNotice(store: Store, sink?: ItemSink): string {
  for (const e of store.unhandledWorkEvents(WORK_EVENTS_MAX)) sink?.({ kind: 'work-event', key: `work-event:${e.id}`, ref: e.work_id, arg: String(e.id), text: workEventText(e) });
  return '';
}
