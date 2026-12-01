/**
 * The secretary's check of a subagent's report before it goes out (feature 'mistake-guards', .claude/settings.json; no model).
 * Only a subagent the secretary handed a brief file (its first prompt names an absolute path to a BRIEF.md: the delegate
 * skill's form); web-fetch, Explore and the like are left alone. Held against the files:
 * - each `file:line` or `file:start-end` its evidence cites: the file is there and has those lines;
 * - each absolute path it names (outside lines claiming something is gone) is there;
 * - the parts the brief's report line asks for (the quoted names in it, "묻지 않고 대신 정한 것·가정", "기억할 것" …) are in it;
 * - it does not go out before the work it started in the background came back (a subagent launched in the background
 *   with no notice of its end, or a report ending on "결과가 오면 정리하겠다"): a subagent that stops to wait has its
 *   report forced out at once, empty.
 * Something off sends it back once, with what to fix, so the subagent fixes it with its context; never a second time for
 * the same subagent (a mark file), so it cannot loop.
 *
 * Two ways in, one check: a subagent that reports through the SubagentHandback tool (Claude Code 2.1.271 and later) is
 * stopped at that call (PreToolUse on SubagentHandback, denied with the reason: the report is that call's message, and
 * once delivered a stop could not take it back); one that reports as its last answer is stopped at SubagentStop
 * (last_assistant_message, {decision: block}). A SubagentStop after a SubagentHandback call is left alone.
 * Started on its own (`node src/mistake-guards/subagent-report-hook.ts`, JSON on stdin), not through src/cli.ts. Anything it
 * cannot read lets the report through. A catch is noted for the turn record (tool-hook-hits.ts).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT } from '../core/config.ts';
import { noteHookError } from '../core/hook-errors.ts';
import { readGuardSettings } from './mistake-guard-settings.ts';
import { citationProblem, citationsIn, countLines, fileIndex, GONE_CLAIM, pathsIn } from './report-claims.ts';
import { noteToolHookHit } from './tool-hook-hits.ts';

export interface SubagentHookInput {
  hook_event_name?: string;
  session_id?: string;
  agent_id?: string;
  agent_type?: string;
  /** The main session's transcript (in a subagent's PreToolUse maybe its own: both are handled). */
  transcript_path?: string;
  /** SubagentStop: the subagent's own transcript. */
  agent_transcript_path?: string;
  /** SubagentStop: the subagent's last answer. */
  last_assistant_message?: string;
  stop_hook_active?: boolean;
  tool_name?: string;
  tool_input?: { message?: string };
  cwd?: string;
}

/** The tool a subagent hands its report over with (Claude Code 2.1.271 and later). */
export const HANDBACK_TOOL = 'SubagentHandback';

/** Where the marks of subagents already sent back live; tests point it elsewhere. */
export const MARKS_DIR_ENV = 'SECRETARY_TEST_SUBAGENT_REPORT_MARKS_DIR';
const marksDir = () => process.env[MARKS_DIR_ENV] || path.join(os.tmpdir(), 'secretary-subagent-report-check');
/** Marks older than this are removed when a new one is made. */
const KEEP_MS = 7 * 86_400_000;

