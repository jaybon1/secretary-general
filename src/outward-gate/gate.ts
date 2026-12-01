/**
 * 바깥 일을 할지 멈출지 정한다(사용자 결정 2026-12-01). 훅(hook.ts)이 바깥 일로 읽은 것(classify.ts)마다 지금 업무를 찾고, 그 업무의 규칙을
 * 찾는 순서대로 본 뒤(rules.ts), 바로가 아니면 그 업무의 한 번 허용을 하나 쓰고, 그것도 없으면 막는다.
 *
 * 지금 업무는 확실한 연결로만 찾는다(짐작하지 않는다). 못 찾으면 멈춤이다.
 *   1. run-job: run-job.ps1 -Work <업무 번호>가 claude 프로세스에 넣은 환경변수(WORK_ENV). 훅은 claude의 환경을 물려받고, 그 세션의
 *      모델이 셸에서 바꿀 수 없다.
 *   2. 업무 세션: 끝나지 않은 업무 가운데 session_ref가 이 세션인 것(업무 세션을 띄운 뒤 비서가 update_work로 적는 값). 둘 이상이면 진행인
 *      것 하나일 때만.
 *   3. 비서 세션(서브에이전트 포함, 같은 세션 id): 비서가 outward_gate 도구로 알린 이 세션의 지금 업무(FOCUS_PREFIX, 그 업무가 끝나지 않았을 때만).
 */
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Store, type GuardHit } from '../store/store.ts';
import { addHookHit } from '../store/mistake-guards.ts';
import type { Work } from '../store/works.ts';
import { openPasses, openWorksOfSession, takePass, workRules, workspaceRules } from '../store/outward.ts';
import { refMatches } from '../workspace/worker-asking.ts';
import { mcpToolName, TOOL } from '../core/names.ts';
import { nowIso } from '../core/kst-time.ts';
import { passFits, resolve, type Place, type Resolved } from './rules.ts';
import type { Outward } from './classify.ts';

/** The environment variable run-job.ps1 -Work sets on its claude process: the work the run does. */
export const WORK_ENV = 'SECRETARY_OUTWARD_WORK';
/** The environment variable run-job.ps1 sets on every claude process it starts (with -Work or not): the session is a run-job. */
export const RUN_JOB_ENV = 'SECRETARY_RUN_JOB';
/** The meta key of a session's work as the secretary told it ("<prefix><session id>": the idle tick drops those of quiet sessions). */
export const FOCUS_PREFIX = 'outward_focus:';
export const OUTWARD_SESSION_PREFIXES = [FOCUS_PREFIX];

export interface GateInput {
  session_id?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_use_id?: string;
  cwd?: string;
}

export type Found = { work: Work; how: 'run-job' | '업무 세션' | '비서가 알린 업무' } | { work?: undefined; why: string };

const open = (w: Work | undefined): w is Work => !!w && w.status !== '완료' && w.status !== '취소';

