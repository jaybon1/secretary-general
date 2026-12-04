/**
 * 의미 검색 서버 프로세스 자체(cli semantic-search-server): 모델 파일 다시 받기, 모델 불러오기, 기억 벡터 채우기, localhost 검색 서버.
 * 설계 전체 설명은 semantic-search/client.ts 맨 위에 있다.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../store/schema.ts';
import { IDLE_MS, MEMORY_FILE, MODEL_DIR, MODEL_FILES, MODEL_PATH, MODEL_REPO, EMBED_MODEL, STATE_FILE, VECTOR_KEY, readState } from './config.ts';
import { logLine, noteFailure, noteRecovery, readDown, REFETCH_FAILED, writeDown } from './outage.ts';
import type { QueueStatus, SemanticHits } from './client.ts';
import { Store } from '../store/store.ts';
import { liveMemoryIds, vectorStamp } from '../store/memories.ts';
import { exitWhenGone, pidAlive } from '../core/windows-process.ts';

type Embed = (texts: string[]) => Promise<Float32Array[]>;

/** HF's file list: size, and the hash to check (sha256 for large files, git's blob sha1 for the rest). */
async function repoFiles(signal: AbortSignal): Promise<Map<string, { size: number; sha256?: string; sha1: string }>> {
  const res = await fetch(`https://huggingface.co/api/models/${MODEL_REPO}/tree/main?recursive=true`, { signal });
  if (!res.ok) throw new Error(`${REFETCH_FAILED}: ${MODEL_REPO} 파일 목록 HTTP ${res.status}`);
  const list = (await res.json()) as Array<{ path: string; size: number; oid: string; lfs?: { oid: string } }>;
  return new Map(list.map((f) => [f.path, { size: f.size, sha256: f.lfs?.oid, sha1: f.oid }]));
}

/**
 * Downloads the model files from MODEL_REPO into a folder beside the model, checks each
 * against HF's size and hash, then moves them over the model's files. Returns the bytes fetched.
 */
