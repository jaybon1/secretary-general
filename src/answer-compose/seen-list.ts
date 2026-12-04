/**
 * The numbered list of what the conversation opened since its last compaction (feature answer-compose): each tool call
 * with its result, each task notification, each hook text, in order — "[t3] Read src/x.ts 190-210". A source names one by
 * its number ({ seen: "t3" }, schema.ts), so nothing is matched by words (the user's call 2026-11-28: matching a source's
 * text against the transcript matched the answer tool's own call, a short source matched anything, and a shortened
 * command matched nothing). The numbers run from the window's start, so they stay the same until the next compaction:
 * the list a refusal hands back is the one the next call is checked against.
 *
 * Each tool result is told its number as it comes back (seen-number-hook.ts, a PostToolUse hook: numberNote), with the
 * hook texts and notifications that came before it in the turn, so the secretary names its sources on the first call
 * instead of being refused once for the list. The hook reads this same list, so the numbers are the ones checked; its own
 * line ("[출처 t3] …") is no entry.
 *
 * The answer tool's own calls and results are left out: its input is the answer, not something opened.
 *
 * The list is the one walk over the transcript that the Stop hook reads too (mistake-guards/transcript-window.ts): the
 * entries, the user lines and whether this turn received a report come from there; this file adds the memories the
 * turn's remember calls saved and shows the list.
 */
import fs from 'node:fs';
import { linesSinceCompaction } from '../mistake-guards/last-turn.ts';
import { windowOfLines, type SeenEntry } from '../mistake-guards/transcript-window.ts';
import { rememberedIds } from '../log/turn-memories.ts';

export { commandRange, HOOK_NOTICE, NUMBER_LINE, shownRange, type SeenEntry, type SeenKind } from '../mistake-guards/transcript-window.ts';

export interface SeenList {
  entries: SeenEntry[];
  /** The text of user lines in the window (typed prompts, words typed during a turn, a compaction's summary). */
  userTexts: string[];
  /** Whether this turn received a report (seen-sources.ts isReport). */
  reportReceived: boolean;
  /** The memories this turn's remember calls saved. */
  remembered: number[];
  /** The window starts at a compaction (its numbers began again at t1). */
  afterCompaction?: boolean;
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** The list from transcript lines (JSON strings). */
export function seenList(lines: string[]): SeenList {
  const w = windowOfLines(lines);
  const remembered = rememberedIds(w.turnLines.map((o) => JSON.stringify(o)));
  return { entries: w.entries, userTexts: w.userTexts, reportReceived: w.reportReceived, remembered, ...(w.afterCompaction ? { afterCompaction: true } : {}) };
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

const kindMark = (e: SeenEntry) => (e.kind === 'report' ? ' [보고]' : e.kind === 'launch' ? ' [띄움]' : e.error ? ' [오류]' : '');
// A long label keeps its end (a path's file name and the lines read).
const shortLabel = (s: string) => {
  const t = oneLine(s);
  return t.length > 120 ? `${t.slice(0, 45)}…${t.slice(-74)}` : t;
};
const entryLine = (e: SeenEntry) => `[${e.id}] ${shortLabel(e.label)}${kindMark(e)}`;

/**
 * The list as a refusal about sources shows it: this turn's entries, and only when asked (a wrong source named an earlier
 * turn's number or one the list lacks) the latest earlier ones. Each result was told its number as it came back
 * (numberNote), so the earlier turns' list is not sent again with every refusal.
 */
export function listText(list: SeenList, earlier = 0): string {
  const turn = list.entries.filter((e) => e.inTurn && e.kind !== 'notice');
  const notices = list.entries.filter((e) => e.inTurn && e.kind === 'notice');
  const before = list.entries.filter((e) => !e.inTurn && e.kind !== 'notice');
  const out = [`출처 번호 목록(출처는 { "seen": "t3" }로 단다. 압축 전까지 번호는 그대로다):`];
  out.push(turn.length ? `이 턴: ${turn.map(entryLine).join(' · ')}` : '이 턴: 연 것 없음');
  if (notices.length) out.push(`이 턴 안내·알림: ${notices.map(entryLine).join(' · ')}`);
  if (earlier > 0 && before.length) out.push(`앞 턴(최근 ${Math.min(earlier, before.length)}개): ${before.slice(-earlier).map(entryLine).join(' · ')}`);
  else if (before.length) out.push(`앞 턴: ${before.length}개(번호는 그 도구 결과에 붙은 [출처 tN] 그대로)`);
  return out.join('\n');
}

/**
 * What the number hook tells beside one tool result ('' when the call is not in the list: a subagent's, or a line not
 * written yet): its number, the hook texts and notifications that came in the turn since the call before it (each with
 * its number, so a turn's notices and reports are numbered too), and on the window's first call after a compaction that
 * the numbers began again. One line, so the list leaves it out (NUMBER_LINE).
 */
export function numberNote(list: SeenList, toolUseId: string): string {
  const i = list.entries.findIndex((e) => e.toolUseId === toolUseId);
  if (i < 0) return '';
  const before: SeenEntry[] = [];
  for (let j = i - 1; j >= 0 && !list.entries[j].toolUseId && list.entries[j].inTurn; j--) before.unshift(list.entries[j]);
  const firstAfterCompaction = list.afterCompaction && !list.entries.slice(0, i).some((e) => e.toolUseId);
  return [
    `[출처 ${list.entries[i].id}]`,
    ...(before.length ? [`앞서 온 안내·알림: ${before.map(entryLine).join(' · ')}`] : []),
    ...(firstAfterCompaction ? ['(압축 뒤라 번호를 t1부터 다시 매겼다: 압축 전 번호는 쓰지 않는다)'] : []),
  ].join(' · ');
}
