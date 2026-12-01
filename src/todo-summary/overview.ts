/**
 * "이제 뭘 해야 하지" in one block, for the "기억 정리 확인" prompt (memory/consolidate-notice.ts takes it from the prompt
 * hook, since that folder sits below this one), in the order the answer shows them: the core profile as stored
 * (blank lines kept), the main agenda with a mark on a line nothing under it moved for two weeks (what the secretary checks against
 * the recent records first), and the user's to-do summary (the same as `<secretary-todo>`). Read from the
 * DB here, so the secretary needs no get_profile·list_works call for it (the user's call, 2026-12-01).
 */
import { renderMainAgenda, type Store } from '../store/store.ts';
import { buildSummary, renderSummary } from './todo-summary.ts';

/** A main agenda line whose work and the works under it went this long without an update gets STALE_MARK. */
export const STALE_DAYS = 14;
export const STALE_MARK = '(2주 넘게 갱신 없음)';
/** The headings as the answer carries them (the hook notice tells the secretary to use them as they are). */
export const OVERVIEW_HEADS = { todo: '할 일', agenda: '주요 현안', profile: '핵심 프로필' } as const;

/** The to-do summary without its own first line ("할 일 요약"), or "없음". */
export function todoPart(store: Store, now = Date.now()): string {
  const text = renderSummary(buildSummary(store, now));
  if (text.startsWith('할 일 요약: 없음')) return text.replace('할 일 요약: 없음', '없음');
  return text.split('\n').slice(1).join('\n');
}

/** renderMainAgenda's lines, each marked when its work and every work under it were last updated over STALE_DAYS ago. */
export function agendaPart(store: Store, now = Date.now()): string {
  const rows = store.mainAgenda();
  if (!rows.length) return '없음';
  const lines = renderMainAgenda(rows).split('\n');
  return lines.map((line, i) => line + staleSuffix(store, rows[i], now)).join('\n');
}

/** ' (2주 넘게 갱신 없음)' when a main agenda row and every work under it went STALE_DAYS without an update, else ''. */
export function staleSuffix(store: Store, row: { id: number; updated_at: string }, now = Date.now()): string {
  const last = store.workTreeUpdatedAt(row.id) ?? row.updated_at;
  return now - Date.parse(last) > STALE_DAYS * 86_400_000 ? ` ${STALE_MARK}` : '';
}

/**
 * The core profile as stored, blank lines kept and nothing added: numbers put before its own "#"·"-" lines read oddly in
 * the answer's code block (the user's call, 2026-12-01); a line is pointed at by its words.
 */
export function profilePart(store: Store): string {
  const p = store.getProfile();
  if (!p?.content.trim()) return '없음';
  return p.content.replace(/\r\n/g, '\n').trim();
}

/** The three parts under their headings, in the order the answer shows them. */
export function overviewText(store: Store, now = Date.now()): string {
  return [
    `[${OVERVIEW_HEADS.profile}] (v${store.getProfile()?.version ?? 0})`,
    profilePart(store),
    '',
    `[${OVERVIEW_HEADS.agenda}]`,
    agendaPart(store, now),
    '',
    `[${OVERVIEW_HEADS.todo}]`,
    todoPart(store, now),
  ].join('\n');
}
