/**
 * What the secretary actually opened in this conversation, read from the transcript (JSONL): the tool calls since the last
 * compaction and the reports the last turn received. The report-judgment check (answer-checks.ts) and the answer tool
 * (answer-compose/) ask it whether the turn received a report.
 *
 * Whether something is a report is read off its structure, not its words (the user's call 2026-11-28, after a turn a
 * background wait's "still running" notice started was taken for a report): a subagent's end, a run-job or work session's
 * end line ("끝:", "꺼짐:"), a foreground subagent's result, a work session's last answer (worker-logs), a task's state, another
 * session's message. A background subagent's launch confirmation, a wait that is still running or found no record, and
 * a work session watcher's notice are not (isReport).
 */
import fs from 'node:fs';
import { linesSinceCompaction, startsTurn, toolName, type Line } from './last-turn.ts';
import { blocks, parseLines } from '../core/transcript.ts';
import { promptSource } from '../core/prompt-sender.ts';
import { mcpToolName, TOOL } from '../core/names.ts';

/**
 * The answer tool's own calls: never something opened. Its call is written to the transcript before it runs and a refused
 * call stays there, so its input (the answer's fields, sources and all) matched itself and let any source through.
 */
export const COMPOSE_TOOL_NAME = mcpToolName(TOOL.composeAnswer);

/**
 * One tool call or result (or a hook's text) seen in the window, lower-cased with / for \. A report's `tool` is the
 * report tool's name, 'notification' for a task notification that hands over a report (a subagent's end, the end of a
 * background command that runs or waits for a run-job or a work session), or 'background-command' for the end of any
 * other background command (npm test, a script the secretary runs itself): see notificationReport.
 */
export interface SeenText {
  tool: string;
  text: string;
  /** A report from a shell call (its output, or its end when it ran in the background): the command it ran. */
  command?: string;
  /** A background command's end: the first line of its output file, when it could be read (isReport). */
  firstLine?: string;
}

export interface Seen {
  /** The secretary's tool inputs (every tool but a report's own call: its input is the secretary's writing, not opening). */
  inputs: SeenText[];
  /** Results of those tools, and the hook context (memory injection) of the same turns. */
  results: SeenText[];
  /** The text of reports the last turn received (a subagent's result, a run-job's output, a background notification). */
  reports: SeenText[];
}

/** Tool calls whose result is a report someone else wrote. */
export const REPORT_TOOL = /^(Agent|Task|TaskOutput|mcp__secretary__get_work)$/;
/**
 * A shell command that runs or waits for a run-job or a work session, or shows what a work session wrote (worker-logs:
 * its last answer, the main way a [질문] is read; watch-worker: its notices): its output is a report.
 */
export const REPORT_COMMAND = /run-job|wait-job|start-worker|worker-logs|watch-worker|worker-status/i;

/** A message from another session as the harness frames it (core/prompt-sender.ts). */
const PEER_MESSAGE = /^(?:Another Claude session sent a message:|<(?:agent|cross-session)-message\b)/;

const norm = (s: string) => s.replace(/\\\\/g, '/').replace(/\\/g, '/').toLowerCase();

/** A background command's end: Claude Code's summary `Background command "<description>" completed (exit code 0)`. */
const BACKGROUND_COMMAND = /<summary>\s*Background command "([^"]*)"/;
const TOOL_USE_ID = /<tool-use-id>\s*([^<\s]+)\s*<\/tool-use-id>/;
const OUTPUT_FILE = /<output-file>\s*([^<]+?)\s*<\/output-file>/;

