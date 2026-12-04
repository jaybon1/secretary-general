/**
 * Which tool calls, results and notifications of the conversation are reports someone else handed over. The one walk
 * over the transcript (transcript-window.ts) asks these for every entry; the report-judgment check (answer-checks.ts)
 * and the answer tool (answer-compose/) read its one answer, whether the turn received a report.
 *
 * Whether something is a report is read off its structure, not its words (the user's call 2026-11-28, after a turn a
 * background wait's "still running" notice started was taken for a report): a subagent's end, a run-job or work session's
 * end line ("끝:", "꺼짐:"), a foreground subagent's result, a work session's last answer (worker-logs), a task's state, another
 * session's message, a get_work carrying the work session's report. A background subagent's launch confirmation, a wait
 * that is still running or found no record, a work session watcher's notice and a get_work of the work's details alone
 * are not (isReport).
 */
import fs from 'node:fs';
import { mcpToolName, TOOL } from '../core/names.ts';
import { REPORT_FILE } from '../workspace/workspace-paths.ts';

/**
 * The answer tool's own calls: never something opened. Its call is written to the transcript before it runs and a refused
 * call stays there, so its input (the answer's fields, sources and all) matched itself and let any source through.
 */
export const COMPOSE_TOOL_NAME = mcpToolName(TOOL.composeAnswer);

/**
 * A tool result or notification that may be a report, its text lower-cased (a notification's also with / for \). `tool`
 * is the report tool's name, 'notification' for a task notification that hands over a report (a subagent's end, the end
 * of a background command that runs or waits for a run-job or a work session), 'background-command' for the end of any
 * other background command (npm test, a script the secretary runs itself: see notificationReport), or 'peer' for
 * another session's message.
 */
export interface SeenText {
  tool: string;
  text: string;
  /** A report from a shell call (its output, or its end when it ran in the background): the command it ran. */
  command?: string;
  /** A background command's end: the first line of its output file, when it could be read (isReport). */
  firstLine?: string;
}

/** Tool calls whose result may be a report someone else wrote (get_work's only when it carries the work's report: isReport). */
export const REPORT_TOOL = /^(Agent|Task|TaskOutput|mcp__secretary__get_work)$/;
/** get_work: a work's details (status, history) are the secretary's own lookup; the work session's report it carries is a report. */
const GET_WORK = /(?:^|__)get_work$/;
/**
 * The line get_work starts the work session's report with (mcp/delegate-tools.ts: "--- REPORT.md ---"), as isReport reads
 * a result, lower-cased (the user's call 2026-12-04: every get_work counted as a report and asked for a relay).
 */
const GET_WORK_REPORT = new RegExp(`^--- ${REPORT_FILE.toLowerCase().replace(/\./g, '\\.')} ---\\r?$`, 'm');
/**
 * A subagent that only stands in for a lookup tool (web-fetch: reading a page when there is no WebFetch of one's own):
 * its result is a page read, not a report, so questions in that turn are the secretary's own and need no "비서 판단" line.
 */
const LOOKUP_AGENT = /^web-fetch$/;
export const lookupAgent = (input: unknown) => LOOKUP_AGENT.test(String((input as { subagent_type?: unknown } | null)?.subagent_type ?? ''));
/** Whether a tool call's result is a report (by its tool, and for a shell, its command). */
export const reportCall = (name: string, input: unknown, command: string) =>
  (REPORT_TOOL.test(name) && !lookupAgent(input)) || ((name === 'Bash' || name === 'PowerShell') && REPORT_COMMAND.test(command));
/**
 * A shell command that runs or waits for a run-job or a work session, or shows what a work session wrote (worker-logs:
 * its last answer, the main way a [질문] is read; watch-worker: its notices): its output is a report.
 */
export const REPORT_COMMAND = /run-job|wait-job|start-worker|worker-logs|watch-worker|worker-status/i;

