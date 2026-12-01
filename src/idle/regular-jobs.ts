/**
 * Regular jobs (정기 업무): work the user puts on a list to run every so many minutes, apart from any chat session, so a
 * watch never has to be set again in a session (and a session of another account gets the report the same way). The
 * idle jobs' tick (every 5 minutes, idle-jobs.ts) starts each job whose turn has come, in a process of its own (`node
 * src/cli.ts regular-job run <name> --claimed`), so a long one holds up neither the tick nor the other jobs; its record in
 * meta (regular_job:<name>, staff/job-record.ts) says it runs, and a tick does not start it twice (as the consolidation's).
 *
 * One job:
 *   1. the program step: a command run with no model (check.command and check.args; {secretary} in them is this
 *      secretary's folder). It looks whether there is anything new and handles itself what a program can. It is given
 *      SECRETARY_REGULAR_JOB (the job's name) and SECRETARY_REGULAR_JOB_STATE (a folder of its own to keep what it has
 *      seen). Exit code 0 is a run that worked; any other is a failure. Its last stdout line, when it is a JSON object,
 *      says what follows: {"report": "…", "title": "…"} a report for the secretary, {"model": "…"} what a model must do.
 *      Nothing (or another line): nothing new.
 *   2. the model step, only when the program step asked for it and the job has a model: run-job (scripts/run-job) with the
 *      job's model, on the subscription with room (usage/subscription-routing.ts runAccount; with every one at the usage
 *      guard's limit it waits: what the program step handed over is kept and given to the next run). Its answer is the
 *      report, unless it starts with NO_REPORT.
 *   3. a report wakes the secretary (a 'wake' row of the secretary's notices, source regular-job): the most recently
 *      active secretary session of any account answers it (secretary-notices/notices.ts, notice-wake/).
 *
 * Where the list is: this secretary's settings file (this-secretary.local.json, the idle-jobs section's regularJobs; core/
 * this-secretary.ts): a command and its paths are this PC's, and two secretaries on one PC keep their own lists. What
 * each run did is in the DB (the record above; the job's work below).
 *
 * The works: each job has one work row (executor 외부 프로그램, status 운영 중), made by `regular-job add`. A run that
 * failed, one that reported or ran the model step, and the first one that worked after a failure add a history row
 * (회차 · 실패, handled: the report itself goes through the wake); a quiet run that found nothing new only updates the
 * record, so get_work's last rows stay the ones that tell something. Failing failStreak times in a row (idle/
 * work-checks.ts) is told and sets the work to 사용자 차례, and a job whose work is not 운영 중 is not started until it is
 * again (`regular-job on`, or update_work).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from '../core/config.ts';
import { formatLocal } from '../core/kst-time.ts';
import { CLI, FEATURE, NOTICE_SOURCE } from '../core/names.ts';
import { NO_MODEL_ENV } from '../core/no-model-calls.ts';
import { scriptPath, secretaryStateDir } from '../core/paths.ts';
import { readThisSecretary, writeThisSecretary } from '../core/this-secretary.ts';
import { pidAlive } from '../core/windows-process.ts';
import { addSecretaryNotice } from '../secretary-notices/notices.ts';
import { finishJob, jobRunning, readJob, type JobRecord } from '../staff/job-record.ts';
import { runJobScript, stripSessionLine } from '../staff/launch.ts';
import { transaction } from '../store/schema.ts';
import type { Store } from '../store/store.ts';
import { ALL_ACCOUNTS_FULL, runAccount } from '../usage/subscription-routing.ts';

/** The settings section the list is in (the idle jobs feature's own). */
export const REGULAR_JOBS_SECTION = FEATURE.idleJobs;
/** The idle tick's interval (scheduled task 'Secretary Idle Jobs'): no job runs more often. */
export const MIN_EVERY_MINUTES = 5;
/** A turn counts as come this much early, so a 60-minute job started by one 5-minute tick is due again at the 12th, not the 13th. */
export const DUE_SLACK_MS = 60_000;
export const CHECK_TIMEOUT_MINUTES = 5;
export const MODEL_TIMEOUT_MINUTES = 30;
/** Who the history rows and status changes say did it. */
export const REGULAR_JOB_ACTOR = '정기 업무';
/** The model step's answer that means "nothing for the secretary". */
export const NO_REPORT = '보고 없음';
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const RECORD_PREFIX = 'regular_job:';

