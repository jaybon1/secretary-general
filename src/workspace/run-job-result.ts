/**
 * The result text of one run-job call (scripts/run-job/run-job.ps1: what it prints, wait-job's output and -ReportFile),
 * read back from the call's transcript through `node src/cli.ts run-job-result <config folder> <session uuid> <result file> <out file>`.
 *
 * Why: `claude -p --output-format json` gives as `result` the answer of the session's last turn. run-job waits for the
 * session's background tasks (CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0), and each background event (a Monitor event or its
 * expiry, a background command's end, a scheduled wake-up) starts a turn of its own. A worker that leaves a Monitor running
 * after its report gets woken once more when it expires, answers "nothing left to do", and that short answer became the
 * result and REPORT.md while the report itself was only in the transcript.
 *
 * What is picked: the turns of this call (from its prompt on) are split where a background event woke the session. Trailing
 * woken turns that called no tool are taken as acknowledgements: the result is the answer of the turn before them (the
 * last one that worked), and the acknowledgements follow it under a dividing line, so nothing of what was said is lost.
 * A woken turn that called tools did work (it may be the one that wrote the report after a background run), so it stays.
 * When the transcript's last answer is not `claude -p`'s result (another file, a newer turn), nothing is changed.
 */
import fs from 'node:fs';
import { blocks, findSessionTranscript, parseLines, type TranscriptRecord } from '../core/transcript.ts';

/** How a turn began: the call's prompt, or a background event (task notification, scheduled wake-up). */
export type TurnStart = 'prompt' | 'woken';

export interface CallTurn {
  start: TurnStart;
  /** The turn's last answer with text (its text blocks joined), as `claude -p` would give it; '' when none. */
  answer: string;
  /** The answer's last text block alone (`claude -p` may give only that). */
  lastText: string;
  /** Tool calls made in the turn. */
  tools: number;
}

const isToolResult = (o: TranscriptRecord): boolean => Array.isArray(o.message?.content) && blocks(o.message?.content).some((b) => b?.type === 'tool_result');

/** A background event's turn: Claude Code marks it (turnOrigin, origin.kind); older files only carry the notification text. */
function isWake(o: TranscriptRecord): boolean {
  const turnOrigin = typeof o.turnOrigin === 'string' ? o.turnOrigin : '';
  if (turnOrigin) return turnOrigin !== 'sdk' && turnOrigin !== 'human';
  const origin = o.origin as { kind?: unknown } | undefined;
  if (origin?.kind === 'task-notification') return true;
  const c = o.message?.content;
  const text = typeof c === 'string' ? c : blocks(c).find((b) => b?.type === 'text')?.text ?? '';
  return text.trimStart().startsWith('<task-notification>');
}

/** Where a turn starts, or null for a line inside a turn (tool result, skill text, compaction summary …). */
function turnStart(o: TranscriptRecord, sidechain: boolean): TurnStart | null {
  if (o.type !== 'user' || (!sidechain && o.isSidechain) || isToolResult(o) || o.isCompactSummary) return null;
  // Newer files mark only the line that starts a turn; then nothing else starts one.
  if (typeof o.turnOrigin === 'string') return isWake(o) ? 'woken' : 'prompt';
  if (isWake(o)) return 'woken';
  return o.isMeta ? null : 'prompt';
}

/**
 * The turns of the last call in the records: from its prompt (the last turn that a background event did not start) on.
 * `sidechain`: the records are a subagent's own transcript (every line is marked isSidechain), so those lines count.
 */
