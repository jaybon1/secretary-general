// Google Calendar OAuth 로그인과 access token(기능 'calendar'). 비서 폴더 밖에서는 진입점 bin/google-calendar-oauth.mjs로 부른다.
//   node bin/google-calendar-oauth.mjs login [--no-browser] [--timeout <초>]
//     키 폴더의 OAuth 클라이언트 JSON(Google Cloud에서 받은 "Desktop app" 형식)으로 loopback 로그인(127.0.0.1의 빈 포트, PKCE)을 한다.
//     로그인 주소를 출력하고 브라우저를 연 뒤, 사용자가 승인하면 받은 refresh token을 키 폴더의 토큰 파일에 쓴다. 기본 5분 기다린다.
//   node bin/google-calendar-oauth.mjs token [--json]
//     다른 프로그램이 Google Calendar API에 쓸 access token을 출력한다(만료 1분 전까지는 토큰 파일에 캐시한 것, 그 뒤는 refresh).
//     --json이면 {"access_token","expires_at"}. 다른 Node 프로그램은 이 파일의 getAccessToken()을 import해도 된다.
//   node bin/google-calendar-oauth.mjs check [--count <개수>]
//     기본 캘린더(primary)의 다가오는 일정 몇 개(기본 5)의 시각과 제목을 읽어 연결이 되는지 보인다(읽기만 한다).
// 키 파일 이름: this-secretary.local.json의 calendar 키(oauthClientFile, oauthTokenFile). 키 폴더는 ~/.secretary/keys.
// 범위(scope)는 일정 읽고 쓰기(calendar.events)다. 캘린더 자체를 만들거나 지우는 권한은 받지 않는다.
// 종료 코드: 0 = 됨, 1 = 실패(키 없음, 로그인 거절·시간 초과, 토큰 만료·취소, API 오류), 2 = 쓰는 법 오류.
// 비밀 값(client secret, refresh token)은 출력·기록하지 않는다. token 명령만 access token을 출력한다(그것이 할 일이다).
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { formatLocal } from '../../src/core/kst-time.ts';
import { keysDir } from '../../src/core/provider-accounts.ts';
import { readThisSecretary } from '../../src/core/this-secretary.ts';

/** This secretary's settings section (features.json calendar: thisSecretary), the feature's id. */
export const SECTION = 'calendar';
export const SCOPE = 'https://www.googleapis.com/auth/calendar.events';
const AUTH_URI = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const API_BASE = 'https://www.googleapis.com/calendar/v3';
/** A cached access token is used until this long before it expires. */
const EARLY_MS = 60_000;
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 30_000;

export interface OAuthFiles {
  /** Full paths of the client JSON and the token file. */
  client: string;
  token: string;
}

export interface OAuthClient {
  clientId: string;
  clientSecret: string;
  authUri: string;
  tokenUri: string;
}

export interface TokenFile {
  refresh_token: string;
  scope?: string;
  access_token?: string;
  /** When the access token expires, ms since 1970. */
  expires_at?: number;
  /** When login wrote the refresh token (ISO). */
  obtained_at?: string;
}

export class OAuthError extends Error {}
class UsageError extends Error {}

/** The key files this secretary's settings name (calendar section of this-secretary.local.json), in the keys folder. */
export function oauthFiles(opts: { root?: string; dir?: string } = {}): OAuthFiles {
  const r = readThisSecretary<{ oauthClientFile?: unknown; oauthTokenFile?: unknown }>(SECTION, opts.root ? { root: opts.root } : {});
  const v = r.ok && r.value && typeof r.value === 'object' ? r.value : {};
  const name = (x: unknown) => (typeof x === 'string' && x.trim() ? path.basename(x.trim()) : undefined);
  const client = name(v.oauthClientFile);
  const token = name(v.oauthTokenFile);
  if (!client || !token) {
    throw new OAuthError(`키 파일 이름이 없어요: this-secretary.local.json의 ${SECTION} 키에 oauthClientFile·oauthTokenFile을 적어 주세요(${r.ok ? '키는 있는데 이름이 비었음' : r.error})`);
  }
  const dir = opts.dir ?? keysDir();
  return { client: path.join(dir, client), token: path.join(dir, token) };
}

/** The client JSON Google gives for a Desktop app ({ installed: { client_id, client_secret, ... } }). */
export function readClient(file: string): OAuthClient {
  let raw: { installed?: Record<string, unknown>; web?: Record<string, unknown> };
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (err) {
    throw new OAuthError(`OAuth 클라이언트 파일을 못 읽었어요: ${file} (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`);
  }
  const c = raw.installed;
  if (!c) throw new OAuthError(`OAuth 클라이언트 파일이 Desktop app 형식(맨 위 installed)이 아니에요: ${file}${raw.web ? ' (Web application으로 만든 클라이언트예요. Desktop app으로 새로 만들어 주세요)' : ''}`);
  const s = (k: string) => (typeof c[k] === 'string' ? (c[k] as string) : '');
  if (!s('client_id') || !s('client_secret')) throw new OAuthError(`OAuth 클라이언트 파일에 client_id나 client_secret이 없어요: ${file}`);
  return { clientId: s('client_id'), clientSecret: s('client_secret'), authUri: s('auth_uri') || AUTH_URI, tokenUri: s('token_uri') || TOKEN_URI };
}

