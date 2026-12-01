/**
 * The numbered list of what the conversation opened since its last compaction (feature answer-compose): each tool call
 * with its result, each task notification, each hook text, in order — "[t3] Read src/x.ts 190-210". A source names one by
 * its number ({ seen: "t3" }, schema.ts), so nothing is matched by words (the user's call 2026-11-28: matching a source's
 * text against the transcript matched the answer tool's own call, a short source matched anything, and a shortened
 * command matched nothing). The numbers run from the window's start, so they stay the same until the next compaction:
 * the list a refusal hands back is the one the next call is checked against.
 *
 * The answer tool's own calls and results are left out: its input is the answer, not something opened.
 */
import fs from 'node:fs';
import { blocks, parseLines, persistedOutputPath } from '../core/transcript.ts';
import { linesSinceCompaction, startsTurn, toolName, type Line } from '../mistake-guards/last-turn.ts';
import { ASYNC_LAUNCH, COMPOSE_TOOL_NAME, isReport, notificationReport, REPORT_COMMAND, REPORT_TOOL } from '../mistake-guards/seen-sources.ts';
import { promptSource } from '../core/prompt-sender.ts';
import { rememberedIds } from '../log/turn-memories.ts';

/** What an entry is, for what it can stand behind (checks.ts). */
export type SeenKind =
  /** Something the secretary opened or ran itself (a file read, a search, a command, a record looked up). */
  | 'opened'
  /** A file the secretary changed. */
  | 'edit'
  /** Someone else's report (a subagent's result, a run-job's or work session's end, another session's message). */
  | 'report'
  /** A subagent, a background command or a run-job started (its result is only the start). */
  | 'launch'
  /** A hook's text or a notification that is no report (a background command's end). */
  | 'notice';

export interface SeenEntry {
  /** "t3". */
  id: string;
  tool: string;
  kind: SeenKind;
  /** One line to show: "Read src/x.ts 190-210". */
  label: string;
  /** The call's input as JSON ('' for a notification or a hook's text). */
  input: string;
  /** The result, or the notification's or hook's text. */
  result: string;
  /** The result came back as an error (tool_result is_error). */
  error: boolean;
  /** In the turn now running. */
  inTurn: boolean;
  /** Read, Edit, Write: the file. */
  file?: string;
  /** Read: the lines it showed. */
  range?: [number, number];
  /** A shell call: its command. */
  command?: string;
  toolUseId?: string;
  /** A large result saved to a file (core/transcript.ts persistedOutputPath). */
  persisted?: string;
}

export interface SeenList {
  entries: SeenEntry[];
  /** The text of user lines in the window (typed prompts, words typed during a turn, a compaction's summary). */
  userTexts: string[];
  /** Whether this turn received a report (seen-sources.ts isReport). */
  reportReceived: boolean;
  /** The memories this turn's remember calls saved. */
  remembered: number[];
}

const SHELL = /^(Bash|PowerShell)$/;
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const clip = (s: string, n: number) => {
  const t = oneLine(s);
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n');
}

/** The lines a Read result shows ("   190\t…" or "190→…"): its first and last line number. */
export function shownRange(result: string): [number, number] | undefined {
  let first = 0;
  let last = 0;
  for (const m of result.matchAll(/^\s*(\d+)(?:\t|→)/gm)) {
    const n = Number(m[1]);
    if (!first) first = n;
    last = n;
  }
  return first ? [first, last] : undefined;
}

/**
 * The lines a shell command prints of a file when its output has no line numbers: `sed -n '120,150p'`, `head -n 40`,
 * PowerShell `(Get-Content f)[119..149]` (0-based) and `Get-Content f | Select-Object -Skip 119 -First 31`.
 */
export function commandRange(command: string): [number, number] | undefined {
  // Only a command reading a file itself: a `head` or `sed` fed by a pipe (grep … | head -20) prints other lines.
  for (const part of command.split(/;|&&|\r?\n/)) {
    const [first, second = ''] = part.split('|');
    const sed = /\bsed\s+-n\s+["']?(\d+),(\d+)p/.exec(first);
    if (sed) return [Number(sed[1]), Number(sed[2])];
    const idx = /\(\s*(?:Get-Content|gc|cat)\b[^)]*\)\s*\[\s*(\d+)\s*\.\.\s*(\d+)\s*\]/i.exec(first);
    if (idx) return [Number(idx[1]) + 1, Number(idx[2]) + 1];
    const skip = /^\s*Select-Object\s+(?:-Skip\s+(\d+)\s+-First\s+(\d+)|-First\s+(\d+)\s+-Skip\s+(\d+))/i.exec(second);
    if (skip && /\b(?:Get-Content|gc|cat)\b/i.test(first)) {
      const s = Number(skip[1] ?? skip[4]);
      const n = Number(skip[2] ?? skip[3]);
      return [s + 1, s + n];
    }
    const head = /^\s*(?:head\s+-n\s*(\d+)|head\s+-(\d+))\s+\S|\bGet-Content\b[^|]*-TotalCount\s+(\d+)/i.exec(first);
    if (head) return [1, Number(head[1] ?? head[2] ?? head[3])];
  }
  return undefined;
}

