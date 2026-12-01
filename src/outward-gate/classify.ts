/**
 * 도구 호출 하나가 바깥 일(되돌릴 수 없는 일)인지, 그렇다면 어느 갈래이고 대상이 무엇인지 읽는다(사용자 결정 2026-12-01). 훅
 * (hook.ts)이 이것으로 먼저 거르고, 바깥 일일 때만 DB를 연다. 명령 글만 보는 실수 막기다: 스크립트 안에서 만든 요청, 브라우저 화면 안의
 * 확인창 버튼처럼 명령 글에 없는 것은 못 본다(그래서 규칙 글에 "확인창이 뜨면 누르지 말고 멈추고 묻는다"를 함께 둔다).
 *
 * 바깥 일로 보는 것:
 * - MCP 도구: 도구 이름에 send·reply·post·publish·upload·delete·pay 같은 말이 든 것(get·list·read 같은 읽기 말로 시작하면 아님).
 *   비서 자신의 도구(secretary 서버)와 같은 사용자의 다른 Claude Code 세션에 보내는 도구(claude-code-remote 서버)는 바깥이 아니라 뺀다.
 *   일정 넣기·고치기(create_event·update_event)는 이름에 그런 말이 없어 걸리지 않는다(규칙상 자동).
 *   대상: 받는 주소·채널·저장소·주소 칸 같은 인자.
 * - Bash·PowerShell: git push(대상: 원격 저장소 주소), gh api 쓰기 요청(-X POST/PATCH/PUT/DELETE, -f/-F 몸이 있는 기본 POST, graphql은
 *   mutation만. 대상: 주소의 저장소)과 gh issue·pr·release 등의 만들기·댓글·고치기·합치기·지우기, curl·wget·Invoke-RestMethod 쓰기 요청
 *   (대상: 도메인, 이 PC 안(localhost)은 아님), 패키지·이미지 게시(npm publish, docker push 등)와 배포 명령,
 *   이 PC 설정이 더한 명령(가짜 보내기 같은 시험 도구, settings.ts).
 * - Ego Lite 스크립트(ego-browser nodejs, 스크립트 파일도 읽는다) 가운데 보내기·발송·전송·게시·등록·결제·삭제·send·submit·post·publish·
 *   pay·delete 버튼을 누르는 줄. 대상은 확실히 읽을 수 없어 비워 둔다(대상이 적힌 규칙에는 맞지 않는다).
 * 읽기(GET, git fetch·pull, 페이지 읽기)는 바깥 일이 아니다.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { OutwardKind } from '../store/outward-kinds.ts';
import { normalizeTarget } from './rules.ts';

export interface Outward {
  kind: OutwardKind;
  /** Normalized targets; empty when none could be read for sure. */
  targets: string[];
  /** What it is, in a short line for the refusal ("git push origin", "Ego Lite 스크립트의 보내기 버튼 누르기"). */
  what: string;
}

/** A command this PC adds to the list (this-secretary.local.json, settings.ts): a test tool that only pretends to send. */
export interface ExtraCommand {
  /** A piece of the command line that names it (case aside), e.g. "fake-send.mjs". */
  match: string;
  kind: OutwardKind;
  /** The option whose value is the target, e.g. "--to" (several, or comma-separated values: several targets). */
  targetArg?: string;
}

export interface ClassifyDeps {
  cwd?: string;
  extra?: ExtraCommand[];
  /** A script file's text (Ego Lite scripts handed as a file); null when it cannot be read. */
  readText?: (file: string) => string | null;
  /** The URL of a git remote in a folder (remote null: the one a plain `git push` goes to); null when it cannot be read. */
  remoteUrl?: (dir: string, remote: string | null) => string | null;
}

// ---- MCP tools ----

