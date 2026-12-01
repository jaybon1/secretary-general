/**
 * A copy of a staff member's Claude Code transcripts in its own folder (workspaces/_staff/<name>/transcripts/), kept
 * after Claude Code removes the originals: it deletes <config>/projects/<folder>/*.jsonl once they are older than
 * cleanupPeriodDays (30 days unless set). A run's tool calls and verdicts stay readable after that (to look back at
 * what a consolidation did, or to make a test case from it).
 *
 * Copied: each <session>.jsonl and its <session>/ folder (tool-results, subagents) from every account's config folder
 * (core/provider-accounts.ts accountConfigDirs). A file is copied when the copy is missing, of another size, or older;
 * nothing in the archive is removed (a run is about 2 MB, a year of daily runs under 1 GB).
 *
 * The consolidation copies after each run (memory/consolidate-run.ts). For the records already there:
 * `node src/staff/transcript-archive.ts [--staff memory-consolidation] [--dry-run]`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountConfigDirs } from '../core/provider-accounts.ts';
import { projectFolderName } from '../core/transcript.ts';
import { STAFF } from '../core/names.ts';
import { readStaff, staffFolder, type StaffConfig } from './staff.ts';

/** The archive folder inside the staff member's folder. */
export const TRANSCRIPT_ARCHIVE = 'transcripts';

export const transcriptArchiveDir = (w: Pick<StaffConfig, 'name'>) => path.join(staffFolder(w), TRANSCRIPT_ARCHIVE);

/** The folders Claude Code writes this staff member's transcripts to, one per account config folder (those that exist). */
export function staffTranscriptDirs(w: Pick<StaffConfig, 'name'>, configDirs = accountConfigDirs()): string[] {
  const name = projectFolderName(staffFolder(w));
  return configDirs.map((d) => path.join(d, 'projects', name)).filter((d) => fs.existsSync(d));
}

export interface ArchiveResult {
  /** Files copied (new or changed), as paths relative to the archive. */
  copied: string[];
  /** Files already the same in the archive. */
  same: number;
  bytes: number;
  errors: string[];
}

const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function needsCopy(src: fs.Stats, dest: string): boolean {
  try {
    const d = fs.statSync(dest);
    // The copy keeps the original's time, to the millisecond at best: a second apart is a newer original.
    return d.size !== src.size || d.mtimeMs + 1000 < src.mtimeMs;
  } catch {
    return true;
  }
}

function copyTree(from: string, to: string, rel: string, out: ArchiveResult, dryRun: boolean): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(from, { withFileTypes: true });
  } catch (err) {
    out.errors.push(`${from}: ${(err as Error).message}`);
    return;
  }
  for (const e of entries) {
    const src = path.join(from, e.name);
    const dest = path.join(to, e.name);
    const r = rel ? `${rel}/${e.name}` : e.name;
    // At the top only the session records (<uuid>.jsonl) and their folders (<uuid>/): not memory/ or other things Claude Code puts there.
    if (!rel && !SESSION.test(e.name.replace(/\.jsonl$/, ''))) continue;
    if (e.isDirectory()) {
      copyTree(src, dest, r, out, dryRun);
      continue;
    }
    if (!rel && !e.name.endsWith('.jsonl')) continue;
    try {
      const st = fs.statSync(src);
      if (!needsCopy(st, dest)) {
        out.same++;
        continue;
      }
      if (!dryRun) {
        fs.mkdirSync(to, { recursive: true });
        fs.copyFileSync(src, dest);
        fs.utimesSync(dest, st.atime, st.mtime);
      }
      out.copied.push(r);
      out.bytes += st.size;
    } catch (err) {
      out.errors.push(`${src}: ${(err as Error).message}`);
    }
  }
}

/**
 * Copies the staff member's transcripts into its archive (only the session records and their folders). `sources`:
 * the transcript folders (default: every account's); `dest`: the archive (default: transcripts/ in its folder).
 */
export function archiveStaffTranscripts(
  w: Pick<StaffConfig, 'name'>,
  o: { dryRun?: boolean; sources?: string[]; dest?: string } = {},
): ArchiveResult {
  const out: ArchiveResult = { copied: [], same: 0, bytes: 0, errors: [] };
  const dest = o.dest ?? transcriptArchiveDir(w);
  for (const src of o.sources ?? staffTranscriptDirs(w)) copyTree(src, dest, '', out, o.dryRun ?? false);
  return out;
}

function main(argv: string[]): void {
  const at = argv.indexOf('--staff');
  const name = at >= 0 ? argv[at + 1] : STAFF.memoryConsolidation;
  if (!name) throw new Error('--staff 뒤에 담당 이름이 없음');
  const w = readStaff(name);
  const dryRun = argv.includes('--dry-run');
  const r = archiveStaffTranscripts(w, { dryRun });
  const mb = (r.bytes / 1024 / 1024).toFixed(1);
  console.log(`${dryRun ? '복사할 것(시험)' : '복사함'}: 파일 ${r.copied.length}개 · ${mb}MB · 이미 같음 ${r.same}개 → ${transcriptArchiveDir(w)}`);
  for (const e of r.errors) console.log(`못 함: ${e}`);
  if (r.errors.length) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
  }
}
