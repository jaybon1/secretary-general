/**
 * What the prompt hook (cli hook prompt) adds to each question, in the order it appears in the context.
 * Each feature puts its notice here: one function that returns '' when it has nothing to say. Which feature
 * a notice belongs to is in features.json; notices of a feature turned off there are not run (core/features.ts).
 * The board runs before the rest (it catches up other sessions' transcripts), so the others see the conversation it
 * logged.
 *
 * With the turn block (feature answer-compose on, a session): what the answer tool does by itself is handed to it as
 * values (setTurnAttach) and not said again in the notices (the user's call 2026-12-04): the next question label, where
 * the context-size and memory-consolidation lines go, the answer checks' head, the to-do summary's open questions and its
 * "not taken up yet" line (both are items of the turn's list). Without it the notices say all of it as before.
 */
import fs from 'node:fs';
import { boardContext } from '../session-continuity/situation-board-notice.ts';
import { boardWithoutRawTail } from '../session-continuity/situation-board.ts';
import { PROJECT_ROOT } from '../core/config.ts';
import { contextNudgeLines, contextNudgeText } from './context-size-nudge.ts';
import { lastContextTokens } from '../core/transcript.ts';
import { promptContext } from './prompt-memory.ts';
import { labelNotice } from '../store/open-questions.ts';
import { guardWarnNotice } from '../mistake-guards/stop-guard.ts';
import { purgeNotice } from '../log/purge.ts';
import { rewindNotice } from '../log/rewind.ts';
import { disabledItems } from '../core/features.ts';
import { consolidateState } from '../memory/consolidate-notice.ts';
import { setupReminder } from '../setup/setup-check.ts';
import type { Store } from '../store/store.ts';
import { applyGuardOverride } from '../usage/usage-guard-override.ts';
import { routingContext } from '../usage/subscription-routing.ts';
import { watchNotice } from '../workspace/watch-check.ts';
import { workEventsNotice } from '../workspace/work-events-notice.ts';
import { secretaryNoticesNotice } from '../secretary-notices/render.ts';
import { shownSummary, todoNotice } from '../todo-summary/todo-summary.ts';
import { overviewText } from '../todo-summary/overview.ts';
import { NOTICE, TAG } from '../core/names.ts';
import type { TurnItemDraft } from '../core/turn-items.ts';
import { hookErrorNotice, noteHookError } from '../core/hook-errors.ts';
import { setTurnAttach, turnIdIn, turnNotice, type TurnAttach } from '../answer-compose/turns.ts';

export interface PromptInput {
  store: Store;
  prompt: string;
  sessionId?: string;
  transcriptPath?: string;
  /**
   * What the notices ask the secretary to deal with this turn (core/turn-items.ts), collected as they run: the answer
   * tool's notice (last) numbers them in the turn block. promptNotices makes the list.
   */
  items?: TurnItemDraft[];
  /** The turn block goes out with this question (its notice on, a session): promptNotices sets it before any notice runs. */
  withTurn?: boolean;
  /** What the answer tool adds by itself, as values the notices hand over (promptNotices keeps them with the turn). */
  attach?: TurnAttach;
}

/** The sink a notice hands its items to: the prompt's list. */
const sinkOf = (c: PromptInput) => (item: TurnItemDraft) => void c.items?.push(item);
/** Whether this question shows the "기억 정리 확인" report (its notice ran first and handed the item over). */
const inReport = (c: PromptInput) => !!c.items?.some((i) => i.kind === 'consolidate-report');
/** A value the answer tool adds by itself, handed over for this turn. */
const attachOf = (c: PromptInput, a: TurnAttach) => void (c.attach = { ...c.attach, ...a });

export interface PromptNotice {
  name: string;
  run: (c: PromptInput) => string | Promise<string>;
  /** Runs before the others (its place in the output stays where it is listed). */
  first?: boolean;
}