export interface RegularJob {
  name: string;
  title: string;
  everyMinutes: number;
  enabled: boolean;
  check: { command: string; args: string[]; cwd?: string; timeoutMinutes: number };
  model?: { model: string; promptFile?: string; folder?: string; provider?: string; timeoutMinutes: number };
  /** The job's work row (works). */
  work?: number;
}

export interface RegularJobRecord extends JobRecord {
  by?: 'idle' | 'manual';
  /** What the program step handed to a model step that could not run (every account full): given to the next run. */
  pending?: string;
  /** The last run's outcome in a line. */
  last?: string;
  runs?: number;
  /** The subscription the last model step ran on. */
  account?: string;
}

const recordKey = (name: string) => `${RECORD_PREFIX}${name}`;
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const minutes = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d);

/** One entry of the list as written, checked: the job, or what is wrong with it. */
export function normalizeJob(raw: unknown): { job?: RegularJob; problem?: string } {
  if (!raw || typeof raw !== 'object') return { problem: '항목이 { … }가 아님' };
  const r = raw as Record<string, unknown>;
  const name = str(r.name);
  if (!name || !NAME.test(name)) return { problem: `이름이 없거나 소문자·숫자·-가 아님: ${String(r.name)}` };
  const every = Number(r.everyMinutes);
  if (!Number.isFinite(every) || every < MIN_EVERY_MINUTES) return { problem: `${name}: everyMinutes는 ${MIN_EVERY_MINUTES} 이상(쉬는 시간 작업이 ${MIN_EVERY_MINUTES}분마다 깬다)` };
  const c = (r.check ?? {}) as Record<string, unknown>;
  const command = str(c.command);
  if (!command) return { problem: `${name}: check.command(확인 명령) 없음` };
  const args = Array.isArray(c.args) ? c.args.map(String) : [];
  const m = r.model as Record<string, unknown> | undefined;
  const model = m && typeof m === 'object' && str(m.model) ? { model: str(m.model)!, promptFile: str(m.promptFile), folder: str(m.folder), provider: str(m.provider), timeoutMinutes: minutes(m.timeoutMinutes, MODEL_TIMEOUT_MINUTES) } : undefined;
  const work = Number(r.work);
  return {
    job: {
      name,
      title: str(r.title) ?? name,
      everyMinutes: every,
      enabled: r.enabled !== false,
      check: { command, args, cwd: str(c.cwd), timeoutMinutes: minutes(c.timeoutMinutes, CHECK_TIMEOUT_MINUTES) },
      ...(model ? { model: Object.fromEntries(Object.entries(model).filter(([, v]) => v !== undefined)) as RegularJob['model'] } : {}),
      ...(Number.isInteger(work) && work > 0 ? { work } : {}),
    },
  };
}

interface Section {
  regularJobs?: unknown[];
  [k: string]: unknown;
}

function readSection(root: string): Section {
  const r = readThisSecretary<Section>(REGULAR_JOBS_SECTION, { root });
  if (!r.ok) {
    if (r.missing) return {};
    throw new Error(`정기 업무 목록을 못 읽음: ${r.error}`);
  }
  return r.value && typeof r.value === 'object' ? r.value : {};
}

/** The list (this-secretary.local.json idle-jobs.regularJobs) and what is wrong in it (such an entry is left out). */
export function readRegularJobs(root = PROJECT_ROOT): { jobs: RegularJob[]; problems: string[] } {
  const jobs: RegularJob[] = [];
  const problems: string[] = [];
  for (const raw of readSection(root).regularJobs ?? []) {
    const n = normalizeJob(raw);
    if (n.job && jobs.some((j) => j.name === n.job!.name)) problems.push(`${n.job.name}: 같은 이름이 둘`);
    else if (n.job) jobs.push(n.job);
    else problems.push(n.problem!);
  }
  return { jobs, problems };
}