export function readToken(file: string): TokenFile | null {
  try {
    const t = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')) as TokenFile;
    return t && typeof t.refresh_token === 'string' && t.refresh_token ? t : null;
  } catch {
    return null;
  }
}

/** Written whole through a temp file, so a reader never sees half a file and a crash never loses the refresh token. */
export function writeToken(file: string, t: TokenFile): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(t, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Google's error text without anything secret (its body never carries the secret we sent). */
async function tokenRequest(client: OAuthClient, form: Record<string, string>): Promise<{ access_token: string; expires_in?: number; refresh_token?: string; scope?: string }> {
  let res: Response;
  try {
    res = await fetch(client.tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, ...form }).toString(),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    throw new OAuthError(`토큰 서버에 못 닿았어요(${client.tokenUri}): ${(err as Error).message}`);
  }
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof body.access_token !== 'string') {
    const code = typeof body.error === 'string' ? body.error : `HTTP ${res.status}`;
    const hint = code === 'invalid_grant' ? ' (refresh token이 만료·취소됐어요. login을 다시 해 주세요)' : '';
    throw new OAuthError(`토큰 받기 실패: ${code}${typeof body.error_description === 'string' ? ` · ${body.error_description}` : ''}${hint}`);
  }
  return body as { access_token: string; expires_in?: number; refresh_token?: string; scope?: string };
}

export function openBrowser(url: string): void {
  // rundll32 takes the URL as one argument (cmd's start would cut it at &).
  const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch {
    // The URL is printed anyway.
  }
}

export interface LoginOptions {
  files: OAuthFiles;
  /** Called with the login URL once the loopback server listens (default: opens the browser). */
  open?: (url: string) => void;
  log?: (line: string) => void;
  timeoutMs?: number;
  scope?: string;
}

/**
 * Loopback login (RFC 8252): a one-shot server on 127.0.0.1 at a free port, the consent page with PKCE (S256) and a
 * state, the code exchanged for tokens, the refresh token written to the token file. Resolves with the token file.
 */
