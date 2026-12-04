/**
 * 비서 MCP 서버의 실수 기록 도구(기능 'mistake-guards'): record_mistake(한 건 적기), update_mistake(옮긴 장치·재발 채우기),
 * list_mistakes(목록과 분류별 수). 같은 실수를 장치로 옮기는 데 쓰는 기록이라, 답할 때 자동으로 읽히지 않는다.
 */
import { z } from 'zod';
import { formatLocal } from '../core/kst-time.ts';
import { guardsOn } from '../mistake-guards/mistake-guard-settings.ts';
import { answerCheck } from '../mistake-guards/answer-check-table.ts';
import { TOOL_HOOK_GUARDS } from '../mistake-guards/tool-hook-hits.ts';
import { composeRefusalName } from '../mistake-guards/stop-guard.ts';
import { MISTAKE_CAUSES, type Store, type WarnPrecision } from '../store/store.ts';
import { SECRETARY_PLACE, type GuardHitCount } from '../store/mistake-guards.ts';
import { fail, ok, type ToolContext } from './tool-common.ts';
import { formatMistake, recordMistakeCall, RECORD_MISTAKE_SHAPE } from '../mistake-guards/record-mistake.ts';

export const MISTAKE_TOOLS = ['record_mistake', 'update_mistake', 'list_mistakes'] as const;

export { formatMistake, similarGroups } from '../mistake-guards/record-mistake.ts';

/** How many days back list_mistakes counts the guards' catches from the turn record. */
export const GUARD_HIT_DAYS = 30;

/**
 * What a catch at a level did, in the user's words. The level name `block` stays as it is stored (turn_tools.guard, this
 * PC's levels setting) but means two things: a tool hook's block refuses the call ("막음"); a Stop check's block never sends
 * the turn back since the user's call of 2026-11-28 and goes into the mistakes record right away ("바로 기록"). A warn is
 * told on the next prompt and recorded only once set right ("알림").
 */
export function levelWord(hook: string, level: 'block' | 'warn'): string {
  if (level === 'warn') return '알림';
  return hook === 'Stop' ? '바로 기록' : '막음';
}

/**
 * The guards' catches from the turn record (store guardHitSummary), one line each: hook, guard, what its level did, count,
 * last. A guard whose catches say what the call was read as (the outside-work stop) gets one line under it per reading,
 * most first: those it misread can be told from the right ones and counted. One that also caught outside the secretary's
 * session (a work session, a run-job) first gets a line of its count per session.
 */
export function formatGuardHits(rows: GuardHitCount[]): string[] {
  return rows.flatMap((r) => {
    const refusal = composeRefusalName(r.check);
    const name = TOOL_HOOK_GUARDS[r.check as keyof typeof TOOL_HOOK_GUARDS] ?? answerCheck(r.check)?.name ?? refusal ?? r.check;
    const most = (o: Record<string, number> = {}) => Object.entries(o).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const places = most(r.places);
    const bySession = places.some(([p]) => p !== SECRETARY_PLACE) ? [`  - 세션별: ${places.map(([p, n]) => `${p} ${n}번`).join(' · ')}`] : [];
    return [`- ${r.hook} ${name}(${r.check}, ${refusal ? '횟수만' : levelWord(r.hook, r.level)}): ${r.n}번 · 마지막 ${formatLocal(r.last_at)}`, ...bySession, ...most(r.details).map(([d, n]) => `  - ${d}: ${n}번`)];
  });
}

/**
 * How often each Stop warning was right (store warnPrecision), one line each: the check, turns caught, set right by the next
 * answer ("맞음"), not set right ("안 고침"), the share right of those decided, and those not decided yet.
 */
export function formatWarnPrecision(rows: WarnPrecision[]): string[] {
  return rows.map((r) => {
    const decided = r.fixed + r.unfixed;
    const pct = decided ? `${Math.round((r.fixed / decided) * 100)}%` : '판정 없음';
    const open = r.caught - decided;
    return `- ${answerCheck(r.check)?.name ?? r.check}(${r.check}): 걸림 ${r.caught} · 맞음 ${r.fixed} · 안 고침 ${r.unfixed} · 맞음 비율 ${pct}${open ? ` · 판정 전 ${open}` : ''}`;
  });
}