/** Writes the list back, keeping the section's other keys. */
export function writeRegularJobs(jobs: RegularJob[], root = PROJECT_ROOT): void {
  writeThisSecretary(REGULAR_JOBS_SECTION, { ...readSection(root), regularJobs: jobs }, root);
}

export function regularJobRecord(store: Store, name: string): RegularJobRecord | undefined {
  return readJob<RegularJobRecord>(store, recordKey(name));
}

/** A run may take both steps' time limits; a record older than that (and two minutes) is a dead one. */
export const limitMs = (j: RegularJob) => (j.check.timeoutMinutes + (j.model?.timeoutMinutes ?? 0) + 2) * 60_000;

/** When the job's turn comes next (ms): its last start and its interval, the slack taken off; 0 when it never ran. */
export function nextDueMs(j: RegularJob, rec: RegularJobRecord | undefined): number {
  return rec ? Date.parse(rec.startedAt) + j.everyMinutes * 60_000 - DUE_SLACK_MS : 0;
}

/**
 * Claims a run: in one transaction, not running → a new record (the last one's pending hand-over and count kept). null when
 * a run holds it.
 */
export function claimRegularJob(store: Store, j: RegularJob, by: 'idle' | 'manual', o: { now?: number; pid?: number; alive?: (pid: number) => boolean } = {}): RegularJobRecord | null {
  const now = o.now ?? Date.now();
  return transaction(store.db, () => {
    const prev = regularJobRecord(store, j.name);
    if (jobRunning(prev, limitMs(j), now, o.alive)) return null;
    const rec: RegularJobRecord = { startedAt: new Date(now).toISOString(), pid: o.pid ?? process.pid, by, ...(prev?.pending ? { pending: prev.pending } : {}), runs: prev?.runs ?? 0 };
    store.setJson(recordKey(j.name), rec);
    return rec;
  });
}

/** Where each job keeps its own state (SECRETARY_REGULAR_JOB_STATE) and the model step's prompt file: <this secretary's records>/regular-jobs. */
export const jobStateRoot = (root = PROJECT_ROOT) => path.join(secretaryStateDir(root), 'regular-jobs');

/** `{secretary}` → this secretary's folder. */
const expand = (s: string, root: string) => s.replaceAll('{secretary}', root);

export interface StepOutput {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** The program step's process: no shell, its own state folder in the environment, killed at its time limit. */
export function runCheckCommand(j: RegularJob, root = PROJECT_ROOT, stateRoot = jobStateRoot(root)): Promise<StepOutput> {
  const state = path.join(stateRoot, j.name);
  fs.mkdirSync(state, { recursive: true });
  const env = { ...process.env, SECRETARY_REGULAR_JOB: j.name, SECRETARY_REGULAR_JOB_STATE: state };
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (r: StepOutput) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(expand(j.check.command, root), j.check.args.map((a) => expand(a, root)), { cwd: j.check.cwd ? expand(j.check.cwd, root) : root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return finish({ code: null, stdout: '', stderr: `확인 명령을 못 띄움: ${(e as Error).message}` });
    }
    const timer = setTimeout(() => {
      child.kill();
      finish({ code: null, stdout, stderr: `${stderr}\n확인 명령 시간 초과(${j.check.timeoutMinutes}분)`.trim() });
    }, j.check.timeoutMinutes * 60_000);
    child.stdout?.on('data', (b: Buffer) => (stdout += b.toString('utf8')));
    child.stderr?.on('data', (b: Buffer) => (stderr += b.toString('utf8')));
    child.on('error', (e) => finish({ code: null, stdout, stderr: `확인 명령을 못 띄움: ${e.message}` }));
    child.on('close', (code) => finish({ code, stdout, stderr }));
  });
}