export const PROMPT_NOTICES: PromptNotice[] = [
  { name: NOTICE.usageGuardOverride, run: (c) => applyGuardOverride(c.prompt) },
  { name: NOTICE.subscriptionRouting, run: () => routingContext() },
  {
    name: NOTICE.setupCheck,
    run: (c) => {
      const text = setupReminder();
      if (text) sinkOf(c)({ kind: 'setup', key: 'setup', text: `설치 점검: ${text.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').slice(0, 120)}` });
      return text;
    },
  },
  { name: NOTICE.watchMissing, run: (c) => watchNotice(c.store, sinkOf(c)) },
  // The works' history rows a program wrote, waiting for the secretary: items of the turn's list only (no text of its own).
  { name: NOTICE.workEvents, run: (c) => workEventsNotice(c.store, sinkOf(c)) },
  {
    name: NOTICE.contextSize,
    run: (c) => {
      const tokens = c.transcriptPath && fs.existsSync(c.transcriptPath) ? lastContextTokens(c.transcriptPath) : 0;
      const n = c.sessionId ? contextNudgeLines(c.store, c.sessionId, tokens) : null;
      if (!n) return '';
      attachOf(c, { contextSize: { none: n.none, steps: n.steps } });
      return c.withTurn ? '' : contextNudgeText(n);
    },
  },
  {
    name: NOTICE.memoryConsolidation,
    run: (c) => {
      if (!c.sessionId) return '';
      // The to-dos, main agenda and core profile go with the reports (made here: todo-summary/ sits above memory/).
      const s = consolidateState(c.store, c.sessionId, c.prompt, () => overviewText(c.store));
      // The report the user asked to see is shown in this answer: an item of the turn's list.
      if (s.text.includes(`<${TAG.consolidateReport}>`)) sinkOf(c)({ kind: 'consolidate-report', key: 'consolidate-report', text: '기억 정리 보고와 할 일 보여 주기(사용자가 "기억 정리 확인"을 청함)' });
      if (!s.line) return s.text;
      // The line an answer with nothing next carries: the answer tool puts it there.
      attachOf(c, { consolidate: s.line });
      return c.withTurn ? '' : s.text;
    },
  },
  // The secretary's notices (secretary-notices/): rows not shown yet, and the ones waiting for the user's "seen". After
  // tool-updates, which reads its table into a row; the file records (DB backup, hook failures) are read into rows here.
  { name: NOTICE.secretaryNotices, run: (c) => secretaryNoticesNotice(c.store, c.sessionId, c.prompt, Date.now(), sinkOf(c)) },
  // Before the board and the memory injection: a branch dropped by a rewind must not be read, even once.
  { name: NOTICE.rewind, first: true, run: (c) => rewindNotice(c.store, c.transcriptPath) },
  // Rows the user deleted directly with `purge-log --confirm` (no turn told the secretary): told once, numbers only.
  // An approval code's deletion is told in its own turn (purgeDone) and leaves nothing here.
  { name: NOTICE.purge, run: (c) => purgeNotice(c.store) },
  {
    name: NOTICE.situationBoard,
    first: true,
    run: (c) => (c.sessionId ? boardContext(c.store, c.sessionId, c.prompt, { transcriptPath: c.transcriptPath }) : ''),
  },
  { name: NOTICE.memoryCore, run: (c) => promptContext(c.store, c.prompt, c.sessionId, c.transcriptPath) },
  // Feature 'mistake-guards': what the last answer's checks still found, and the session's next question label (after the
  // board, which relabels carried questions on a new session's first prompt). The label is the answer tool's to give.
  { name: NOTICE.answerCheckWarn, run: (c) => (c.sessionId ? guardWarnNotice(c.store, c.sessionId, sinkOf(c), c.withTurn) : '') },
  { name: NOTICE.questionLabel, run: (c) => (c.sessionId && !c.withTurn ? labelNotice(c.store, c.sessionId) : '') },
  // Feature 'todo-summary': what waits on the user, for an answer whose closing list is "없음" (after the board, which
  // relabels carried questions on a new session's first prompt), and the secretary's own actions that came due.
  // On "기억 정리 확인" the report's overview already carries the summary: one line here, and none added by the answer tool.
  { name: NOTICE.todoSummary, run: (c) => (c.sessionId ? todoNotice(c.store, c.sessionId, {}, sinkOf(c), inReport(c), c.withTurn) : '') },
  // Feature 'answer-compose': the turn's id and kind, for the answer tool (answer-compose/), with the items the notices above
  // handed over numbered. Last: the items are all in by then. First in the output (promptNotices).
  { name: NOTICE.answerTurn, run: (c) => (c.sessionId ? turnNotice(c.store, c.sessionId, c.prompt, c.transcriptPath, c.items ?? []) : '') },
];

