/**
 * The memory consolidation's review (the user's call, 2026-11-26): before a batch is marked consolidated, and before the
 * run's look over its upkeep (get_talk_todos) when that wrote memories, another Haiku in a session of its own reads what
 * the run did there (every decision and to-do cell, every memory it saved, replaced or marked untrue) beside the
 * conversation rows they rest on, and lists what is wrong: a decision left out, a recommendation saved as the user's
 * decision, a one-time instruction saved as a preference, words that mean nothing alone, a wrong fact, a finished job
 * saved as an open to-do, a wrong replacement, a double, a cell the talk does not bear out. Program checks catch what a
 * pattern can; this is for what only reading can tell.
 *
 * The reviewer only reads (staff memory-review: recall and search_log). Its problems go back to the consolidation once,
 * as the tool's refusal, so each fix goes through the consolidation's own saving tools and their checks; the run
 * answers every problem (fixed, or not taken and why) and the next mark goes through without a second review (no loop).
 * What was not taken, and why, goes under the report (memory/consolidate-run.ts reviewSection). A reviewer that fails
 * (a timeout, a refused call) holds nothing back: the failure is counted and said in the report.
 *
 * Beside a batch the reviewer also sees the open to-dos the batch may have finished (batchTodos): one left open was the
 * most common failure on a real run, and the run may close one the review names (review_fix close).
 *
 * Turned off by `"review": false` in src/staff/memory-consolidation.json or SECRETARY_CONSOLIDATE_REVIEW=off (=on turns it on).
 *
 * The topic summaries too, when `"summaryReview": true` (or SECRETARY_CONSOLIDATE_SUMMARY_REVIEW=on; absent: off): the
 * summary step saw a later decision of another topic and still wrote the old state as the current one about a third of
 * the time (summary step alone, 2026-11-27). Before a summary is saved the reviewer reads it beside the topic's live
 * memories, the later memories of other topics the step was given and what ended since the old summary, and a summary that
 * says a replaced state as the current one goes back to the step once, the same way (gateSummary).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROJECT_ROOT } from '../core/config.ts';
import { formatLocal } from '../core/kst-time.ts';
import { STAFF } from '../core/names.ts';
import { runJobScript, staffAccountArgs, stripSessionLine } from '../staff/launch.ts';
import { fixStaffFolder, readStaff, staffInstructions } from '../staff/staff.ts';
import type { Memory, Store } from '../store/store.ts';
import type { SemanticSearch } from '../semantic-search/client.ts';
import { readTally, type ConsolidateTally, type ReviewRecord } from './consolidate-tally.ts';
import { withoutBoilerplate } from './boilerplate.ts';
import { labelAnswers } from './missed-answers.ts';
import { taskNumbers, todoLabels, todoNumbers } from './todo-cells.ts';
import { VECTOR_KEY } from '../semantic-search/config.ts';
import { formatMemory } from './recall.ts';
import { laterInOtherTopics } from './topic-summary.ts';

/** What one reviewer run answered, with its cost when known. */
export interface ReviewRun {
  text: string;
  costUsd: number | null;
  ms: number;
}
export type Reviewer = (prompt: string) => Promise<ReviewRun>;

/**
 * One line of the review record (reviews/ in the consolidation's run folder, reviewLog below): what a round showed the
 * reviewer, what it answered and what came of it, so why a batch or a summary went back (or did not) can be read later.
 */
export type ReviewLogEntry =
  | { type: 'round'; at: string; scope: string; kind: 'batch' | 'summary'; items: number; instructions: string; material: string; answer: string | null; problems: string[]; costUsd: number | null; ms: number; error?: string }
  | { type: 'answer'; at: string; scope: string; key: string; fixed?: true; reason?: string };
export type ReviewLog = (entry: ReviewLogEntry) => void;

/** The review records' folder in the consolidation's run folder (outside the secretary's git: it holds conversation text). */
export const REVIEW_LOG_DIR = 'reviews';
/** Records older than this many days are deleted when a run starts writing; then the oldest go while the folder is over REVIEW_LOG_MAX_MB. */
export const REVIEW_LOG_KEEP_DAYS = 90;
export const REVIEW_LOG_MAX_MB = 200;

