/**
 * Attaching and detaching an AI subscription in one command (feature multi-subscription): `node src/cli.ts subscription add
 * <name> --cli <kind> --personal-data <true|false> [--label …] [--config-dir …]` and `subscription remove <name> [--yes]`.
 * The kind (scripts/lib/cli-types.json, usage/cli-types.ts) says what an account of it needs.
 *
 * add, at once: the providers.json entry (personalDataAllowed always written, false when not given), the keys folder's
 * <name>.env (the kind's config-folder variable, one line) and its row in the keys folder's README table, the usage reader's
 * list (this-secretary.local.json usage-poll, only for a kind whose usage can be read and only when the list is saved), the
 * usage guard in the account's config folder (a Claude kind); last, the login command the person runs.
 *
 * remove: without --yes only lists what it would remove. What: the providers.json entry (stops when it is the default), the
 * key file and its README row, the usage reader's list, the account's usage files in ~/.secretary/usage (kept when another
 * provider logs in as the same account), the account's running server window and its log folder logs/server-<x>, the provider's records in
 * state/worker-sessions.json and state/run-job-sessions.json, a desktop shortcut that starts the server with -Provider <name>.
 * The account's config folder (.claude-<x>, its transcripts and login) is kept. Places in other workspaces that name the key
 * file are listed, not changed. When a person or the secretary removed a provider step by step, some of these were missed; this finds them all.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PROJECT_ROOT, WORKSPACE_ROOT } from '../core/config.ts';
import { scriptPath, secretaryLogDir, secretaryStateDir, USAGE_DIR } from '../core/paths.ts';
import { keyFileConfigDir, keysDir as defaultKeysDir } from '../core/provider-accounts.ts';
import { listProcessesSync } from '../core/windows-process.ts';
import { thisSecretaryFile, writeThisSecretary } from '../core/this-secretary.ts';
import { CLI, FEATURE } from '../core/names.ts';
import { readCliTypes, type CliType } from './cli-types.ts';
import { usageKey } from './usage-files.ts';

/** Account a, the chat account: never added or removed by this. */
const CHAT_ACCOUNT = 'subscription';
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const USAGE_SECTION = FEATURE.usagePoll;

export interface SubscriptionDeps {
  root?: string;
  keysDir?: string;
  usageDir?: string;
  logDir?: string;
  stateDir?: string;
  workspaceRoot?: string;
  desktopDirs?: string[];
  home?: string;
  now?: Date;
  types?: Record<string, CliType>;
  /** Installs the usage guard into a config folder; returns what it printed. */
  installGuard?: (configDir: string, root: string) => string;
  /** The PIDs of the server windows (remote-server.ps1 -Provider <name>) of this copy that are running. */
  findServerPids?: (name: string, root: string) => number[];
  /** Stops a process and its children. */
  stopPid?: (pid: number) => void;
}

/** This copy's remote-server.ps1 windows started with -Provider <name> (scripts/remote-server/server-lib.ps1 reads the same). */
function runningServerPids(name: string, root: string): number[] {
  if (process.platform !== 'win32') return [];
  const procs = listProcessesSync("Name='powershell.exe' OR Name='pwsh.exe'") ?? [];
  const script = path.win32.join(root, 'scripts').toLowerCase();
  const re = new RegExp(`-Provider\\s+"?${name.replace(/[-.]/g, '\\$&')}(?![\\w.-])`, 'i');
  return procs.filter((p) => { const c = p.cmd?.toLowerCase() ?? ''; return c.includes(script) && c.includes('remote-server.ps1') && re.test(p.cmd ?? ''); }).map((p) => p.pid);
}

function killTree(pid: number): void {
  spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' });
}

interface Resolved {
  root: string;
  keys: string;
  usageDir: string;
  logDir: string;
  stateDir: string;
  workspaceRoot: string;
  desktopDirs: string[];
  home: string;
  now: Date;
  types: Record<string, CliType>;
  installGuard: (configDir: string, root: string) => string;
  findServerPids: (name: string, root: string) => number[];
  stopPid: (pid: number) => void;
}

