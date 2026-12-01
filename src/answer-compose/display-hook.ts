/**
 * The MessageDisplay hook (feature answer-compose; taken out of .claude/settings.json 2026-11-28, the user's call, and
 * kept here to be put back): a multi-line answer the secretary wrote without the answer tool is
 * shown on the screen as one line; the Stop hook never sends such an answer back, it only tells of it on the next prompt and records the mistake (stop-guard.ts 'compose-missing'). What the
 * hook changes is only what the screen shows: the transcript, the conversation log and what the model reads keep the text.
 *
 * The hidden answer is not written again (no Stop hook sends the turn back now): the line says so and asks the user to
 * ask for it again if they need it.
 *
 * Shown as it is: a message once the turn called the tool, once a Stop hook sent the turn back (none does now; kept so a
 * hook that blocks again never hides the answer written after it), the app's own lines, a subagent's, a turn the prompt hook gave no turn block
 * (the feature off, a deletion turn), and a short message (fewer than HIDE_MIN_LINES lines, a progress line). A message
 * that comes in pieces is decided on its first piece: hidden, its first piece shows the line and the rest nothing.
 * Never opens the database (each piece of a message waits for it): the turn is read from the transcript.
 */
import { pathToFileURL } from 'node:url';
import { blocks, parseLines, tailLines } from '../core/transcript.ts';
import { HOOK_FEEDBACK, startsTurn, type Line } from '../mistake-guards/last-turn.ts';
import { SYSTEM_TEXTS } from '../mistake-guards/answer-checks.ts';
import { noteHookError } from '../core/hook-errors.ts';
import { TAG } from '../core/names.ts';
import { COMPOSE_TOOL } from './stop-compare.ts';
import { composeOn } from './turns.ts';

export interface DisplayInput {
  session_id?: string;
  transcript_path?: string;
  agent_id?: string;
  message_id?: string;
  index?: number;
  final?: boolean;
  delta?: string;
}

/** A message this short (non-empty lines) is a progress line or a short reply: never hidden. */
export const HIDE_MIN_LINES = 3;
export const HIDDEN_LINE = '(비서가 마감 도구를 거치지 않고 쓴 답이라 화면에서 가렸어요. 이 답은 다시 보여 드리지 않으니, 필요하면 "다시 써 줘"라고 보내 주세요.)';

/** What the turn so far shows: whether it called the answer tool, a Stop hook sent it back, the prompt hook gave it a turn block. */
export function turnState(lines: string[]): { called: boolean; sentBack: boolean; hasTurn: boolean } {
  const parsed = parseLines(lines) as Array<Line & { attachment?: { type?: string; content?: unknown } }>;
  let start = -1;
  for (let i = parsed.length - 1; i >= 0; i--) {
    if (startsTurn(parsed[i])) {
      start = i;
      break;
    }
  }
  const state = { called: false, sentBack: false, hasTurn: false };
  // The prompt hook's context is written just before or after the prompt's line: looked for from a little before it.
  for (const o of parsed.slice(Math.max(0, start - 5))) {
    if (o.isSidechain) continue;
    if (o.type === 'attachment' && o.attachment?.type === 'hook_additional_context' && String(o.attachment.content ?? '').includes(`<${TAG.turn} id=`)) state.hasTurn = true;
    if (o.type === 'user' && !o.isMeta) for (const b of blocks(o.message?.content)) if (b?.type === 'text' && HOOK_FEEDBACK.test(b.text ?? '')) state.sentBack = true;
    if (o.type === 'assistant') for (const b of blocks(o.message?.content)) if (b?.type === 'tool_use' && b.name === COMPOSE_TOOL) state.called = true;
  }
  return state;
}

/**
 * The transcript's end read for the turn (a turn longer than this starts before it: then no turn block is found and
 * nothing is hidden). Small, since every piece of every message waits for this hook.
 */
const TAIL_BYTES = 2 * 1024 * 1024;

/** The text to show instead of the piece, or undefined to show it as it is. `lines` reads the transcript's end, only when needed. */
export function displayFor(input: DisplayInput, lines: () => string[] | null): string | undefined {
  if (input.agent_id) return undefined;
  const delta = String(input.delta ?? '');
  const first = (input.index ?? 0) === 0;
  if (first && SYSTEM_TEXTS.some((re) => re.test(delta.trim()))) return undefined;
  if (first && input.final !== false && delta.split('\n').filter((l) => l.trim()).length < HIDE_MIN_LINES) return undefined;
  const read = lines();
  if (!read) return undefined;
  const s = turnState(read);
  if (!s.hasTurn || s.called || s.sentBack) return undefined;
  return first ? HIDDEN_LINE : '';
}

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  let input: DisplayInput = {};
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as DisplayInput;
  } catch {
    return;
  }
  const file = input.transcript_path;
  if (!composeOn() || !file) return;
  const shown = displayFor(input, () => {
    try {
      return tailLines(file, TAIL_BYTES, { wholeOnly: true });
    } catch {
      return null;
    }
  });
  if (shown !== undefined) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'MessageDisplay', displayContent: shown } }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The message is shown as it is either way; the failure is recorded (core/hook-errors.ts).
  main().catch((err) => noteHookError('display', err));
}
