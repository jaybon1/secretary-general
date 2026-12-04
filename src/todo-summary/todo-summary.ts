/**
 * The to-do summary (feature todo-summary): what is waiting on the user, from the DB only, attached by the prompt hook to
 * each question so an answer whose closing list is "다음 행동 및 순서: 없음" can end with it (the user follows the
 * secretary from a phone and sees no list of its own). What goes in (the user's calls, 2026-11-14):
 *
 *   - open questions (session_questions, by the closing step's short name or the whole question sentence), work
 *     sessions' works going, stopped on a question or not started yet, and the other works in the user's turn (works),
 *   - the user's action memories (live ones with an owner, memory_actions): overdue or due within 7 days from today,
 *     condition met (by code), waiting on a condition, and with neither a due date nor a condition (2026-11-18); one a
 *     model only thinks met (the memory consolidation's look) goes to the secretary's notice instead (2026-11-15),
 *   - calendar occurrences of today (past ones too) and of the next 7 days (calendar.ts), and since when they are known
 *     when the last fetch failed. The days are counted from today, not by calendar week.
 *
 * A heading line per part with one indented line per item, empty parts left out, "할 일 요약: 없음" when everything is empty. Within one context the same summary
 * is said again as one line ("앞과 같음"); after /clear or a compaction (usage_log context_reset) it is whole again.
 *
 * The secretary's own actions are not in the summary: when code finds one's condition met (conditions.ts), or the memory
 * consolidation thinks any action's condition met (the user's too) or an action done, the secretary is told in its own
 * notice (dueNotice): in full once per context, then in one line on each prompt until it is taken up.
 */
import { estimateTokens } from '../core/token-estimate.ts';
import { formatLocal } from '../core/kst-time.ts';
import { hookNoticeText } from '../core/hook-notice-text.ts';
import { NOTICE, TAG } from '../core/names.ts';
import { openQuestionItems, questionUnmet } from '../store/open-questions.ts';
import { actionNote, conditionText, dueDate, localToUtc, workNote, type LiveAction, type Store } from '../store/store.ts';
import { markMetConditions, reviewCame, type ConditionDeps } from './conditions.ts';
import type { ItemSink } from '../core/turn-items.ts';
import { laterKeys } from '../store/turn-later.ts';
import { staleNote } from './calendar.ts';
import { clipFlat } from '../core/text.ts';

const SHOWN_PREFIX = 'todo_shown:';
const TOLD_PREFIX = 'todo_told:';
/** Per-session marks of this file, for the idle tick's housekeeping. */
export const TODO_MARK_PREFIXES = [SHOWN_PREFIX, TOLD_PREFIX];
const SOON_DAYS = 7;
/** How the summary says a work session's status (사용자 차례: stopped on a [질문], waiting for the user). */
const TASK_WORDS = { 진행: '진행 중', '사용자 차례': '질문 대기', '할 일': '대기' } as const;
const ITEM_CHARS = 40;
/** The part of the summary that lists the open questions. */
const QUESTIONS_HEAD = '남은 질문';
/** Said in the hook's block when no turn block goes with it (no answer tool to put the summary on the answer). */
const NO_TOOL_POINTER = `마감 도구를 쓸 수 없으니 붙이는 법은 .agents/hook-notices/${NOTICE.todoSummary}.md 머리대로 한다.`;

export interface SummaryPart {
  head: string;
  items: string[];
}

export interface Summary {
  parts: SummaryPart[];
  /** The memory ids of the action items, in the order they are shown (for the secretary, not the user). */
  actionIds: number[];
  note: string;
}

const clip = (s: string, n = ITEM_CHARS) => clipFlat(s, n);
/** An action's words without a leading date ("2026-11-13 …"), which its due date says better. */
const actionWords = (content: string) => clip(content.replace(/^\s*\d{4}-\d{2}-\d{2}\s*/, ''));
/**
 * The sentence of a question's text that ends with its first question mark, without the explaining sentences before it
 * and the options after it: "알림이 두 번 와요. 몇 시에 받을까요? 1. 아침 2. 저녁" → "몇 시에 받을까요?". Not shortened.
 */
export function questionSentence(text: string): string {
  const flat = text.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
  const q = flat.search(/[?？]/);
  if (q < 0) return flat;
  const upTo = flat.slice(0, q + 1);
  const ends = [...upTo.slice(0, -1).matchAll(/[.!。！]\s|[.!。！]$/g)];
  const start = ends.length ? ends[ends.length - 1].index! + ends[ends.length - 1][0].length : 0;
  return upTo.slice(start).trim() || upTo;
}
// A date as YYYY-MM-DD like the stored due dates (one form wherever a date is written down).
const md = (date: string) => date.slice(0, 10);
const WEEKDAY = ['일', '월', '화', '수', '목', '금', '토'];
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/**
 * What the summary holds now (nothing written). `settled`: questions this answer settles though still open in the DB (the
 * user answered them this turn or the answer closes them; the Stop hook closes them only after the answer), left out.
 */