/** The notices whose feature is on in root's features.json (all of them without the file). */
export function activeNotices(root = PROJECT_ROOT, notices = PROMPT_NOTICES): PromptNotice[] {
  const off = disabledItems('notices', root);
  return notices.filter((n) => !off.has(n.name));
}

/**
 * Past this many characters Claude Code moves a hook's whole output to a file and shows only its first 2 KB (seen in this
 * secretary's transcripts: none at 9,995 characters or below, every one at 9.8 KB or above). The output is kept below it.
 */
export const PROMPT_OUTPUT_MAX_CHARS = 9_500;
/** Said first in the output, so even a cut or moved output shows them: the turn block, then what the last answer's checks found. */
const OUTPUT_FIRST: readonly string[] = [NOTICE.answerTurn, NOTICE.answerCheckWarn];

/**
 * All notices for one question. The turn block and the answer checks' findings come first, the rest in list order. A
 * notice that throws is left out alone: the others (the memory injection above all) still go out, the failure is recorded
 * (core/hook-errors.ts) and one tag line, first, names what is missing, so the secretary does not read a missing notice as
 * nothing to tell. When it all passes PROMPT_OUTPUT_MAX_CHARS, the board's raw talk after the last answer is replaced by
 * a line saying how to look it up (the user's call 2026-12-04).
 */
export async function promptNotices(given: PromptInput, notices = activeNotices()): Promise<string> {
  const withTurn = !!given.sessionId && notices.some((n) => n.name === NOTICE.answerTurn);
  const c: PromptInput = { ...given, items: given.items ?? [], withTurn, attach: {} };
  const out = new Map<PromptNotice, string>();
  const failed: string[] = [];
  for (const n of [...notices.filter((n) => n.first), ...notices.filter((n) => !n.first)]) {
    try {
      out.set(n, await n.run(c));
    } catch (err) {
      failed.push(n.name);
      noteHookError('prompt', err, n.name);
    }
  }
  const textOf = (name: string) => [...out].find(([n]) => n.name === name)?.[1] ?? '';
  // What the answer tool adds by itself is kept with the turn.
  const turnBlock = textOf(NOTICE.answerTurn);
  if (turnIdIn(turnBlock)) {
    try {
      setTurnAttach(c.store, turnIdIn(turnBlock), {
        ...c.attach,
        // The to-do summary for an answer with nothing next: the notice ran (its feature on) and showed it.
        ...(textOf(NOTICE.todoSummary) && c.sessionId && !inReport(c) ? { todoSummary: shownSummary(c.store, c.sessionId) || undefined } : {}),
      });
    } catch (err) {
      noteHookError('prompt', err, NOTICE.answerTurn);
    }
  }
  const ordered = [...notices.filter((n) => OUTPUT_FIRST.includes(n.name)).sort((a, b) => OUTPUT_FIRST.indexOf(a.name) - OUTPUT_FIRST.indexOf(b.name)), ...notices.filter((n) => !OUTPUT_FIRST.includes(n.name))];
  const head = failed.length ? [hookErrorNotice(`질문 훅에서 안내 ${failed.length}개가 실패해 이번 질문에 빠졌어요: ${failed.join(', ')}`)] : [];
  const join = () => [...head, ...ordered.map((n) => out.get(n)).filter(Boolean)].join('\n');
  let text = join();
  const before = text.length;
  const board = [...out.keys()].find((n) => n.name === NOTICE.situationBoard);
  if (text.length > PROMPT_OUTPUT_MAX_CHARS && board && out.get(board)) {
    out.set(board, boardWithoutRawTail(out.get(board)!));
    text = join();
  }
  try {
    c.store.logUsage('prompt_output', 0, { session: c.sessionId, chars: text.length, ...(text.length !== before ? { before } : {}) });
  } catch {
    // Only a measure: never costs the notices.
  }
  return text;
}