const MCP_KIND: Record<string, OutwardKind> = {
  send: '보내기', reply: '보내기', forward: '보내기', respond: '보내기',
  post: '게시', publish: '게시', tweet: '게시', comment: '게시', share: '게시',
  upload: '올리기', push: '올리기',
  delete: '지우기', remove: '지우기', trash: '지우기', destroy: '지우기', purge: '지우기', erase: '지우기',
  pay: '결제', payment: '결제', purchase: '결제', checkout: '결제', buy: '결제', charge: '결제',
};
const READ_VERBS = new Set(['get', 'list', 'read', 'search', 'find', 'fetch', 'query', 'view', 'show', 'describe', 'count', 'check', 'preview', 'lookup', 'download', 'inspect', 'browse']);
/** The secretary's own tools and messages to its other sessions stay on this PC's side. */
const NOT_OUTSIDE_SERVERS = new Set(['secretary', 'claude-code-remote']);

/** Words of an identifier: split at _ - . and camelCase, lower case. */
const words = (s: string): string[] =>
  s
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());

const TARGET_KEYS = ['to', 'recipient', 'recipients', 'cc', 'bcc', 'email', 'emails', 'address', 'addresses', 'attendees', 'channel', 'channelid', 'chatid', 'conversationid', 'userid', 'username', 'url', 'domain', 'calendarid'];

function valuesOf(v: unknown): string[] {
  if (typeof v === 'string') return v.split(/[,;]/).map((x) => x.trim()).filter(Boolean);
  if (typeof v === 'number') return [String(v)];
  if (Array.isArray(v)) return v.flatMap(valuesOf);
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    for (const k of ['email', 'address', 'id', 'name']) if (typeof o[k] === 'string') return [o[k] as string];
  }
  return [];
}

/** A URL's host (a target names the domain); anything else as it is, normalized. */
function targetOf(raw: string): string {
  const t = normalizeTarget(raw);
  return /^[a-z][\w+.-]*:\/\//i.test(raw.trim()) ? t.split('/')[0] : t;
}

function mcpOutward(toolName: string, input: Record<string, unknown>): Outward[] {
  const m = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (!m || NOT_OUTSIDE_SERVERS.has(m[1])) return [];
  const ws = words(m[2]);
  if (!ws.length || READ_VERBS.has(ws[0])) return [];
  const kind = ws.map((w) => MCP_KIND[w]).find(Boolean);
  if (!kind) return [];
  const targets: string[] = [];
  const keyed = Object.entries(input ?? {}).map(([k, v]) => [k.toLowerCase().replace(/[_-]/g, ''), v] as const);
  for (const want of TARGET_KEYS) for (const [k, v] of keyed) if (k === want) targets.push(...valuesOf(v).map(targetOf));
  const owner = keyed.find(([k]) => k === 'owner')?.[1];
  const repo = keyed.find(([k]) => k === 'repo' || k === 'repository')?.[1];
  if (typeof repo === 'string') targets.push(normalizeTarget(typeof owner === 'string' && !repo.includes('/') ? `${/github/i.test(m[1]) ? 'github.com/' : ''}${owner}/${repo}` : repo));
  return [{ kind, targets: [...new Set(targets.filter(Boolean))], what: `MCP 도구 ${toolName}` }];
}

// ---- shell commands ----

/**
 * A command line cut into its commands (split at unquoted ; && || | & and new lines), each a list of words with their
 * quotes taken off. A redirect like 2>&1 stays in its word; a & at the start of a command is PowerShell's call operator.
 */
export function shellCommands(cmd: string): string[][] {
  const out: string[][] = [];
  let words: string[] = [];
  let cur = '';
  let has = false;
  let quote: '"' | "'" | null = null;
  const endWord = () => {
    if (has) words.push(cur);
    cur = '';
    has = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
  };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      endCommand();
      continue;
    }
    if (ch === '|') {
      if (cmd[i + 1] === '|') i++;
      endCommand();
      continue;
    }
    if (ch === '&') {
      if (cmd[i + 1] === '&') {
        i++;
        endCommand();
      } else if (cur.endsWith('>') || cmd[i + 1] === '>') {
        cur += ch;
        has = true;
      } else if (!words.length && !has) {
        // PowerShell's call operator.
      } else endCommand();
      continue;
    }
    if (/\s/.test(ch)) {
      endWord();
      continue;
    }
    cur += ch;
    has = true;
  }
  endCommand();
  return out;
}