/** The work this call belongs to, through the sure links only. */
export function currentWork(db: DatabaseSync, input: GateInput, env: NodeJS.ProcessEnv = process.env): Found {
  const store = new Store(db);
  const fromEnv = Number.parseInt(env[WORK_ENV] ?? '', 10);
  if (Number.isInteger(fromEnv) && fromEnv > 0) {
    const w = store.getWork(fromEnv);
    return open(w) ? { work: w, how: 'run-job' } : { why: `run-job이 받은 업무 #${fromEnv}이 없거나 끝났다` };
  }
  const sid = input.session_id ?? '';
  if (sid) {
    const mine = openWorksOfSession(db, (ref) => refMatches(ref, sid));
    const going = mine.filter((w) => w.status === '진행');
    if (mine.length === 1) return { work: mine[0], how: '업무 세션' };
    if (going.length === 1) return { work: going[0], how: '업무 세션' };
    if (mine.length > 1) return { why: `이 세션(session_ref)에 끝나지 않은 업무가 여럿이다(${mine.map((w) => `#${w.id}`).join(', ')})` };
    const focus = store.getJson<{ work: number }>(FOCUS_PREFIX + sid);
    if (focus) {
      const w = store.getWork(focus.work);
      if (open(w)) return { work: w, how: '비서가 알린 업무' };
    }
  }
  return { why: '이 세션이 지금 어느 업무를 하는지 알 수 없다' };
}

const inside = (dir: string, folder: string) => {
  const n = (p: string) => {
    const r = path.resolve(p).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const d = n(dir);
  const f = n(folder);
  return d === f || d.startsWith(f + path.sep);
};

/**
 * The session a refusal outside the secretary's own came from, as the guards' record names it: 'run-job' (run-job.ps1
 * sets RUN_JOB_ENV, and WORK_ENV with -Work), else '업무 세션 <공간 이름>', the workspace whose folder holds the session's
 * project folder (Claude Code's CLAUDE_PROJECT_DIR, else the call's cwd); that folder's own name when no workspace does.
 */
export function sessionPlace(db: DatabaseSync, input: GateInput, env: NodeJS.ProcessEnv = process.env, projectDir = process.env.CLAUDE_PROJECT_DIR): string {
  if (env[RUN_JOB_ENV] || env[WORK_ENV]) return 'run-job';
  const dir = projectDir || input.cwd || '';
  if (!dir) return '업무 세션(폴더 모름)';
  const ws = new Store(db).listWorkspaces().find((w) => inside(dir, w.folder));
  return `업무 세션 ${ws?.title || path.basename(path.resolve(dir))}`;
}

/**
 * A refusal in a work session or a run-job, kept in the guards' record straight away (the secretary's own goes through the
 * per-session file its Stop hook takes: mistake-guards/tool-hook-hits.ts): those sessions have no secretary Stop hook to
 * take a file, and the hook has the database open already, having read the work's rules. One row per call.
 */
export function noteRefusalOutside(db: DatabaseSync, input: GateInput, hit: Omit<GuardHit, 'where' | 'at'>, env: NodeJS.ProcessEnv = process.env, now = nowIso()): void {
  if (!input.session_id) return;
  addHookHit(db, input.session_id, { ...hit, at: now, where: sessionPlace(db, input, env) }, input.tool_use_id || `${now}:${process.pid}`);
}

/** The places a work's rules are looked for in, in order: the work, the works above it, its workspace. */
export function placesOf(db: DatabaseSync, work: Work): Place[] {
  const store = new Store(db);
  const up = store.ancestorWorks(work.id);
  const places: Place[] = [work, ...up].map((w) => ({ label: `업무 #${w.id}(${w.title})`, rules: workRules(db, w.id) }));
  const wsId = work.workspace_id ?? up.find((w) => w.workspace_id !== null)?.workspace_id ?? null;
  const ws = wsId !== null ? store.getWorkspace(wsId) : undefined;
  if (ws) places.push({ label: `공간 #${ws.id}(${ws.title}) 기본값`, rules: workspaceRules(db, ws.id) });
  return places;
}

const targetText = (o: Outward) => (o.targets.length ? o.targets.join(', ') : '대상 못 읽음');

function whyStopped(r: Resolved[]): string {
  const stopped = r.find((x) => x.mode === '멈춤')!;
  const t = stopped.target ?? '대상 못 읽음';
  return stopped.place ? `${stopped.place}의 규칙이 멈춤이다(${t})` : `이 갈래·대상을 '바로'로 정한 규칙이 업무·상위 업무·공간 어디에도 없다(${t})`;
}

/** The refusal: what was stopped and why, and what each kind of session does next. */
export function refusal(o: Outward, why: string, work?: Work): string {
  const tool = mcpToolName(TOOL.outwardGate);
  const target = o.targets.length === 1 ? o.targets[0] : o.targets.length ? o.targets.join(', ') : '';
  const args = `action allow_once, work_id ${work ? work.id : '<업무 번호>'}, kind ${o.kind}${target ? `, target ${o.targets.length === 1 ? target : '<대상 하나>'}` : ''}, quote <사용자 말 그대로>`;
  return [
    `[바깥 일 멈춤] ${o.kind}(${targetText(o)}): ${o.what}.`,
    `까닭: ${why}.`,
    '우회하지 말고(다른 명령·스크립트·브라우저로 같은 일을 하지 말고) 사용자 확인을 받는다.',
    '업무 세션·run-job이면 실행할 명령 한 줄과 갈래·대상을 [질문]으로 비서에게 넘긴다.',
    `비서는 사용자에게 "${o.kind}(${targetText(o)})을 할까요? 다음부터 이 대상은 바로 할까요?"를 묻고, 하라는 답을 받으면 ${tool}(${args})로 한 번 허용한 뒤 다시 한다(다음부터 바로면 remember도 준다).`,
    ...(work ? [] : [`비서가 직접 하는 업무면 먼저 ${tool}(action focus, work_id <업무 번호>)로 이 세션의 지금 업무를 알린다.`]),
  ].join(' ');
}

/** A refusal names the piece it stopped at (the hook notes it in the guards' catches: mistake-guards/tool-hook-hits.ts). */
export type Decision = { allow: true; used: number } | { allow: false; reason: string; blocked: Outward };

/**
 * Whether a tool call doing `outward` goes ahead: every piece by a 바로 rule, or by one of its work's one-time allowances
 * (used up only when the whole call goes ahead).
 */
export function decide(db: DatabaseSync, input: GateInput, outward: Outward[], env: NodeJS.ProcessEnv = process.env, now = nowIso()): Decision {
  if (!outward.length) return { allow: true, used: 0 };
  const found = currentWork(db, input, env);
  if (!found.work) return { allow: false, reason: refusal(outward[0], found.why), blocked: outward[0] };
  const work = found.work;
  const places = placesOf(db, work);
  const needPass: Outward[] = [];
  for (const o of outward) {
    const r = resolve(places, o.kind, o.targets);
    if (r.every((x) => x.mode === '바로')) continue;
    const passes = openPasses(db, work.id, now);
    if (!passes.some((p) => passFits(p, o.kind, o.targets))) {
      const usedBySameCall = input.tool_use_id && takePass(db, work.id, (p) => p.used_by === input.tool_use_id && passFits(p, o.kind, o.targets), input.tool_use_id, () => '', now);
      if (usedBySameCall) continue;
      return { allow: false, reason: refusal(o, `업무 #${work.id}(${work.title}, ${found.how}): ${whyStopped(r)}`, work), blocked: o };
    }
    needPass.push(o);
  }
  let used = 0;
  for (const o of needPass) {
    const p = takePass(db, work.id, (x) => passFits(x, o.kind, o.targets), input.tool_use_id ?? '', (x) => `한 번 허용을 씀: ${x.kind} ${x.target ?? '(전체)'} ← ${o.what}`, now);
    if (!p) return { allow: false, reason: refusal(o, `업무 #${work.id}(${work.title}): 한 번 허용이 이미 쓰였다`, work), blocked: o };
    used++;
  }
  return { allow: true, used };
}