export function callTurns(records: TranscriptRecord[], opts: { turnOriginMarked?: boolean; sidechain?: boolean } = {}): CallTurn[] {
  const marked = opts.turnOriginMarked ?? records.some((o) => typeof o.turnOrigin === 'string');
  const sidechain = opts.sidechain ?? false;
  const starts: { i: number; start: TurnStart }[] = [];
  records.forEach((o, i) => {
    if (marked && typeof o.turnOrigin !== 'string') return;
    const s = turnStart(o, sidechain);
    if (s) starts.push({ i, start: s });
  });
  let first = -1;
  for (let k = starts.length - 1; k >= 0; k--) {
    if (starts[k].start === 'prompt') {
      first = k;
      break;
    }
  }
  if (first < 0) return [];
  const turns: CallTurn[] = [];
  for (let k = first; k < starts.length; k++) {
    const end = k + 1 < starts.length ? starts[k + 1].i : records.length;
    const turn: CallTurn = { start: starts[k].start, answer: '', lastText: '', tools: 0 };
    let lastId: string | null = null;
    let texts: string[] = [];
    for (let i = starts[k].i + 1; i < end; i++) {
      const o = records[i];
      if (o.type !== 'assistant' || (!sidechain && o.isSidechain)) continue;
      const id = typeof o.message?.id === 'string' ? o.message.id : `line-${i}`;
      const lineTexts: string[] = [];
      for (const b of blocks(o.message?.content)) {
        if (b?.type === 'tool_use') turn.tools++;
        else if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) lineTexts.push(b.text);
      }
      if (!lineTexts.length) continue;
      if (id !== lastId) texts = [];
      texts.push(...lineTexts);
      lastId = id;
      turn.answer = texts.join('\n\n');
      turn.lastText = lineTexts[lineTexts.length - 1];
    }
    turns.push(turn);
  }
  return turns;
}

/** The line between the result and the acknowledgements after it. */
export const ACK_DIVIDER = '(작업이 끝난 뒤 백그라운드 알림이 다시 깨운 턴의 답: 도구를 부르지 않았다)';

export interface PickedResult {
  text: string;
  /** How many trailing acknowledgement turns were moved below the result. */
  acknowledgements: number;
}

/**
 * The result for `claude -p`'s `finalResult` from the call's turns; null when it stays as it is (no trailing
 * acknowledgement, or the transcript's last answer is not that result).
 */
export function pickRunJobResult(records: TranscriptRecord[], finalResult: string): PickedResult | null {
  const turns = callTurns(records);
  if (turns.length < 2) return null;
  const last = turns[turns.length - 1];
  const want = finalResult.trim();
  if (!want || (last.answer.trim() !== want && last.lastText.trim() !== want)) return null;
  return pickMainAnswer(turns);
}

/**
 * The last answer that worked, with the trailing acknowledgement turns (woken by a background event, no tool called) under
 * a dividing line; null when there is no such trailing turn (the last answer stands) or the turn before them has no text.
 * Shared by run-job's result and the subagent report's fallback (no SubagentHandback).
 */
export function pickMainAnswer(turns: CallTurn[]): PickedResult | null {
  if (turns.length < 2) return null;
  let main = turns.length - 1;
  while (main > 0 && turns[main].start === 'woken' && turns[main].tools === 0) main--;
  const acks = turns.slice(main + 1).filter((t) => t.answer.trim());
  if (main === turns.length - 1 || !turns[main].answer.trim()) return null;
  const text = [turns[main].answer.trim(), '---', ACK_DIVIDER, ...acks.map((t) => t.answer.trim())].join('\n\n');
  return { text, acknowledgements: turns.length - 1 - main };
}

/**
 * The cli command: reads the session's transcript under the config folder and `finalResult` from `resultFile`, writes the
 * picked result to `outFile` and returns 'changed', or returns 'same' (nothing written) / 'none' (no transcript).
 */
export function runJobResult(configDir: string, sessionId: string, resultFile: string, outFile: string): 'changed' | 'same' | 'none' {
  const file = findSessionTranscript(configDir, sessionId, sessionId);
  if (!file) return 'none';
  const records = parseLines(fs.readFileSync(file, 'utf8').split('\n'));
  const picked = pickRunJobResult(records, fs.readFileSync(resultFile, 'utf8'));
  if (!picked) return 'same';
  fs.writeFileSync(outFile, picked.text, 'utf8');
  return 'changed';
}