function label(tool: string, input: Record<string, unknown>): string {
  const s = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '');
  if (tool === 'Read' || tool === 'Edit' || tool === 'Write' || tool === 'NotebookEdit') return `${tool} ${s('file_path') || s('notebook_path')}`;
  if (tool === 'Grep') return `Grep "${clip(s('pattern'), 50)}"${s('path') ? ` ${s('path')}` : ''}${s('glob') ? ` (${s('glob')})` : ''}`;
  if (tool === 'Glob') return `Glob ${s('pattern')}${s('path') ? ` ${s('path')}` : ''}`;
  if (SHELL.test(tool)) return `${tool} ${clip(s('command'), 100)}${input.run_in_background ? ' (뒤에서)' : ''}`;
  if (tool === 'Agent' || tool === 'Task') return `${tool} "${clip(s('description') || s('prompt'), 60)}"`;
  if (tool.startsWith('Skill:')) return `Skill ${tool.slice(6)}`;
  if (tool === 'WebFetch') return `WebFetch ${s('url')}`;
  if (tool === 'WebSearch') return `WebSearch "${clip(s('query'), 60)}"`;
  const short = tool.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '');
  return `${short} ${clip(JSON.stringify(input), 80)}`;
}

/** The hook text's tags ("<secretary-memory>" …), for its label. */
const hookTags = (text: string) => [...new Set([...text.matchAll(/<([a-z][\w-]*)[\s>]/g)].map((m) => m[1]).filter((t) => t.startsWith('secretary') || t.includes('-')))].slice(0, 4);