/** A message from another session as the harness frames it (core/prompt-sender.ts). */
export const PEER_MESSAGE = /^(?:Another Claude session sent a message:|<(?:agent|cross-session)-message\b)/;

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

/** A report script as a command names it to run: its path (or bare name) ending in the script's name, run-job.ps1 … */
const REPORT_SCRIPT = new RegExp(`^(?:.*[\\\\/])?(?:${REPORT_COMMAND.source})(?:-[\\w-]+)?\\.(?:ps1|mjs|js|ts)$`, 'i');
/** The secretary's cli subcommand that is one (node src/cli.ts worker-status). */
const REPORT_SUBCOMMAND = new RegExp(`^(?:${REPORT_COMMAND.source})(?:-[\\w-]+)?$`, 'i');
/** The next word of a command: a quoted path whole, else up to a space. */
const word = (s: string): string => /^(?:"[^"]*"|'[^']*'|\S+)/.exec(s.trim())?.[0] ?? '';
/** A word without its quotes. */
const bare = (w: string): string => w.replace(/^(["'])(.*)\1$/s, '$2');

/** Whether one simple command (no ; && || | in it) runs a report script. */
function runsScript(cmd: string): boolean {
  // Leading variable settings (MSYS_NO_PATHCONV=1 TZ=KST-9 …) are not the command; PowerShell's call operator and
  // dot-sourcing (& "…\run-job.ps1" -Id 3, . .\x.ps1) call what follows.
  const c = cmd.trim().replace(/^(?:[A-Za-z_]\w*=\S*\s+)+/, '').replace(/^[&.]\s+/, '');
  const shell = /^(?:powershell|pwsh)(?:\.exe)?\b(.*)$/is.exec(c);
  if (shell) {
    const file = /\s-f(?:ile)?\s+(.*)$/is.exec(shell[1]);
    if (file) return REPORT_SCRIPT.test(bare(word(file[1])));
    const inner = /\s-c(?:ommand)?\s+(.*)$/is.exec(shell[1]);
    // Its quotes off (a ; inside it split the whole command already, leaving one end alone).
    return !!inner && runsReportCommand(inner[1].trim().replace(/^["']|["']$/g, ''));
  }
  const node = /^node(?:\.exe)?((?:\s+--?[\w-]+(?:=\S+)?)*)\s+(.*)$/is.exec(c);
  if (node) {
    const script = word(node[2]);
    if (REPORT_SCRIPT.test(bare(script))) return true;
    return /(?:^|[\\/])cli\.(?:ts|mjs|js)["']?$/i.test(script) && REPORT_SUBCOMMAND.test(word(node[2].trim().slice(script.length)));
  }
  if (/^Start-Process\b/i.test(c)) return new RegExp(`(?:${REPORT_COMMAND.source})(?:-[\\w-]+)?\\.ps1`, 'i').test(c);
  // A script called by its path: scripts\run-job\wait-job.ps1 -Id 7, bin/wait-job.ps1, .\x.ps1
  return REPORT_SCRIPT.test(bare(word(c)));
}

/**
 * Whether a shell command runs or waits for a run-job or a work session itself: one of its simple commands (split at
 * ; && || | and new lines) runs the script, by PowerShell (-File, -Command, &, its path called), node (the script, or the
 * secretary's cli with such a subcommand) or Start-Process. Only those shapes (the user's call 2026-12-04): leaving out the
 * reading commands by their first word let any other command that names such a file through
 * (`$p='src\workspace\run-job-result.ts'; [IO.File]::ReadAllText($p)`).
 * REPORT_COMMAND above stays the loose test for the reports list; isReport asks this one.
 */
export function runsReportCommand(command: string): boolean {
  return command.split(/\r?\n|;|&&|\|\||\|/).some(runsScript);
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
  if (GET_WORK.test(r.tool)) return GET_WORK_REPORT.test(r.text);
  return true;
}