/** A program word as compared: its file name, lower case, without .exe/.cmd/.bat/.ps1. */
const prog = (w: string) => (w.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
const PREFIX_WORDS = new Set(['sudo', 'env', 'command', 'exec', 'time', 'nohup', 'npx', 'call', 'start-process']);

/** A redirect word: 2>&1, *>, >, >> (alone: its file is the next word), >out.txt, 2>err.log. */
const REDIRECT = /^(\d|\*)?>>?(&\d)?/;

/** The words of a command from its program on (environment settings and wrappers like sudo, npx taken off), redirects left out. */
function fromProgram(raw: string[]): string[] {
  const ws: string[] = [];
  for (let j = 0; j < raw.length; j++) {
    const m = REDIRECT.exec(raw[j]);
    if (!m) ws.push(raw[j]);
    else if (m[0] === raw[j] && !m[2]) j++;
  }
  let i = 0;
  while (i < ws.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[i]) || ws[i] === '&' || ws[i] === '.' || PREFIX_WORDS.has(prog(ws[i])))) i++;
  return ws.slice(i);
}

/** The value of an option in a command's words: "-X POST", "-XPOST", "--method=POST"; undefined when absent. */
function optValue(ws: string[], names: string[], { joined = false }: { joined?: boolean } = {}): string | undefined {
  for (let i = 0; i < ws.length; i++) {
    for (const n of names) {
      if (ws[i] === n) return ws[i + 1];
      if (n.startsWith('--') && ws[i].startsWith(`${n}=`)) return ws[i].slice(n.length + 1);
      if (joined && n.length === 2 && ws[i].startsWith(n) && ws[i].length > 2) return ws[i].slice(2);
    }
  }
  return undefined;
}
const hasOpt = (ws: string[], names: string[]) => ws.some((w) => names.some((n) => w === n || (n.startsWith('--') && w.startsWith(`${n}=`))));
/** PowerShell parameters are any case: -Method, -method. */
const psValue = (ws: string[], name: string) => {
  const i = ws.findIndex((w) => w.toLowerCase() === name.toLowerCase() || w.toLowerCase().startsWith(`${name.toLowerCase()}:`));
  if (i < 0) return undefined;
  return ws[i].includes(':') ? ws[i].slice(ws[i].indexOf(':') + 1) : ws[i + 1];
};
const psHas = (ws: string[], name: string) => ws.some((w) => w.toLowerCase() === name.toLowerCase() || w.toLowerCase().startsWith(`${name.toLowerCase()}:`));

/** This PC itself: never outside. */
const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0)$/;
/** A git remote that is a folder on this PC (a path, file://): pushing there stays here. */
const LOCAL_REMOTE = /^([A-Za-z]:[\\/]|\/|\.{1,2}([\\/]|$)|file:\/\/|\\\\)/;
const URLISH = /^[a-z][\w+.-]*:\/\/|^[^\s/@]+@[^\s/:]+:/i;

function hostOf(url: string): string {
  return normalizeTarget(url).split('/')[0];
}

const isUrlWord = (w: string) => /^https?:\/\//i.test(w) || /^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(w);

function gitPush(ws: string[], cwd: string, deps: ClassifyDeps): Outward[] {
  let dir = cwd;
  let i = 1;
  for (; i < ws.length && ws[i].startsWith('-'); i++) {
    if (ws[i] === '-C' && ws[i + 1]) dir = path.resolve(dir, ws[++i]);
    else if (ws[i] === '-c') i++;
  }
  if (ws[i] !== 'push') return [];
  const rest = ws.slice(i + 1);
  if (hasOpt(rest, ['--dry-run', '-n', '--help', '-h'])) return [];
  const valued = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo']);
  let remote: string | null = optValue(rest, ['--repo']) ?? null;
  if (!remote) {
    for (let j = 0; j < rest.length; j++) {
      if (rest[j].startsWith('-')) {
        if (valued.has(rest[j])) j++;
        continue;
      }
      remote = rest[j];
      break;
    }
  }
  const url = remote && (URLISH.test(remote) || LOCAL_REMOTE.test(remote)) ? remote : (deps.remoteUrl ?? gitRemoteUrl)(dir, remote);
  if (url && LOCAL_REMOTE.test(url)) return [];
  const target = url ? normalizeTarget(url) : '';
  return [{ kind: '올리기', targets: target ? [target] : [], what: `git push${remote ? ` ${remote}` : ''}${target ? ` (${target})` : ''}` }];
}

