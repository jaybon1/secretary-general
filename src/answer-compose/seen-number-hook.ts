/**
 * The source-number hook (feature answer-compose): a PostToolUse and PostToolUseFailure hook that tells the secretary,
 * beside each tool result, the number the answer tool will know that result by ("[출처 t12]", seen-list.ts numberNote),
 * with the hook texts and notifications that came in the turn since the call before it. The secretary then names its
 * sources ({ "seen": "t12" }) on its first call of the answer tool; before, the numbers came only with a refusal, so a
 * turn with sources was refused once just to get them.
 *
 * The number is read from the same list the answer tool checks against (readSeenList on the transcript), so it is the
 * one checked: a call's number depends only on the lines before its call, which are written before the call runs (the
 * transcript is only added to), so calls run side by side and hook texts in between get the numbers the list gives them.
 * Its own line is no entry of the list (seen-list.ts NUMBER_LINE). A call the list lacks (a subagent's, which the list
 * leaves out; a call line not written yet after a few short waits) gets no line: the refusal's list still names it.
 *
 * Put in for the secretary only (.claude/settings.json): work sessions and run-jobs have no answer tool.
 * It never opens the secretary's database and never refuses a call; anything it cannot read lets the call pass without a word.
 */
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { numberNote, readSeenList } from './seen-list.ts';
import { COMPOSE_TOOL_NAME } from '../mistake-guards/seen-sources.ts';
import { featureEnabled } from '../core/features.ts';
import { FEATURE } from '../core/names.ts';
import { noteHookError } from '../core/hook-errors.ts';

export interface NumberHookInput {
  hook_event_name?: string;
  session_id?: string;
  transcript_path?: string;
  tool_name?: string;
  tool_use_id?: string;
  /** Set when a subagent made the call (its calls are not numbered). */
  agent_id?: string;
}

/** How many times the transcript is read for a call line not written yet, and the wait between. */
const TRIES = 5;
const WAIT_MS = 100;

/** One hook run: the line to add ('' for none). */
export async function runNumberHook(input: NumberHookInput, opts: { tries?: number; waitMs?: number } = {}): Promise<string> {
  if (!input.transcript_path || !input.tool_use_id || input.agent_id || input.tool_name === COMPOSE_TOOL_NAME) return '';
  const tries = opts.tries ?? TRIES;
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(opts.waitMs ?? WAIT_MS);
    const list = readSeenList(input.transcript_path);
    if (!list) return '';
    const note = numberNote(list, input.tool_use_id);
    if (note) return note;
  }
  return '';
}

export function numberHookOutput(event: string, note: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: note } });
}

function composeOff(): boolean {
  return !featureEnabled(FEATURE.answerCompose);
}

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as NumberHookInput;
  if (composeOff()) return;
  const note = await runNumberHook(input);
  if (note) process.stdout.write(numberHookOutput(input.hook_event_name || 'PostToolUse', note));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The call has gone through either way; the failure is recorded (core/hook-errors.ts).
  main().catch((err) => noteHookError('seen-number', err));
}