/** What the program step's last stdout line asks for (a JSON object's report, title and model; nothing else). */
export function parseCheckOutput(stdout: string): { report?: string; title?: string; model?: string } {
  const last = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
  if (!last?.startsWith('{')) return {};
  try {
    const v = JSON.parse(last) as Record<string, unknown>;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    return Object.fromEntries((['report', 'title', 'model'] as const).flatMap((k) => (str(v[k]) ? [[k, str(v[k])!]] : []))) as { report?: string; title?: string; model?: string };
  } catch {
    return {};
  }
}

/** The model step's instructions: the job's prompt file, then what the program step handed over, then how to answer. */
export function modelPrompt(j: RegularJob, input: string, root = PROJECT_ROOT): string {
  const file = j.model?.promptFile ? expand(j.model.promptFile, root) : undefined;
  const base = file ? fs.readFileSync(path.isAbsolute(file) ? file : path.join(root, file), 'utf8').trim() : `정기 업무 '${j.title}'의 확인 명령이 모델이 할 일을 넘겼다. 아래를 처리하라.`;
  return [
    base,
    `## 이번 회차에 확인 명령이 넘긴 것\n\n${input.trim()}`,
    `## 답하는 법\n\n답은 비서에게 보고로 간다. 처리한 것과 사용자가 알거나 정해야 할 것을 짧게 쓴다. 보고할 것이 없으면 첫 줄에 '${NO_REPORT}'만 쓴다.`,
  ].join('\n\n');
}

/** The model step through run-job on `account` (never in a test: core/no-model-calls.ts). */
async function runModelJob(j: RegularJob, account: string, prompt: string, root: string, stateRoot: string): Promise<string> {
  const m = j.model!;
  const file = path.join(stateRoot, j.name, `prompt-${process.pid}.txt`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, prompt, 'utf8');
  try {
    const args = ['-Provider', account, '-Model', m.model, ...(m.folder ? ['-Folder', expand(m.folder, root)] : []), ...(j.work ? ['-Work', String(j.work)] : []), '-New'];
    return stripSessionLine(await runJobScript(args, file, m.timeoutMinutes * 60_000));
  } finally {
    fs.rmSync(file, { force: true });
  }
}

export interface RunDeps {
  root?: string;
  now?: number;
  /** Instead of <this secretary's records>/regular-jobs (jobStateRoot). */
  stateRoot?: string;
  /** The record was claimed by the tick that started this process. */
  claimed?: boolean;
  runCheck?: (j: RegularJob) => Promise<StepOutput>;
  runModel?: (j: RegularJob, account: string, prompt: string) => Promise<string>;
  /** The subscription the model step goes to (null: every one at the usage guard's limit). */
  pickAccount?: (preferred: string) => string | null;
  /** Instead of adding the wake row and starting its delivery. */
  notify?: (n: { title: string; body: string; dedupeKey: string }) => void;
}

export interface RunResult {
  outcome: 'ok' | 'failed' | 'running';
  /** The run's line (the record's last, the history row's text). */
  line: string;
  reports: number;
}

const tail = (s: string) => s.trim().split(/\r?\n/).slice(-3).join(' / ').slice(0, 300);

/** Whether the job's work's last run row is a failure (a run that works then breaks the streak in the history). */
function lastRunFailed(store: Store, workId: number): boolean {
  const row = store.db.prepare("SELECT kind FROM work_events WHERE work_id = ? AND kind IN ('회차', '실패') ORDER BY id DESC LIMIT 1").get(workId) as { kind: string } | undefined;
  return row?.kind === '실패';
}

