/**
 * 의미 검색의 진입점: 의미 검색 서버를 띄우고(ensureServer) 묻는 쪽(semanticClient). 장애 기록·알림은 semantic-search/outage.ts,
 * 의미 검색 서버 프로세스(모델 받기·서버)는 semantic-search/semantic-search-server.ts, 이름과 파일 위치는 semantic-search/config.ts에 있고, 바깥은 여기서만 가져다 쓴다.
 *
 * Semantic search: finds memories that mean the same thing in different words.
 *
 * The embedding model (BGE-m3-ko, ~570 MB) takes seconds to load, too slow for a hook
 * that runs as a fresh process on every prompt. So a small server process keeps it
 * loaded and callers ask it over localhost (~0.15 s).
 *
 * The secretary server (scripts/remote-server/remote-server.ps1) starts the server bound to itself:
 * it stays up as long as the server does and stops with it. Without the server, the
 * first caller on the secretary's side (allowServerStart) starts it in the background, and
 * it exits after SECRETARY_SEMANTIC_SEARCH_IDLE_MIN minutes without requests. Callers wait
 * for it (semanticClient: START_WAIT_MS to come up; once it is up, until it answers, as long as it stays up) rather
 * than fall back to word search at once.
 *
 * The server owns the vectors: before each search it embeds any memory that has
 * none yet, so memories saved from anywhere get picked up.
 *
 * A caller on the secretary's side that finds the server gone starts it again at once (the
 * others wait: allowServerStart); the state file doubles
 * as the start lock, so simultaneous prompts start one. A clean exit (idle, server gone)
 * removes the state file and is restarted silently. A real failure (the model would not
 * load, or a state file left behind by a crash) leaves a down file next to the database,
 * which tells each session once (outageNotice), and a line in the failure log.
 * The server deletes the down file and logs the recovery once it answers.
 *
 * When the model files are missing or broken, restarting alone cannot help: the next
 * start downloads them again from MODEL_REPO first (once per outage, inside the server
 * process that holds the start lock, so the prompt hook never waits for it). If the
 * model still fails after that, the server is no longer restarted until the user asks
 * (retryServer) or the model files change.
 *
 * A failure for lack of memory (or one that only looks like it) is not restarted at all:
 * starting again would likely fail the same way and squeeze the PC further. Each session
 * is told how much the server needs and how much is free, and asked whether to start it;
 * it waits for the user (retryServer) and stops again if memory runs out again.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { scriptPath } from '../core/paths.ts';
import { disabled, readState, STATE_FILE } from './config.ts';
import { isModelCause, logLine, modelFingerprint, noteFailure, readDown, writeDown } from './outage.ts';
import { noteAnswered, noteMiss } from './misses.ts';
import { pidAlive } from '../core/windows-process.ts';
import { CLI } from '../core/names.ts';

export {
  disabled,
  EMBED_MODEL,
  FAILURE_LOG,
  FAILURE_LOG_LINES,
  SERVER_NEED_MB,
  MODEL_FILES,
  MODEL_PATH,
  VECTOR_KEY,
} from './config.ts';
export {
  ASK_GUIDE,
  LOW_MEMORY_NOTE,
  NOTICE,
  RESTART_GUIDE,
  STOPPED_NOTE,
  STOPPED_NOTICE,
  outageNotice,
  failureCause,
  freeMemMb,
  serverNeedMb,
  lowMemoryNotice,
  modelFingerprint,
  noteFailure,
  noteRecovery,
  noticeTag,
  readDown,
  retryServer,
  type DownState,
} from './outage.ts';
export { createSearchServer, runServer, searchWith, SearchQueue, type SearchRequest } from './semantic-search-server.ts';
export { missLogFile, missNotice, MISS_LOG_ENV, noteMiss } from './misses.ts';

export interface SemanticHits {
  /** Median similarity over all memories searched: the baseline a real match must clear. */
  median: number;
  hits: Array<{ id: number; sim: number }>;
}