function defaultDesktops(home: string): string[] {
  const dirs = [path.join(home, 'Desktop')];
  if (process.env.OneDrive) dirs.push(path.join(process.env.OneDrive, 'Desktop'));
  if (process.env.PUBLIC) dirs.push(path.join(process.env.PUBLIC, 'Desktop'));
  return dirs;
}

/** The real installer (scripts/usage/install-usage-guard.mjs) run with CLAUDE_CONFIG_DIR set to the account's folder. */
function runInstallGuard(configDir: string, root: string): string {
  const r = spawnSync(process.execPath, ['--no-warnings', scriptPath('installUsageGuard', root)], {
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
  });
  if (r.status !== 0) throw new Error(`정지 장치 설치 실패: ${(r.stderr || r.stdout || '').trim().split(/\r?\n/).pop()}`);
  return r.stdout.trim();
}

function resolve(d: SubscriptionDeps): Resolved {
  const root = d.root ?? PROJECT_ROOT;
  const home = d.home ?? os.homedir();
  return {
    root,
    keys: d.keysDir ?? defaultKeysDir(),
    usageDir: d.usageDir ?? USAGE_DIR,
    logDir: d.logDir ?? secretaryLogDir(root),
    stateDir: d.stateDir ?? secretaryStateDir(root),
    workspaceRoot: d.workspaceRoot ?? WORKSPACE_ROOT,
    desktopDirs: d.desktopDirs ?? defaultDesktops(home),
    home,
    now: d.now ?? new Date(),
    types: d.types ?? readCliTypes(),
    installGuard: d.installGuard ?? runInstallGuard,
    findServerPids: d.findServerPids ?? runningServerPids,
    stopPid: d.stopPid ?? killTree,
  };
}

interface ProvidersFile {
  default?: string;
  providers: Record<string, Record<string, unknown>>;
}

function readProvidersFile(root: string): ProvidersFile {
  const file = scriptPath('providers', root);
  const v = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')) as ProvidersFile;
  if (!v || typeof v.providers !== 'object') throw new Error(`providers.json에 providers가 없어요: ${file}`);
  return v;
}

function writeProvidersFile(root: string, v: ProvidersFile): void {
  fs.writeFileSync(scriptPath('providers', root), JSON.stringify(v, null, 2) + '\n');
}

/** The account part of a name: subscription-c → c (the server's log folder server-<x> and its window are named by it). */
export const accountPart = (name: string) => name.replace(/^subscription-/, '');

/** A path under the user folder written as %USERPROFILE%\… (the texts in git never hold this PC's user name). */
function homeRelative(p: string, home: string): string {
  const rel = path.relative(home, p);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `%USERPROFILE%\\${rel}` : p;
}

// ---- keys folder README ------------------------------------------------------------------------

const README_HEAD = [
  '# 키 폴더 목록',
  '',
  `값은 적지 않는다. 공급자 키(\`<공급자이름>.env\`)는 비서가 \`node src/cli.ts ${CLI.subscription} add\`로 만든다.`,
  '',
  '| 파일 | 계정 | 쓰는 곳 |',
  '|---|---|---|',
];

const rowStart = (name: string) => `| \`${name}.env\` |`;

/** The README with the row added after the table's last row (a new README when there is none). */
function readmeWithRow(text: string | null, row: string): string {
  if (text === null) return [...README_HEAD, row, ''].join('\n');
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let last = -1;
  lines.forEach((l, i) => {
    if (l.startsWith('|')) last = i;
  });
  if (last < 0) return text.replace(/\s*$/, '') + nl + nl + ['| 파일 | 계정 | 쓰는 곳 |', '|---|---|---|', row].join(nl) + nl;
  lines.splice(last + 1, 0, row);
  return lines.join(nl);
}

const readText = (file: string): string | null => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

// ---- usage reader's list ------------------------------------------------------------------------

/** The saved usage-poll list, or null when none is saved (the reader then takes every readable provider set up here). */
function savedUsageList(root: string): { section: Record<string, unknown>; providers: string[] } | null {
  const text = readText(thisSecretaryFile(root));
  if (text === null) return null;
  const all = JSON.parse(text.replace(/^﻿/, '')) as Record<string, unknown>;
  const section = all[USAGE_SECTION];
  if (!section || typeof section !== 'object' || !Array.isArray((section as { providers?: unknown }).providers)) return null;
  return { section: section as Record<string, unknown>, providers: ((section as { providers: unknown[] }).providers).filter((x): x is string => typeof x === 'string') };
}

