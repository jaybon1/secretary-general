// An example of a regular job's program step (src/idle/regular-jobs.ts): no model, a short look whether there is
// anything new. It lists the files in a folder (not its subfolders) and tells the ones it has not seen before.
//
//   node {secretary}/scripts/idle/new-files-check.mjs --folder <folder> [--to-model]
//
// The first run only remembers what is there (nothing is told). Later runs print one JSON line when files came:
// {"title": "새 파일 N개", "report": "<names>"} (a report for the secretary), or with --to-model {"model": "<names and
// where>"} (the model step handles them). Nothing new: no line. What it has seen is kept in the folder the runner gives
// (SECRETARY_REGULAR_JOB_STATE, else beside this script's working folder as .new-files-check.json).
// Register it: node src/cli.ts regular-job add inbox-watch --every 60 --command node
//   --arg "{secretary}/scripts/idle/new-files-check.mjs" --arg --folder --arg "<folder>" --title "받은 파일 확인"
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const at = args.indexOf('--folder');
const folder = at >= 0 ? args[at + 1] : undefined;
if (!folder) {
  console.error('usage: new-files-check.mjs --folder <folder> [--to-model]');
  process.exit(2);
}
const toModel = args.includes('--to-model');
const stateDir = process.env.SECRETARY_REGULAR_JOB_STATE || process.cwd();
const stateFile = path.join(stateDir, '.new-files-check.json');

let names;
try {
  names = fs
    .readdirSync(folder, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .sort();
} catch (err) {
  console.error(`폴더를 못 읽음: ${folder} (${err.message})`);
  process.exit(1);
}

let seen = null;
try {
  const v = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  if (v && v.folder === path.resolve(folder) && Array.isArray(v.names)) seen = new Set(v.names);
} catch {}

fs.mkdirSync(stateDir, { recursive: true });
fs.writeFileSync(stateFile, JSON.stringify({ folder: path.resolve(folder), names }));
if (!seen) process.exit(0);
const fresh = names.filter((n) => !seen.has(n));
if (!fresh.length) process.exit(0);
const list = fresh.map((n) => `- ${n}`).join('\n');
console.log(JSON.stringify(toModel ? { model: `폴더 ${path.resolve(folder)}에 새 파일 ${fresh.length}개:\n${list}` } : { title: `새 파일 ${fresh.length}개`, report: `${path.resolve(folder)}\n${list}` }));