/** A brief file named in a prompt: an absolute path ending in BRIEF.md. */
const BRIEF_PATH = /[A-Za-z]:[\\/][^\s"'`<>|*?]*?BRIEF\.md\b/i;

/** The parts asked for when the brief's report line cannot be read (the delegate skill's form always has these two). */
export const DEFAULT_PARTS = ['묻지 않고 대신 정한 것·가정', '기억할 것'];

/** A report ending on waiting for work still running ("결과가 오면 정리하겠다", "I'll put it together once …"). */
const WAITING =
  /기다리겠|기다리는 중|기다린 뒤 (?:정리|보고)|결과가 (?:오면|나오면|도착하면|생기면)|끝나면 (?:정리|보고|마무리)하겠|\bI'?ll\b[^.\n]{0,100}\b(?:once|when)\b|\bwaiting for\b|\bwill (?:report|compile|write|put)[^.\n]{0,60}\b(?:once|when)\b/i;

/** What the subagent's transcript tells: its first prompt, where it worked, whether it handed back, background work not back. */
export interface AgentStart {
  firstPrompt: string;
  cwd: string;
  handedBack: boolean;
  /** Descriptions of the subagents it launched in the background with no notice of their end yet. */
  pending: string[];
}

const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((b) => (b && typeof b === 'object' && 'text' in b && typeof b.text === 'string' ? b.text : '')).join('\n')
      : '';

/** Reads a subagent transcript (one JSON line each); null when it cannot be read. */
export function readAgentStart(file: string): AgentStart | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const out: AgentStart = { firstPrompt: '', cwd: '', handedBack: false, pending: [] };
  const agents = new Map<string, string>();
  const launched: Array<{ toolUseId: string; agentId: string; description: string }> = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let j: { type?: string; isMeta?: boolean; cwd?: string; message?: { content?: unknown } };
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    const content = j.message?.content;
    if (j.type === 'user' && !j.isMeta && !out.firstPrompt) {
      const t = textOf(content);
      if (t.trim() && !(Array.isArray(content) && content.some((b) => b?.type === 'tool_result'))) {
        out.firstPrompt = t;
        out.cwd = j.cwd ?? '';
      }
    }
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b?.type === 'tool_use' && j.type === 'assistant') {
        if (b.name === HANDBACK_TOOL) out.handedBack = true;
        if (b.name === 'Agent' || b.name === 'Task') agents.set(String(b.id), String(b.input?.description ?? b.input?.subagent_type ?? 'Agent'));
      }
      if (b?.type === 'tool_result' && agents.has(String(b.tool_use_id))) {
        const t = textOf(b.content);
        if (/^Async agent launched/i.test(t.trim())) launched.push({ toolUseId: String(b.tool_use_id), agentId: /agentId:\s*(\w+)/.exec(t)?.[1] ?? '', description: agents.get(String(b.tool_use_id)) ?? '' });
      }
    }
  }
  // A background subagent is back once a notice names its tool call (or its id as the task).
  out.pending = launched.filter((l) => !raw.includes(`<tool-use-id>${l.toolUseId}</tool-use-id>`) && !(l.agentId && raw.includes(`<task-id>${l.agentId}</task-id>`))).map((l) => l.description);
  return out;
}

/** The subagent's own transcript: given (SubagentStop), the path itself when it is one, else beside the main one. */
export function agentTranscriptPath(input: SubagentHookInput): string | null {
  if (input.agent_transcript_path) return input.agent_transcript_path;
  const t = input.transcript_path;
  if (!t || !input.agent_id) return null;
  if (/^agent-/.test(path.basename(t))) return t;
  return path.join(t.replace(/\.jsonl$/i, ''), 'subagents', `agent-${input.agent_id}.jsonl`);
}

/** The brief file a first prompt names, or null (then the subagent is not the secretary's, and is left alone). */
export function briefPathIn(prompt: string): string | null {
  return BRIEF_PATH.exec(prompt)?.[0] ?? null;
}

/**
 * The report parts a brief asks for: the quoted names on its report line ("- 보고(…): 결론, 근거, "묻지 않고 …", …").
 * Plain words there (결론, 근거) are not held: any report has them in some form. None found: DEFAULT_PARTS.
 */
