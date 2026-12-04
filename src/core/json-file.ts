/**
 * Reading a JSON file (PowerShell writes some with a BOM), reading and adding lines of a record file (JSON Lines), and
 * writing a file whole through a temp file, under a lock shared with the PowerShell scripts when it is a state file.
 */
import fs from 'node:fs';
import path from 'node:path';

export type JsonRead<T> = { ok: true; value: T } | { ok: false; missing: boolean; error: string };

/** A JSON file's value (a leading BOM, as PowerShell writes it, is ignored), or why it could not be read (first line of the error). */
export function readJson<T>(file: string): JsonRead<T> {
  try {
    return { ok: true, value: parseJsonText<T>(fs.readFileSync(file, 'utf8')) };
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    return { ok: false, missing: e.code === 'ENOENT', error: String(e.message ?? e).split('\n')[0] };
  }
}

/** JSON text's value, a leading BOM ignored (Windows PowerShell's Set-Content and Out-File -Encoding utf8 write one). */
export function parseJsonText<T>(text: string): T {
  return JSON.parse(text.replace(/^﻿/, '')) as T;
}

/** A JSON file's value, a leading BOM ignored; throws when it is missing or not JSON (for files that must be there). */
export function readJsonStrict<T>(file: string): T {
  return parseJsonText<T>(fs.readFileSync(file, 'utf8'));
}

/** A JSON file's value; null if missing or unreadable. */
export function readJsonFile<T>(file: string): T | null {
  const r = readJson<T>(file);
  return r.ok ? r.value : null;
}

/** A record file (JSON Lines) grows to about this size before its oldest lines are cut. */
export const JSONL_MAX_BYTES = 1024 * 1024;
/** What a cut keeps: about this many last lines. */
export const JSONL_KEEP_LINES = 2000;

/**
 * One line added to a record file (JSON Lines: one JSON value per line), its folder made when missing. A file past
 * maxBytes keeps only its last keepLines lines first (a reader that keeps byte places in the file passes Infinity).
 * Throws when the line can't be written (callers that must cost their hook nothing catch it).
 */
export function appendJsonLine(file: string, value: unknown, opts: { maxBytes?: number; keepLines?: number } = {}): void {
  const maxBytes = opts.maxBytes ?? JSONL_MAX_BYTES;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    if (fs.statSync(file).size > maxBytes) {
      const kept = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-(opts.keepLines ?? JSONL_KEEP_LINES));
      fs.writeFileSync(file, kept.length ? `${kept.join('\n')}\n` : '');
    }
  } catch {
    // No file yet, or a cut that failed: the line is still added.
  }
  fs.appendFileSync(file, `${JSON.stringify(value)}\n`);
}

/** The values of JSON Lines text that `keep` takes; blank and broken lines are skipped. */
export function parseJsonLines<T>(text: string, keep: (v: T) => boolean): T[] {
  const out: T[] = [];
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    try {
      const v = JSON.parse(raw) as T;
      if (keep(v)) out.push(v);
    } catch {
      // A broken line (one cut while being written, say) is skipped.
    }
  }
  return out;
}

/** A record file's values that `keep` takes ([] when the file can't be read). */
export function readJsonLines<T>(file: string, keep: (v: T) => boolean): T[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  return parseJsonLines(text, keep);
}

/** Writes a file whole through a temp file beside it, swapped in: a reader never sees half a file. Its folder is made when missing. */
export function writeFileAtomic(file: string, data: string | Uint8Array, opts: fs.WriteFileOptions = {}): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, opts);
  fs.renameSync(tmp, file);
}

/**
 * Runs body holding <file>.lock alone (no sharing), the same lock the PowerShell scripts take around a state file
 * (scripts/lib/common.ps1 Invoke-WithFileLock: FileShare.None). libuv's UV_FS_O_EXLOCK (0x10000000) opens with no sharing on Windows.
 */
export function withFileLock<T>(file: string, body: () => T, timeoutMs = 30000): T {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const exlock = process.platform === 'win32' ? 0x10000000 : 0;
  const deadline = Date.now() + timeoutMs;
  let fd: number | undefined;
  while (fd === undefined) {
    try {
      fd = fs.openSync(lock, fs.constants.O_RDWR | fs.constants.O_CREAT | exlock);
    } catch (e) {
      if (Date.now() >= deadline) throw new Error(`상태 파일 잠금을 못 얻었어요: ${lock} (${(e as Error).message})`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    return body();
  } finally {
    fs.closeSync(fd);
  }
}

/** Rewrites a JSON state file under its lock, read again inside it (common.ps1 Update-JsonStateFile does the same); a missing file is left alone. */
export function updateJsonFile(file: string, change: (s: Record<string, unknown>) => void): void {
  withFileLock(file, () => {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return;
    }
    const s = parseJsonText<Record<string, unknown>>(text);
    change(s);
    writeFileAtomic(file, JSON.stringify(s, null, 2));
  });
}