/** What GET /status answers: the search running now (how long), how many wait behind it, and where `id` stands. */
export interface QueueStatus {
  busy: boolean;
  /** How long the running search has run, ms (0 when none). */
  runningMs: number;
  /** Searches waiting their turn (not the running one). */
  waiting: number;
  /** The asked request: running, waiting with `ahead` searches before it (the running one counted), or unknown (done, gone, never seen). */
  me?: { state: 'running' | 'waiting' | 'unknown'; ahead: number };
}

export type SemanticSearch = (query: string, opts: { includeInvalid?: boolean; limit: number }) => Promise<SemanticHits | null>;

/**
 * On Windows the server is started through PowerShell's Start-Process (ShellExecute), the way the secretary server
 * starts its own, so it inherits no handles. Node's spawn always lets a child inherit every inheritable handle of the
 * caller, even with stdio 'ignore' and detached, and a caller several processes down (run-job → claude -p → memory MCP
 * server) holds the output pipe of whoever waits for run-job. A server started there kept that pipe open for its whole
 * idle hour, so the run-job's caller never saw the output end (reproduced on a database copy 2026-11-09: the run-job
 * finished in seconds and its caller waited until the server was killed). Returns the server's pid; undefined on failure.
 */
export function startServerArgs(refetch: boolean): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
  const args = [scriptPath('cli'), CLI.semanticSearchServer, ...(refetch ? ['--refetch'] : [])];
  // Start-Process -ArgumentList joins the array with spaces, so each argument is quoted here (paths can have spaces).
  const command = '$p = Start-Process -FilePath $env:SECRETARY_SEMANTIC_SEARCH_SERVER_EXE -ArgumentList $env:SECRETARY_SEMANTIC_SEARCH_SERVER_ARGS -WindowStyle Hidden -PassThru; $p.Id';
  return {
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
    env: {
      ...process.env,
      SECRETARY_SEMANTIC_SEARCH_SERVER_EXE: process.execPath,
      SECRETARY_SEMANTIC_SEARCH_SERVER_ARGS: args.map((a) => `"${a}"`).join(' '),
      // The server may claim the state file before this caller writes its pid (semantic-search-server.ts claim).
      SECRETARY_SEMANTIC_SEARCH_SERVER_STARTER: String(process.pid),
    },
  };
}

function startServer(refetch: boolean): number | undefined {
  if (process.platform === 'win32') {
    const { file, args, env } = startServerArgs(refetch);
    const r = spawnSync(file, args, { env, windowsHide: true, encoding: 'utf8', timeout: 30_000 });
    const pid = Number(String(r.stdout ?? '').trim().split(/\s+/).pop());
    return r.status === 0 && Number.isInteger(pid) && pid > 0 ? pid : undefined;
  }
  const args = [scriptPath('cli'), CLI.semanticSearchServer, ...(refetch ? ['--refetch'] : [])];
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  });
  // A spawn error arrives as an event; unhandled, it would crash the hook.
  child.on('error', () => {});
  child.unref();
  return child.pid;
}

export type ServerStatus = 'off' | 'ready' | 'loading' | 'started' | 'stopped' | 'low-memory' | 'absent';

/**
 * Who starts the server again (2026-11-13 the user's call): only the secretary's side — its prompt hook
 * (hooks/run-hook.ts), its own memory MCP server (not --readonly, not a staff member's: mcp/server.ts), the secretary
 * server (scripts/remote-server, --parent) and the watch script the secretary runs. A run-job's or work session's
 * read-only server, the memory consolidation and the evaluation runner (its own test database starts its own server)
 * only wait. Before this every caller started it, and a start from deep inside a run-job is what once held the run-job's
 * output pipe open (startServerArgs). Off until the process says so.
 */