const GH_REPO_ENDPOINT = /^\/?repos\/([^/\s]+)\/([^/\s?]+)/;
const GH_POSTING = /\/(comments|issues|pulls|releases|discussions|reviews)(\/|$)/;
const GH_SUB_VERBS: Record<string, OutwardKind> = {
  create: '게시', comment: '게시', edit: '게시', review: '게시', merge: '게시', close: '게시', reopen: '게시', ready: '게시', lock: '게시', transfer: '게시',
  upload: '올리기',
  delete: '지우기', 'delete-asset': '지우기',
};
const GH_SUBJECTS = new Set(['issue', 'pr', 'release', 'gist', 'repo', 'label', 'discussion']);

function ghRepoTarget(ws: string[], host: string): string[] {
  const r = optValue(ws, ['-R', '--repo']);
  if (!r) return [];
  return [normalizeTarget(r.split('/').length === 2 ? `${host}/${r}` : r)];
}

function gh(ws: string[], cwd: string, deps: ClassifyDeps): Outward[] {
  const host = (optValue(ws, ['--hostname']) ?? 'github.com').toLowerCase();
  if (ws[1] === 'api') {
    const rest = ws.slice(2);
    const valued = new Set(['-X', '--method', '-H', '--header', '-f', '-F', '--field', '--raw-field', '--input', '-q', '--jq', '-t', '--template', '--hostname', '--cache', '-p', '--preview']);
    let endpoint = '';
    for (let j = 0; j < rest.length; j++) {
      if (rest[j].startsWith('-')) {
        if (valued.has(rest[j])) j++;
        continue;
      }
      endpoint = rest[j];
      break;
    }
    const fields = rest.flatMap((w, j) => (['-f', '-F', '--field', '--raw-field'].includes(rest[j - 1] ?? '') ? [w] : /^--(raw-)?field=/.test(w) ? [w] : []));
    const body = fields.length > 0 || hasOpt(rest, ['--input']);
    const method = (optValue(rest, ['-X', '--method'], { joined: true }) ?? (body ? 'POST' : 'GET')).toUpperCase();
    if (method === 'GET' || method === 'HEAD') return [];
    if (endpoint === 'graphql' && !fields.some((f) => /\bmutation\b/.test(f))) return [];
    const m = GH_REPO_ENDPOINT.exec(endpoint);
    const kind: OutwardKind = method === 'DELETE' ? '지우기' : GH_POSTING.test(endpoint) ? '게시' : '올리기';
    return [{ kind, targets: m ? [normalizeTarget(`${host}/${m[1]}/${m[2]}`)] : [], what: `gh api ${method} ${endpoint}` }];
  }
  if (GH_SUBJECTS.has(ws[1]) && GH_SUB_VERBS[ws[2]]) {
    let targets = ghRepoTarget(ws, host);
    if (!targets.length && ws[1] !== 'gist' && !(ws[1] === 'repo' && ws[2] === 'create')) {
      const url = (deps.remoteUrl ?? gitRemoteUrl)(cwd, 'origin');
      if (url && !LOCAL_REMOTE.test(url)) targets = [normalizeTarget(url)];
    }
    return [{ kind: GH_SUB_VERBS[ws[2]], targets, what: `gh ${ws[1]} ${ws[2]}` }];
  }
  return [];
}

