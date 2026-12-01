/**
 * What a hook could not do, kept where it can be found: a hook never stops the conversation for its own failure (it
 * exits 0, and Claude Code shows no stderr of a hook that exits 0), so before this record a failed hook left no trace and
 * the secretary read a missing memory injection as "no memory on this". Each failure is one line in this secretary's
 * records folder (~/.secretary/<id>/logs/hook-errors.jsonl, core/paths.ts secretaryLogDir): when, which hook, which of
 * its parts, the error's first line and the top of its stack.
 *
 * Written by the three hooks' entry (src/cli.ts hook), by the prompt hook for each notice that failed while the others
 * still went out (hooks/prompt-notices.ts), and by the tool hooks (mistake-guards/pre-tool-hook.ts, repeat-hook.ts), which
 * import only this small file. The secretary is told with one short tag line; the words of what to do are in
 * .agents/hook-notices/hook-error.md:
 * - on the spot, when the session-start or prompt hook lost a notice (hookErrorNotice);
 * - the rest through the secretary's notices (secretary-notices/sources.ts reads this record into rows): each Stop hook
 *   failure on the next question (the Stop hook has nowhere to say it), the same failure REPEAT_COUNT times in a week as a
 *   row waiting for the user's "seen", and at session start how many came since the last such count.
 */
import fs from 'node:fs';
import path from 'node:path';
import { hookNoticeText } from './hook-notice-text.ts';
import { appendJsonLine } from './json-file.ts';
import { formatLocal } from './kst-time.ts';
import { TAG } from './names.ts';
import { secretaryLogDir } from './paths.ts';

export const HOOK_ERRORS_NAME = 'hook-errors.jsonl';
/** Overrides where the failures are written (tests write into their own folder). */
export const HOOK_ERRORS_ENV = 'SECRETARY_HOOK_ERRORS_LOG';
const STACK_LINES = 6;
export const HOOK_ERROR_NOTICE = 'hook-error';
/** Before the notices table: Stop hook failures not told yet, beside the record (read once into rows, then deleted). */
export const STOP_PENDING_NAME = 'hook-errors.stop-pending.json';
/** In the database's meta before the notices table: the newest failure the session-start summary told (read once, then dropped). */
export const HOOK_ERRORS_TOLD_KEY = 'hook_errors_told';
/**
 * The same failure (hook, part, error line) this many times within REPEAT_WINDOW_MS counts as repeating: once is a
 * hiccup (a locked file, a killed process), three times in a week has a cause worth finding.
 */
export const REPEAT_COUNT = 3;
export const REPEAT_WINDOW_MS = 7 * 24 * 3600_000;
/** The summary names at most this many repeating failures. */
const REPEAT_SHOWN = 3;

export function hookErrorsFile(env: NodeJS.ProcessEnv = process.env): string {
  return env[HOOK_ERRORS_ENV] || path.join(secretaryLogDir(), HOOK_ERRORS_NAME);
}

/** A file beside the record. */
export const besideHookErrors = (name: string) => path.join(path.dirname(hookErrorsFile()), name);

export interface HookErrorLine {
  at: string;
  local: string;
  /** session-start, prompt, stop, pre-tool, repeat. */
  hook: string;
  /** The part of the hook that failed (a prompt notice's name), when only a part did. */
  part?: string;
  error: string;
  stack?: string;
  cwd: string;
  /** The Claude Code session the hook ran for, when known. */
  session?: string;
}

/** The error's first line ("TypeError: …"). */
export function errorLine(err: unknown): string {
  const e = err as Error;
  const text = e && typeof e === 'object' && 'message' in e ? `${e.name ?? 'Error'}: ${e.message}` : String(err);
  return text.split('\n')[0].slice(0, 500);
}

/** One failure: a line in the record. Best effort: a failed write must cost the hook nothing more. */
export function noteHookError(hook: string, err: unknown, part?: string, opts: { now?: number; session?: string } = {}): void {
  const now = opts.now ?? Date.now();
  const stack = (err as Error)?.stack?.split('\n').slice(1, STACK_LINES + 1).map((l) => l.trim()).join(' | ');
  const line: HookErrorLine = {
    at: new Date(now).toISOString(),
    local: formatLocal(now, false, true),
    hook,
    ...(part ? { part } : {}),
    error: errorLine(err),
    ...(stack ? { stack } : {}),
    cwd: process.cwd(),
    ...(opts.session ? { session: opts.session } : {}),
  };
  try {
    appendJsonLine(hookErrorsFile(), line);
  } catch {}
}