/** One run of `name` now: the program step, the model step when asked for, the reports as wakes, the record and the history. */
export async function runRegularJob(store: Store, name: string, d: RunDeps = {}): Promise<RunResult> {
  const root = d.root ?? PROJECT_ROOT;
  const stateRoot = d.stateRoot ?? jobStateRoot(root);
  const job = readRegularJobs(root).jobs.find((j) => j.name === name);
  if (!job) throw new Error(`정기 업무가 없어요: ${name} (node src/cli.ts ${CLI.regularJob} list)`);
  let rec: RegularJobRecord | null | undefined;
  if (d.claimed) {
    rec = regularJobRecord(store, name);
    if (!rec || rec.done) throw new Error(`${name}: 쉬는 시간 작업이 잡아 둔 기록이 없어요(--claimed는 쉬는 시간 작업만 줘요).`);
    rec = { ...rec, pid: process.pid };
    store.setJson(recordKey(name), rec);
  } else {
    rec = claimRegularJob(store, job, 'manual', { now: d.now });
    if (!rec) {
      const cur = regularJobRecord(store, name);
      return { outcome: 'running', line: `이미 도는 중(${cur ? formatLocal(cur.startedAt) : '?'}부터)`, reports: 0 };
    }
  }
  const reports: Array<{ title: string; body: string }> = [];
  let pending: string | undefined;
  let account: string | undefined;
  let modelRan = false;
  let failure: string | undefined;
  try {
    const out = await (d.runCheck ?? ((j: RegularJob) => runCheckCommand(j, root, stateRoot)))(job);
    if (out.code !== 0) throw new Error(`확인 명령 실패(종료 코드 ${out.code ?? '없음'}): ${tail(out.stderr || out.stdout) || '(출력 없음)'}`);
    const asked = parseCheckOutput(out.stdout);
    if (asked.report) reports.push({ title: `${job.title}: ${asked.title ?? '보고'}`, body: asked.report });
    const input = [rec.pending, asked.model].filter(Boolean).join('\n\n');
    if (input) {
      if (!job.model) throw new Error('확인 명령이 모델 단계를 넘겼지만 이 정기 업무에 모델 설정이 없음(regular-job set <이름> --model <모델>)');
      const preferred = job.model.provider ?? 'subscription';
      account = (d.pickAccount ?? ((p: string) => runAccount(p, { root })))(preferred) ?? undefined;
      if (!account) {
        pending = input;
        throw new Error(`모델 단계: ${ALL_ACCOUNTS_FULL}`);
      }
      const prompt = modelPrompt(job, input, root);
      modelRan = true;
      let answer: string;
      try {
        answer = (await (d.runModel ?? ((j: RegularJob, a: string, p: string) => runModelJob(j, a, p, root, stateRoot)))(job, account, prompt)).trim();
      } catch (err) {
        pending = input;
        throw new Error(`모델 단계 실패(${account}): ${(err as Error).message.slice(0, 300)}`);
      }
      if (answer && !answer.startsWith(NO_REPORT)) reports.push({ title: `${job.title}: 처리 보고`, body: answer });
    }
  } catch (err) {
    failure = (err as Error).message;
    // A run that failed before the model step keeps what an earlier run still had to hand over.
    pending ??= rec.pending;
  }
  const notify =
    d.notify ??
    ((n: { title: string; body: string; dedupeKey: string }) => addSecretaryNotice(store, { kind: 'wake', source: NOTICE_SOURCE.regularJob, ...n }));
  reports.forEach((r, i) =>
    notify({
      title: r.title,
      body: `${r.body.trim()}\n\n(정기 업무 ${job.name}${account && modelRan ? `, 모델 단계 ${account}` : ''}. 보고를 읽고 사용자에게 알릴 것·정할 것을 답한다. 목록과 마지막 회차: node src/cli.ts ${CLI.regularJob} list)`,
      dedupeKey: `${job.name}:${rec!.startedAt}:${i}`,
    }),
  );
  const line = failure ? `실패: ${failure}` : reports.length ? `보고 ${reports.length}건${modelRan ? ' (모델 단계 거침)' : ''}` : modelRan ? '모델 단계 거침, 보고 없음' : '새 것 없음';
  finishJob(store, recordKey(name), rec, !failure, failure?.slice(0, 300), { last: line.slice(0, 300), runs: (rec.runs ?? 0) + 1, pending, ...(account ? { account } : {}) } as Partial<RegularJobRecord>);
  if (job.work && store.getWork(job.work)) {
    const tell = failure || reports.length || modelRan || lastRunFailed(store, job.work);
    if (tell) store.addWorkEvent({ workId: job.work, kind: failure ? '실패' : '회차', text: line.slice(0, 500), actor: REGULAR_JOB_ACTOR, handled: true });
  }
  return { outcome: failure ? 'failed' : 'ok', line, reports: reports.length };
}