function curl(ws: string[]): Outward[] {
  const rest = ws.slice(1);
  // PowerShell 5.1 reads curl and wget as Invoke-WebRequest: its parameters say so.
  if (['-method', '-uri', '-body', '-infile'].some((p) => psHas(rest, p))) return webCmdlet(ws);
  const dataFlags = ['-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--json', '--data-ascii'];
  const upload = hasOpt(rest, ['-T', '--upload-file']) || rest.some((w, j) => ['-F', '--form'].includes(rest[j - 1] ?? '') && /=@/.test(w));
  const body = upload || hasOpt(rest, [...dataFlags, '-F', '--form']) || rest.some((w) => /^-d./.test(w));
  const get = hasOpt(rest, ['-G', '--get', '-I', '--head']);
  const method = (optValue(rest, ['-X', '--request'], { joined: true }) ?? (get ? 'GET' : upload && hasOpt(rest, ['-T', '--upload-file']) ? 'PUT' : body ? 'POST' : 'GET')).toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return [];
  const valued = new Set(['-X', '--request', '-H', '--header', '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--json', '-F', '--form', '-T', '--upload-file', '-o', '--output', '-u', '--user', '-A', '--user-agent', '-e', '--referer', '-b', '--cookie', '-c', '--cookie-jar', '-m', '--max-time', '--connect-timeout', '-x', '--proxy', '-w', '--write-out', '-K', '--config']);
  let url = optValue(rest, ['--url']);
  for (let j = 0; !url && j < rest.length; j++) {
    if (rest[j].startsWith('-')) {
      if (valued.has(rest[j])) j++;
      continue;
    }
    if (isUrlWord(rest[j])) url = rest[j];
  }
  const host = url ? hostOf(url) : '';
  if (LOOPBACK.test(host)) return [];
  const kind: OutwardKind = method === 'DELETE' ? '지우기' : upload ? '올리기' : '보내기';
  return [{ kind, targets: host ? [host] : [], what: `curl ${method}${host ? ` ${host}` : ''}` }];
}

function webCmdlet(ws: string[]): Outward[] {
  const rest = ws.slice(1);
  const method = (psValue(rest, '-Method') ?? 'GET').toUpperCase();
  const upload = psHas(rest, '-InFile') || psHas(rest, '-Form');
  if ((method === 'GET' || method === 'HEAD' || method === 'OPTIONS') && !upload) return [];
  let url = psValue(rest, '-Uri');
  if (!url) url = rest.find((w, j) => !w.startsWith('-') && !(rest[j - 1] ?? '').startsWith('-') && isUrlWord(w));
  const host = url ? hostOf(url) : '';
  if (LOOPBACK.test(host)) return [];
  const kind: OutwardKind = method === 'DELETE' ? '지우기' : upload ? '올리기' : '보내기';
  return [{ kind, targets: host ? [host] : [], what: `${ws[0]} ${method}${host ? ` ${host}` : ''}` }];
}

function wget(ws: string[]): Outward[] {
  const rest = ws.slice(1);
  if (['-method', '-uri', '-body', '-infile'].some((p) => psHas(rest, p))) return webCmdlet(ws);
  const method = (optValue(rest, ['--method']) ?? (hasOpt(rest, ['--post-data', '--post-file', '--body-data', '--body-file']) ? 'POST' : 'GET')).toUpperCase();
  if (method === 'GET' || method === 'HEAD') return [];
  const url = rest.find((w) => !w.startsWith('-') && isUrlWord(w));
  const host = url ? hostOf(url) : '';
  if (LOOPBACK.test(host)) return [];
  return [{ kind: method === 'DELETE' ? '지우기' : '보내기', targets: host ? [host] : [], what: `wget ${method}${host ? ` ${host}` : ''}` }];
}

const DEPLOY = new Set(['netlify', 'firebase', 'wrangler']);