let startAllowed = false;
export function allowServerStart(on = true): void {
  startAllowed = on;
}
/** How long one search waits for a server that is up (every feature but the consolidation's, which waits on its own). */
export const SEARCH_TIMEOUT_MS = 30_000;
/** How long a feature waits for a server that is gone or still loading (the secretary's side starts it at once). */
export const START_WAIT_MS = 90_000;
const START_POLL_MS = 1_000;

/**
 * Starts the server at once if it is gone. 'ready' carries the port; 'loading' means a
 * helper is starting or downloading the model (by this caller earlier, another caller,
 * or the server); 'stopped' means it failed even after a download, 'low-memory' that it ran
 * out of memory; both wait for the user.
 */
export function ensureServer(now = Date.now(), start: (refetch: boolean) => number | undefined = startServer, may = true): { status: ServerStatus; port?: number } {
  if (disabled()) return { status: 'off' };
  const state = readState();
  if (state && pidAlive(state.pid)) return state.port === null ? { status: 'loading' } : { status: 'ready', port: state.port };
  // A caller that does not start the server leaves its files to the one that does, and waits.
  if (!may) {
    const down = readDown();
    return { status: down?.lowMemory ? 'low-memory' : down?.stoppedAt && modelFingerprint() === down.stoppedAt ? 'stopped' : 'absent' };
  }
  if (state) {
    // A clean exit removes the state file; one left behind means the server died (crash, killed).
    if (readState()?.pid === state.pid) {
      noteFailure(`비정상 종료(pid ${state.pid})`, now);
      fs.rmSync(STATE_FILE, { force: true });
    }
  }
  const down = readDown();
  if (down?.lowMemory) return { status: 'low-memory' };
  if (down?.stoppedAt) {
    if (modelFingerprint() === down.stoppedAt) return { status: 'stopped' };
    writeDown({ ...down, stoppedAt: undefined });
    logLine(now, '모델 파일이 바뀌어 다시 시도');
  }
  const refetch = !!down && !down.refetched && isModelCause(down.error);
  // The start lock: only one caller creates the state file, so prompts arriving together start one server.
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify({ pid: process.pid, port: null }), { flag: 'wx' });
  } catch {
    return { status: 'loading' };
  }
  const pid = start(refetch);
  if (pid) {
    // Only over this caller's own placeholder: the server may already have taken the file (Windows start).
    if (readState()?.pid === process.pid) fs.writeFileSync(STATE_FILE, JSON.stringify({ pid, port: null }));
    return { status: 'started' };
  }
  if (readState()?.pid === process.pid) fs.rmSync(STATE_FILE, { force: true });
  noteFailure('의미 검색 서버 프로세스를 띄우지 못함', now);
  return { status: 'started' };
}

const firstLine = (s: string) => s.split(/\r?\n/)[0].slice(0, 120);

/** Whether the server on `port` is still the live one (its state file names that port and its process is there). */
function serverUp(port: number): boolean {
  const s = readState();
  return !!s && s.port === port && pidAlive(s.pid);
}

/** Why a status that is not 'ready' gives no semantic results, as the miss record says it. */
const STATUS_MISS: Record<Exclude<ServerStatus, 'ready' | 'off'>, string> = {
  started: '서버가 꺼져 있어 지금 띄움',
  loading: '서버가 모델을 불러오는 중',
  stopped: '서버 멈춤(모델 파일 문제, 사용자 확인 필요)',
  'low-memory': '서버 멈춤(메모리 부족, 사용자 확인 필요)',
  absent: '서버가 꺼져 있음(여기서는 띄우지 않고 비서 쪽이 띄우기를 기다림)',
};
/** Statuses that end the wait at once: only the user can bring the server back. */
const FINAL: ReadonlySet<ServerStatus> = new Set(['stopped', 'low-memory']);

/** Whether the server answers now (starting it when it is gone), without a search: the consolidation's wait polls it. */
export function semanticReady(): boolean {
  try {
    return ensureServer(Date.now(), startServer, startAllowed).status === 'ready';
  } catch {
    return false;
  }
}