/**
 * The tag line telling the secretary what is missing from this prompt or session start: `what` says which hook or which
 * notices failed; the words of what to do come from .agents/hook-notices/hook-error.md, with the record's path.
 */
export function hookErrorNotice(what: string, key = 'todo'): string {
  const todo = hookNoticeText(HOOK_ERROR_NOTICE, key).replaceAll('{log}', hookErrorsFile());
  return `<${TAG.hookError}>${what}${todo ? ` — ${todo}` : ''}</${TAG.hookError}>`;
}

/** "prompt·memory-core" or "stop". */
export const hookErrorWhere = (l: HookErrorLine) => (l.part ? `${l.hook}·${l.part}` : l.hook);
const where = hookErrorWhere;

/** Every line of the record that reads, oldest first. */
export function readHookErrorLines(file = hookErrorsFile()): HookErrorLine[] {
  return readLines(file);
}

/** One Stop hook failure as the secretary is told it (the record keeps one line per failure). */
export function stopFailureText(l: HookErrorLine): string {
  return `${formatLocal(l.at)} 턴의 Stop 훅이 실패했어요${l.part ? `: 일부(${l.part}, ${l.error})` : `: 전체(${l.error}), 그 턴 대화가 저장되지 않았을 수 있음`}`;
}

/**
 * The failures in `fresh` counted by hook and part (the head line), and the ones that repeat: the same failure (hook,
 * part, error line) REPEAT_COUNT times within REPEAT_WINDOW_MS of `now` among `all`, one of them in `fresh`.
 */
export function summarizeHookErrors(fresh: HookErrorLine[], all: HookErrorLine[], now = Date.now()): { head: string; repeats: Array<{ key: string; text: string; count: number }> } {
  const byWhere = new Map<string, number>();
  for (const l of fresh) byWhere.set(where(l), (byWhere.get(where(l)) ?? 0) + 1);
  const counts = [...byWhere].sort((a, b) => b[1] - a[1]).map(([w, n]) => `${w} ${n}건`);
  const key = (l: HookErrorLine) => `${where(l)}\n${l.error}`;
  const since = new Date(now - REPEAT_WINDOW_MS).toISOString();
  const inWindow = new Map<string, number>();
  for (const l of all) if (l.at > since) inWindow.set(key(l), (inWindow.get(key(l)) ?? 0) + 1);
  const repeats = [...new Set(fresh.map(key))]
    .map((k) => [k, inWindow.get(k) ?? 0] as const)
    .filter(([, n]) => n >= REPEAT_COUNT)
    .sort((a, b) => b[1] - a[1])
    .slice(0, REPEAT_SHOWN)
    .map(([k, count]) => {
      const [w, error] = k.split('\n');
      return { key: k, count, text: `${w} "${error.slice(0, 120)}" ${count}번(${Math.round(REPEAT_WINDOW_MS / 86_400_000)}일 안)` };
    });
  const last = fresh.map((l) => l.at).sort().at(-1);
  const head = fresh.length ? `훅 실패 ${fresh.length}건(${counts.join(', ')}) · 마지막 ${formatLocal(last!)}` : '';
  return { head, repeats };
}

/** The words of what to do for one kind of failure notice (stop, summary, repeat), with the record's path. */
export function hookErrorTodo(key: 'stop' | 'summary' | 'repeat' | 'todo'): string {
  return hookNoticeText(HOOK_ERROR_NOTICE, key).replaceAll('{log}', hookErrorsFile());
}

function readLines(file: string): HookErrorLine[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out: HookErrorLine[] = [];
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    try {
      const v = JSON.parse(raw) as HookErrorLine;
      if (v && typeof v.at === 'string' && typeof v.hook === 'string') out.push(v);
    } catch {
      // A broken line is skipped.
    }
  }
  return out;
}