/** The first non-empty line of a background command's output file ('' when it cannot be read). */
function outputFirstLine(raw: string): string {
  const file = OUTPUT_FILE.exec(raw)?.[1];
  if (!file) return '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return (buf.subarray(0, n).toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/).find((l) => l.trim()) ?? '').trim();
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/**
 * Which report a task notification is. A background command's end is a report only when the command runs or waits for a
 * run-job or a work session (REPORT_COMMAND, the same test as a foreground call's output); its call is found by the
 * notification's tool-use id among the window's calls. The description is not enough: by the rules it starts with the
 * task's number and name ("업무N(이름) 모니터링"), so a word like 업무 is in a plain command's too. A call from before
 * a compaction is not in the window; then the description alone is read with REPORT_COMMAND.
 */
export function notificationReport(raw: string, toolById: Map<string, { report: boolean; command?: string }>): SeenText {
  const text = norm(raw);
  const bg = BACKGROUND_COMMAND.exec(raw);
  if (!bg) return { tool: 'notification', text };
  const call = toolById.get(TOOL_USE_ID.exec(raw)?.[1] ?? '');
  const report = call ? call.report : REPORT_COMMAND.test(bg[1]);
  const firstLine = report ? outputFirstLine(raw) : '';
  return { tool: report ? 'notification' : 'background-command', text, ...(call?.command ? { command: call.command } : {}), ...(firstLine ? { firstLine } : {}) };
}

/**
 * Whether a shell command runs or waits for a run-job or a work session itself (the script's name as a word, not part of a
 * folder name such as `_run-job-home`), rather than reading a file (grep, sed, Get-Content …) whose path holds such a name.
 * REPORT_COMMAND above stays the loose test for the reports list; isReport asks this one.
 */
export function runsReportCommand(command: string): boolean {
  if (/^\s*(?:grep|rg|sed|awk|cat|head|tail|less|wc|ls|find|git|type|dir|Get-Content|gc|Select-String|sls|Get-ChildItem|gci)\b/i.test(command)) return false;
  return new RegExp(`(?:^|[\\s"'\`&;|(/\\\\])(?:${REPORT_COMMAND.source})(?:-[\\w-]+)?(?:\\.(?:ps1|mjs|ts))?(?=$|[\\s"'\`;|)])`, 'i').test(command);
}

/** A wait's own lines (scripts/run-job/wait-job.ps1): the job ended or vanished, against still running or no record. */
const JOB_ENDED = /^(?:끝|꺼짐)\s*:/;
const JOB_NOT_ENDED = /^(?:아직 도는 중|종료\s*:)/;
/** A background subagent's result is only its launch confirmation. */
export const ASYNC_LAUNCH = /^\s*async agent launched/i;
/** A work session watcher stops on an idle, an approval or a question: a notice to read the report with worker-logs, not the report. */
const WATCHER = /(?:^|[\s"'`&;|(/\\])watch-worker\b/i;
/**
 * A notification that hands over a report, besides a background command's end (sorted by its command in
 * notificationReport): a subagent's end ("Agent … completed") and the like.
 */
const REPORT_NOTICE = /\bagent\b|subagent|run-?job|wait-job|worker|업무|보고/i;

/**
 * Whether one of the last turn's reports (Seen.reports) is a report someone handed over, by its structure: a
 * background command's end by its output's first line, a shell call by what it ran and its output's first line (grep or
 * sed reading a report file is no report), a subagent call unless it only launched one in the background.
 */
export function isReport(r: SeenText): boolean {
  if (r.tool === 'background-command') return false;
  if (r.tool === 'peer') return true;
  const first = (r.firstLine ?? r.text.split('\n').find((l) => l.trim()) ?? '').trim();
  if (r.command !== undefined) {
    if (!runsReportCommand(r.command) || WATCHER.test(r.command)) return false;
    return !JOB_NOT_ENDED.test(first);
  }
  if (r.tool === 'notification') {
    if (r.firstLine) return JOB_ENDED.test(r.firstLine) || !JOB_NOT_ENDED.test(r.firstLine.replace(/^\s+/, ''));
    return REPORT_NOTICE.test(r.text);
  }
  if (/^(Agent|Task)$/.test(r.tool)) return !ASYNC_LAUNCH.test(first);
  return true;
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n');
}

/** A compaction's line: the conversation before it is a summary from here on (core/transcript.ts). */
const isCompaction = (o: Line & { subtype?: string }) => o.type === 'system' && o.subtype === 'compact_boundary';

/**
 * The window's seen texts. `parsed` are the transcript lines in order; the window is everything after the last
 * compaction line (the whole of them without one: a /clear starts a new transcript), so a basis may be what was checked
 * anywhere in this conversation (AGENTS.md 추천 근거; until 2026-11-18 it was the last turn and the two before it, which
 * caught a source opened four turns earlier as never opened). The reports are the last turn's only.
 */
export function seenSinceCompaction(parsed: Line[]): Seen {
  let from = 0;
  for (let i = parsed.length - 1; i >= 0; i--) {
    if (isCompaction(parsed[i])) {
      from = i + 1;
      break;
    }
  }
  let lastStart = from;
  for (let i = parsed.length - 1; i >= from; i--) {
    if (startsTurn(parsed[i])) {
      lastStart = i;
      break;
    }
  }
  const seen: Seen = { inputs: [], results: [], reports: [] };
  const toolById = new Map<string, { name: string; report: boolean; command?: string }>();
  const composeCalls = new Set<string>();
  for (let i = from; i < parsed.length; i++) {
    const o = parsed[i] as Line & { attachment?: { type?: string; content?: unknown; prompt?: unknown } };
    const inLast = i >= lastStart;
    if (o.isSidechain) continue;
    if (o.type === 'attachment' && o.attachment?.type === 'hook_additional_context') {
      const c = o.attachment.content;
      seen.results.push({ tool: 'injected', text: norm(Array.isArray(c) ? c.join('\n') : String(c ?? '')) });
      continue;
    }
    if (o.type === 'attachment' && o.attachment?.type === 'queued_command' && inLast && /<task-notification>/.test(String(o.attachment.prompt ?? ''))) {
      const raw = String(o.attachment.prompt);
      seen.reports.push(notificationReport(raw, toolById));
      continue;
    }
    if (o.type === 'user') {
      const bs = blocks(o.message?.content);
      if (i === lastStart && inLast) {
        const t = bs.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n');
        // A background job or a subagent finishing starts a turn with its notification: that text is a report.
        if (/<task-notification>/.test(t)) seen.reports.push(notificationReport(t, toolById));
        // Another session's message (not one carrying the user's own words: core/prompt-sender.ts) is a peer's report.
        else if (PEER_MESSAGE.test(t.trimStart()) && promptSource(t) === 'machine') seen.reports.push({ tool: 'peer', text: norm(t) });
      }
      for (const b of bs as Array<{ type?: string; tool_use_id?: string; content?: unknown }>) {
        if (b?.type !== 'tool_result' || composeCalls.has(b.tool_use_id ?? '')) continue;
        const t = toolById.get(b.tool_use_id ?? '');
        const text = norm(resultText(b.content));
        if (t?.report) {
          if (inLast) seen.reports.push({ tool: t.name, text, ...(t.command ? { command: t.command } : {}) });
        } else seen.results.push({ tool: t?.name ?? '?', text });
      }
      continue;
    }
    if (o.type !== 'assistant') continue;
    for (const b of blocks(o.message?.content)) {
      if (b?.type !== 'tool_use') continue;
      if (b.name === COMPOSE_TOOL_NAME) {
        if (b.id) composeCalls.add(b.id);
        continue;
      }
      const name = toolName(b);
      const input = JSON.stringify(b.input ?? {});
      const command = typeof b.input?.command === 'string' ? b.input.command : '';
      const report = REPORT_TOOL.test(b.name ?? '') || ((b.name === 'Bash' || b.name === 'PowerShell') && REPORT_COMMAND.test(command));
      if (b.id) toolById.set(b.id, { name, report, ...(command ? { command } : {}) });
      if (report && b.name !== 'Bash' && b.name !== 'PowerShell') continue;
      // A loaded skill is its SKILL.md opened.
      const extra = name.startsWith('Skill:') ? ` ${name.slice(6)}/skill.md` : '';
      seen.inputs.push({ tool: name, text: norm(input) + extra });
    }
  }
  return seen;
}

/** The window read from a transcript file; null when it cannot be read. */
export function readSeen(transcriptPath: string): Seen | null {
  try {
    return seenSinceCompaction(parseLines(linesSinceCompaction(transcriptPath)) as Line[]);
  } catch {
    return null;
  }
}