export async function login(o: LoginOptions): Promise<TokenFile> {
  const client = readClient(o.files.client);
  const log = o.log ?? ((l: string) => console.log(l));
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = b64url(crypto.randomBytes(24));
  const scope = o.scope ?? SCOPE;

  const server = http.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  const redirectUri = `http://127.0.0.1:${port}`;
  try {
    const code = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new OAuthError(`로그인을 ${Math.round((o.timeoutMs ?? LOGIN_TIMEOUT_MS) / 1000)}초 안에 마치지 않았어요. login을 다시 해 주세요`)), o.timeoutMs ?? LOGIN_TIMEOUT_MS);
      server.on('request', (req, res) => {
        const u = new URL(req.url ?? '/', redirectUri);
        const reply = (status: number, text: string) => {
          res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html><meta charset="utf-8"><p>${text}</p>`);
        };
        // Only the redirect carries state; anything else (a favicon) is not an answer.
        if (!u.searchParams.has('state')) return reply(404, '');
        if (u.searchParams.get('state') !== state) return reply(400, '맞지 않는 로그인 응답이에요. 이 창을 닫아 주세요.');
        clearTimeout(timer);
        const error = u.searchParams.get('error');
        const got = u.searchParams.get('code');
        if (error || !got) {
          reply(400, '로그인이 승인되지 않았어요. 이 창을 닫아 주세요.');
          return reject(new OAuthError(`로그인이 승인되지 않았어요: ${error ?? '코드 없음'}`));
        }
        reply(200, '로그인이 끝났어요. 이 창을 닫고 비서 대화로 돌아가 주세요.');
        resolve(got);
      });
      const url = `${client.authUri}?${new URLSearchParams({
        client_id: client.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope,
        access_type: 'offline',
        // consent: Google gives a refresh token again even when this account approved the app before.
        prompt: 'consent',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
      }).toString()}`;
      log('브라우저에서 Google 계정으로 승인해 주세요(브라우저가 안 열리면 아래 주소를 직접 여세요):');
      log(url);
      (o.open ?? openBrowser)(url);
    });
    const got = await tokenRequest(client, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri });
    if (!got.refresh_token) throw new OAuthError('Google이 refresh token을 주지 않았어요. https://myaccount.google.com/permissions 에서 이 앱의 접근을 지운 뒤 login을 다시 해 주세요');
    const token: TokenFile = {
      refresh_token: got.refresh_token,
      scope: got.scope ?? scope,
      access_token: got.access_token,
      expires_at: Date.now() + (got.expires_in ?? 3600) * 1000,
      obtained_at: new Date().toISOString(),
    };
    writeToken(o.files.token, token);
    log(`로그인 끝: refresh token을 키 폴더의 ${path.basename(o.files.token)}에 썼어요`);
    return token;
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
}

/** An access token: the cached one until a minute before it expires, else refreshed (and cached in the token file). */
export async function getAccessToken(opts: { files?: OAuthFiles; now?: () => number } = {}): Promise<{ access_token: string; expires_at: number }> {
  const files = opts.files ?? oauthFiles();
  const now = opts.now ?? Date.now;
  const t = readToken(files.token);
  if (!t) throw new OAuthError(`토큰 파일이 없거나 refresh token이 없어요: ${files.token} (login을 먼저 해 주세요)`);
  if (t.access_token && typeof t.expires_at === 'number' && t.expires_at - EARLY_MS > now()) return { access_token: t.access_token, expires_at: t.expires_at };
  const client = readClient(files.client);
  const got = await tokenRequest(client, { grant_type: 'refresh_token', refresh_token: t.refresh_token });
  const next: TokenFile = { ...t, access_token: got.access_token, expires_at: now() + (got.expires_in ?? 3600) * 1000, ...(got.refresh_token ? { refresh_token: got.refresh_token } : {}) };
  writeToken(files.token, next);
  return { access_token: next.access_token!, expires_at: next.expires_at! };
}

export interface UpcomingEvent {
  start: string;
  summary: string;
}

/** The next few events of the primary calendar (read only). */
export async function upcoming(opts: { files?: OAuthFiles; count?: number; apiBase?: string } = {}): Promise<UpcomingEvent[]> {
  const { access_token } = await getAccessToken({ files: opts.files });
  const q = new URLSearchParams({ timeMin: new Date().toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: String(opts.count ?? 5) });
  const res = await fetch(`${opts.apiBase ?? API_BASE}/calendars/primary/events?${q}`, { headers: { authorization: `Bearer ${access_token}` }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  const body = (await res.json().catch(() => ({}))) as { items?: { summary?: string; start?: { dateTime?: string; date?: string } }[]; error?: { message?: string } };
  if (!res.ok) {
    const hint = res.status === 403 ? ' (Google Cloud 프로젝트에서 Google Calendar API를 켰는지 봐 주세요)' : '';
    throw new OAuthError(`Calendar API 실패: HTTP ${res.status}${body.error?.message ? ` · ${body.error.message}` : ''}${hint}`);
  }
  return (body.items ?? []).map((e) => ({
    start: e.start?.dateTime ? formatLocal(e.start.dateTime) : `${e.start?.date ?? '?'} (종일)`,
    summary: e.summary ?? '(제목 없음)',
  }));
}

const USAGE = `쓰는 법:
  node bin/google-calendar-oauth.mjs login [--no-browser] [--timeout <초>]
  node bin/google-calendar-oauth.mjs token [--json]
  node bin/google-calendar-oauth.mjs check [--count <개수>]`;

export async function main(argv: string[], out: (l: string) => void = (l) => console.log(l)): Promise<number> {
  const [cmd, ...rest] = argv;
  const flag = (name: string) => rest.includes(name);
  const value = (name: string) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const num = (name: string, dflt: number) => {
    const v = value(name);
    if (v === undefined) return dflt;
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) throw new UsageError(`${name}에는 양의 정수를 주세요: ${v}`);
    return n;
  };
  try {
    if (cmd === 'login') {
      await login({ files: oauthFiles(), log: out, timeoutMs: num('--timeout', LOGIN_TIMEOUT_MS / 1000) * 1000, ...(flag('--no-browser') ? { open: () => {} } : {}) });
      return 0;
    }
    if (cmd === 'token') {
      const t = await getAccessToken();
      out(flag('--json') ? JSON.stringify(t) : t.access_token);
      return 0;
    }
    if (cmd === 'check') {
      const list = await upcoming({ count: num('--count', 5) });
      out(list.length ? `다가오는 일정 ${list.length}개:` : '연결은 됐어요. 다가오는 일정은 없어요.');
      for (const e of list) out(`- ${e.start} ${e.summary}`);
      return 0;
    }
  } catch (err) {
    if (err instanceof UsageError) {
      out(err.message);
      out(USAGE);
      return 2;
    }
    if (err instanceof OAuthError) {
      out(err.message);
      return 1;
    }
    throw err;
  }
  out(USAGE);
  return 2;
}


if (['google-calendar-oauth.mjs', 'google-calendar-oauth.ts'].includes(path.basename(process.argv[1] ?? ''))) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (err) => {
      console.error((err as Error).message);
      process.exitCode = 1;
    },
  );
}