// ---- add ----------------------------------------------------------------------------------------

export interface AddOptions {
  cli: string;
  /** personalDataAllowed: undefined is written as false. */
  personalData?: boolean;
  label?: string;
  configDir?: string;
}

export function subscriptionAdd(name: string, o: AddOptions, d: SubscriptionDeps = {}): string[] {
  const r = resolve(d);
  if (!NAME.test(name)) throw new Error(`공급자 이름은 영어 소문자·숫자와 -만 써요(예: subscription-c): ${name}`);
  if (name === CHAT_ACCOUNT || name === 'auto') throw new Error(`'${name}'은 붙이거나 뗄 수 없는 이름이에요.`);
  const def = r.types[o.cli];
  if (!def) throw new Error(`AI 종류가 없어요: ${o.cli} (있는 종류: ${Object.keys(r.types).join(', ')}, scripts/lib/cli-types.json)`);
  const cfg = readProvidersFile(r.root);
  if (cfg.providers[name]) throw new Error(`이미 있는 공급자예요: ${name} (providers.json). 다시 붙이려면 먼저 subscription remove로 떼요.`);
  if (!def.multiAccount) {
    const same = Object.entries(cfg.providers).find(([, p]) => p.type === o.cli);
    if (same) throw new Error(`${def.label}은 한 PC에 계정 하나만 쓸 수 있어요(cli-types.json multiAccount false). 이미 있는 공급자: ${same[0]}`);
  }
  const out: string[] = [];
  const keyFile = path.join(r.keys, `${name}.env`);
  let configDir: string | null = null;
  if (def.configDirEnv) {
    if (fs.existsSync(keyFile)) throw new Error(`키 파일이 이미 있어요: ${keyFile} (덮어쓰지 않아요)`);
    configDir = path.resolve(o.configDir ?? path.join(r.home, (def.configDirName ?? `.${o.cli}-{x}`).replace('{x}', accountPart(name))));
  } else if (o.configDir) {
    throw new Error(`${def.label}은 설정 폴더를 따로 둘 수 없어요(cli-types.json configDirEnv 없음).`);
  }
  const personal = o.personalData === true;
  if (o.personalData === undefined) out.push('개인정보 허용 값을 받지 않아 false로 적었어요(--personal-data true|false).');

  // providers.json
  const entry: Record<string, unknown> = { type: o.cli, personalDataAllowed: personal, usage: def.usage, ...(def.providerDefaults ?? {}) };
  if (o.label) entry.label = o.label;
  const date = r.now.toISOString().slice(0, 10);
  entry.note = `${def.label}, ${date} subscription add로 붙임.` + (configDir ? ` 키: <키 폴더>/${name}.env (${def.configDirEnv}=${homeRelative(configDir, r.home)}).` : ' 로그인은 이 PC 기본 로그인 하나.');
  cfg.providers[name] = entry;
  writeProvidersFile(r.root, cfg);
  out.push(`providers.json: ${name} 항목을 넣었어요(type ${o.cli}, personalDataAllowed ${personal}, usage ${def.usage}).`);

  // key file, config folder, README row
  if (configDir && def.configDirEnv) {
    fs.mkdirSync(r.keys, { recursive: true });
    fs.writeFileSync(keyFile, `${def.configDirEnv}=${configDir}\n`);
    out.push(`키 파일: ${keyFile} (${def.configDirEnv} 한 줄)`);
    const existed = fs.existsSync(configDir) && fs.readdirSync(configDir).length > 0;
    fs.mkdirSync(configDir, { recursive: true });
    out.push(`설정 폴더: ${configDir}${existed ? ' (이미 있는 폴더를 그대로 써요)' : ' (새로 만듦)'}`);
    const readme = path.join(r.keys, 'README.md');
    const text = readText(readme);
    if (text?.split(/\r?\n/).some((l) => l.startsWith(rowStart(name)))) out.push(`키 폴더 README: ${name}.env 줄이 이미 있어 두었어요.`);
    else {
      fs.writeFileSync(readme, readmeWithRow(text, `${rowStart(name)} ${o.label ?? def.label} | 비서 공급자 ${name} (providers.json, subscription add) |`));
      out.push(`키 폴더 README: ${name}.env 줄을 넣었어요.`);
    }
  }

  // usage reader's list
  if (def.usage === 'none') out.push(`사용량 조회: ${def.label}은 조회할 방법이 없어 목록에 넣지 않았어요(auto 고르기에서도 빠져요).`);
  else {
    const saved = savedUsageList(r.root);
    if (!saved) out.push('사용량 조회: 고른 목록이 없어(조회할 수 있는 공급자를 모두 조회) 따로 넣지 않았어요.');
    else if (saved.providers.includes(name)) out.push('사용량 조회: 이미 목록에 있어요.');
    else {
      writeThisSecretary(USAGE_SECTION, { ...saved.section, providers: [...saved.providers, name] }, r.root);
      out.push(`사용량 조회: this-secretary.local.json ${USAGE_SECTION} 목록에 넣었어요.`);
    }
  }

  // usage guard
  if (def.usageGuard && configDir) {
    const printed = r.installGuard(configDir, r.root);
    out.push(`정지 장치: ${printed.split(/\r?\n/).filter(Boolean).join(' / ')}`);
  }

  // login, by the person
  const login = def.configDirEnv && configDir
    ? `$env:${def.configDirEnv}="${configDir}"; ${def.loginCommand}; Remove-Item env:${def.configDirEnv}`
    : def.loginCommand;
  out.push(`사용자가 할 일(이 PC의 일반 PowerShell에서 그 계정으로 로그인): ${login}`);
  // A new Claude config folder trusts no folder and has not said yes to Remote Control: the hidden secretary server of this
  // account would stop at those questions and restart forever. One run in the secretary folder answers them once.
  if (o.cli === 'claude-subscription' && def.configDirEnv && configDir) {
    out.push(
      `사용자가 할 일 2(로그인 뒤, 이 계정으로 비서 서버를 띄울 때만 한 번): Set-Location "${r.root}"; $env:${def.configDirEnv}="${configDir}"; claude remote-control --spawn=same-dir; Remove-Item env:${def.configDirEnv}` +
        ` — 폴더 신뢰 창과 'Enable Remote Control? (y/n)'에 동의하고, 서버 안내 글이 뜨면 Ctrl+C로 끈다`,
    );
  }
  return out;
}