export function requiredParts(brief: string): string[] {
  const parts = new Set<string>();
  for (const line of brief.split(/\r?\n/)) {
    if (!/^\s*(?:[-*]\s*)?(?:#{1,4}\s*)?\**보고\**\s*[(:：]/.test(line)) continue;
    for (const m of line.matchAll(/["“]([^"”\n]{2,40})["”]/g)) parts.add(m[1].trim());
  }
  return parts.size ? [...parts] : DEFAULT_PARTS;
}

/** A part is found by its first word and the start of its second ("장기적 관점의 제안" by "장기적관점"), spaces aside. */
const partKey = (part: string): string => {
  const w = part.split(/[\s·]+/).filter(Boolean);
  return (w[0] ?? '') + (w[1] ?? '').slice(0, 2);
};

export function missingParts(report: string, parts: string[]): string[] {
  const flat = report.replace(/\s+/g, '');
  return parts.filter((p) => !flat.includes(partKey(p)));
}

/** Whether a path is the folder or inside it (Windows: any case). */
function isUnder(file: string, root: string): boolean {
  const norm = (p: string) => {
    const r = path.resolve(p).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const f = norm(file);
  const r = norm(root);
  return f === r || f.startsWith(r + path.sep);
}

export interface ReportContext {
  /** Folders a relative `file:line` is looked up from (the subagent's working folder first). */
  roots: string[];
  parts: string[];
  briefFile: string;
  /** Background work not back yet (AgentStart.pending). */
  pending: string[];
  lineCount?: (file: string) => number | null;
  /** The files of a bare name ("stop-guard.ts") under the work folder; without it bare names are not judged. */
  byName?: (name: string) => string[];
}

/** A lookup of bare file names under a folder, its index built on the first call. */
export function lazyByName(root: string): (name: string) => string[] {
  let index: Map<string, string[]> | null = null;
  return (name) => (index ??= fileIndex(root)).get(name.toLowerCase()) ?? [];
}

/** What to fix before the report goes out; [] when nothing. */
export function reportProblems(report: string, ctx: ReportContext): string[] {
  const out: string[] = [];
  if (ctx.pending.length) {
    out.push(
      `백그라운드로 띄운 하위 작업 ${ctx.pending.length}개(${ctx.pending.slice(0, 5).join(', ')})의 결과가 아직 오지 않았다. 남은 일을 하거나 결과 파일이 생길 때까지 기다리는 명령을 돌려 결과를 받은 뒤, 그 결과를 합쳐 보고한다(글만 쓰고 멈추면 보고가 그대로 강제로 나간다).`,
    );
  } else {
    const tail = report.trim().split(/\r?\n/).filter((l) => l.trim()).slice(-3).join('\n');
    if (WAITING.test(tail)) out.push('보고가 "결과가 오면 정리하겠다" 꼴로 끝난다. 기다릴 일이 남았으면 그 결과를 받은 뒤 보고하고, 이미 다 끝났으면 그 끝 줄을 빼고 결과로 끝낸다.');
  }
  const missing = missingParts(report, ctx.parts);
  if (missing.length) out.push(`지시서(${ctx.briefFile})가 보고에 요구한 항목이 없다: ${missing.map((m) => `"${m}"`).join(', ')}. 항목마다 제목을 두고, 해당 없으면 "없음"으로 적는다.`);
  const count = ctx.lineCount ?? countLines;
  // An absolute path is judged only under the folders this PC's work lives in: another PC's path (the other-PC lines of
  // a result path) or a temp file of the subagent's is not this check's to call missing.
  const under = (file: string) => ctx.roots.some((r) => isUnder(file, r));
  const bad: string[] = [];
  for (const c of citationsIn(report)) {
    const absolute = /^[A-Za-z]:[\\/]/.test(c.file) || path.isAbsolute(c.file);
    if (absolute && !under(c.file) && count(c.file) === null) continue;
    const p = citationProblem(c, ctx.roots, count, ctx.byName);
    if (p) bad.push(p);
  }
  // Paths it names outside its evidence (delegate-check report's "보고에 적힌 경로가 없음"), but not one a line says is gone.
  const named = new Set<string>();
  for (const line of report.split(/\r?\n/)) {
    if (GONE_CLAIM.test(line)) continue;
    for (const p of pathsIn(line)) {
      if (!/^[A-Za-z]:[\\/]/.test(p) || citationsIn(p).length || named.has(p)) continue;
      named.add(p);
      const file = p.replace(/[.,;:)]+$/, '');
      if (under(file) && !fs.existsSync(file)) bad.push(`\`${file}\`: 보고에 적힌 경로가 없다`);
    }
  }
  if (bad.length) {
    out.push(
      `근거로 적은 자리가 맞지 않는다(${bad.length}곳): ${bad.slice(0, 8).join('; ')}${bad.length > 8 ? ` 외 ${bad.length - 8}곳` : ''}. 그 자리를 다시 열어 맞는 파일·줄로 고친다(worktree 안 파일이면 worktree 기준 상대 경로나 전체 경로로).`,
    );
  }
  return out;
}

export const REASON_HEAD = '[보고 대조·비서 훅] 보고를 내기 전에 아래를 고친다. 이 알림은 이 서브에이전트에 한 번만 온다: 고쳤거나 이미 맞으면 보고를 다시 낸다.';

/** The mark of a subagent already sent back; true when it was there. Marks a week old are dropped. */
function alreadySentBack(sessionId: string, agentId: string, dir = marksDir()): boolean {
  const file = path.join(dir, `${`${sessionId}-${agentId}`.replace(/[^\w.-]/g, '_')}.mark`);
  if (fs.existsSync(file)) return true;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const now = Date.now();
    for (const n of fs.readdirSync(dir)) {
      const f = path.join(dir, n);
      if (now - fs.statSync(f).mtimeMs > KEEP_MS) fs.rmSync(f, { force: true });
    }
    fs.writeFileSync(file, new Date(now).toISOString());
  } catch {}
  return false;
}

/** The hook's answer: what to print on stdout ('' lets the report through). */
export function subagentReportHook(input: SubagentHookInput, opts: { projectRoot?: string; marks?: string } = {}): string {
  const event = input.hook_event_name ?? '';
  const atHandback = event === 'PreToolUse' && input.tool_name === HANDBACK_TOOL;
  if (!atHandback && event !== 'SubagentStop') return '';
  if (event === 'SubagentStop' && input.stop_hook_active) return '';
  if (!input.agent_id || !input.session_id) return '';
  const transcript = agentTranscriptPath(input);
  const start = transcript ? readAgentStart(transcript) : null;
  if (!start) return '';
  const briefFile = briefPathIn(start.firstPrompt);
  if (!briefFile) return '';
  // The report already went out through the tool: a stop now cannot take it back.
  if (event === 'SubagentStop' && start.handedBack) return '';
  const report = atHandback ? String(input.tool_input?.message ?? '') : String(input.last_assistant_message ?? '');
  let brief = '';
  try {
    brief = fs.readFileSync(briefFile, 'utf8');
  } catch {}
  const root = opts.projectRoot ?? PROJECT_ROOT;
  const roots = [...new Set([start.cwd, input.cwd, path.dirname(briefFile), root, path.dirname(root)].filter((r): r is string => !!r))];
  const problems = reportProblems(report, { roots, parts: brief ? requiredParts(brief) : DEFAULT_PARTS, briefFile, pending: start.pending, byName: lazyByName(start.cwd || input.cwd || root) });
  if (!problems.length) return '';
  if (alreadySentBack(input.session_id, input.agent_id, opts.marks)) return '';
  const reason = [REASON_HEAD, ...problems.map((p, i) => `${i + 1}. ${p}`)].join('\n');
  noteToolHookHit(input.session_id, { hook: atHandback ? 'PreToolUse' : 'SubagentStop', check: 'subagent-report', level: 'block', tool: atHandback ? HANDBACK_TOOL : input.agent_type ?? '' });
  return atHandback
    ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })
    : JSON.stringify({ decision: 'block', reason });
}

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  let input: SubagentHookInput;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as SubagentHookInput;
  } catch {
    return;
  }
  if (!readGuardSettings().on) return;
  const out = subagentReportHook(input);
  if (out) process.stdout.write(out);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The report goes through either way; the failure is recorded (core/hook-errors.ts).
  main().catch((err) => noteHookError('subagent-report', err));
}