function publishing(p: string, ws: string[]): Outward[] {
  if (['npm', 'pnpm', 'yarn'].includes(p)) {
    if (ws[1] === 'publish') return [{ kind: '게시', targets: [], what: `${p} publish` }];
    if (ws[1] === 'unpublish') return [{ kind: '지우기', targets: [], what: `${p} unpublish` }];
    return [];
  }
  if (p === 'twine' && ws[1] === 'upload') return [{ kind: '게시', targets: [], what: 'twine upload' }];
  if (p === 'docker' && ws[1] === 'push') {
    const image = ws.slice(2).find((w) => !w.startsWith('-'));
    const name = image ? image.replace(/[:@][^/]*$/, '') : '';
    const full = name && !/^[^/]+\.[^/]+\//.test(name) ? `docker.io/${name.includes('/') ? name : `library/${name}`}` : name;
    return [{ kind: '올리기', targets: full ? [normalizeTarget(full)] : [], what: `docker push${image ? ` ${image}` : ''}` }];
  }
  if (p === 'vercel' && (ws.length === 1 || ws[1] === 'deploy' || ws[1].startsWith('--prod') || ws[1] === '--yes')) return [{ kind: '게시', targets: [], what: 'vercel 배포' }];
  if (DEPLOY.has(p) && ws[1] === 'deploy') return [{ kind: '게시', targets: [], what: `${p} deploy` }];
  if (p === 'wrangler' && ws[1] === 'publish') return [{ kind: '게시', targets: [], what: 'wrangler publish' }];
  if (p === 'surge') return [{ kind: '게시', targets: [], what: 'surge 배포' }];
  return [];
}

function extraCommand(ws: string[], extra: ExtraCommand[]): Outward[] {
  const line = ws.join(' ').toLowerCase();
  const out: Outward[] = [];
  for (const e of extra) {
    if (!e.match || !line.includes(e.match.toLowerCase())) continue;
    const targets: string[] = [];
    if (e.targetArg) {
      for (let i = 0; i < ws.length; i++) {
        if (ws[i] === e.targetArg && ws[i + 1]) targets.push(...valuesOf(ws[i + 1]));
        else if (ws[i].startsWith(`${e.targetArg}=`)) targets.push(...valuesOf(ws[i].slice(e.targetArg.length + 1)));
      }
    }
    out.push({ kind: e.kind, targets: [...new Set(targets.map(targetOf).filter(Boolean))], what: `${e.match} (이 PC 설정이 더한 바깥 일 명령)` });
  }
  return out;
}

/** Changing folder inside a command line (cd, Set-Location, pushd): later commands run there. */
const CD = new Set(['cd', 'set-location', 'sl', 'pushd', 'chdir']);

function shellOutward(cmd: string, deps: ClassifyDeps): Outward[] {
  const out: Outward[] = [];
  let cwd = deps.cwd ?? process.cwd();
  for (const raw of shellCommands(cmd)) {
    const ws = fromProgram(raw);
    if (!ws.length) continue;
    const p = prog(ws[0]);
    if (CD.has(p) && ws[1] && !ws[1].startsWith('-')) {
      cwd = path.resolve(cwd, ws[1]);
      continue;
    }
    if (deps.extra?.length) out.push(...extraCommand(ws, deps.extra));
    if (p === 'git') out.push(...gitPush(ws, cwd, deps));
    else if (p === 'gh') out.push(...gh(ws, cwd, deps));
    else if (p === 'curl') out.push(...curl(ws));
    else if (p === 'wget') out.push(...wget(ws));
    else if (['invoke-restmethod', 'invoke-webrequest', 'irm', 'iwr'].includes(p)) out.push(...webCmdlet(ws));
    else out.push(...publishing(p, ws));
  }
  return [...out, ...egoOutward(cmd, deps)];
}

// ---- Ego Lite scripts ----