export function buildSummary(store: Store, now = Date.now(), settled: ReadonlySet<string> = new Set()): Summary {
  const today = formatLocal(now, true);
  const soonEnd = addDays(today, SOON_DAYS);
  const parts: SummaryPart[] = [];
  const add = (head: string, items: string[]) => items.length && parts.push({ head, items });

  // A question goes by the short name the closing step gave it, else by its whole question sentence (nothing cut).
  add(
    QUESTIONS_HEAD,
    openQuestionItems(store).filter((q) => !settled.has(q.label)).map((q) => `${q.label}(${q.name ?? questionSentence(q.text)})`),
  );
  const tasks = (['진행', '사용자 차례', '할 일'] as const).flatMap((status) => store.listWorks({ status, executor: '업무 세션', limit: 20 }));
  add('도는 업무', tasks.map((t) => `업무${t.id}(${clip(t.title, 20)}) ${TASK_WORDS[t.status as keyof typeof TASK_WORDS]}`));
  const userTurn = store.listWorks({ status: '사용자 차례', limit: 50 }).filter((w) => w.executor !== '업무 세션').reverse();
  add('사용자 차례 업무', userTurn.map((w) => { const note = workNote(w); return clip(`업무${w.id}(${w.title})${note ? ` — ${note}` : ''}`, 50); }));

  const mine = store.liveActions().filter((a): a is LiveAction & { action: NonNullable<LiveAction['action']> } => a.action?.owner === 'user');
  // An action a model only thinks met is not shown to the user: the secretary checks it first (dueNotice) and
  // closes it or brings it up, since such a line went out unchecked after the work was already done.
  const groups: Record<'overdue' | 'soon' | 'met' | 'waiting' | 'undated', LiveAction[]> = { overdue: [], soon: [], met: [], waiting: [], undated: [] };
  for (const a of mine) {
    const due = a.action.due_at ? dueDate(a.action.due_at) : null;
    if (a.action.state === 'maybe_met') continue;
    if (due && due < today) groups.overdue.push(a);
    else if (due && due <= soonEnd) groups.soon.push(a);
    else if (a.action.state === 'met' && a.action.cond_kind) groups.met.push(a);
    else if (a.action.cond_kind) groups.waiting.push(a);
    // Neither a due date nor a condition (the user's call, 2026-11-18): shown too, or the user would never see it again.
    else if (!due) groups.undated.push(a);
  }
  const actionIds: number[] = [];
  const item = (a: LiveAction, tail: string) => {
    actionIds.push(a.id);
    const done = a.action?.done_at ? ' · 끝난 듯' : '';
    return `${actionWords(a.content)}${tail ? ` (${tail})` : ''}${done}`;
  };
  const dueTail = (a: LiveAction) => {
    const due = a.action!.due_at!;
    return /T/.test(due) ? `${md(dueDate(due))} ${formatLocal(due).slice(11, 16)}까지` : `${md(due)}까지`;
  };
  add('기한 지난 할 일', groups.overdue.map((a) => item(a, dueTail(a))));
  add('7일 안 기한', groups.soon.map((a) => item(a, dueTail(a))));
  add('조건 채워진 할 일', groups.met.map((a) => item(a, conditionText(a.action!.cond_kind, a.action!.cond_value))));
  add('조건 기다리는 할 일', groups.waiting.map((a) => item(a, `조건: ${conditionText(a.action!.cond_kind, a.action!.cond_value)}`)));
  add('기한 없는 할 일', groups.undated.map((a) => item(a, '')));

  const dayStart = (date: string) => new Date(localToUtc(date)).toISOString();
  const events = store.calendarEventsBetween(dayStart(today), dayStart(addDays(today, SOON_DAYS + 1)));
  const when = (e: { start_at: string; all_day: boolean }) => (e.all_day ? '종일' : formatLocal(e.start_at).slice(11, 16));
  const where = (e: { location: string | null }) => (e.location ? ` (${clip(e.location, 15)})` : '');
  const todays = events.filter((e) => formatLocal(e.start_at, true) === today);
  const later = events.filter((e) => formatLocal(e.start_at, true) !== today);
  add('오늘 일정', todays.map((e) => `${when(e)} ${clip(e.title, 30)}${where(e)}`));
  add(
    '7일 안 일정',
    later.map((e) => {
      const d = formatLocal(e.start_at, true);
      return `${md(d)}(${WEEKDAY[new Date(`${d}T00:00:00Z`).getUTCDay()]}) ${when(e)} ${clip(e.title, 30)}${where(e)}`;
    }),
  );
  return { parts, actionIds, note: staleNote(store) };
}