export interface TickDeps {
  root?: string;
  now?: number;
  alive?: (pid: number) => boolean;
  /** Starts `regular-job run <name> --claimed` apart; returns its pid, or undefined when it did not start. */
  launch?: (name: string) => number | undefined;
}

/** `node src/cli.ts regular-job run <name> --claimed` in a process of its own; never in a test. */
export function launchRegularJob(name: string, root = PROJECT_ROOT): number | undefined {
  if (process.env[NO_MODEL_ENV]) return undefined;
  try {
    const child = spawn(process.execPath, ['--no-warnings', scriptPath('cli', root), CLI.regularJob, 'run', name, '--claimed'], { detached: true, stdio: 'ignore', windowsHide: true, cwd: root });
    child.on('error', () => {});
    child.unref();
    return child.pid;
  } catch {
    return undefined;
  }
}

/** Whether the job may run now: on, and its work (when it has one that is there) in operation. */
function jobOn(store: Store, j: RegularJob): boolean {
  if (!j.enabled) return false;
  if (!j.work) return true;
  const w = store.getWork(j.work);
  return !w || w.status === '운영 중';
}

/** The idle tick's part: every job whose turn has come and that does not run is claimed and started apart. One word per job started. */
export function regularJobsTick(store: Store, d: TickDeps = {}): string[] {
  const root = d.root ?? PROJECT_ROOT;
  const now = d.now ?? Date.now();
  const { jobs, problems } = readRegularJobs(root);
  const did: string[] = problems.length ? [`regular-jobs-config(${problems.length})`] : [];
  for (const j of jobs) {
    if (!jobOn(store, j)) continue;
    const rec = regularJobRecord(store, j.name);
    if (jobRunning(rec, limitMs(j), now, d.alive) || now < nextDueMs(j, rec)) continue;
    const claimed = claimRegularJob(store, j, 'idle', { now, alive: d.alive });
    if (!claimed) continue;
    const pid = (d.launch ?? ((n: string) => launchRegularJob(n, root)))(j.name);
    if (pid === undefined) {
      finishJob(store, recordKey(j.name), claimed, false, '실행 프로세스를 못 띄움', { last: '실패: 실행 프로세스를 못 띄움' } as Partial<RegularJobRecord>);
      did.push(`regular-job-failed:${j.name}`);
      continue;
    }
    store.setJson(recordKey(j.name), { ...claimed, pid });
    did.push(`regular-job:${j.name}`);
  }
  return did;
}

// ---- the command: node src/cli.ts regular-job … ----

export const REGULAR_JOB_USAGE =
  'list | add <이름> --every <분> --command <실행 파일> [--arg <인자>]… [--cwd <폴더>] [--title <이름>] [--check-timeout <분>] [--model <opus|sonnet|haiku> [--prompt-file <파일>] [--folder <폴더>] [--provider <공급자>] [--model-timeout <분>]] [--work <업무 번호> | --no-work] | set <이름> [같은 옵션…] [--no-model] [--clear-args] | on <이름> | off <이름> | remove <이름> | run <이름>';

/** The options' words after a subcommand ('--arg' may repeat; flags take no word). */
function parseOptions(args: string[]): { opts: Map<string, string>; argList: string[]; flags: Set<string> } {
  const FLAGS = new Set(['--no-work', '--no-model', '--clear-args', '--claimed']);
  const opts = new Map<string, string>();
  const argList: string[] = [];
  const flags = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (FLAGS.has(a)) flags.add(a);
    else if (a.startsWith('--')) {
      const v = args[++i];
      if (v === undefined) throw new Error(`${a} 뒤에 값이 없어요.`);
      if (a === '--arg') argList.push(v);
      else opts.set(a, v);
    } else throw new Error(`모르는 인자: ${a}`);
  }
  return { opts, argList, flags };
}

const KNOWN = new Set(['--every', '--command', '--cwd', '--title', '--check-timeout', '--model', '--prompt-file', '--folder', '--provider', '--model-timeout', '--work']);