const EGO = /\bego-browser(?:\.exe|\.cmd)?["']?\s+(?:[^\n|;&]*\s)?nodejs\b/i;
/** Korean button words, as written on the page. */
const KO_WORDS: Array<[RegExp, OutwardKind]> = [
  [/보내기|보내|발송|전송/, '보내기'],
  [/게시|등록|올리기/, '게시'],
  [/결제|구매하기|주문하기/, '결제'],
  [/삭제/, '지우기'],
];
const EN_WORDS: Record<string, OutwardKind> = { send: '보내기', submit: '보내기', publish: '게시', pay: '결제', payment: '결제', purchase: '결제', checkout: '결제', delete: '지우기' };
/** "post" is also a noun in many selectors (a.post-link): only a button's whole text counts ("Post", text=Post, label: "Post"). */
const POST_TEXT = /(?:text\s*=\s*|["'`]\s*)post\s*["'`]|label\s*:\s*["'`]\s*post\b/i;
/** A press of a button or link, a form sent, or a dialog accepted. */
const PRESS = /\.(?:click|dblclick|tap|submit|requestSubmit)\s*\(|mouse\s*\.\s*click\s*\(/;
const ACCEPT = /\.acceptDialog\s*\(/;

function wordKind(text: string): OutwardKind | undefined {
  for (const [re, kind] of KO_WORDS) if (re.test(text)) return kind;
  const ws = words(text.replace(/[가-힣]+/g, ' '));
  const en = ws.map((w) => EN_WORDS[w]).find(Boolean);
  if (en) return en;
  return POST_TEXT.test(text) ? '게시' : undefined;
}

/** The script files a command hands to ego-browser (file:///C:/…/x.mjs, a path to .mjs/.js, `< file`). */
function scriptFiles(cmd: string): string[] {
  const files = new Set<string>();
  for (const m of cmd.matchAll(/file:\/\/\/([A-Za-z]:\/[^'"`\s)]+?\.[cm]?[jt]s)\b/g)) files.add(decodeURIComponent(m[1]));
  for (const m of cmd.matchAll(/(?<![\w/])([A-Za-z]:[\\/][^'"`\s<>|*?]+?\.[cm]?js)\b/g)) files.add(m[1]);
  return [...files];
}

function readScript(file: string): string | null {
  try {
    if (fs.statSync(file).size > 300_000) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function egoOutward(cmd: string, deps: ClassifyDeps): Outward[] {
  if (!EGO.test(cmd)) return [];
  const read = deps.readText ?? readScript;
  const script = [cmd, ...scriptFiles(cmd).map((f) => read(f) ?? '')].join('\n');
  const out: Outward[] = [];
  const statements = script.split(/;|\n/);
  const wholeKind = wordKind(statements.filter((s) => PRESS.test(s)).join('\n'));
  for (const s of statements) {
    let kind: OutwardKind | undefined;
    if (PRESS.test(s)) kind = wordKind(s);
    // A dialog accepted in a script that also presses a sending button: the "send?" confirmation.
    else if (ACCEPT.test(s)) kind = wholeKind;
    if (!kind) continue;
    const line = s.trim().replace(/\s+/g, ' ').slice(0, 80);
    if (!out.some((o) => o.kind === kind)) out.push({ kind, targets: [], what: `Ego Lite 스크립트의 "${line}"` });
  }
  return out;
}

/** The URL of a git remote: the one named, else the push remote a plain `git push` takes (remote.pushDefault, the branch's, origin). */
export function gitRemoteUrl(dir: string, remote: string | null): string | null {
  const git = (...args: string[]) => {
    try {
      return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
    } catch {
      return '';
    }
  };
  let name = remote;
  if (!name) {
    const branch = git('symbolic-ref', '--short', '-q', 'HEAD');
    name = git('config', '--get', 'remote.pushDefault') || (branch && (git('config', '--get', `branch.${branch}.pushRemote`) || git('config', '--get', `branch.${branch}.remote`))) || 'origin';
  }
  return git('remote', 'get-url', '--push', name) || null;
}

/** The outside work one tool call does ([] when none). */
export function classify(toolName: string, input: Record<string, unknown> | undefined, deps: ClassifyDeps = {}): Outward[] {
  if (toolName.startsWith('mcp__')) return mcpOutward(toolName, input ?? {});
  if (toolName === 'Bash' || toolName === 'PowerShell') {
    const cmd = typeof input?.command === 'string' ? input.command : '';
    return cmd ? shellOutward(cmd, deps) : [];
  }
  return [];
}