/** The two closing parts of list_mistakes: the guards' catches and how often each warning was right, both over the last GUARD_HIT_DAYS days. */
export function guardSections(store: Pick<Store, 'guardHitSummary' | 'warnPrecision'>, now = Date.now()): string[] {
  const since = new Date(now - GUARD_HIT_DAYS * 86_400_000).toISOString();
  const hits = formatGuardHits(store.guardHitSummary(since));
  const precision = formatWarnPrecision(store.warnPrecision(since));
  return [
    '',
    `훅이 걸린 수(최근 ${GUARD_HIT_DAYS}일)`,
    ...(hits.length ? hits : ['- 없음']),
    '',
    `알림 검사가 맞게 걸린 비율(최근 ${GUARD_HIT_DAYS}일, 맞음 = 다음 답이 "> 바로잡음(분류)"로 바로잡음, 안 고침 = 바로잡지 않음, 판정 전 = 다음 답 전이거나 이 집계 전 걸림)`,
    ...(precision.length ? precision : ['- 없음']),
  ];
}

/** record_mistake, update_mistake, list_mistakes: only while the feature is on in features.json. */
export function registerMistakeTools({ server, store }: ToolContext): void {
  if (!guardsOn()) return;

  server.registerTool(
    'record_mistake',
    {
      description:
        '실수 한 건을 기록한다. 사용자가 비서나 업무 세션·run-job·서브에이전트의 실수를 바로잡았을 때, 비서가 검수에서 보고의 틀린 점을 찾았을 때, 훅·검사 스크립트가 막은 것이 실수였을 때 그 자리에서 부른다. ' +
        '같은 종류는 같은 분류 이름(group)으로 적는다(예: 영어 답, 폴더 위치, 질문 기호, 경로 표기, 보고 검수 없이 전함, 지시서 누락). 같은 분류가 전에 있었으면 재발로 센다.',
      inputSchema: RECORD_MISTAKE_SHAPE,
    },
    async (a) => ok(recordMistakeCall(store, a).text),
  );

  server.registerTool(
    'update_mistake',
    {
      description: '기록한 실수에 나중에 정해진 것을 채운다: 분류 이름(group, 같은 종류의 기존 분류로 옮길 때), 옮긴 장치(guard), 재발 여부(recurred), 피해, 규칙 위치.',
      inputSchema: {
        id: z.number().int().describe('실수 번호(list_mistakes의 #)'),
        group: z.string().min(1).optional().describe('분류 이름을 바꿀 때(같은 종류의 기존 분류로 옮길 때)'),
        guard: z.string().optional(),
        recurred: z.boolean().optional(),
        harm: z.string().optional(),
        rule_ref: z.string().optional(),
      },
    },
    async ({ id, group, guard, recurred, harm, rule_ref }) => {
      const m = store.updateMistake(id, { group, guard, recurred, harm, ruleRef: rule_ref });
      return m ? ok(formatMistake(m)) : fail(`이 번호의 실수 기록이 없어요: #${id}`);
    },
  );

  server.registerTool(
    'list_mistakes',
    {
      description: `실수 기록을 보여 준다. 분류별 수(재발, 장치 있음)를 먼저, 그 뒤 최근 기록. group·cause로 거를 수 있다. 맨 끝에 최근 ${GUARD_HIT_DAYS}일 동안 훅(Stop 답변 검사, PreToolUse 폴더 쓰기 막기, PostToolUse 반복 작업 알림, 서브에이전트 보고 대조, PreToolUse 바깥 일 멈춤은 막은 것마다)이 걸린 수와, 알리기만 하는 답변 검사마다 맞게 걸린 비율(다음 답이 바로잡은 수)을 붙인다.`,
      inputSchema: {
        group: z.string().optional().describe('이 분류만'),
        cause: z.enum(MISTAKE_CAUSES).optional().describe('이 원인만'),
        limit: z.number().int().min(1).max(200).optional().describe('기록 수(기본 20)'),
      },
    },
    async ({ group, cause, limit }) => {
      const groups = store.mistakeGroups();
      const rows = store.listMistakes({ group, cause, limit: limit ?? 20 });
      if (!groups.length) return ok(['실수 기록이 없어요.', ...guardSections(store)].join('\n'));
      const head = groups.map((g) => `- ${g.group_name}: ${g.n}건(재발 ${g.recurred ?? 0}) · 마지막 ${formatLocal(g.last_at)} · ${g.guarded ? '장치 있음' : '장치 없음'}`);
      return ok([`분류별 (${groups.length}개)`, ...head, '', `기록 (${rows.length}건)`, ...rows.map(formatMistake), ...guardSections(store)].join('\n'));
    },
  );
}