/** Deletes the records past the keeping rule: older than keepDays, then oldest first while the folder is over maxBytes. Returns the names deleted. */
export function pruneReviewLogs(dir: string, now = Date.now(), keepDays = REVIEW_LOG_KEEP_DAYS, maxBytes = REVIEW_LOG_MAX_MB * 1024 * 1024): string[] {
  let files: Array<{ name: string; mtime: number; size: number }>;
  try {
    files = fs
      .readdirSync(dir)
      .filter((n) => n.endsWith('.jsonl'))
      .map((name) => {
        const st = fs.statSync(path.join(dir, name));
        return { name, mtime: st.mtimeMs, size: st.size };
      })
      .sort((a, b) => a.mtime - b.mtime);
  } catch {
    return [];
  }
  const gone: string[] = [];
  let total = files.reduce((t, f) => t + f.size, 0);
  for (const f of files) {
    if (f.mtime >= now - keepDays * 86_400_000 && total <= maxBytes) break;
    try {
      fs.rmSync(path.join(dir, f.name), { force: true });
      gone.push(f.name);
      total -= f.size;
    } catch {}
  }
  return gone;
}

/**
 * The review record of one consolidation server (one run, or the topic summary step's own run): a JSONL file in `dir`
 * named by its start, written as the rounds go (a run cut short keeps what it had). Old records are pruned before the
 * first line. A record that fails to write never stops the review.
 */
export function reviewLog(dir: string, now = new Date()): ReviewLog {
  const file = path.join(dir, `${now.toISOString().replace(/[:.]/g, '-')}-${process.pid}.jsonl`);
  let ready = false;
  return (entry) => {
    try {
      if (!ready) {
        fs.mkdirSync(dir, { recursive: true });
        pruneReviewLogs(dir, now.getTime());
        ready = true;
      }
      fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
    } catch {}
  };
}

export interface ReviewProblem {
  key: string;
  /** The item it is about (D1, T2, M2843, X2786, O2307, S1 a topic summary) or "빠진 결정". */
  item: string;
  text: string;
  answer?: { fixed: true } | { reason: string };
}

/** What a round looks at besides the memories the run wrote since the last round. */
export interface ReviewScope {
  /** Said in the report and the refusal: "배치 #12~#40" or "배치 뒤 단계". */
  label: string;
  /** The batch's rows (after, through], or null for the upkeep after the batches. */
  rows: [number, number] | null;
  /** The cells as the reviewer reads them (decision cells with what each candidate became, to-do cells). */
  cellLines: string[];
}

/** Open to-dos shown beside a batch at most (the closest first). */
export const REVIEW_TODOS = 12;
/** How close in meaning (the vectors' dot product) an open to-do is to a memory of the batch to be shown: below the cells' 0.70. */
export const REVIEW_TODO_SIM = 0.6;

/**
 * The open to-dos a batch may have finished, beside it in the material (the user's call, 2026-11-26: to-dos that should
 * have closed stayed open in every run): named by number, by work number or by question label in the batch's rows or
 * memories, or close in meaning to one of its memories. Those with a cell already are left out (the cell lines show them).
 */
export function batchTodos(store: Store, rows: [number, number], memories: Memory[], skip: Set<number>): Memory[] {
  const open = store.listMemories({ kind: 'action', limit: 100_000 }).filter((a) => a.valid_to === null && !skip.has(a.id));
  if (!open.length) return [];
  const log = store.logRange(rows[0], rows[1]);
  const batchMems = [...new Set([...[...store.memoriesFromRows(log.map((r) => r.id)).values()].flat(), ...memories.map((m) => m.id)])]
    .map((id) => store.getMemory(id))
    .filter((m): m is Memory => !!m && m.kind !== 'action');
  const words = [...log.map((r) => r.content), ...batchMems.map((m) => m.content)].join('\n');
  const named = new Set(todoNumbers(words));
  const tasks = new Set(taskNumbers(words));
  const answered = new Set(labelAnswers(store, rows[0], rows[1]).flatMap((a) => a.labels));
  const vectors = new Map(store.vectors(VECTOR_KEY).map((v) => [v.id, v.vector]));
  const score = new Map<number, number>();
  for (const a of open) {
    let s = named.has(a.id) || taskNumbers(a.content).some((n) => tasks.has(n)) ? 2 : 0;
    const labels = todoLabels(a.content);
    if (!s && labels.length && labels.every((l) => answered.has(l))) s = 2;
    const va = vectors.get(a.id);
    if (!s && va)
      for (const m of batchMems) {
        const vm = vectors.get(m.id);
        if (!vm) continue;
        let d = 0;
        for (let k = 0; k < va.length; k++) d += va[k] * vm[k];
        if (d >= REVIEW_TODO_SIM) s = Math.max(s, d);
      }
    if (s) score.set(a.id, s);
  }
  return open.filter((a) => score.has(a.id)).sort((x, y) => score.get(y.id)! - score.get(x.id)!).slice(0, REVIEW_TODOS);
}