/** The list from transcript lines (JSON strings). */
export function seenList(lines: string[]): SeenList {
  const parsed = parseLines(lines) as Array<Line & { subtype?: string; attachment?: { type?: string; content?: unknown; prompt?: unknown } }>;
  let from = 0;
  for (let i = parsed.length - 1; i >= 0; i--) {
    if (parsed[i].type === 'system' && parsed[i].subtype === 'compact_boundary') {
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
  const entries: SeenEntry[] = [];
  const userTexts: string[] = [];
  const byUse = new Map<string, SeenEntry>();
  const toolById = new Map<string, { report: boolean; command?: string }>();
  const composeCalls = new Set<string>();
  let reportReceived = false;
  const add = (e: Omit<SeenEntry, 'id'>) => {
    const entry = { id: `t${entries.length + 1}`, ...e };
    entries.push(entry);
    return entry;
  };
  const notification = (raw: string, inTurn: boolean) => {
    const r = notificationReport(raw, toolById);
    const report = isReport(r);
    if (report && inTurn) reportReceived = true;
    const summary = /<summary>\s*([^<]*)/.exec(raw)?.[1] ?? '';
    add({ tool: '알림', kind: report ? 'report' : 'notice', label: `알림 ${clip(summary || raw, 90)}`, input: '', result: raw, error: false, inTurn, ...(r.command ? { command: r.command } : {}) });
  };
  for (let i = from; i < parsed.length; i++) {
    const o = parsed[i];
    const inTurn = i >= lastStart;
    if (o.isSidechain) continue;
    if (o.type === 'attachment' && o.attachment?.type === 'hook_additional_context') {
      const c = o.attachment.content;
      const text = Array.isArray(c) ? c.join('\n') : String(c ?? '');
      if (text.trim()) add({ tool: '훅 안내', kind: 'notice', label: `훅 안내 ${hookTags(text).join(', ') || clip(text, 40)}`, input: '', result: text, error: false, inTurn });
      continue;
    }
    if (o.type === 'attachment' && o.attachment?.type === 'queued_command') {
      const raw = String(o.attachment.prompt ?? '');
      if (/<task-notification>/.test(raw)) notification(raw, inTurn);
      else userTexts.push(raw);
      continue;
    }
    if (o.type === 'user') {
      const bs = blocks(o.message?.content);
      const text = bs.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n');
      if (text.trim()) {
        if (i === lastStart && /<task-notification>/.test(text)) notification(text, inTurn);
        else if (i === lastStart && /^(?:Another Claude session sent a message:|<(?:agent|cross-session)-message\b)/.test(text.trimStart()) && promptSource(text) === 'machine') {
          reportReceived = true;
          add({ tool: '다른 세션', kind: 'report', label: `다른 세션 메시지 ${clip(text.replace(/^Another Claude session sent a message:\s*/, ''), 70)}`, input: '', result: text, error: false, inTurn });
        } else userTexts.push(text);
      }
      for (const b of bs as Array<{ type?: string; tool_use_id?: string; content?: unknown; is_error?: boolean }>) {
        if (b?.type !== 'tool_result' || composeCalls.has(b.tool_use_id ?? '')) continue;
        const e = byUse.get(b.tool_use_id ?? '');
        if (!e) continue;
        e.result = resultText(b.content);
        e.error = b.is_error === true;
        const saved = persistedOutputPath(e.result);
        if (saved) e.persisted = saved;
        if (SHELL.test(e.tool) && e.command && !e.error && !shownRange(e.result)) {
          const r = commandRange(e.command);
          if (r) e.range = r;
        }
        if (e.tool === 'Read') {
          const r = shownRange(e.result);
          if (r) {
            e.range = r;
            e.label = `${e.label} ${r[0]}-${r[1]}`;
          }
        }
        if (e.tool === 'Agent' || e.tool === 'Task') e.kind = ASYNC_LAUNCH.test(e.result) ? 'launch' : 'report';
        else if (SHELL.test(e.tool) && /run_in_background"\s*:\s*true/.test(e.input)) e.kind = 'launch';
        else if (e.kind === 'report') e.kind = isReport({ tool: e.tool, text: e.result.toLowerCase(), ...(e.command ? { command: e.command } : {}) }) ? 'report' : 'opened';
        if (e.kind === 'report' && e.inTurn) reportReceived = true;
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
      const tool = toolName(b);
      const input = (b.input ?? {}) as Record<string, unknown>;
      const command = typeof input.command === 'string' ? input.command : undefined;
      const report = REPORT_TOOL.test(b.name ?? '') || (SHELL.test(b.name ?? '') && !!command && REPORT_COMMAND.test(command));
      if (b.id) toolById.set(b.id, { report, ...(command ? { command } : {}) });
      const file = typeof input.file_path === 'string' ? input.file_path : undefined;
      const e = add({
        tool,
        kind: report ? 'report' : /^(Edit|Write|NotebookEdit)$/.test(tool) ? 'edit' : 'opened',
        label: label(tool, input),
        input: JSON.stringify(input),
        result: '',
        error: false,
        inTurn,
        ...(file ? { file } : {}),
        ...(command ? { command } : {}),
        ...(b.id ? { toolUseId: b.id } : {}),
      });
      if (b.id) byUse.set(b.id, e);
    }
  }
  const remembered = rememberedIds(parsed.slice(lastStart).map((o) => JSON.stringify(o)));
  return { entries, userTexts, reportReceived, remembered };
}

/** The list read from a transcript file; null when it cannot be read. */
export function readSeenList(transcriptPath: string): SeenList | null {
  try {
    return seenList(linesSinceCompaction(transcriptPath));
  } catch {
    return null;
  }
}

/** An entry's whole result: a large one saved to a file is read from it (up to 4 MB). */
export function fullResult(e: SeenEntry): string {
  if (!e.persisted) return e.result;
  try {
    const fd = fs.openSync(e.persisted, 'r');
    try {
      const buf = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 4 * 1024 * 1024));
      fs.readSync(fd, buf, 0, buf.length, 0);
      return `${e.result}\n${buf.toString('utf8')}`;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return e.result;
  }
}

/** The list as the refusal shows it: this turn's entries, and the latest earlier ones (their numbers hold until a compaction). */
export function listText(list: SeenList, earlier = 40): string {
  const turn = list.entries.filter((e) => e.inTurn && e.kind !== 'notice');
  const notices = list.entries.filter((e) => e.inTurn && e.kind === 'notice');
  const before = list.entries.filter((e) => !e.inTurn && e.kind !== 'notice');
  const kindMark = (e: SeenEntry) => (e.kind === 'report' ? ' [보고]' : e.kind === 'launch' ? ' [띄움]' : e.error ? ' [오류]' : '');
  // A long label keeps its end (a path's file name and the lines read).
  const short = (s: string) => {
    const t = oneLine(s);
    return t.length > 120 ? `${t.slice(0, 45)}…${t.slice(-74)}` : t;
  };
  const line = (e: SeenEntry) => `[${e.id}] ${short(e.label)}${kindMark(e)}`;
  const out = [`출처 번호 목록(출처는 { "seen": "t3" }로 단다. 압축 전까지 번호는 그대로다):`];
  out.push(turn.length ? `이 턴: ${turn.map(line).join(' · ')}` : '이 턴: 연 것 없음');
  if (notices.length) out.push(`이 턴 안내·알림: ${notices.map(line).join(' · ')}`);
  if (before.length) out.push(`앞 턴(최근 ${Math.min(earlier, before.length)}개): ${before.slice(-earlier).map(line).join(' · ')}`);
  return out.join('\n');
}