/** The block as the answer carries it: a heading per part with its items listed under it, or "할 일 요약: 없음". */
export function renderSummary(s: Summary): string {
  const note = s.note ? `(${s.note})` : '';
  if (!s.parts.length) return `할 일 요약: 없음${note ? ` ${note}` : ''}`;
  // One item per line under its group: a phone screen reads a list better than items run together with " · ".
  return ['할 일 요약', ...s.parts.flatMap((p) => [`- ${p.head}`, ...p.items.map((i) => `  - ${i}`)]), ...(note ? [note] : [])].join('\n');
}

interface Shown {
  text: string;
  reset: number;
}

/**
 * Prompt hook: the summary for this question (whole, or "앞과 같음" when this context already has the same one, or
 * "기억 정리 확인에서 표시됨" when this question's "기억 정리 확인" report already carries it: inReport, the user's call,
 * 2026-12-01), and the secretary's notice when one of its actions came due. Conditions code can check are marked first.
 */
export function todoNotice(store: Store, sessionId: string, deps: ConditionDeps = {}, sink?: ItemSink, inReport = false, withTurn = false): string {
  const marked = markMetConditions(store, deps);
  const reset = store.lastContextReset(sessionId);
  const built = buildSummary(store, deps.now);
  // With the turn block the open questions are its list's (and the answer tool puts them in the summary it ends an answer
  // with): left out here, and out of the "same as before" look too, so a changed question alone does not send it all again.
  const summary = withTurn ? { ...built, parts: built.parts.filter((p) => p.head !== QUESTIONS_HEAD) } : built;
  const text = renderSummary(summary);
  const key = SHOWN_PREFIX + sessionId;
  const shown = store.getJson<Shown>(key);
  const same = !!shown && shown.text === text && shown.reset === reset;
  if (!same) store.setJson(key, { text, reset } satisfies Shown);
  const ids = summary.actionIds.length ? [`(비서용, 붙이지 않음: 요약의 할 일 기억 번호 차례대로 ${summary.actionIds.map((i) => `#${i}`).join(' ')})`] : [];
  // Without the turn block there is no answer tool to put the summary on the answer: the file's head says how.
  const noTool = withTurn ? '' : ` ${NO_TOOL_POINTER}`;
  const block = inReport
    ? `<${TAG.todoSummary}>할 일 요약: 기억 정리 확인에서 표시됨. ${hookNoticeText(NOTICE.todoSummary, 'report')}</${TAG.todoSummary}>`
    : same
    ? `<${TAG.todoSummary}>할 일 요약: 앞과 같음.${noTool}</${TAG.todoSummary}>`
    : [`<${TAG.todoSummary}>`, `${hookNoticeText(NOTICE.todoSummary, 'summary')}${noTool}`, '', text, '', ...ids, `</${TAG.todoSummary}>`].join('\n');
  store.logUsage('todo_summary', estimateTokens(block), { session: sessionId, same, inReport, parts: summary.parts.length, marked: marked.map((a) => a.id) });
  return [block, dueNotice(store, sessionId, reset, deps.now, sink, withTurn)].filter(Boolean).join('\n');
}

/** The summary as this session's last to-do notice showed it (whole, even when it said "앞과 같음"); '' before any. */
export function shownSummary(store: Store, sessionId: string): string {
  return store.getJson<Shown>(SHOWN_PREFIX + sessionId)?.text ?? '';
}

interface Told {
  reset: number;
  told: string[];
}

/** What code checked for the secretary's met to-do: its condition, its due date come, or either. */
function metWhy(r: NonNullable<LiveAction['action']>, now: number): string {
  const came = !!r.due_at && dueDate(r.due_at) <= formatLocal(now, true);
  const due = r.due_at ? `기한 ${dueDate(r.due_at)} 됨` : '';
  const cond = r.cond_kind && r.cond_kind !== 'text' ? conditionText(r.cond_kind, r.cond_value) : '';
  // A condition only in words is never checked by code: a met mark on it came from its due date.
  if (came && cond) return `${due} 또는 ${cond}`;
  return (came ? due : cond) || due || '조건 채워짐';
}

/**
 * The secretary's own actions to take up now: its conditions met (code, or the memory consolidation thinks so), its due
 * date come or its review date come, and any action the consolidation thinks done. Each is told in full once per
 * context; one still not taken up (the to-do not closed, the mark not turned back, the review date not set later) is said
 * again on every prompt in one line, "미처리 N개(#…)", until it is (the user's call, 2026-11-24: a mark passed over in its
 * turn never came back before the next /clear). '' when there is none.
 */
export function dueNotice(store: Store, sessionId: string, reset = store.lastContextReset(sessionId), now = Date.now(), sink?: ItemSink, withTurn = false): string {
  const key = TOLD_PREFIX + sessionId;
  const saved = store.getJson<Told>(key);
  const told = new Set(saved && saved.reset === reset ? saved.told : []);
  const lines: string[] = [];
  const marks: string[] = [];
  const pending = new Set<number>();
  const tell = (a: LiveAction, mark: string, why: string) => {
    if (told.has(mark)) {
      pending.add(a.id);
      return;
    }
    lines.push(`- #${a.id} ${clip(a.content, 80)} (${why})`);
    marks.push(mark);
    // An item of the turn's list (answer-compose/turn-items.ts): closed, its review date set, its mark turned back, or put off.
    sink?.({ kind: 'todo-due', key: `todo:${a.id}:${mark}`, ref: a.id, text: `#${a.id} ${clip(a.content, 60)} (${why})` });
  };
  for (const a of store.liveActions()) {
    const r = a.action;
    if (!r) continue;
    const why =
      r.owner === 'secretary' && r.state === 'met'
        ? `프로그램 확인: ${metWhy(r, now)}`
        : r.state === 'maybe_met'
          ? `기억 정리가 본 듯: ${conditionText(r.cond_kind, r.cond_value)}${r.marked_log_id ? ` #${r.marked_log_id}` : ''}${r.owner === 'user' ? ', 사용자 할 일' : ''}`
          : '';
    if (why) tell(a, `${a.id}:${r.state}:${r.marked_at ?? ''}`, why);
    // Waiting on a conditional question closed because its condition can no longer be met (store/open-questions.ts
    // questionUnmet): its answer will never come, so the secretary closes the to-do or gives it another condition.
    else if (r.state === 'waiting' && r.cond_kind === 'question_answered' && r.cond_value && questionUnmet(store, r.cond_value))
      tell(a, `${a.id}:unmet:${r.cond_value}`, `기다리던 질문이 조건부 질문이라 조건이 안 맞아 닫힘(답이 오지 않는다) — 할 일을 닫거나 조건을 바꾼다`);
    // A review date come, for a to-do nothing else is bringing up now (store/memory-actions.ts reviewTarget).
    else if (reviewCame(a, now)) tell(a, `${a.id}:review:${r.review_at}`, `다시 볼 날 ${r.review_at} 됨${r.cond_kind === 'text' ? `, 조건: ${r.cond_value}` : ''} — 점검: 채워진 듯 / 그대로 / 쓸모없음`);
    if (r.done_at) tell(a, `${a.id}:done:${r.done_at}`, `끝난 듯${r.done_log_id ? ` #${r.done_log_id}` : ''}, ${r.owner === 'user' ? '사용자' : '비서'} 할 일`);
  }
  for (const a of lines) pending.delete(Number(/^- #(\d+)/.exec(a)?.[1]));
  // One put off with a reason in this context (the answer tool's handled "later", store/turn-later.ts) is not said again.
  const later = laterKeys(store, sessionId, reset);
  const left = [...pending].filter((id) => !later.has(`todo:${id}`));
  for (const id of left) sink?.({ kind: 'todo-due', key: `todo:${id}`, ref: id, text: `#${id} ${clip(store.getMemory(id)?.content ?? '', 60)} (앞서 알린 할 일, 아직 처리 안 됨)` });
  // With the turn block each one left is an item of its list (above), with what to do with it: no line here.
  const pendingLine = left.length && !withTurn ? `미처리 ${left.length}개(${left.map((i) => `#${i}`).join(' ')}): ${hookNoticeText(NOTICE.todoSummary, 'pending')}` : '';
  if (!lines.length && !pendingLine) return '';
  if (lines.length) store.setJson(key, { reset, told: [...told, ...marks].slice(-200) } satisfies Told);
  return [`<${TAG.todoDue}>`, ...(lines.length ? [hookNoticeText(NOTICE.todoSummary, 'due'), ...lines] : []), ...(pendingLine ? [pendingLine] : []), `</${TAG.todoDue}>`].join('\n');
}

/** The live to-dos, one line each with their values (cli action-list; `withReview` adds the review date). */
export function todoListLines(store: Store, withReview = false): string[] {
  const all = store.liveActions();
  return all.length
    ? all.map((a) => `- #${a.id} [${a.action ? actionNote(withReview ? a.action : { ...a.action, review_at: null }) : '값 없음'}] ${clip(a.content, 120)}`)
    : ['(없음)'];
}