export interface WaitOptions {
  /** How long to wait for a server that is gone or loading (polling; the secretary's side starts it first). 0: not at all. */
  waitMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * What the caller may still spend, ms, asked when a wait for the answer starts (the prompt hook: what its budget has
   * left). Every wait is cut to it; a second wait (queueWaitMs) comes only when at least the base wait is left.
   */
  budgetMs?: () => number;
}

/** Why a search got nothing, beyond the reason's words: whether the server's line of searches was the cause, and how long it was. */
export interface MissInfo {
  queue: boolean;
  /** Searches waiting in the server's line when the wait ended (when the server said). */
  waiting?: number;
  /** The server was still up when the caller's own time ran out (the prompt hook's budget): it is not broken, only slow. */
  alive?: boolean;
}

/**
 * One window of the wait for an answer (the user's calls, 2026-11-24): the base (SEARCH_TIMEOUT_MS) plus QUEUE_STEP_MS
 * for each search ahead of it in the server's line, at most QUEUE_MAX_MS. Several agents share one server, and a
 * 30-second limit that counted the time in line left later callers with word search only. Since 2026-12-04 (the user's
 * call) a server that is still up is waited for window after window until it answers.
 */
export const QUEUE_STEP_MS = 30_000;
export const QUEUE_MAX_MS = 150_000;
/** How long the line's status may take (it is answered at once, outside the line; an older server without it is passed over). */
const STATUS_TIMEOUT_MS = 2_000;

/** The wait for an answer with `ahead` searches before it: base + QUEUE_STEP_MS each, at most QUEUE_MAX_MS. */
export function queueWaitMs(baseMs: number, ahead: number): number {
  return Math.min(QUEUE_MAX_MS, baseMs + QUEUE_STEP_MS * Math.max(0, ahead));
}

/** The server's line (GET /status), or null when it does not say (an older server, no answer in time). */
export function queueStatus(port: number, id?: string): Promise<QueueStatus | null> {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: `/status${id ? `?id=${encodeURIComponent(id)}` : ''}`, agent: false, timeout: STATUS_TIMEOUT_MS }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        try {
          const s = JSON.parse(text) as QueueStatus;
          resolve(res.statusCode === 200 && typeof s.busy === 'boolean' && typeof s.waiting === 'number' ? s : null);
        } catch {
          resolve(null);
        }
      });
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

/**
 * Whether a search that ran out of time was held back by the line: still waiting its turn, or running for less than the
 * base wait (it spent the rest in line). One the server is slow on by itself, or a server that does not say, is not.
 */
export function heldByQueue(s: QueueStatus | null, baseMs: number): boolean {
  if (!s?.me) return false;
  return s.me.state === 'waiting' || (s.me.state === 'running' && s.runningMs < baseMs);
}

/** One POST /search over node:http (no fetch: its own header timeout would cut a long wait in line). `abort` hangs up. */
function postSearch(port: number, body: object): { done: Promise<{ status: number; text: string }>; abort: () => void } {
  let request: http.ClientRequest | undefined;
  const done = new Promise<{ status: number; text: string }>((resolve, reject) => {
    request = http.request({ host: '127.0.0.1', port, path: '/search', method: 'POST', agent: false, headers: { 'content-type': 'application/json' } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      res.on('error', reject);
    });
    request.on('error', reject);
    request.end(JSON.stringify(body));
  });
  return {
    done,
    abort: () => {
      done.catch(() => {});
      request?.destroy();
    },
  };
}

const TIMED_OUT = Symbol('timed out');
/** `p`, or TIMED_OUT after `ms`. */
function within<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<typeof TIMED_OUT>((r) => (timer = setTimeout(() => r(TIMED_OUT), ms)))]).finally(() => clearTimeout(timer));
}

