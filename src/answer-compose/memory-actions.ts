/**
 * The answer tool's memory actions (feature answer-compose, the user's calls 2026-11-28/29): the turn's memory work done
 * in the same call as the answer's fields. Each action takes the shape its own MCP tool takes and goes through the same
 * checks (memory/memory-calls.ts for remember, workspace/work-update.ts for a work, mistake-guards/record-mistake.ts, the to-do values'
 * and the notices' own functions); a decision's quote is looked for in this turn's own words (memory/source-quote.ts),
 * and the words a later reader could not tell the meaning of are refused (memory/label-words.ts).
 *
 * They run when the tool is called, before the fields are checked, so a number is real at once and the turn's list can
 * be held against them (checks.ts); the Stop hook of a CLI without hooks is not needed. What each did is kept per
 * (session, turn, key) in the turn record (turns.ts TurnInfo.memory). Called again:
 *   - the same key with the same fields is skipped (a call made again to mend the answer's text saves nothing twice);
 *   - the same key with changed fields rewrites only what that key did: a memory in its own row (words, tags, to-do
 *     values; of what it replaces, one no longer named comes back and one newly named ends), anything else taken back
 *     and done again;
 *   - a key left out is taken back: a memory it saved is ended (never deleted: a memory number said in the talk must not
 *     name another), one it ended comes back, a work's fields and main agenda (one more history row each), a to-do's
 *     values and a notice's state are put back, a mistake it recorded is dropped.
 * One action that fails is refused alone; the others still run. A call without a turn (a CLI with no hooks) keeps no
 * record: there is no telling one turn from the next, so a key cannot be matched or taken back.
 */
import { formatLocal } from '../core/kst-time.ts';
import { changedState, CLOSE_WORDS, type MemoryAction, type Store, type WorkState } from '../store/store.ts';
import { linkMemoryRow, rewriteMemory } from '../store/memories.ts';
import { restoreActionRow } from '../store/memory-actions.ts';
import { deleteMistake } from '../store/mistake-guards.ts';
import { restoreWork } from '../store/works.ts';
import { afterCloseCheck, applyWorkUpdate } from '../workspace/work-update.ts';
import { crossSeenFor, closeKindMissing, rememberCall, rememberInput, rememberProblem, reviewProblem, writeActionValues, type RememberArgs } from '../memory/memory-calls.ts';
import { labelProblem } from '../memory/label-words.ts';
import { dropQuote, QUOTE_MAX_CHARS, QUOTE_MISSING, quoteFormProblem, quoteLine, saveQuote } from '../memory/source-quote.ts';
import { checkDuplicates, duplicateMessage } from '../memory/duplicate-check.ts';
import { recordMistakeCall } from '../mistake-guards/record-mistake.ts';
import { guardsOn } from '../mistake-guards/mistake-guard-settings.ts';
import { SEARCH_TIMEOUT_MS, semanticClient, START_WAIT_MS, type SemanticSearch } from '../semantic-search/client.ts';
import type { ComposeInput, MemoryActionInput } from './schema.ts';
import type { TurnItem } from './turn-items.ts';

export const ACTION_KINDS = ['remember', 'forget', 'agenda', 'mistake', 'todo_review', 'todo_unmark', 'notice_ack', 'task'] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

/** What one key did, as the turn keeps it. */
export interface ActionRecord {
  kind: ActionKind;
  /** The fields as last done, as JSON (the same JSON on a later call: skipped). */
  hash: string;
  /** What it made: a memory (remember), a mistake (mistake). */
  made?: number;
  /** remember: the memories it replaced. */
  superseded?: number[];
  /** forget: the memory it ended. */
  forgot?: number;
  /** What it changed, as it was before: a work's fields (task, agenda), a to-do's row, a notice's state. */
  before?: unknown;
  /** todo_review, todo_unmark, notice_ack, task, agenda: the to-do's, notice's or work's number. */
  id?: number;
  /** remember of a decision: the quote it was saved with (the Stop hook finds the row by it). */
  quote?: string;
  /** remember for a user answer (handled saved): that answer's words (the Stop hook finds the row by them). */
  words?: string;
  /** remember: whether the Stop hook still has to set its conversation row. */
  link?: boolean;
}

export interface MemoryRun {
  /** One line per action and per key taken back, for the tool's answer. */
  lines: string[];
  /** The actions that failed, each refused alone. */
  failed: Array<{ key: string; kind: ActionKind | 'key'; text: string }>;
  /** Every key of the turn after the run, with what it did. */
  records: Record<string, ActionRecord>;
}

