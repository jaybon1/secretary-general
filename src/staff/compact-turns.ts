/**
 * A staff run that compacts its session between turns (memory/consolidate-settings.ts, the user's plan 2026-11-26):
 * scripts/run-job/run-job.ps1 starts this instead of `claude -p` when the staff file turns compact on. One claude
 * process in stream-json mode keeps the session and its memory server (the server holds the run's place, cells and
 * review) from the first turn to the last:
 *
 * 1. the prompt (stdin) goes in as the first turn;
 * 2. when a turn's answer holds the marker (BATCH_END: the memory server told the run to stop after a batch), the
 *    program sends "/compact" (plain) or "/compact <what to keep>" (focused, the notes file's "## 남길 것"), then the
 *    prompt again with the notes file's "## 이어서" under it, so the procedure is read whole again and not from a summary;
 * 3. an answer without the marker is the run's last: printed like `claude -p --output-format json` prints its result
 *    (what run-job reads), with the compacts (tokens before and after, cost, time) and the largest context a call read.
 *
 * Usage: node compact-turns.ts --mode plain|focused --notes <file> -- <claude exe> <claude args without -p/--output-format>
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/** What a run answers to end its turn after a batch (the memory server tells it, memory/consolidate-settings.ts). */
export const BATCH_END = '[배치 끝]';
/** A run that never stops asking for more is cut here (a run of 60 minutes has far fewer batches). */
export const MAX_ROUNDS = 80;

export interface CompactNotes {
  /** What the compact keeps (focused mode): the text after "/compact ". */
  keep: string;
  /** Said under the prompt when the run goes on after a compact. */
  next: string;
}

/** The notes file's two sections: "## 남길 것" and "## 이어서" (each up to the next "## " heading). */
export function readNotes(text: string): CompactNotes {
  const section = (name: string) => {
    const m = new RegExp(`^##\\s*${name}\\s*$([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, 'm').exec(text.replace(/\r\n/g, '\n'));
    return (m?.[1] ?? '').trim();
  };
  const notes = { keep: section('남길 것'), next: section('이어서') };
  if (!notes.keep || !notes.next) throw new Error('compact 안내 파일에 "## 남길 것"과 "## 이어서" 절이 있어야 함');
  return notes;
}

export interface CompactRecord {
  preTokens: number | null;
  postTokens: number | null;
  apiMs: number | null;
  ms: number;
  costUsd: number | null;
}

/** What one turn's events said: its result, and the compact boundary when the turn was a compact. */
interface Turn {
  result: Record<string, unknown>;
  compact?: { pre_tokens?: number; post_tokens?: number; duration_ms?: number };
}

export type Send = (text: string) => Promise<Turn>;

/** The rounds: prompt, then compact and go on while the answer holds the marker. Returns the last result with the records. */
export async function runRounds(prompt: string, mode: 'plain' | 'focused', notes: CompactNotes, send: Send, maxContext: () => number): Promise<Record<string, unknown>> {
  const compacts: CompactRecord[] = [];
  let turns = 0;
  let last = await send(prompt);
  turns += Number(last.result.num_turns ?? 0);
  let rounds = 0;
  const cost = (r: Record<string, unknown>) => (typeof r.total_cost_usd === 'number' ? r.total_cost_usd : null);
  while (!last.result.is_error && String(last.result.result ?? '').includes(BATCH_END) && rounds++ < MAX_ROUNDS) {
    const before = cost(last.result);
    const t0 = Date.now();
    const c = await send(mode === 'focused' ? `/compact ${notes.keep}` : '/compact');
    const after = cost(c.result);
    compacts.push({
      preTokens: c.compact?.pre_tokens ?? null,
      postTokens: c.compact?.post_tokens ?? null,
      apiMs: c.compact?.duration_ms ?? null,
      ms: Date.now() - t0,
      costUsd: before !== null && after !== null ? Number((after - before).toFixed(6)) : null,
    });
    if (c.result.is_error || !c.compact) {
      last = { result: { ...last.result, is_error: true, result: `compact 실패: ${String(c.result.result ?? '대화 기록에 compact 표시 없음').slice(0, 300)}` } };
      break;
    }
    last = await send(`${prompt}\n\n${notes.next}`);
    turns += Number(last.result.num_turns ?? 0);
  }
  const compactCost = compacts.reduce((s, c) => s + (c.costUsd ?? 0), 0);
  return { ...last.result, num_turns: turns, compacts, compact_cost_usd: Number(compactCost.toFixed(6)), max_context: maxContext() };
}

/** Starts claude in stream-json mode and hands out one turn per send. */
function startClaude(exe: string, args: string[]): { send: Send; end: () => Promise<number | null>; maxContext: () => number } {
  const child = spawn(exe, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', ...args], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  let buf = '';
  let waiting: ((t: Turn) => void) | null = null;
  let compact: Turn['compact'];
  let maxCtx = 0;
  const seen = new Set<string>();
  const closed = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d: string) => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let ev: Record<string, any>;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.type === 'assistant' && ev.message?.usage && !seen.has(ev.message.id)) {
        seen.add(ev.message.id);
        const u = ev.message.usage;
        maxCtx = Math.max(maxCtx, (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0));
      }
      if (ev.type === 'system' && ev.subtype === 'compact_boundary') compact = ev.compact_metadata ?? {};
      if (ev.type === 'result' && waiting) {
        const w = waiting;
        waiting = null;
        const turn: Turn = { result: ev, ...(compact ? { compact } : {}) };
        compact = undefined;
        w(turn);
      }
    }
  });
  const send: Send = (text) =>
    new Promise((resolve, reject) => {
      waiting = resolve;
      closed.then((code) => {
        if (waiting === resolve) reject(new Error(`claude가 답 없이 끝남(코드 ${code})`));
      });
      child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`);
    });
  const end = () => {
    child.stdin.end();
    return closed;
  };
  return { send, end, maxContext: () => maxCtx };
}

async function main(argv: string[]): Promise<void> {
  const cut = argv.indexOf('--');
  const own = argv.slice(0, cut);
  const [exe, ...args] = argv.slice(cut + 1);
  const opt = (k: string) => own[own.indexOf(k) + 1];
  const mode = opt('--mode');
  if (cut < 0 || !exe || (mode !== 'plain' && mode !== 'focused')) throw new Error('usage: compact-turns.ts --mode plain|focused --notes <file> -- <claude exe> <args>');
  const notes = readNotes(fs.readFileSync(opt('--notes'), 'utf8'));
  const prompt = fs.readFileSync(0, 'utf8').replace(/^﻿/, '');
  const c = startClaude(exe, args);
  let out: Record<string, unknown>;
  try {
    out = await runRounds(prompt, mode, notes, c.send, c.maxContext);
  } catch (err) {
    out = { type: 'result', is_error: true, result: (err as Error).message };
  }
  await c.end();
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(1);
  });
}