async function refetchModel(): Promise<number> {
  const signal = AbortSignal.timeout(30 * 60_000);
  const tmp = `${MODEL_PATH}.download`;
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    const files = await repoFiles(signal);
    let bytes = 0;
    for (const f of MODEL_FILES) {
      const want = files.get(f);
      if (!want) throw new Error(`${REFETCH_FAILED}: ${MODEL_REPO}에 ${f} 없음`);
      const res = await fetch(`https://huggingface.co/${MODEL_REPO}/resolve/main/${f}`, { signal });
      if (!res.ok || !res.body) throw new Error(`${REFETCH_FAILED}: ${f} HTTP ${res.status}`);
      const dest = path.join(tmp, f);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const sha256 = crypto.createHash('sha256');
      const sha1 = crypto.createHash('sha1').update(`blob ${want.size}\0`);
      const out = fs.createWriteStream(dest);
      let size = 0;
      for await (const chunk of res.body) {
        size += chunk.length;
        sha256.update(chunk);
        sha1.update(chunk);
        if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      }
      await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
      const ok = size === want.size && (want.sha256 ? sha256.digest('hex') === want.sha256 : sha1.digest('hex') === want.sha1);
      if (!ok) throw new Error(`${REFETCH_FAILED}: ${f} 크기·해시가 맞지 않음(${size}B)`);
      bytes += size;
    }
    // Only after every file checked out: a failed download leaves the old files as they were.
    for (const f of MODEL_FILES) {
      fs.mkdirSync(path.dirname(path.join(MODEL_PATH, f)), { recursive: true });
      fs.renameSync(path.join(tmp, f), path.join(MODEL_PATH, f));
    }
    return bytes;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw msg.startsWith(REFETCH_FAILED) ? err : new Error(`${REFETCH_FAILED}: ${msg}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function loadModel(): Promise<Embed> {
  const { pipeline, env } = await import('@huggingface/transformers');
  env.cacheDir = MODEL_DIR;
  const extract = await pipeline('feature-extraction', EMBED_MODEL, { dtype: 'q8' });
  return async (texts) => {
    const out: Float32Array[] = [];
    // Small batches keep peak memory down on a modest CPU.
    for (let i = 0; i < texts.length; i += 8) {
      const t = await extract(texts.slice(i, i + 8), { pooling: 'cls', normalize: true });
      for (const row of t.tolist() as number[][]) out.push(Float32Array.from(row));
    }
    return out;
  };
}

/**
 * Claims the state file; false if another live server already holds it. A server
 * bound to the secretary server replaces an on-demand one, which would otherwise
 * idle out and leave the server without a server.
 */
function claim(parent: number | undefined): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(STATE_FILE, JSON.stringify({ pid: process.pid, port: null, parent }), { flag: 'wx' });
      return true;
    } catch {
      const other = readState();
      // The caller that started this server holds the file with its own pid until it learns this one (client.ts
      // startServer waits for Start-Process on Windows): the file is this server's to take.
      if (other && other.port === null && other.pid === Number(process.env.SECRETARY_SEMANTIC_SEARCH_SERVER_STARTER)) {
        fs.writeFileSync(STATE_FILE, JSON.stringify({ pid: process.pid, port: null, parent }));
        return true;
      }
      if (other && other.pid !== process.pid && pidAlive(other.pid)) {
        if (!parent || (other.parent && pidAlive(other.parent))) return false;
        process.kill(other.pid);
      }
      fs.rmSync(STATE_FILE, { force: true });
    }
  }
  return false;
}

function release(): void {
  if (readState()?.pid === process.pid) fs.rmSync(STATE_FILE, { force: true });
}

/** Embeds the memories that have no vector yet; returns how many it saved. */
async function backfill(store: Store, embed: Embed): Promise<number> {
  const missing = store.memoriesWithoutVector(VECTOR_KEY);
  if (missing.length === 0) return 0;
  // Tags carry names the sentence may not (a workspace, a task number), so meaning search sees them too.
  const vectors = await embed(missing.map((m) => (m.tags ? `${m.content}\n${m.tags}` : m.content)));
  store.saveVectors(VECTOR_KEY, missing.map((m, i) => ({ id: m.id, vector: vectors[i] })));
  return missing.length;
}

/**
 * Every memory's vector, held in memory between searches: reading and decoding them all from the database took most of
 * a search (tens of ms, more as memories grow). Read again when this server saved vectors or the stored ones changed
 * from outside (vectorStamp); which memories still hold is read on every search (liveMemoryIds), so a memory replaced or
 * marked untrue drops out at once.
 */
const vectorCache = new WeakMap<Store, { stamp: string; rows: Array<{ id: number; vector: Float32Array }> }>();
function cachedVectors(store: Store, saved: boolean): Array<{ id: number; vector: Float32Array }> {
  const stamp = vectorStamp(store.db, VECTOR_KEY);
  const held = vectorCache.get(store);
  if (held && !saved && held.stamp === stamp) return held.rows;
  const rows = store.vectors(VECTOR_KEY, true);
  vectorCache.set(store, { stamp, rows });
  return rows;
}

export async function searchWith(store: Store, embed: Embed, query: string, opts: { includeInvalid?: boolean; limit: number }): Promise<SemanticHits> {
  const saved = await backfill(store, embed);
  const [q] = await embed([query]);
  const live = opts.includeInvalid ? null : liveMemoryIds(store.db);
  const scored = cachedVectors(store, saved > 0)
    .filter(({ id }) => !live || live.has(id))
    .map(({ id, vector }) => ({ id, sim: dot(q, vector) }))
    .sort((a, b) => b.sim - a.sim);
  const median = scored.length ? scored[scored.length >> 1].sim : 0;
  return { median, hits: scored.slice(0, opts.limit) };
}

function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/** One search request as the server reads it. `id`: the caller's own name for it, so it can ask where it stands (GET /status?id=). */
export interface SearchRequest {
  query: string;
  includeInvalid?: boolean;
  limit: number;
  id?: string;
}

interface Job {
  id?: string;
  run: () => Promise<void>;
  /** The caller hung up (timed out): skipped when its turn comes. */
  gone: () => boolean;
}

/**
 * The server's line of searches, one at a time (the model and the vector writes aren't shared safely). Kept as a list,
 * not a promise chain, so the server can say how long the line is (the user's call, 2026-11-24: callers wait by it) and
 * pass over a request whose caller already hung up, which would otherwise hold back every one behind it.
 */
export class SearchQueue {
  private jobs: Job[] = [];
  private running: { id?: string; startedAt: number } | null = null;
  /** Requests passed over because their caller had hung up (for tests and the record). */
  skipped = 0;
  private now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  push(job: Job): void {
    this.jobs.push(job);
    if (!this.running) void this.next();
  }

  status(id?: string): QueueStatus {
    const s: QueueStatus = { busy: !!this.running, runningMs: this.running ? this.now() - this.running.startedAt : 0, waiting: this.jobs.length };
    if (id) {
      const at = this.jobs.findIndex((j) => j.id === id);
      s.me =
        this.running?.id === id ? { state: 'running', ahead: 0 } : at >= 0 ? { state: 'waiting', ahead: at + (this.running ? 1 : 0) } : { state: 'unknown', ahead: 0 };
    }
    return s;
  }

  private async next(): Promise<void> {
    for (let job = this.jobs.shift(); job; job = this.jobs.shift()) {
      if (job.gone()) {
        this.skipped++;
        continue;
      }
      this.running = { id: job.id, startedAt: this.now() };
      try {
        await job.run();
      } catch {}
    }
    this.running = null;
  }
}

/**
 * The localhost server: POST /search runs one search in its turn; GET /status says the line (QueueStatus), at once,
 * outside the line. `onRequest` hears every request (the idle timer).
 */
export function createSearchServer(search: (q: SearchRequest) => Promise<SemanticHits>, onRequest: () => void = () => {}, queue = new SearchQueue()): http.Server {
  return http.createServer((req, res) => {
    onRequest();
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/status') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(queue.status(url.searchParams.get('id') ?? undefined)));
      return;
    }
    let body = '';
    let gone = false;
    // A caller that timed out closes the connection before its answer: its search is passed over when its turn comes.
    res.on('close', () => {
      if (!res.writableEnded) gone = true;
    });
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let q: SearchRequest;
      try {
        const b = JSON.parse(body) as SearchRequest;
        q = { query: String(b.query), includeInvalid: b.includeInvalid, limit: Number(b.limit) || 10, ...(b.id ? { id: String(b.id) } : {}) };
      } catch (err) {
        res.writeHead(400).end(String(err));
        return;
      }
      queue.push({
        id: q.id,
        gone: () => gone,
        run: async () => {
          try {
            const result = await search(q);
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
          } catch (err) {
            res.writeHead(500).end(String(err));
          }
        },
      });
    });
  });
}

let recordedMb = 0;
/** This server's peak memory so far, kept in MEMORY_FILE as what a start needs (for the low-memory notice). */
function recordPeak(): void {
  const needMb = Math.round(process.resourceUsage().maxRSS / 1024);
  if (needMb <= recordedMb) return;
  try {
    fs.writeFileSync(MEMORY_FILE, JSON.stringify({ needMb, at: new Date().toISOString() }));
    recordedMb = needMb;
  } catch {}
}

export async function runServer(parent?: number, refetch = false): Promise<void> {
  if (!claim(parent)) return;
  process.on('exit', release);
  // Embedding takes the CPU for a moment on every prompt; below normal keeps the PC responsive meanwhile.
  try {
    os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {}
  const store = new Store(openDb());
  store.dropVectorsExcept(VECTOR_KEY);
  try {
    if (refetch) {
      // Marked before the download, so one that dies half-way is not started again.
      const down = readDown();
      if (down) writeDown({ ...down, refetched: true });
      logLine(Date.now(), `모델 파일 다시 받기 시작 · ${MODEL_REPO}`);
      const bytes = await refetchModel();
      logLine(Date.now(), `모델 파일 다시 받음 · ${Math.round(bytes / 2 ** 20)}MB · 크기·해시 확인`);
    }
    const embed = await loadModel();
    // Embed existing memories up front so the first real search is quick. The model only
    // allocates its working memory on the first run, so it runs once even with nothing to embed.
    await backfill(store, embed);
    await embed(['warm-up']);
    recordPeak();

    let idle: NodeJS.Timeout | undefined;
    const resetIdle = () => {
      clearTimeout(idle);
      if (!parent) idle = setTimeout(() => process.exit(0), IDLE_MS);
    };
    if (parent) exitWhenGone(parent, 30_000);
    const server = createSearchServer(
      async (q) => {
        const result = await searchWith(store, embed, q.query, { includeInvalid: q.includeInvalid, limit: q.limit });
        recordPeak();
        return result;
      },
      resetIdle,
    );
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      fs.writeFileSync(STATE_FILE, JSON.stringify({ pid: process.pid, port, parent }));
      noteRecovery();
      resetIdle();
    });
  } catch (err) {
    // Release first: the state file must be gone before the down file says "failed", or a
    // caller in between would also count it as a crash.
    release();
    noteFailure(err);
    throw err;
  }
}