export const actionKind = (a: MemoryActionInput): ActionKind => ACTION_KINDS.find((k) => k in a)!;
const bodyOf = (a: MemoryActionInput): unknown => (a as unknown as Record<string, unknown>)[actionKind(a)];

/** JSON with the keys in order, so the same fields give the same text whatever order they came in. */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v);
}

/** The key → memory id of the turn's remember actions that saved one. */
export function keyIds(records: Record<string, ActionRecord>): Map<string, number> {
  return new Map(Object.entries(records).flatMap(([k, r]) => (r.kind === 'remember' && r.made !== undefined ? [[k, r.made] as [string, number]] : [])));
}

/**
 * The quote for a decision that came from a user answer (handled saved with its key) and has none: the line of the
 * answer's words that holds the pick or the label, else the first, cut to a quote's length. Its words stand as they are
 * in the user's row, so the Stop hook finds it there.
 */
export function quoteFromWords(words: string, label?: string): string {
  const lines = words.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const pick = label ? new RegExp(`(?<![A-Za-z])${label}(?:\\d|\\s*[-:–])`, 'i') : null;
  const line = (pick && lines.find((l) => pick.test(l))) || lines[0] || '';
  let out = '';
  for (const ch of line) {
    if (out.length + ch.length > QUOTE_MAX_CHARS) break;
    out += ch;
  }
  return out.trim();
}

export interface MemoryDeps {
  /** The duplicate check's search (null: none; left out: the semantic-search client, as the remember tool waits). */
  search?: SemanticSearch | null;
  now?: number;
}

interface TurnSide {
  /** The turn's user words (a decision's quote stands in them); null without a turn. */
  said: string[] | null;
  /** The turn's list (a user answer's words, for a quote and the Stop hook's row). */
  items: TurnItem[];
  /** Kept after each action (the turn record), so a call cut off midway does not do the done ones again. */
  keep?: (records: Record<string, ActionRecord>) => void;
  /** The works the same call relays a report of (relay.work): a handed-off work is completed only with its report. */
  relayWorks?: ReadonlySet<number>;
}

/** Who a work is handed off to: its completion waits for the secretary to check the report (relay with the work). */
export const HANDED_OFF: ReadonlySet<string> = new Set(['서브에이전트', 'run-job', '업무 세션', '외부 프로그램']);

/** Why a task action may not complete its work now ('' when it may): a handed-off work closes only with its relayed report. */
export function completionProblem(was: { id: number; title: string; status: string; executor: string | null }, status: string | undefined, relayWorks: ReadonlySet<number> | undefined): string {
  if (status !== '완료' || was.status === '완료' || !was.executor || !HANDED_OFF.has(was.executor)) return '';
  if (relayWorks?.has(was.id)) return '';
  return `업무 #${was.id}(${was.title})은 ${was.executor}에 맡긴 업무라 완료는 비서가 보고를 확인한 뒤에만 받는다. 같은 호출의 relay에 "work": ${was.id}와 비서가 연 자리(checked)를 넣어 다시 부른다(아직 확인 전이면 status를 빼고 event 보고만 남긴다).`;
}

/** The user answer each remember key was saved for (handled saved), with its words and label. */
function answersByKey(input: ComposeInput, items: TurnItem[]): Map<string, { words: string; label?: string }> {
  const byN = new Map(items.map((i) => [i.n, i]));
  const out = new Map<string, { words: string; label?: string }>();
  for (const h of input.handled ?? []) {
    const i = byN.get(h.item);
    if (i?.kind !== 'user-answer' || !i.words) continue;
    for (const s of h.saved ?? []) if (typeof s === 'string' && !out.has(s)) out.set(s, { words: i.words, ...(i.label ? { label: i.label } : {}) });
  }
  return out;
}

const ids = (xs: number[]) => xs.map((i) => `#${i}`).join(', ');

/**
 * The checks only the answer tool adds before a memory is saved or written again: no summary (the consolidation's), no
 * words without a meaning later (a question's label, an option's bare number), a decision's quote in this turn's words.
 */
