import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir, write } from './helpers.ts';
import { getAccessToken, login, readToken, upcoming, writeToken, type OAuthFiles } from '../scripts/calendar/google-calendar-oauth.ts';

/** A fake Google: the token endpoint (code and refresh grants) and the events list, recording what it was sent. */
async function fakeGoogle() {
  const seen: Record<string, string>[] = [];
  let refreshAnswer: { status: number; body: unknown } = { status: 200, body: { access_token: 'at-refreshed', expires_in: 3600 } };
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.url === '/token') {
        const form = Object.fromEntries(new URLSearchParams(data));
        seen.push(form);
        if (form.grant_type === 'authorization_code') return send(200, { access_token: 'at-first', expires_in: 3600, refresh_token: 'rt-1', scope: 'https://www.googleapis.com/auth/calendar.events' });
        return send(refreshAnswer.status, refreshAnswer.body);
      }
      if (req.url?.startsWith('/calendar/calendars/primary/events')) {
        seen.push({ auth: String(req.headers.authorization) });
        return send(200, { items: [{ summary: '치과', start: { dateTime: '2026-11-25T05:00:00Z' } }, { summary: '기념일', start: { date: '2026-11-30' } }] });
      }
      send(404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { base, seen, server, setRefresh: (a: typeof refreshAnswer) => (refreshAnswer = a) };
}

function keyFiles(tokenUri: string): OAuthFiles {
  const dir = tempDir();
  const files = { client: path.join(dir, 'google-calendar-oauth-client-alice-test.json'), token: path.join(dir, 'google-calendar-oauth-token-alice-test.json') };
  write(files.client, JSON.stringify({ installed: { client_id: 'cid.apps.googleusercontent.com', client_secret: 'csecret', auth_uri: 'https://accounts.example/auth', token_uri: tokenUri, redirect_uris: ['http://localhost'] } }));
  return files;
}

// 없으면 놓치는 실수: loopback 로그인이 PKCE 검증값·redirect_uri를 토큰 교환에 빼먹거나 state를 확인하지 않아 Google이 거절하는데(실제 로그인은 사용자
// 승인이 있어야 해서 시험에서 못 본다) 모르고 넘어가고, 받은 refresh token을 토큰 파일에 안 써 다음 실행이 다시 로그인을 요구한다.
test('google calendar oauth login: the code is exchanged with the PKCE verifier and redirect, and the refresh token is written', async () => {
  const g = await fakeGoogle();
  try {
    const files = keyFiles(`${g.base}/token`);
    let loginUrl = '';
    const token = await login({
      files,
      log: () => {},
      timeoutMs: 10_000,
      // The user's browser: approves and is sent back to the loopback address with the code and the same state.
      open: (url) => {
        loginUrl = url;
        const q = new URL(url).searchParams;
        void fetch(`${q.get('redirect_uri')}/?state=${q.get('state')}&code=auth-code-1`);
      },
    });
    const q = new URL(loginUrl).searchParams;
    assert.equal(q.get('scope'), 'https://www.googleapis.com/auth/calendar.events');
    assert.equal(q.get('access_type'), 'offline');
    assert.equal(q.get('code_challenge_method'), 'S256');
    assert.match(q.get('redirect_uri') ?? '', /^http:\/\/127\.0\.0\.1:\d+$/);
    const sent = g.seen[0];
    assert.equal(sent.grant_type, 'authorization_code');
    assert.equal(sent.code, 'auth-code-1');
    assert.equal(sent.redirect_uri, q.get('redirect_uri'));
    assert.equal(sent.client_secret, 'csecret');
    const challenge = crypto.createHash('sha256').update(sent.code_verifier).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    assert.equal(challenge, q.get('code_challenge'));
    assert.equal(token.refresh_token, 'rt-1');
    assert.equal(readToken(files.token)?.refresh_token, 'rt-1');
  } finally {
    g.server.close();
    g.server.closeAllConnections();
  }
});

// 없으면 놓치는 실수: 캐시한 access token이 만료된 뒤에도 그대로 주거나, refresh가 토큰 파일의 refresh token을 덮어 지워 다음 refresh가 못 되거나,
// 취소된 토큰(invalid_grant)에서 다시 로그인하라는 말 없이 실패한다.
test('google calendar oauth token: cached until near expiry, then refreshed keeping the refresh token; a revoked one asks for login', async () => {
  const g = await fakeGoogle();
  try {
    const files = keyFiles(`${g.base}/token`);
    let now = 1_000_000;
    writeToken(files.token, { refresh_token: 'rt-1', access_token: 'at-cached', expires_at: now + 10 * 60_000 });
    assert.equal((await getAccessToken({ files, now: () => now })).access_token, 'at-cached');
    assert.equal(g.seen.length, 0, 'no refresh while the cached one is good');
    now += 10 * 60_000 - 30_000;
    assert.equal((await getAccessToken({ files, now: () => now })).access_token, 'at-refreshed');
    assert.deepEqual({ grant: g.seen[0].grant_type, rt: g.seen[0].refresh_token }, { grant: 'refresh_token', rt: 'rt-1' });
    const saved = readToken(files.token);
    assert.equal(saved?.refresh_token, 'rt-1');
    assert.equal(saved?.access_token, 'at-refreshed');
    assert.equal(saved?.expires_at, now + 3600_000);
    // The events list goes out with the token.
    const events = await upcoming({ files, apiBase: `${g.base}/calendar` });
    assert.deepEqual(events.map((e) => e.summary), ['치과', '기념일']);
    assert.match(events[1].start, /종일/);
    assert.ok(g.seen.some((s) => s.auth === 'Bearer at-refreshed'));
    g.setRefresh({ status: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } });
    writeToken(files.token, { refresh_token: 'rt-1' });
    await assert.rejects(getAccessToken({ files }), /invalid_grant[\s\S]*login/);
  } finally {
    g.server.close();
    g.server.closeAllConnections();
  }
});