/** Live memories shown under each new memory at most, as a reference (not an item to judge). */
export const REVIEW_SIMILAR = 3;
/**
 * How close in meaning (the semantic search's similarity, as the duplicate check's) a live memory is to a new one to be
 * shown under it. Measured 2026-11-27: a new memory restating an older live one (the evaluation's double) scored 0.73 to
 * 0.82 against it, so 0.75 would have hidden three of ten; at 0.70 a new memory of the regression cases got 0.05 on
 * average (about 3% more material), one of the real database 0.64 (about 220 characters).
 */
export const REVIEW_SIMILAR_SIM = 0.7;
const SIMILAR_SEARCH_LIMIT = 12;
const SIMILAR_CHARS = 400;

/**
 * The live memories closest in meaning to each new memory (the user's call, 2026-11-27): a new memory saying a fact
 * already in an older live memory went through the review as "맞음" (the reviewer saw only the new one, and the duplicate
 * check at saving looks at the last three days). Those of the run itself, topic summaries and memories no longer live
 * are left out. Nothing when the semantic search does not answer (the review goes on as before).
 */
export async function similarLive(store: Store, search: SemanticSearch | undefined, memories: Memory[], runMade: Set<number>): Promise<Map<number, Array<{ memory: Memory; sim: number }>>> {
  const out = new Map<number, Array<{ memory: Memory; sim: number }>>();
  if (!search) return out;
  for (const m of memories) {
    if (m.valid_to) continue;
    // Same text the server embeds memories with (content, then tags on the next line).
    const found = await search(m.tags ? `${m.content}
${m.tags}` : m.content, { limit: SIMILAR_SEARCH_LIMIT }).catch(() => null);
    if (!found) return out;
    const near: Array<{ memory: Memory; sim: number }> = [];
    for (const h of found.hits) {
      if (h.sim < REVIEW_SIMILAR_SIM || near.length >= REVIEW_SIMILAR) break;
      if (h.id === m.id || runMade.has(h.id)) continue;
      const x = store.getMemory(h.id);
      if (x && x.valid_to === null && x.kind !== 'summary') near.push({ memory: x, sim: h.sim });
    }
    if (near.length) out.set(m.id, near);
  }
  return out;
}

/** Each conversation row the reviewer is shown, cut to this many characters (it reads the rest with search_log). */
export const REVIEW_ROW_CHARS = 4000;
/** The rows of one round together, cut to this many characters. */
export const REVIEW_ROWS_TOTAL = 60_000;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const ITEM = /^\s*[-*]?\s*\**\s*([DLTMXOS]\d+|빠진\s*결정)\s*\**\s*[:：]\s*(.+)$/u;

