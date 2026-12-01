/**
 * Reading a worker's report for what can be held against the files (feature 'mistake-guards'): lines claiming something is
 * gone, the paths a line names, and the `file:line` evidence it cites. Used by the report check the secretary runs after a
 * report (scripts/delegate-check, `report`) and by the hook that checks a subagent's report before it goes out
 * (subagent-report-hook.ts). Reading only: what to make of it is the caller's.
 */
import fs from 'node:fs';
import path from 'node:path';

/** Lines claiming something is gone, cleaned or never there. */
export const GONE_CLAIM =
  /지웠|지움|지워졌|삭제했|삭제함|삭제됨|삭제 완료|정리했|정리함|치웠|없(다|음|습니다|어요|었|앴)|남지 않|남은 (것|폴더|파일)(이|은)? 없|남기지 않|\b(removed|deleted|cleaned( up)?|no longer (exists?|there)|nothing (is )?left)\b/i;

/** Paths written in a line: a name or path in backticks (one word), or absolute Windows / ./ ../ ones. */
export function pathsIn(line: string): string[] {
  const out = new Set<string>();
  for (const m of line.matchAll(/`([^`\n]+)`/g)) if (!/\s/.test(m[1].trim()) && !m[1].trim().startsWith('-')) out.add(m[1].trim());
  for (const m of line.matchAll(/(?:^|[\s(])([A-Za-z]:[\\/][^\s`'"()]+|\.{1,2}[\\/][^\s`'"()]+)/g)) out.add(m[1]);
  return [...out];
}

/** One `file:line` or `file:start-end` a report cites as evidence. */
export interface Citation {
  /** As written ("src/a.ts:12-30"). */
  text: string;
  file: string;
  start: number;
  end: number;
}

/**
 * A file with an extension, then ":" and a line or a range ("a/b.ts:12", "C:\x\y.md:3-9", "y.md:3~9"). Not inside a URL,
 * not a time ("04:44:05": no extension), and not followed by more digits or another colon.
 */
const CITATION = /(?<![\w:/\\.-])((?:[A-Za-z]:[\\/])?(?:[^\s`'"()<>|*?:\\/[\]]+[\\/])*[^\s`'"()<>|*?:\\/[\]]+\.[A-Za-z][A-Za-z0-9]{0,7}):(\d{1,6})(?:\s*[-~–]\s*(\d{1,6}))?(?![\d:])/g;

/** The `file:line` evidence of a text, each once, in order. A URL's "host:port/…" is not one. */
export function citationsIn(text: string): Citation[] {
  const out = new Map<string, Citation>();
  for (const m of text.matchAll(CITATION)) {
    const before = text.slice(0, m.index).split(/\s/).pop() ?? '';
    if (/:\/\//.test(before + m[0]) || /^(?:https?|www\.)/i.test(before + m[1])) continue;
    const start = Number(m[2]);
    const end = m[3] ? Number(m[3]) : start;
    if (!out.has(m[0])) out.set(m[0], { text: m[0], file: m[1], start, end });
  }
  return [...out.values()];
}

/**
 * What is wrong with a citation, or null when its file is found and has its lines. A bare file name ("stop-guard.ts:39") is
 * looked up by `byName` (the files of that name under the work folder): wrong only when every one found is too short;
 * undefined (not judged) when none is found, or without `byName`.
 */
export function citationProblem(c: Citation, roots: string[], lineCount: (file: string) => number | null = countLines, byName?: (name: string) => string[]): string | null | undefined {
  const absolute = path.isAbsolute(c.file) || /^[A-Za-z]:[\\/]/.test(c.file);
  const bare = !absolute && !/[\\/]/.test(c.file);
  const candidates = absolute ? [c.file] : bare ? (byName?.(c.file) ?? []) : roots.map((r) => path.resolve(r, c.file));
  if (bare && !candidates.length) return undefined;
  let best: { file: string; n: number } | null = null;
  for (const f of candidates) {
    const n = lineCount(f);
    if (n !== null && (!best || n > best.n)) best = { file: f, n };
  }
  if (!best) return `\`${c.text}\`: 파일이 없다${absolute ? '' : `(찾은 곳: ${roots.join(', ')})`}`;
  if (c.start < 1 || c.end < c.start) return `\`${c.text}\`: 줄 번호가 맞지 않는다`;
  if (c.end > best.n) return `\`${c.text}\`: 그 파일은 ${best.n}줄까지만 있다(${best.file})`;
  return null;
}

/** Folders a file index does not walk: packages, git, backups, other worktrees. */
const SKIP_DIRS = new Set(['node_modules', '.git', 'backups', 'worktrees', 'release', 'dist']);

/**
 * Files under a folder by their name (lower case), for looking up a bare file name a report cites. At most `limit` files and
 * `depth` folders down, so a hook stays quick on a large folder.
 */
export function fileIndex(root: string, depth = 8, limit = 20_000): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let n = 0;
  const walk = (dir: string, d: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (n >= limit) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (d < depth && !SKIP_DIRS.has(e.name)) walk(p, d + 1);
      } else if (e.isFile()) {
        n++;
        const k = e.name.toLowerCase();
        out.set(k, [...(out.get(k) ?? []), p]);
      }
    }
  };
  walk(root, 1);
  return out;
}

/** Lines of a file (a last empty line not counted); null when it is not a readable file. */
export function countLines(file: string): number | null {
  try {
    if (!fs.statSync(file).isFile()) return null;
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines.length;
  } catch {
    return null;
  }
}
