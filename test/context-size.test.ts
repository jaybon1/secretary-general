import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { contextNudge } from '../src/hooks/context-size-nudge.ts';
import { sessionStartContext } from '../src/hooks/session-start.ts';
import { tempStore } from './helpers.ts';

test('the /clear nudge comes once at 250k and again every 50k', () => {
  const store = tempStore();
  assert.equal(contextNudge(store, 's', 249_000), '');
  assert.match(contextNudge(store, 's', 251_000), /25만 토큰 이상/);
  // 없으면 놓치는 실수: 같은 이야기를 이어 가는데도 /clear만 권해, 사용자가 앞 대화를 비우고 처음부터 다시 설명한다(2026-11-12 결정: 이어 가면 /compact).
  assert.match(contextNudge(store, 'compact', 251_000), /\/compact\(같은 이야기를 이어 갈 때[^]*\/clear\(다른 이야기로 넘어갈 때/);
  // 없으면 놓치는 실수: 할 일이 남은 답에서 /clear를 권해, 사용자가 이어 할 일의 앞 대화를 비운다(2026-11-14 사용자 결정: 그때는 /compact만).
  assert.match(contextNudge(store, 'todo', 251_000), /"없음"이면:[^]*\/clear[^]*할 일이 있으면:[^]*\/compact/);
  assert.doesNotMatch(contextNudge(store, 'todo2', 251_000).split('할 일이 있으면')[1], /\/clear/);
  assert.equal(contextNudge(store, 's', 290_000), '');
  // 없으면 놓치는 실수: 반올림하면 실제보다 큰 숫자를 말한다(내림해 "N만 토큰 이상"으로 쓴다).
  assert.match(contextNudge(store, 's', 309_000), /30만 토큰 이상/);
  assert.match(contextNudge(store, 'other', 252_000), /25만 토큰 이상/);
  // 없으면 놓치는 실수: 압축 뒤에도 앞서 안내한 단계를 기억해, 다시 25만 토큰이 넘어도 안내가 안 나온다(2026-11-12 결정: 압축하면 다시 센다).
  sessionStartContext(store, 's', 'resume');
  assert.equal(contextNudge(store, 's', 260_000), '', 'a resume keeps the step');
  sessionStartContext(store, 's', 'compact');
  assert.equal(contextNudge(store, 's', 60_000), '');
  assert.match(contextNudge(store, 's', 251_000), /25만 토큰 이상/);
  assert.equal(contextNudge(store, 'other', 290_000), '', 'another session keeps its own step');
});