// ---- remove -------------------------------------------------------------------------------------

/** One place remove looks at: what it is, and how to remove it (none when there is nothing there). */
interface Place {
  what: string;
  remove?: () => void;
}

/**
 * Opens <file>.lock alone (no sharing), the same lock the PowerShell scripts take around a state file
 * (common.ps1 Invoke-WithFileLock: FileShare.None). libuv's UV_FS_O_EXLOCK (0x10000000) opens with no sharing on Windows.
 */
function withFileLock<T>(file: string, body: () => T, timeoutMs = 30000): T {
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

/** Rewrites a JSON state file under its lock, through a temp file swapped in (common.ps1 Update-JsonStateFile does the same). */
function updateStateFile(file: string, change: (s: Record<string, unknown>) => void): void {
  withFileLock(file, () => {
    const text = readText(file);
    if (text === null) return;
    const s = JSON.parse(text.replace(/^﻿/, '')) as Record<string, unknown>;
    change(s);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
    fs.renameSync(tmp, file);
  });
}

function readState(file: string): Record<string, unknown> {
  const text = readText(file);
  if (text === null) return {};
  try {
    return JSON.parse(text.replace(/^﻿/, '')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Whether a .lnk file starts the server for this provider: its arguments (stored as UTF-16 or ANSI text) hold -Provider <name>. */
function shortcutFor(file: string, name: string): boolean {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return false;
  }
  const re = new RegExp(`-Provider\\s+"?${name.replace(/[-.]/g, '\\$&')}(?![\\w.-])`, 'i');
  // The UTF-16 text may start at an odd byte: read it from both.
  return re.test(buf.toString('utf16le')) || re.test(buf.subarray(1).toString('utf16le')) || re.test(buf.toString('latin1'));
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', '.next', 'dist', 'build', 'memory-eval']);
/** Inside a workspace's output folder only products is still used; records, research, eval and copies (repo) are old records. */
const OUTPUT_KEEP = new Set(['products']);
/** A built release copy has this file at its top; its text is a copy of this secretary's own, not a place that uses the key. */
const RELEASE_MARK = 'release-files.json';
const MAX_SCAN_BYTES = 1024 * 1024;

/**
 * Files under the workspaces folder whose text names the key file (<name>.env), with the first line that does.
 * Only places still in use: a workspace's output folder is entered only at products, so old records do not fill the list
 * and slow the preview.
 */
export function keyFileMentions(workspaceRoot: string, name: string, limit = 50): string[] {
  const needle = `${name}.env`;
  const hits: string[] = [];
  const walk = (dir: string, inOutput = false) => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (hits.length >= limit) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        if (inOutput && !OUTPUT_KEEP.has(e.name)) continue;
        if (fs.existsSync(path.join(p, RELEASE_MARK))) continue;
        walk(p, e.name === 'output' && !inOutput);
        continue;
      }
      if (!e.isFile()) continue;
      try {
        if (fs.statSync(p).size > MAX_SCAN_BYTES) continue;
        const buf = fs.readFileSync(p);
        if (buf.includes(0)) continue;
        const text = buf.toString('utf8');
        const i = text.indexOf(needle);
        if (i < 0) continue;
        const line = text.slice(0, i).split('\n').length;
        hits.push(`${p}:${line}`);
      } catch {}
    }
  };
  walk(workspaceRoot);
  return hits;
}

export interface RemoveResult {
  lines: string[];
  /** Removing would stop (the provider is the default, or the chat account). */
  blocked: boolean;
}

export function subscriptionRemove(name: string, yes: boolean, d: SubscriptionDeps = {}): RemoveResult {
  const r = resolve(d);
  if (name === CHAT_ACCOUNT || name === 'auto') throw new Error(`'${name}'은 뗄 수 없는 이름이에요(계정 a는 비서 대화용).`);
  if (!NAME.test(name)) throw new Error(`공급자 이름이 아니에요: ${name}`);
  const cfg = readProvidersFile(r.root);
  const entry = cfg.providers[name];
  const lines: string[] = [];
  let blocked = false;
  if (cfg.default === name) {
    blocked = true;
    lines.push(`멈춤: providers.json의 default가 ${name}이에요. default를 다른 공급자(예: subscription)로 바꾼 뒤 다시 돌려요.`);
  }

  const places: Place[] = [];
  const keyFile = path.join(r.keys, `${name}.env`);
  // Read before anything is removed: the usage files are named by the login the key file points to.
  const configDir = keyFileConfigDir(keyFile) ?? null;
  const key = entry ? usageKey(name, { root: r.root, keysDir: r.keys, clean: true }) : null;

  if (entry) places.push({ what: `providers.json 항목 ${name} (type ${String(entry.type)})`, remove: () => { const c = readProvidersFile(r.root); delete c.providers[name]; writeProvidersFile(r.root, c); } });
  if (fs.existsSync(keyFile)) places.push({ what: `키 파일 ${keyFile}`, remove: () => fs.rmSync(keyFile) });
  const readme = path.join(r.keys, 'README.md');
  const readmeText = readText(readme);
  if (readmeText?.split(/\r?\n/).some((l) => l.startsWith(rowStart(name)))) {
    places.push({
      what: `키 폴더 README의 ${name}.env 줄`,
      remove: () => {
        const t = readText(readme) ?? '';
        const nl = t.includes('\r\n') ? '\r\n' : '\n';
        fs.writeFileSync(readme, t.split(/\r?\n/).filter((l) => !l.startsWith(rowStart(name))).join(nl));
      },
    });
  }
  const saved = savedUsageList(r.root);
  if (saved?.providers.includes(name)) {
    places.push({ what: `사용량 조회 목록(this-secretary.local.json ${USAGE_SECTION})의 ${name}`, remove: () => writeThisSecretary(USAGE_SECTION, { ...saved.section, providers: saved.providers.filter((p) => p !== name) }, r.root) });
  }
  if (key) {
    // Another provider on the same login shares these files: keep them then.
    const shared = Object.keys(cfg.providers).filter((p) => p !== name && usageKey(p, { root: r.root, keysDir: r.keys, clean: true }) === key);
    const files = [`${key}.json`, `${key}.refresh`, `${key}.fail`, `usage-guard-override-${key}.json`].map((f) => path.join(r.usageDir, f)).filter((f) => fs.existsSync(f));
    if (files.length && shared.length) lines.push(`지우지 않음: 사용량 파일 ${files.length}개(${key}.*)는 ${shared.join(', ')}도 같은 로그인이라 둬요.`);
    else for (const f of files) places.push({ what: `사용량 파일 ${f}`, remove: () => fs.rmSync(f) });
  }
  const serverLogs = path.join(r.logDir, `server-${accountPart(name)}`);
  // A server that ever ran left its log folder: only then look for its window (a process query takes a moment). Its window
  // would otherwise keep serving the removed account until the PC restarts; a forced stop is fine, the account is going.
  if (fs.existsSync(serverLogs)) {
    for (const pid of r.findServerPids(name, r.root)) places.push({ what: `돌고 있는 비서-${accountPart(name)} 서버 창(PID ${pid}) 끄기`, remove: () => r.stopPid(pid) });
    places.push({ what: `비서 서버 기록 폴더 ${serverLogs}`, remove: () => fs.rmSync(serverLogs, { recursive: true, force: true }) });
  }

  const workerFile = path.join(r.stateDir, 'worker-sessions.json');
  const workerIds = Object.entries(readState(workerFile)).filter(([, v]) => (v as { provider?: unknown })?.provider === name).map(([k]) => k);
  if (workerIds.length) {
    places.push({ what: `업무 세션 기록 ${workerIds.length}건(state/worker-sessions.json: ${workerIds.join(', ')})`, remove: () => updateStateFile(workerFile, (s) => { for (const [k, v] of Object.entries(s)) if ((v as { provider?: unknown })?.provider === name) delete s[k]; }) });
  }
  const runJobFile = path.join(r.stateDir, 'run-job-sessions.json');
  const runJobKeys = Object.keys(readState(runJobFile)).filter((k) => k.startsWith(`${name}|`));
  if (runJobKeys.length) {
    places.push({ what: `run-job 재사용 세션 기록 ${runJobKeys.length}건(state/run-job-sessions.json, ${name}|…)`, remove: () => updateStateFile(runJobFile, (s) => { for (const k of Object.keys(s)) if (k.startsWith(`${name}|`)) delete s[k]; }) });
  }
  for (const dir of r.desktopDirs) {
    let ents: string[] = [];
    try {
      ents = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.lnk'));
    } catch {}
    for (const f of ents) {
      const p = path.join(dir, f);
      if (shortcutFor(p, name)) places.push({ what: `바탕화면 바로가기 ${p}`, remove: () => fs.rmSync(p) });
    }
  }

  if (!entry && !places.length) lines.push(`${name}: 지울 것이 없어요(providers.json에도 없음).`);
  lines.push(yes && !blocked ? '지운 곳:' : '지울 곳(미리보기, --yes를 붙여야 지워요):');
  if (!places.length) lines.push('- 없음');
  for (const p of places) {
    if (yes && !blocked) p.remove?.();
    lines.push(`- ${p.what}`);
  }
  lines.push(configDir ? `지우지 않음: 계정 설정 폴더 ${configDir} (대화 기록·로그인이 들어 있어 그대로 둬요)` : '지우지 않음: 계정 설정 폴더(키 파일에 적힌 곳이 없음)');
  const mentions = keyFileMentions(r.workspaceRoot, name);
  lines.push(mentions.length ? `다른 공간에서 ${name}.env를 부르는 곳(고치지 않았어요, ${mentions.length}곳${mentions.length >= 50 ? ' 이상' : ''}):` : `다른 공간에서 ${name}.env를 부르는 곳: 없음`);
  for (const m of mentions) lines.push(`- ${m}`);
  return { lines, blocked };
}