/** The job with the options applied (add: from nothing; set: over the job as it is). */
function applyOptions(base: Partial<RegularJob> & { name: string }, p: ReturnType<typeof parseOptions>): RegularJob {
  for (const k of p.opts.keys()) if (!KNOWN.has(k)) throw new Error(`모르는 옵션: ${k}`);
  const o = p.opts;
  const raw: Record<string, unknown> = {
    name: base.name,
    title: o.get('--title') ?? base.title,
    everyMinutes: o.has('--every') ? Number(o.get('--every')) : base.everyMinutes,
    enabled: base.enabled ?? true,
    check: {
      command: o.get('--command') ?? base.check?.command,
      args: p.argList.length ? p.argList : p.flags.has('--clear-args') ? [] : (base.check?.args ?? []),
      cwd: o.get('--cwd') ?? base.check?.cwd,
      timeoutMinutes: o.has('--check-timeout') ? Number(o.get('--check-timeout')) : base.check?.timeoutMinutes,
    },
    work: base.work,
  };
  const modelOpts = ['--model', '--prompt-file', '--folder', '--provider', '--model-timeout'].some((k) => o.has(k));
  if (!p.flags.has('--no-model') && (base.model || modelOpts)) {
    const m = base.model;
    raw.model = {
      model: o.get('--model') ?? m?.model,
      promptFile: o.get('--prompt-file') ?? m?.promptFile,
      folder: o.get('--folder') ?? m?.folder,
      provider: o.get('--provider') ?? m?.provider,
      timeoutMinutes: o.has('--model-timeout') ? Number(o.get('--model-timeout')) : m?.timeoutMinutes,
    };
    if (!(raw.model as { model?: string }).model) throw new Error('모델 단계에는 --model(opus|sonnet|haiku)이 필요해요.');
  }
  const n = normalizeJob(raw);
  if (!n.job) throw new Error(n.problem);
  return n.job;
}

/** The line `list` shows for a job. */
function listLine(store: Store, j: RegularJob, now: number): string {
  const rec = regularJobRecord(store, j.name);
  const w = j.work ? store.getWork(j.work) : undefined;
  const running = jobRunning(rec, limitMs(j), now, pidAlive);
  const state = !j.enabled ? '꺼짐' : w && w.status !== '운영 중' ? `멈춤(업무 #${j.work} ${w.status})` : '켜짐';
  const last = rec ? (running ? `${formatLocal(rec.startedAt)}부터 도는 중` : `마지막 ${formatLocal(rec.startedAt)} ${rec.last ?? (rec.ok ? '성공' : '실패')}`) : '아직 안 돎';
  const next = state === '켜짐' && !running ? ` · 다음 ${formatLocal(Math.max(now, nextDueMs(j, rec) + DUE_SLACK_MS))}쯤` : '';
  const model = j.model ? ` · 모델 단계 ${j.model.model}${j.model.provider ? `(${j.model.provider})` : ''}` : '';
  const pend = rec?.pending ? ' · 넘길 것 남음(사용량 풀리면 모델 단계)' : '';
  return `- ${j.name} (${j.title}): ${j.everyMinutes}분마다 · ${state}${j.work ? ` · 업무 #${j.work}` : ''} · ${last}${next}${model}${pend}\n  확인 명령: ${[j.check.command, ...j.check.args].join(' ')}`;
}

export interface CommandDeps {
  root?: string;
  now?: number;
  run?: RunDeps;
}