function answerToolProblem(a: RememberArgs, said: string[] | null): string {
  if (a.kind === 'summary') return '주제 요약(summary)은 정리 담당만 쓴다. 다른 종류로 적는다.';
  const unreadable = labelProblem(a.content);
  if (unreadable) return unreadable;
  if (a.kind === 'decision' && a.source_log_id === undefined && said && !quoteFormProblem(a.quote) && !said.some((s) => quoteLine(s, a.quote!) !== null))
    return QUOTE_MISSING(a.quote!, '이번 턴') + ' 이번 턴 말이 아닌 앞 대화의 결정이면 source_log_id에 그 대화 번호를 넣는다.';
  return '';
}

async function doRemember(store: Store, key: string, a: RememberArgs, side: TurnSide, deps: MemoryDeps, words?: { words: string }): Promise<{ record: ActionRecord; line: string } | { error: string }> {
  const problem = answerToolProblem(a, side.said);
  if (problem) return { error: problem };
  const r = await rememberCall(store, a, { crossSeen: crossSeenFor(store), ...(deps.search !== undefined ? { search: deps.search } : {}) });
  if (!r.ok) return { error: r.text };
  return {
    record: { kind: 'remember', hash: '', made: r.id, superseded: r.superseded, ...(a.kind === 'decision' ? { quote: a.quote } : {}), ...(words ? { words: words.words } : {}), link: a.source_log_id === undefined },
    line: `기억 #${r.id} 저장${r.superseded.length ? ` · 무효 처리 ${ids(r.superseded)}` : ''}${r.tail}`,
  };
}

/** A remember key's memory written again in its own row (still live): the same checks, a duplicate check that leaves itself out. */
async function rewriteRemember(store: Store, key: string, a: RememberArgs, was: ActionRecord, side: TurnSide, deps: MemoryDeps, words?: { words: string }): Promise<{ record: ActionRecord; line: string } | { error: string }> {
  const id = was.made!;
  const problem = answerToolProblem(a, side.said);
  if (problem) return { error: problem };
  const checked = rememberProblem(store, a);
  if ('error' in checked) return { error: checked.error };
  if (!a.allow_similar && deps.search !== null) {
    const search = deps.search ?? semanticClient(SEARCH_TIMEOUT_MS, '마감 도구 기억 고쳐 씀', undefined, { waitMs: START_WAIT_MS });
    const dup = await checkDuplicates(store, search, { content: a.content, tags: a.tags, supersedes: [...(a.supersedes ?? []), id], kind: a.kind });
    if (dup.similar.length) return { error: duplicateMessage(dup.similar, (iso) => formatLocal(iso, true)) };
  }
  const r = rewriteMemory(store.db, id, rememberInput(a), was.superseded ?? []);
  if (a.kind === 'decision') saveQuote(store, id, a.quote!, checked.found);
  else dropQuote(store, id);
  if (checked.action) writeActionValues(store, id, checked.action, a);
  const fresh = r.superseded.filter((x) => !(was.superseded ?? []).includes(x));
  return {
    record: { kind: 'remember', hash: '', made: id, superseded: r.superseded, ...(a.kind === 'decision' ? { quote: a.quote } : {}), ...(words ? { words: words.words } : {}), link: was.link ?? a.source_log_id === undefined },
    line: `기억 #${id} 고쳐 씀${fresh.length ? ` · 무효 처리 ${ids(fresh)}` : ''}${r.revived.length ? ` · 되살림 ${ids(r.revived)}` : ''}${closeKindMissing(store, fresh, a.close_as)}`,
  };
}