/**
 * Client side. Waits up to `wait.waitMs` for a server that is gone (started at once when this process may: allowServerStart)
 * or still loading, then for its answer, on the one request (it keeps its place in the server's line), in windows of
 * `timeoutMs` plus QUEUE_STEP_MS for each search ahead of it (queueWaitMs). After each window it looks again: while the
 * server is still up it waits another window (the user's call, 2026-12-04: several agents searching at once make it slow,
 * not broken, so a search waits for its answer instead of falling back to word search or asking the user), until
 * `wait.budgetMs` has no time left (the prompt hook, cut by its own time limit: the miss then says `alive`). A server that
 * went down meanwhile ends the wait, and the request is hung up (the server passes it over). Returns null (callers fall
 * back to word search) when it never answers: stopped for the user (no wait), still not up, gone, out of the caller's
 * time, an error. Each such miss is recorded with `feature`, the caller's name, whether the line caused it and how long it
 * was (misses.ts), and told to `onMiss`; semantic search turned off by setting is no miss.
 */
export function semanticClient(timeoutMs: number, feature: string, onMiss?: (reason: string, info: MissInfo) => void, wait: WaitOptions = {}): SemanticSearch {
  const miss = (reason: string, info: MissInfo = { queue: false }) => {
    noteMiss(feature, reason, Date.now(), info);
    onMiss?.(reason, info);
    return null;
  };
  const sleep = wait.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return async (query, opts) => {
    let status: ServerStatus;
    let port: number | undefined;
    const started = Date.now();
    for (;;) {
      try {
        ({ status, port } = ensureServer(Date.now(), startServer, startAllowed));
      } catch (err) {
        // A state file we could not write (locked, permissions): word search this time.
        return miss(`상태 파일을 못 씀(${firstLine((err as Error).message)})`);
      }
      if (status === 'off' || status === 'ready' || FINAL.has(status)) break;
      const left = (wait.waitMs ?? 0) - (Date.now() - started);
      if (left <= 0) break;
      await sleep(Math.min(wait.pollMs ?? START_POLL_MS, left));
    }
    if (status === 'off') return null;
    if (status !== 'ready') {
      const waited = Date.now() - started;
      return miss(`${STATUS_MISS[status]}${waited >= 1000 ? `, ${Math.round(waited / 1000)}초 기다림` : ''}`);
    }
    // What the caller may still spend: Infinity without a budget; the first window gets at least a second.
    const left = () => (wait.budgetMs ? wait.budgetMs() : Infinity);
    const before = await queueStatus(port!);
    const id = crypto.randomUUID();
    const req = postSearch(port!, { query, ...opts, id });
    let windowMs = Math.min(queueWaitMs(timeoutMs, before ? before.waiting + (before.busy ? 1 : 0) : 0), Math.max(1000, left()));
    let waitedMs = 0;
    try {
      for (;;) {
        const r = await within(req.done, windowMs);
        if (r !== TIMED_OUT) {
          if (r.status !== 200) return miss(`오류(HTTP ${r.status})`);
          const hits = JSON.parse(r.text) as SemanticHits;
          noteAnswered(feature);
          return hits;
        }
        waitedMs += windowMs;
        const now = await queueStatus(port!, id);
        const queued = heldByQueue(now, timeoutMs);
        const up = serverUp(port!);
        const more = Math.min(queueWaitMs(timeoutMs, now?.me?.ahead ?? 0), left());
        if (up && more >= 1000) {
          // Another window on the same request (its place in the line kept): the server is up, only slow.
          windowMs = more;
          continue;
        }
        req.abort();
        const info: MissInfo = { queue: queued, ...(now ? { waiting: now.waiting } : {}), ...(up ? { alive: true } : {}) };
        const waited = `${Math.round(waitedMs / 1000)}초 기다림`;
        return miss(
          !up ? `기다리는 동안 서버가 꺼짐(${waited})` : queued ? `대기열 때문에 시간 초과(${waited}, 대기 ${now!.waiting}개)` : `시간 초과(${waited}, 서버는 살아 있음)`,
          info,
        );
      }
    } catch (err) {
      req.abort();
      return miss(`오류(${firstLine((err as Error).message)})`);
    }
  };
}