/** `regular-job …`: what it printed, one line each. */
export async function regularJobCommand(args: string[], store: Store, d: CommandDeps = {}): Promise<string[]> {
  const root = d.root ?? PROJECT_ROOT;
  const now = d.now ?? Date.now();
  const [sub, name, ...rest] = args;
  const { jobs, problems } = readRegularJobs(root);
  const find = () => {
    const j = jobs.find((x) => x.name === name);
    if (!j) throw new Error(`정기 업무가 없어요: ${name ?? '(이름 없음)'}`);
    return j;
  };
  const save = (list: RegularJob[]) => writeRegularJobs(list, root);
  const setStatus = (j: RegularJob, patch: Parameters<Store['updateWork']>[1]) => {
    if (j.work && store.getWork(j.work)) store.updateWork(j.work, patch);
  };
  switch (sub) {
    case 'list': {
      const lines = jobs.map((j) => listLine(store, j, now));
      return [...(lines.length ? lines : ['정기 업무 없음']), ...problems.map((p) => `설정 문제(이 항목은 돌지 않음): ${p}`)];
    }
    case 'add': {
      if (!name || name.startsWith('--')) throw new Error(`usage: ${CLI.regularJob} ${REGULAR_JOB_USAGE}`);
      if (jobs.some((j) => j.name === name)) throw new Error(`이미 있는 이름이에요: ${name} (고치려면 set)`);
      const p = parseOptions(rest);
      let job = applyOptions({ name }, p);
      if (p.opts.has('--work')) {
        const id = Number(p.opts.get('--work'));
        if (!store.getWork(id)) throw new Error(`업무 #${p.opts.get('--work')}이 없어요.`);
        job = { ...job, work: id };
      } else if (!p.flags.has('--no-work')) {
        const w = store.createWork({
          title: `정기 업무 ${job.title}`,
          goal: `${job.everyMinutes}분마다 쉬는 시간 작업이 확인 명령을 돌리고, 처리할 것이 있으면 비서를 깨워 보고한다(node src/cli.ts ${CLI.regularJob}, 이름 ${job.name}).`,
          status: '운영 중',
          executor: '외부 프로그램',
          meta: { regularJob: job.name },
        }).work;
        job = { ...job, work: w.id };
      }
      save([...jobs, job]);
      return [`정기 업무를 넣었어요: ${job.name} (${job.everyMinutes}분마다${job.work ? `, 업무 #${job.work}` : ''}). 다음 쉬는 시간 작업(5분 안)에 처음 돌아요.`];
    }
    case 'set': {
      const j = find();
      const p = parseOptions(rest);
      let job = applyOptions(j, p);
      if (p.opts.has('--work')) {
        const id = Number(p.opts.get('--work'));
        if (!store.getWork(id)) throw new Error(`업무 #${p.opts.get('--work')}이 없어요.`);
        job = { ...job, work: id };
      } else if (p.flags.has('--no-work')) delete job.work;
      save(jobs.map((x) => (x.name === j.name ? job : x)));
      return [`고쳤어요: ${listLine(store, job, now)}`];
    }
    case 'off':
    case 'on': {
      const j = find();
      const on = sub === 'on';
      save(jobs.map((x) => (x.name === j.name ? { ...x, enabled: on } : x)));
      setStatus(j, on ? { status: '운영 중' } : { status: '미룸', condition: `node src/cli.ts ${CLI.regularJob} on ${j.name}로 다시 켤 때` });
      return [on ? `켰어요: ${j.name}. 차례가 되면 다음 쉬는 시간 작업에 돌아요.` : `껐어요: ${j.name}. 목록과 기록은 그대로예요(다시 켜기: ${CLI.regularJob} on ${j.name}).`];
    }
    case 'remove': {
      const j = find();
      save(jobs.filter((x) => x.name !== j.name));
      setStatus(j, { status: '취소', evidence: `node src/cli.ts ${CLI.regularJob} remove ${j.name}로 정기 업무 목록에서 뺌` });
      store.deleteMeta(recordKey(j.name));
      return [`뺐어요: ${j.name}${j.work ? ` (업무 #${j.work}은 취소로, 이력은 남음)` : ''}. 확인 명령이 쓰던 상태 폴더는 그대로예요: ${path.join(jobStateRoot(root), j.name)}`];
    }
    case 'run': {
      if (!name) throw new Error(`usage: ${CLI.regularJob} ${REGULAR_JOB_USAGE}`);
      const p = parseOptions(rest);
      const r = await runRegularJob(store, name, { ...d.run, root, claimed: p.flags.has('--claimed') });
      return [`${name}: ${r.line}`];
    }
    default:
      throw new Error(`usage: ${CLI.regularJob} ${REGULAR_JOB_USAGE}`);
  }
}