/** The reviewer's lines: each item's verdict (맞음 or 문제: …) and every decision found missing. */
export function parseReview(text: string): { seen: Set<string>; problems: Array<{ item: string; text: string }> } {
  const seen = new Set<string>();
  const problems: Array<{ item: string; text: string }> = [];
  for (const line of text.split('\n')) {
    const m = ITEM.exec(line.replace(/`/g, ''));
    if (!m) continue;
    const item = /^빠진/.test(m[1]) ? '빠진 결정' : m[1].toUpperCase();
    const said = m[2].trim();
    seen.add(item);
    if (item === '빠진 결정') problems.push({ item, text: said });
    else if (/^문제/.test(said)) problems.push({ item, text: said.replace(/^문제\s*[:：]?\s*/, '') });
  }
  return { seen, problems };
}

const kindOf = (m: Memory) => `${m.kind}${m.origin ? `, 누가 정했나 ${m.origin}` : ''}${m.source_log_id ? `, 근거 [log #${m.source_log_id}]` : ''}`;

export class ReviewBook {
  private store: Store;
  private reviewer: Reviewer;
  /** How far into the tally's lists the last round looked (memories, replaced, forgotten). */
  private seen = { memories: 0, superseded: 0, forgotten: 0 };
  /** The open round's problems, or null when none is open. */
  private pending: { scope: string; problems: ReviewProblem[] } | null = null;
  private next = 1;
  /** The rounds this server ran (one per scope at most). */
  readonly done = new Set<string>();
  /** The open to-dos shown to the reviewer: the run may close those (review_fix close) when a problem says so. */
  readonly shownTodos = new Set<number>();
  /** Told what to add to the run's tally (mcp/server.ts tally). */
  private tally: (part: Partial<ConsolidateTally>) => void;

  /** Which rounds run: the batches and the upkeep (batches), the topic summaries before each is saved (summaries). */
  readonly batches: boolean;
  readonly summaries: boolean;

  /** Where each round and answer is written for a later look (reviewLog), if anywhere. */
  private log: ReviewLog;
  /** The semantic search the similar live memories come from (similarLive); none: not shown. */
  private search?: SemanticSearch;

  constructor(store: Store, reviewer: Reviewer, tally: (part: Partial<ConsolidateTally>) => void = () => {}, on: { batches?: boolean; summaries?: boolean; log?: ReviewLog; search?: SemanticSearch } = {}) {
    this.store = store;
    this.reviewer = reviewer;
    this.tally = tally;
    this.log = on.log ?? (() => {});
    this.search = on.search;
    this.batches = on.batches ?? true;
    this.summaries = on.summaries ?? false;
  }

  /** The memories the run wrote, replaced and marked untrue since the last round. */
  private since(): { memories: Memory[]; ended: Memory[] } {
    const t = readTally(this.store);
    const get = (ids: number[]) => [...new Set(ids)].map((id) => this.store.getMemory(id)).filter((m): m is Memory => !!m);
    const memories = get(t.memories.slice(this.seen.memories)).filter((m) => m.kind !== 'summary');
    const ended = get([...t.superseded.slice(this.seen.superseded), ...t.forgotten.slice(this.seen.forgotten)]);
    return { memories, ended };
  }

  private advance(): void {
    const t = readTally(this.store);
    this.seen = { memories: t.memories.length, superseded: t.superseded.length, forgotten: t.forgotten.length };
  }

  /** The review material for one round: the items, then the rows they rest on. */
  async material(scope: ReviewScope): Promise<{ text: string; items: number }> {
    const { memories, ended } = this.since();
    const lines: string[] = [`# 검수 자료 (${scope.label})`];
    if (scope.cellLines.length) lines.push('', '## 칸 (정리 담당이 채운 것)', ...scope.cellLines);
    // Under each new memory, the live memories close to it from before this run: a reference to tell a double by, not an item.
    const similar = await similarLive(this.store, this.search, memories, new Set(readTally(this.store).memories));
    if (memories.length)
      lines.push(
        '',
        '## 새로 저장한 기억 (아래 "참고"는 이미 살아 있던 비슷한 기억: 판정할 줄이 아니다)',
        ...memories.flatMap((m) => [
          `- M${m.id} (${kindOf(m)}): ${m.content}${m.valid_to ? ' (그 뒤 무효)' : ''}`,
          ...(similar.get(m.id) ?? []).map((x) => `  - 참고 #${x.memory.id} (${x.memory.kind}, 유사도 ${x.sim.toFixed(2)}): ${clip(x.memory.content, SIMILAR_CHARS)}`),
        ]),
      );
    if (ended.length)
      lines.push(
        '',
        '## 대체·무효로 만든 기억',
        ...ended.map((m) => `- X${m.id} (${kindOf(m)}) → ${m.superseded_by ? `#${m.superseded_by}로 대체` : `무효(${clip(m.invalid_reason ?? '', 80)})`}: ${m.content}`),
      );
    // Open to-dos the batch may have finished (O…): a to-do left open was the most common failure on a real run.
    const inCells = new Set([...scope.cellLines.join('\n').matchAll(/할 일 #(\d+)/g)].map((m) => Number(m[1])));
    const todos = scope.rows ? batchTodos(this.store, scope.rows, memories, inCells) : [];
    if (todos.length) {
      lines.push('', '## 이 배치와 가까운 열린 할 일 (배치 대화로 끝났거나 쓸모없어졌으면 문제)', ...todos.map((a) => `- O${a.id} (${kindOf(a)}): ${a.content}`));
      for (const a of todos) this.shownTodos.add(a.id);
    }
    const items = scope.cellLines.length + memories.length + ended.length + todos.length;
    // The rows: the batch's, and those the memories rest on outside it.
    const ids = new Set<number>();
    if (scope.rows) for (let id = scope.rows[0] + 1; id <= scope.rows[1]; id++) ids.add(id);
    for (const m of [...memories, ...ended]) if (m.source_log_id) ids.add(m.source_log_id);
    const rows = [...ids].sort((a, b) => a - b).flatMap((id) => this.store.logAround(id, 0, 0).filter((r) => r.id === id));
    let used = 0;
    const blocks: string[] = [];
    for (const r of rows) {
      // The answers without their frame text, like the consolidation reads them (memory/boilerplate.ts).
      const text = r.role === 'assistant' ? withoutBoilerplate(r.content) : r.content;
      const body = text.length > REVIEW_ROW_CHARS ? `${text.slice(0, REVIEW_ROW_CHARS)}\n(뒤 ${text.length - REVIEW_ROW_CHARS}자 생략: search_log(log_id=${r.id}, full=true))` : text;
      if (used + body.length > REVIEW_ROWS_TOTAL) {
        blocks.push(`[log #${r.id}] (자료가 길어 생략: search_log(log_id=${r.id}, full=true))`);
        continue;
      }
      used += body.length;
      blocks.push(`[log #${r.id} ${formatLocal(r.created_at)} ${r.role}]\n${body}`);
    }
    if (blocks.length) lines.push('', '## 근거 원문 대화', ...blocks);
    return { text: lines.join('\n'), items };
  }

  /**
   * Before a mark (or the upkeep's end): '' to go on, else the refusal with the problems. The first call for a scope
   * runs the reviewer; a later one goes on once every problem is answered (fixes are not reviewed again).
   */
  async gate(scope: ReviewScope, instructions: string): Promise<string> {
    if (this.pending) {
      const left = this.pending.problems.filter((p) => !p.answer);
      if (left.length) return `검수가 찾은 문제에 아직 답하지 않아 넘어가지 않았다: ${left.map((p) => p.key).join(', ')}. 고친 뒤(또는 받아들이지 않으면 그 까닭을 들어) answer_review로 문제마다 답하고 다시 부른다.`;
      this.pending = null;
      this.advance();
      return '';
    }
    if (this.done.has(scope.label)) return '';
    const m = await this.material(scope);
    this.done.add(scope.label);
    if (!m.items) {
      this.advance();
      return '';
    }
    const t0 = Date.now();
    let run: ReviewRun;
    const round = { type: 'round' as const, scope: scope.label, kind: 'batch' as const, items: m.items, instructions: instructionsName(instructions), material: m.text };
    try {
      run = await this.reviewer(`${instructions}\n\n${m.text}`);
    } catch (err) {
      const error = clip((err as Error).message, 200);
      this.tally({ reviews: [{ scope: scope.label, items: m.items, problems: [], costUsd: null, ms: Date.now() - t0, error }] });
      this.log({ ...round, at: new Date().toISOString(), answer: null, problems: [], costUsd: null, ms: Date.now() - t0, error });
      this.advance();
      return '';
    }
    const found = parseReview(run.text).problems;
    const problems = found.map((p) => ({ key: `R${this.next++}`, item: p.item, text: p.text }));
    const record: ReviewRecord = { scope: scope.label, items: m.items, problems: problems.map((p) => `${p.key} [${p.item}] ${p.text}`), costUsd: run.costUsd, ms: run.ms };
    this.tally({ reviews: [record] });
    this.log({ ...round, at: new Date().toISOString(), answer: run.text, problems: record.problems, costUsd: run.costUsd, ms: run.ms });
    if (!problems.length) {
      this.advance();
      return '';
    }
    this.pending = { scope: scope.label, problems };
    return REVIEW_TEXT(scope.label, problems);
  }

  /**
   * Before a topic summary is saved (remember kind=summary on the consolidation's server): '' to save it, else the refusal
   * with the problems. One round per topic: once every problem is answered the next save of that topic goes through
   * without a second review, like a batch.
   */
  async gateSummary(topic: string, draft: string, replaces: number | null, instructions: string): Promise<string> {
    const label = `주제 요약 "${topic}"`;
    if (this.pending) {
      const left = this.pending.problems.filter((p) => !p.answer);
      if (left.length) return `검수가 찾은 문제에 아직 답하지 않아 저장하지 않았다: ${left.map((p) => p.key).join(', ')}. 고친 뒤(또는 받아들이지 않으면 그 까닭을 들어) answer_review로 문제마다 답하고 다시 부른다.`;
      const was = this.pending.scope;
      this.pending = null;
      if (was === label) return '';
    }
    if (this.done.has(label)) return '';
    this.done.add(label);
    const material = summaryMaterial(this.store, topic, draft, replaces);
    const t0 = Date.now();
    let run: ReviewRun;
    const round = { type: 'round' as const, scope: label, kind: 'summary' as const, items: 1, instructions: instructionsName(instructions), material };
    try {
      run = await this.reviewer(`${instructions}\n\n${material}`);
    } catch (err) {
      const error = clip((err as Error).message, 200);
      this.tally({ reviews: [{ scope: label, items: 1, problems: [], costUsd: null, ms: Date.now() - t0, error }] });
      this.log({ ...round, at: new Date().toISOString(), answer: null, problems: [], costUsd: null, ms: Date.now() - t0, error });
      return '';
    }
    // Only lines about the summary count: a line naming a memory is not the summary step's to answer.
    const problems = parseReview(run.text)
      .problems.filter((p) => p.item === 'S1')
      .map((p) => ({ key: `R${this.next++}`, item: p.item, text: p.text }));
    this.tally({ reviews: [{ scope: label, items: 1, problems: problems.map((p) => `${p.key} [${p.item}] ${p.text}`), costUsd: run.costUsd, ms: run.ms }] });
    this.log({ ...round, at: new Date().toISOString(), answer: run.text, problems: problems.map((p) => `${p.key} [${p.item}] ${p.text}`), costUsd: run.costUsd, ms: run.ms });
    if (!problems.length) return '';
    this.pending = { scope: label, problems };
    return SUMMARY_REVIEW_TEXT(label, problems);
  }

  /** The run's answer to each problem of the open round; refuses the whole call on a key not open or an answer with neither. */
  answer(answers: Array<{ problem: string; fixed?: boolean; reason?: string }>): { error: string } | { left: string[] } {
    if (!this.pending) return { error: '답할 검수 문제가 없다(검수가 문제를 돌려보냈을 때만 부른다).' };
    const bad: string[] = [];
    for (const a of answers) {
      const p = this.pending.problems.find((x) => x.key === a.problem.trim().toUpperCase());
      if (!p) bad.push(`${a.problem}: 이번 검수의 문제 번호가 아니다`);
      else if (!a.fixed === !a.reason?.trim()) bad.push(`${p.key}: fixed(고침)와 reason(받아들이지 않는 까닭) 가운데 하나만 넣는다`);
    }
    if (bad.length) return { error: bad.join(' · ') };
    const lines: string[] = [];
    for (const a of answers) {
      const p = this.pending.problems.find((x) => x.key === a.problem.trim().toUpperCase())!;
      p.answer = a.fixed ? { fixed: true } : { reason: a.reason!.trim() };
      this.log({ type: 'answer', at: new Date().toISOString(), scope: this.pending.scope, key: p.key, ...(a.fixed ? { fixed: true as const } : { reason: a.reason!.trim() }) });
      lines.push(a.fixed ? `${p.key} fixed` : `${p.key} not: ${clip(a.reason!.trim(), 200)}`);
    }
    this.tally({ reviewAnswers: lines });
    return { left: this.pending.problems.filter((p) => !p.answer).map((p) => p.key) };
  }

  /** Whether a memory may be taken back (this run saved it) or made live again (this run replaced or forgot it). */
  ownMemory(id: number, how: 'retract' | 'restore' | 'close'): string {
    const t = readTally(this.store);
    const m = this.store.getMemory(id);
    if (!m) return `기억 #${id}이 없다`;
    if (how === 'close') {
      if (!this.shownTodos.has(id)) return `#${id}은 검수 자료의 열린 할 일(O…)이 아니다(검수가 보인 할 일만 닫는다)`;
      if (m.valid_to) return `#${id}은 이미 닫혔다`;
      return '';
    }
    if (how === 'retract') {
      if (!t.memories.includes(id)) return `#${id}은 이번 정리가 저장한 기억이 아니다(이번 정리가 저장한 기억만 거둔다)`;
      if (m.valid_to) return `#${id}은 이미 무효다`;
      return '';
    }
    if (!t.superseded.includes(id) && !t.forgotten.includes(id)) return `#${id}은 이번 정리가 대체·무효로 만든 기억이 아니다`;
    if (!m.valid_to) return `#${id}은 이미 살아 있다`;
    return '';
  }
}

/** The instructions as the record names them: their first line and length (the text itself is the skill's file at that commit). */
function instructionsName(text: string): string {
  return `${text.split('\n', 1)[0].replace(/^#\s*/, '')} (${text.length}자)`;
}

/** Whether the consolidation runs the review: the env (off/on) first, else on unless the staff file says `"review": false`. */
export function reviewOn(root = PROJECT_ROOT, env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[REVIEW_ENV] ?? '').toLowerCase();
  if (v === 'off') return false;
  // 'on' turns it on whatever the file says: a test (or a measurement) of the review in a copy whose file has it off.
  if (v === 'on') return true;
  return readStaff(STAFF.memoryConsolidation, root).review !== false;
}
export const REVIEW_ENV = 'SECRETARY_CONSOLIDATE_REVIEW';

/** Whether the topic summaries are reviewed too: the env (off/on) first, else the staff file's `"summaryReview"` (absent: off). */
export function summaryReviewOn(root = PROJECT_ROOT, env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[SUMMARY_REVIEW_ENV] ?? '').toLowerCase();
  if (v === 'off') return false;
  if (v === 'on') return true;
  return readStaff(STAFF.memoryConsolidation, root).summaryReview === true;
}
export const SUMMARY_REVIEW_ENV = 'SECRETARY_CONSOLIDATE_SUMMARY_REVIEW';

/** The summary reviewer's instructions (references/summary-review.md of the consolidate skill). */
export const SUMMARY_REVIEW_FILE = '.agents/skills/consolidate/references/summary-review.md';
export const summaryReviewInstructions = (root = PROJECT_ROOT) => staffInstructions({ ...readStaff(STAFF.memoryReview, root), instructions: SUMMARY_REVIEW_FILE }, root).trim();

/** The topic's live memories shown beside a summary at most (newest first), and what ended since the old summary. */
export const SUMMARY_REVIEW_MEMORIES = 80;
export const SUMMARY_REVIEW_ENDED = 30;

/**
 * What the summary reviewer reads: the summary (S1), the old one it rewrites, the later memories of other topics the step
 * was given (memory/topic-summary.ts laterInOtherTopics), the topic's live memories newest first, and the memories that
 * ended since the old summary with what replaced them.
 */
export function summaryMaterial(store: Store, topic: string, draft: string, replaces: number | null): string {
  const own = store.listMemories({ topic, limit: SUMMARY_REVIEW_MEMORIES + 5 }).filter((m) => m.kind !== 'summary').slice(0, SUMMARY_REVIEW_MEMORIES);
  const first = own.reduce((a, m) => (m.created_at < a ? m.created_at : a), own[0]?.created_at ?? '');
  const latest = own[0]?.created_at ?? '';
  const old = replaces ? store.getMemory(replaces) : undefined;
  const fmt = (m: Memory) => formatMemory(m, store);
  const lines = [`# 요약 검수 자료 (주제 "${topic}")`, '', `## S1: 검수할 요약 (${old ? `옛 요약 #${old.id}을 고쳐 씀` : '새로 만듦'})`, draft.trim()];
  if (old) lines.push('', `## 옛 요약 #${old.id}`, old.content);
  const other = first ? laterInOtherTopics(store, topic, first) : [];
  if (other.length)
    lines.push('', '## 다른 주제의 나중 기억 (요약 단계도 받은 칸: 이 주제의 기억과 어긋나면 나중 기억이 지금 상태)', ...other.map((m) => `${fmt(m)}${m.created_at > latest ? ' (이 주제의 마지막 기억보다 나중)' : ''}`));
  lines.push('', `## 이 주제의 살아 있는 기억 (새것부터 ${own.length}개)`, ...own.map(fmt));
  if (old) {
    const ended = store.endedInTopic(topic, old.created_at, SUMMARY_REVIEW_ENDED);
    if (ended.length)
      lines.push(
        '',
        `## 옛 요약 뒤 무효·대체된 기억 ${ended.length}개`,
        ...ended.map((e) => {
          const m = store.getMemory(e.id)!;
          const by = e.by ? store.getMemory(e.by) : undefined;
          return `${fmt(m)}${by ? `\n  → 바뀐 것: ${fmt(by)}` : ''}`;
        }),
      );
  }
  return lines.join('\n');
}

/** The reviewer's own instructions (references/review.md of the consolidate skill, the staff file's instructions). */
export const reviewInstructions = (root = PROJECT_ROOT) => staffInstructions(readStaff(STAFF.memoryReview, root), root).trim();

/**
 * The reviewer as a run of its own: run-job -Staff memory-review in a new session, read-only memory tools, with the
 * evaluation's provider when the consolidation was started with one (run-job passes it on, scripts/lib/memory-mcp.ps1).
 */
export function jobReviewer(env: NodeJS.ProcessEnv = process.env): Reviewer {
  return async (prompt) => {
    const w = readStaff(STAFF.memoryReview);
    fixStaffFolder(w);
    const tag = `${process.pid}-${Date.now()}`;
    const file = path.join(os.tmpdir(), `secretary-review-${tag}.txt`);
    const raw = path.join(os.tmpdir(), `secretary-review-${tag}.json`);
    fs.writeFileSync(file, prompt, 'utf8');
    const t0 = Date.now();
    try {
      const evalProvider = env.SECRETARY_STAFF_EVAL_PROVIDER;
      // Not an evaluation: its own provider, or another subscription with room when the usage guard holds that one.
      const account = evalProvider ? ['-EvalProvider', evalProvider] : staffAccountArgs(w);
      const out = await runJobScript(['-Staff', w.name, ...account, '-RawJson', raw], file, w.timeoutMinutes * 60_000);
      let costUsd: number | null = null;
      try {
        costUsd = Number(JSON.parse(fs.readFileSync(raw, 'utf8')).total_cost_usd) || null;
      } catch {}
      return { text: stripSessionLine(out), costUsd, ms: Date.now() - t0 };
    } finally {
      fs.rmSync(file, { force: true });
      fs.rmSync(raw, { force: true });
    }
  };
}

export const REVIEW_TEXT = (scope: string, problems: ReviewProblem[]) =>
  [
    `검수(다른 Haiku)가 ${scope}에서 문제 ${problems.length}개를 찾아 넘어가지 않았다(한 번만 돌려보낸다):`,
    ...problems.map((p) => `- ${p.key} [${p.item}] ${p.text}`),
    '문제마다 원문을 다시 보고 맞으면 고친다: 틀린 기억·조각·중복은 review_fix(retract)로 거두고(거둬도 그 기억이 대체·닫은 옛 기억은 되살아나지 않는다: 되살리기는 restore만 한다), 바른 글이 필요하면 propose_memory → judge_memory로 다시 낸다 · 잘못 대체·무효가 된 기억은 review_fix(restore)로 되살린다 · 끝난 열린 할 일(O…)은 review_fix(close)로 닫는다 · 칸이 틀렸으면 fill_decision_cells·fill_todo_cells로 다시 채운다 · 빠진 결정은 propose_memory로 낸다.',
    '할 일의 값(다시 볼 날·조건)만 짚은 문제는 기억을 거두고 다시 내지 않는다(다시 낸 후보가 같은 할 일을 대체한 일이 있었다): 다시 볼 날은 프로그램이 붙인 값이니 reason으로 그렇게 답한다.',
    '그 뒤 answer_review로 문제마다 fixed 또는 받아들이지 않는 까닭(reason)을 넣고 같은 도구를 다시 부른다. 받아들이지 않은 문제와 까닭은 정리 보고에 붙는다.',
  ].join('\n');

export const SUMMARY_REVIEW_TEXT = (scope: string, problems: ReviewProblem[]) =>
  [
    `검수(다른 Haiku)가 ${scope}에서 문제 ${problems.length}개를 찾아 저장하지 않았다(한 번만 돌려보낸다):`,
    ...problems.map((p) => `- ${p.key} [${p.item}] ${p.text}`),
    '문제마다 그 주제의 기억과 다른 주제의 나중 기억을 다시 보고 맞으면 요약을 고친다: 나중 기억이 바꾼 옛 값은 현재 상태·핵심 결정에 지금 값처럼 쓰지 않는다(이력이 필요하면 "…였다가 …로 바뀜").',
    '그 뒤 answer_review로 문제마다 fixed 또는 받아들이지 않는 까닭(reason)을 넣고, 고친 요약(받아들이지 않았으면 같은 글)으로 remember를 다시 부른다(두 번째는 검수 없이 저장된다). 받아들이지 않은 문제와 까닭은 정리 보고에 붙는다.',
  ].join('\n');

/** The lines under the report: the rounds, the problems and how each was answered. '' when no round ran. */
export function reviewSection(t: ConsolidateTally): string {
  if (!t.reviews.length) return '';
  const problems = t.reviews.flatMap((r) => r.problems);
  const answered = new Map<string, string>();
  for (const a of t.reviewAnswers) {
    const [key, ...rest] = a.split(' ');
    answered.set(key, rest.join(' '));
  }
  const fixed = problems.filter((p) => answered.get(p.split(' ')[0]) === 'fixed').length;
  const notTaken = problems.filter((p) => answered.get(p.split(' ')[0])?.startsWith('not:'));
  const unanswered = problems.filter((p) => !answered.has(p.split(' ')[0]));
  const cost = t.reviews.reduce((s, r) => s + (r.costUsd ?? 0), 0);
  const failed = t.reviews.filter((r) => r.error);
  const lines = [
    `검수(다른 Haiku, 읽기만): ${t.reviews.length}번 · 본 것 ${t.reviews.reduce((s, r) => s + r.items, 0)}개 · 문제 ${problems.length}개(고침 ${fixed} · 받아들이지 않음 ${notTaken.length} · 답 없음 ${unanswered.length}) · 비용 ${cost.toFixed(3)}달러${failed.length ? ` · 실패 ${failed.length}번` : ''}`,
  ];
  for (const p of notTaken) lines.push(`- 받아들이지 않음: ${clip(p, 200)} — ${answered.get(p.split(' ')[0])!.replace(/^not:\s*/, '')}`);
  for (const p of unanswered) lines.push(`- 답 없음: ${clip(p, 200)}`);
  for (const r of failed) lines.push(`- 검수 실패(${r.scope}): ${r.error}`);
  return lines.join('\n');
}