/** One action done for the first time (or again after its old one was taken back). */
async function doAction(store: Store, key: string, a: MemoryActionInput, side: TurnSide, deps: MemoryDeps, words?: { words: string; label?: string }): Promise<{ record: ActionRecord; line: string } | { error: string }> {
  const kind = actionKind(a);
  try {
    if ('remember' in a) {
      const body = { ...a.remember } as RememberArgs;
      if (body.kind === 'decision' && !body.quote?.trim() && words) body.quote = quoteFromWords(words.words, words.label);
      return await doRemember(store, key, body, side, deps, words);
    }
    if ('forget' in a) {
      const f = a.forget;
      if (!store.forget(f.id, f.reason, f.close_as && { kind: f.close_as, by: 'secretary' })) return { error: `#${f.id}: 없거나 이미 무효 처리된 기억` };
      const closed = f.close_as && store.getMemory(f.id)?.kind === 'action' ? ` (할 일 ${CLOSE_WORDS[f.close_as]})` : '';
      return { record: { kind, hash: '', forgot: f.id }, line: `#${f.id} 무효 처리됨${closed}${closeKindMissing(store, [f.id], f.close_as)}` };
    }
    if ('agenda' in a) {
      const g = a.agenda;
      const was = store.getWork(g.id);
      if (!was) return { error: `업무 #${g.id} 없음` };
      const now = store.updateWork(g.id, { mainAgenda: g.on })!;
      return { record: { kind, hash: '', id: g.id, before: changedState(was, now) }, line: `업무 #${g.id} ${now.title} 주요 현안 ${now.main_agenda ? '올림' : g.on ? '올리지 않음(완료·취소된 업무)' : '내림'}` };
    }
    if ('mistake' in a) {
      if (!guardsOn()) return { error: '실수 기록 기능(mistake-guards)이 꺼져 있어 기록하지 않았다.' };
      const r = recordMistakeCall(store, a.mistake);
      return { record: { kind, hash: '', made: r.mistake.id }, line: r.text.split('\n')[0] };
    }
    if ('todo_review' in a) {
      const t = a.todo_review;
      const problem = reviewProblem(t.review, formatLocal(deps.now ?? Date.now(), true));
      if (problem) return { error: problem };
      const before = store.getAction(t.id);
      const row = store.setAction(t.id, { by: 'secretary', review: t.review });
      return { record: { kind, hash: '', id: t.id, before: before ?? null }, line: `할 일 #${t.id} 다시 볼 날 ${row.review_at}` };
    }
    if ('todo_unmark' in a) {
      const t = a.todo_unmark;
      const before = store.getAction(t.id);
      store.setAction(t.id, { by: 'secretary', state: 'waiting', clearDone: true });
      return { record: { kind, hash: '', id: t.id, before: before ?? null }, line: `할 일 #${t.id} 표시 되돌림(waiting)` };
    }
    if ('notice_ack' in a) {
      const id = a.notice_ack.id;
      const n = store.getNotice(id);
      if (!n) return { error: `알림 #${id} 없음` };
      if (n.status === 'acked') return { record: { kind, hash: '' }, line: `알림 #${id} 이미 확인함` };
      const at = new Date(deps.now ?? Date.now()).toISOString();
      store.updateNotice(id, { status: 'acked', acked_at: at, ...(n.seen_at ? {} : { seen_at: at }) }, at);
      return { record: { kind, hash: '', id, before: { status: n.status, acked_at: n.acked_at, seen_at: n.seen_at } }, line: `알림 #${id} 확인함: ${n.title}` };
    }
    const t = a.task;
    const was = store.getWork(t.id);
    if (!was) return { error: `업무 #${t.id} 없음` };
    const early = completionProblem(was, t.status, side.relayWorks);
    if (early) return { error: early };
    const now = applyWorkUpdate(store, t)!;
    // One action does the status, the history row and the look at the work above (a closed work is when the work above it
    // or the main agenda most often moves on: update_work says the same).
    const check = afterCloseCheck(store, now);
    const event = t.event ? ` · 이력 ${t.event.kind}` : '';
    return { record: { kind, hash: '', id: t.id, before: changedState(was, now) }, line: `업무 #${t.id} [${now.status}] ${now.title}${event}${check ? ` · ${check.replace(/\n/g, ' ')}` : ''}` };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

/** What a key did, taken back; the line says what came of it. */
function undoAction(store: Store, r: ActionRecord): string {
  try {
    switch (r.kind) {
      case 'remember': {
        if (r.made === undefined) return '할 것 없음';
        const ended = store.forget(r.made, '마감 도구의 기억 처리에서 뺌');
        const back = (r.superseded ?? []).filter((id) => store.getMemory(id)?.superseded_by === r.made && store.restoreMemory(id));
        return `기억 #${r.made} ${ended ? '무효 처리' : '이미 무효'}${back.length ? ` · 되살림 ${ids(back)}` : ''}`;
      }
      case 'forget': {
        const m = r.forgot !== undefined ? store.getMemory(r.forgot) : undefined;
        return m && m.valid_to !== null && !m.superseded_by && store.restoreMemory(m.id) ? `기억 #${m.id} 되살림` : '되살릴 것 없음';
      }
      case 'mistake':
        return r.made !== undefined && deleteMistake(store.db, r.made) ? `실수 #${r.made} 지움` : '지울 것 없음';
      case 'todo_review':
      case 'todo_unmark':
        if (r.before) restoreActionRow(store.db, r.before as MemoryAction);
        return r.before ? `할 일 #${(r.before as MemoryAction).memory_id} 값 되돌림` : '되돌릴 것 없음';
      case 'notice_ack': {
        const was = r.before as { status: Parameters<Store['updateNotice']>[1]['status']; acked_at: string | null; seen_at: string | null } | undefined;
        if (!was || r.id === undefined) return '되돌릴 것 없음';
        store.updateNotice(r.id, { status: was.status, acked_at: was.acked_at, seen_at: was.seen_at });
        return `알림 #${r.id} 상태 되돌림`;
      }
      case 'agenda':
      case 'task': {
        const was = r.before as Partial<WorkState> | undefined;
        if (!was || r.id === undefined) return '되돌릴 것 없음';
        restoreWork(store.db, r.id, was);
        return r.kind === 'agenda' ? `업무 #${r.id} 주요 현안 되돌림(${was.main_agenda ? '올림' : '내림'})` : `업무 #${r.id} 되돌림(${was.status ?? '상태 그대로'})`;
      }
    }
  } catch (err) {
    return `되돌리지 못함: ${(err as Error).message}`;
  }
}

/**
 * The turn's memory actions run (records: what the turn's keys did so far, {} without a turn). Keys left out are taken
 * back first, then each action is done, skipped or rewritten in order.
 */
export async function runMemoryActions(store: Store, input: ComposeInput, prior: Record<string, ActionRecord>, side: TurnSide, deps: MemoryDeps = {}): Promise<MemoryRun> {
  const records: Record<string, ActionRecord> = { ...prior };
  const lines: string[] = [];
  const failed: MemoryRun['failed'] = [];
  const actions = input.memory ?? [];
  const given = new Set<string>();
  const answers = answersByKey(input, side.items);
  const keep = () => side.keep?.(records);
  for (const [key, r] of Object.entries(prior)) {
    if (actions.some((a) => a.key === key)) continue;
    lines.push(`${key} 무름: ${undoAction(store, r)}`);
    delete records[key];
    keep();
  }
  for (const a of actions) {
    const kind = actionKind(a);
    if (given.has(a.key)) {
      failed.push({ key: a.key, kind: 'key', text: `key "${a.key}"를 두 처리에 썼다. 처리마다 다른 key를 붙인다.` });
      continue;
    }
    given.add(a.key);
    const hash = stableJson({ [kind]: bodyOf(a) });
    const was = records[a.key];
    const words = kind === 'remember' ? answers.get(a.key) : undefined;
    if (was && was.hash === hash) {
      if (words && was.kind === 'remember' && was.words !== words.words) records[a.key] = { ...was, words: words.words };
      lines.push(`${a.key} 그대로(같은 내용이라 건너뜀)`);
      continue;
    }
    let done: { record: ActionRecord; line: string } | { error: string };
    let verb = '';
    if (was?.kind === 'remember' && kind === 'remember' && was.made !== undefined && store.getMemory(was.made)?.valid_to === null) {
      const body = { ...(a as Extract<MemoryActionInput, { remember: unknown }>).remember } as RememberArgs;
      if (body.kind === 'decision' && !body.quote?.trim() && words) body.quote = quoteFromWords(words.words, words.label);
      done = await rewriteRemember(store, a.key, body, was, side, deps, words).catch((err: Error) => ({ error: err.message }));
    } else {
      if (was) {
        verb = `(앞 처리 무름: ${undoAction(store, was)}) `;
        delete records[a.key];
        keep();
      }
      done = await doAction(store, a.key, a, side, deps, words);
    }
    if ('error' in done) {
      failed.push({ key: a.key, kind, text: done.error });
      if (verb) lines.push(`${a.key} ${verb}`.trim());
      continue;
    }
    records[a.key] = { ...done.record, hash };
    lines.push(`${a.key} ${verb}${done.line}`);
    keep();
  }
  // A skipped key may have changed the user answer it was saved for (handled): kept too.
  keep();
  return { lines, failed, records };
}

/**
 * The memories a remember key saved this turn, with what the Stop hook needs to set their conversation row: the quote,
 * the user answer's words (neither: the turn's prompt row).
 */
export function pendingLinks(records: Record<string, ActionRecord>): Array<{ id: number; quote?: string; words?: string }> {
  return Object.values(records).flatMap((r) => (r.kind === 'remember' && r.made !== undefined && r.link ? [{ id: r.made, ...(r.quote ? { quote: r.quote } : {}), ...(r.words ? { words: r.words } : {}) }] : []));
}

export { linkMemoryRow };
