/**
 * The Stop hook's part of the mistake guards (feature 'mistake-guards'): checks the answer the turn ends with
 * (answer-checks.ts) and never sends the turn back (the user's call 2026-11-28: the Stop hook only tells and records). It
 * records the turn's tool names and check results (turn_tools), keeps what it caught for the next prompt, and (once the
 * turn is logged, run-hook.ts) puts each catch of a block-level check into the mistakes record right away, and a warning
 * only once the answer after its notice sets it right (recordGuardMistakes).
 *
 * With the answer tool (feature answer-compose, deps.compose): the secretary writes the answer itself from the fields the
 * tool passed (the user's call 2026-11-28). The answer is held against the turn's last passed fields: a question's label
 * line, an option, a recommendation's basis line, a report question's judgment line or a next step it leaves out is caught
 * as 'compose-mismatch'; a first line that is not the conclusion, a label the fields lack or more "(확인 안 됨)"/"(짐작)"
 * marks than they have as 'compose-added'; of the usual checks only those the fields cannot see run on it (its language, how
 * its paths are written: answer-check-table.ts `covered` marks the rest, which the pass held already, and checkAnswer skips them), and an answer the
 * same as the kept Markdown, whitespace aside, gets none. An answer the turn made without the tool is caught as 'compose-missing', one whose calls
 * never passed with the turn's own id (all refused, an earlier turn's id, none) as 'compose-unpassed'; both get the usual
 * checks too.
 */
import type { ItemSink } from '../core/turn-items.ts';
import type { GuardHit, Store } from '../store/store.ts';
import { checkAnswer, type Finding } from './answer-checks.ts';
import { splitFences } from './fences.ts';
import { ANSWER_CHECKS, answerCheck, COVERED_CHECKS, type CheckId } from './answer-check-table.ts';
import { LABELS_PREFIX, noteAnswerLabels } from '../store/open-questions.ts';
import { readGuardSettings, type GuardSettings } from './mistake-guard-settings.ts';
import { lastTurn, readLastTurn, type Turn } from './last-turn.ts';
import { readWindow, type TranscriptWindow } from './transcript-window.ts';
import { inventedWords } from './invented-words.ts';
import { takeToolHookHits } from './tool-hook-hits.ts';
import { TAG, TOOL } from '../core/names.ts';
import { hookNoticeText } from '../core/hook-notice-text.ts';

/** What the Stop hook's checks read of the conversation: whether this turn received a report (transcript-window.ts). */
type Seen = Pick<TranscriptWindow, 'reportReceived'>;

export const WARN_PREFIX = 'guard_warn:';
/** The turns whose catches are already in the mistakes record (recordGuardMistakes). */
export const MISTAKE_MARK_PREFIX = 'guard_mistakes:';
/** The warnings of the last turn that wait for the next answer to say whether they were real (PendingWarns). */
export const PENDING_WARN_PREFIX = 'guard_pending:';
/** Per-session marks the idle jobs drop for sessions quiet a week (idle/idle-jobs.ts). */
export const GUARD_SESSION_PREFIXES = [WARN_PREFIX, LABELS_PREFIX, MISTAKE_MARK_PREFIX, PENDING_WARN_PREFIX];

/**
 * A warn-level catch kept until the answer after the one its notice reached (the user's call 2026-11-18): it goes into the
 * mistakes record only when that answer sets it right with a "> 바로잡음(<분류>): …" line (correctedWarns). A catch the
 * secretary checked and found right is no mistake; the turn record (turn_tools) keeps every catch either way, and with it
 * how that answer took the catch (GuardHit outcome: set right or not), so how often each warning is right can be counted.
 */
interface PendingWarn {
  check: string;
  reason: string;
  /** The log rows of the turn it caught (its prompt and answer). */
  logIds: number[];
  /** The turn it caught, whose record keeps the outcome (missing in a warn kept before outcomes were). */
  sessionId?: string;
  turnUuid?: string;
}

interface PendingWarns {
  /** The prompt hook told them (guardWarnNotice): the next answer that ends a turn decides. */
  told: boolean;
  warns: PendingWarn[];
}

/** The answer tool's refusals as the turn record keeps them (stopGuard), by name for list_mistakes. */
const BACK_WORDS: Record<string, string> = { json: 'JSON 고침', check: '확인하고 다시', act: '실제 처리하고 다시', restart: '턴 처음부터' };
export function composeRefusalName(check: string): string | undefined {
  if (check === 'compose-refused') return '마감 도구 거절';
  const back = /^compose-back-(\w+)$/.exec(check)?.[1];
  return back ? `마감 도구 거절 뒤 돌아간 곳(${BACK_WORDS[back] ?? back})` : undefined;
}

/** What a warn is called in its notice and in the "바로잡음(…)" line: its mistakes-record group, else its name. */
export const warnLabel = (check: string): string => answerCheck(check)?.group ?? answerCheck(check)?.name ?? check;

/** "> 바로잡음(분류): …" (quoted or not, in bold or not): a warning the answer sets right. Group 1: what is in the brackets. */
const CORRECTION_LINE = /^\s*(?:>\s*)?(?:[-*]\s*)?\**\s*바로잡음\s*(?:\(([^)\n]*)\))?\s*\**\s*[:：]/;

/**
 * The warns an answer sets right: each "바로잡음(…)" line (outside code) takes the warns whose label or check id its
 * brackets name; one naming none of them, or naming nothing, takes them all when they share one label.
 */
export function correctedWarns(answer: string, warns: readonly PendingWarn[]): PendingWarn[] {
  const named = new Set<PendingWarn>();
  const labels = new Set(warns.map((w) => warnLabel(w.check)));
  for (const l of splitFences(answer).prose) {
    const m = CORRECTION_LINE.exec(l);
    if (!m) continue;
    const said = (m[1] ?? '').trim();
    const hits = said ? warns.filter((w) => said.includes(warnLabel(w.check)) || said.includes(w.check) || warnLabel(w.check).includes(said)) : [];
    for (const w of hits.length ? hits : labels.size === 1 ? warns : []) named.add(w);
  }
  return warns.filter((w) => named.has(w));
}

export interface StopInput {
  session_id?: string;
  transcript_path?: string;
  /** Set when the hook fires inside a subagent (the answer tool's checks are not for it). */
  agent_id?: string;
}

/**
 * The form rule a check stands for, said after its reason: .agents/hook-notices/answer-format.md under the check's name
 * (AGENTS.md keeps only the principle; the details are told when a check catches something). '' for a check with none
 * (answer-check-table.ts `format`).
 */
function formatRule(check: string): string {
  if (!answerCheck(check)?.format) return '';
  const rule = hookNoticeText('answer-format', check);
  return rule ? ` 형식: ${rule.replace(/\s*\n\s*/g, ' ')}` : '';
}

/** What the Stop hook knows of the answer tool for the turn (answer-compose/stop-compare.ts composeView). */
export interface ComposeView {
  /** The turn called the tool. */
  called: boolean;
  /** The turn's id from the prompt hook. */
  turnId?: string;
  /** The tool's last passed call for the turn (its kept row and the Markdown made of it), when one passed. */
  draft?: { id: number; markdown: string };
  /** How many times the tool refused the turn's fields (the turn record keeps the count). */
  refused: number;
  /** Where each refused call sent the secretary back to (json, check, act, restart), one list per call. */
  backs?: string[][];
  /** What of the passed fields the answer leaves out, in words (answer-compose/stop-compare.ts missingFromAnswer). */
  missing?: string[];
  /** What the answer adds to or changes from the passed fields, in words (answer-compose/stop-compare.ts addedToAnswer). */
  added?: string[];
}

/** An answer as compared with a draft: whitespace alone never makes two differ. */
export function normalizeAnswer(s: string): string {
  return s
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t\u00a0]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The first line where an answer and its draft differ (1-based), with both lines; undefined when they are the same. */
export function firstDifference(answer: string, draft: string): { line: number; answer: string; draft: string } | undefined {
  const a = normalizeAnswer(answer).split('\n');
  const d = normalizeAnswer(draft).split('\n');
  for (let i = 0; i < Math.max(a.length, d.length); i++) if (a[i] !== d[i]) return { line: i + 1, answer: a[i] ?? '(없음)', draft: d[i] ?? '(없음)' };
  return undefined;
}


/** One check that caught the turn, as the mistakes record takes it. */
export interface GuardCatch {
  check: string;
  level: 'block' | 'warn';
  reason: string;
}

export interface StopVerdict {
  findings: Finding[];
  /** The answer the turn ended with, when the checks read it (the end notice uses it: phone-push/ntfy.ts). */
  answer?: string;
  /** Each check that caught the turn, once, at its level (block: recorded as a mistake now; warn: only once set right). */
  caught?: GuardCatch[];
  /** Transcript uuids of the turn's start and of its last answer line (their log rows are the evidence). */
  turnUuid?: string;
  answerUuid?: string;
  /** What started the turn (the end notice passes over a routine progress turn a background notification started). */
  startText?: string;
  /** The last turn's warnings this answer set right ("> 바로잡음(…): …"): they go into the mistakes record now. */
  corrected?: PendingWarn[];
  /** The answer tool's draft the answer was compared with, and whether it went out as the draft (the run hook settles it). */
  composed?: { draftId: number; same: boolean };
}

/** Decides on the turn that just stopped: what caught it, recorded and kept for the next prompt. The turn always ends. */
export function stopGuard(
  store: Store,
  input: StopInput,
  deps: {
    settings?: GuardSettings;
    turn?: Turn | null;
    /** The transcript's end as the Stop hook read it once for all its readers (null: not readable); else read here. */
    tail?: () => string[] | null;
    seen?: Seen | null;
    compose?: (turn: Turn) => ComposeView | undefined;
  } = {},
): StopVerdict {
  const settings = deps.settings ?? readGuardSettings();
  const sessionId = input.session_id;
  if (!settings.on || !sessionId) return { findings: [] };
  const lines = deps.turn === undefined && deps.tail ? deps.tail() : undefined;
  const turn = deps.turn !== undefined ? deps.turn : lines !== undefined ? (lines ? lastTurn(lines) : null) : input.transcript_path ? readLastTurn(input.transcript_path) : null;
  if (!turn) return { findings: [] };
  const answer = turn.answer;
  // The conversation since its last compaction, read by the same walk as the answer tool's source list
  // (transcript-window.ts), for the report check: read only when a check that needs it runs (an answer written from
  // passed fields skips that check).
  const readSeenNow = (): Seen | null => (deps.seen !== undefined ? deps.seen : deps.turn === undefined && input.transcript_path ? readWindow(input.transcript_path) : null);
  const on = (f: Finding) => (settings.levels[f.check] ?? 'off') !== 'off';
  // The checks set off on this PC and those in `skip` are not run at all; neither is what only they read.
  const usual = (skip: ReadonlySet<CheckId> = new Set()) => {
    if (turn.synthetic) return [];
    const off = new Set([...skip, ...(Object.keys(ANSWER_CHECKS) as CheckId[]).filter((id) => (settings.levels[id] ?? 'off') === 'off')]);
    const ctx = { seen: off.has('report-judgment') ? null : readSeenNow(), ...(off.has('invented-word') ? {} : { inventedWords: inventedWords(store) }) };
    return checkAnswer(answer, settings, ctx, off).filter(on);
  };
  // An answer written from passed fields: the checks the pass held already are not run on it (the user's call 2026-12-04).
  const afterPass = () => usual(COVERED_CHECKS);
  // The answer tool: never inside a subagent or on the app's own line.
  const view = !turn.synthetic && !input.agent_id && deps.compose ? deps.compose(turn) : undefined;
  let composed: StopVerdict['composed'];
  let findings: Finding[];
  if (view?.called && view.draft) {
    // The kept Markdown as it is: nothing else is read. Written from the fields: held against them, and the usual checks the fields cannot see.
    const same = !!view.draft.markdown && !firstDifference(answer, view.draft.markdown);
    composed = { draftId: view.draft.id, same };
    const mismatch = view.missing?.length
      ? [
          {
            check: 'compose-mismatch' as const,
            reason: `낸 답에 통과한 마감 JSON(#${view.draft.id})의 ${view.missing.slice(0, 6).join(', ')}${view.missing.length > 6 ? ` 외 ${view.missing.length - 6}개` : ''}이(가) 없다. 다음 답부터 통과한 JSON의 질문 알파벳·선택지·추천 근거 줄·비서 판단 줄·다음 행동 단계를 빠짐없이 답에 쓴다.`,
          },
        ]
      : [];
    const added = view.added?.length
      ? [
          {
            check: 'compose-added' as const,
            reason: `낸 답이 통과한 마감 JSON(#${view.draft.id})에 없는 것을 더하거나 바꿨다: ${view.added.slice(0, 4).join(', ')}. 다음 답부터 첫 줄은 conclusion 그대로, 질문은 통과한 알파벳만, "(확인 안 됨)"·"(짐작)"은 JSON에 있는 만큼만 쓴다(더할 것이 있으면 JSON에 넣어 다시 검사받는다).`,
          },
        ]
      : [];
    findings = same ? [] : [...mismatch, ...added, ...afterPass()].filter(on);
  } else if (view?.called && view.turnId && !view.draft && answer.trim()) {
    // Called but never passed this turn (every call refused, an earlier turn's id, no id): the answer went out unchecked.
    findings = [
      {
        check: 'compose-unpassed' as const,
        reason: `이 턴에 compose_answer를 불렀지만 이 턴 id(${view.turnId ?? '없음'})로 통과한 호출 없이 답을 냈다${view.refused ? `(거절 ${view.refused}번)` : ''}. 다음 답부터 그 턴의 <${TAG.turn}> id로 불러 통과한 JSON을 보고 답을 쓴다(도구 서버 오류였으면 바로잡지 않는다).`,
      },
      ...usual(),
    ].filter(on);
  } else if (view && !view.called && answer.trim()) {
    findings = [
      {
        check: 'compose-missing' as const,
        reason: `이 답은 compose_answer를 거치지 않았다. 다음 답부터 할 일을 마친 뒤 그 턴의 <${TAG.turn}>이 알려 준 답 파일에 칸을 채워 compose_answer로 검사받고, 통과한 JSON을 보고 답을 쓴다.`,
      },
      ...usual(),
    ].filter(on);
  } else findings = usual();
  const turnUuid = turn.startUuid;
  const levelOf = (check: string): 'block' | 'warn' => (settings.levels[check] === 'block' ? 'block' : 'warn');

  // Record the turn, keep what it caught for the next prompt, note the labels it asked with.
  const guard: GuardHit[] = findings.map((f) => ({ check: f.check, level: levelOf(f.check) }));
  // What the PreToolUse and PostToolUse hooks caught since the last turn ended (tool-hook-hits.ts) is kept with it.
  // The answer tool's refusals of the turn's fields count in the turn record only (the user's call 2026-11-28).
  // Each refused call counts once, and once for each place it sent the secretary back to (compose-back-json, -check, -act, -restart).
  const refusals: GuardHit[] = [
    ...Array.from({ length: view?.refused ?? 0 }, () => ({ check: 'compose-refused', level: 'warn' as const, tool: TOOL.composeAnswer })),
    ...(view?.backs ?? []).flat().map((b) => ({ check: `compose-back-${b}`, level: 'warn' as const, tool: TOOL.composeAnswer })),
  ];
  if (turnUuid) store.saveTurnTools({ sessionId, turnUuid, tools: turn.tools, guard: [...guard, ...refusals, ...takeToolHookHits(sessionId)] });
  // Each catch carries its label: the next answer names it in its "바로잡음(…)" line.
  if (findings.length) store.setJson(WARN_PREFIX + sessionId, findings.map((f) => `[${warnLabel(f.check)}] ${f.reason}${formatRule(f.check)}`));
  noteAnswerLabels(store, sessionId, turn.allText || answer);
  // The warnings told before this answer: those it sets right are mistakes; the rest were found right (or let be) and are dropped.
  let corrected: PendingWarn[] = [];
  const pendingKey = PENDING_WARN_PREFIX + sessionId;
  const pending = turn.synthetic || input.agent_id ? undefined : store.getJson<PendingWarns>(pendingKey);
  if (pending?.told) {
    corrected = correctedWarns(answer, pending.warns);
    store.deleteMeta(pendingKey);
    keepWarnOutcomes(store, pending.warns, corrected);
  }
  const caught = new Map<string, GuardCatch>();
  for (const f of findings) if (!caught.has(f.check)) caught.set(f.check, { check: f.check, level: levelOf(f.check), reason: f.reason });
  return { findings, answer, caught: [...caught.values()], turnUuid, answerUuid: turn.lastUuid, startText: turn.startText, ...(corrected.length ? { corrected } : {}), ...(composed ? { composed } : {}) };
}

/**
 * Puts on the caught turn's record how the answer after the notice took each warning: set right ('fixed', the check was
 * right) or not ('unfixed'). The turn is the warning's own (a /clear moves the waiting warnings to the new session, not
 * their turn).
 */
function keepWarnOutcomes(store: Store, warns: readonly PendingWarn[], corrected: readonly PendingWarn[]): void {
  const byTurn = new Map<string, { sessionId: string; turnUuid: string; outcomes: Record<string, 'fixed' | 'unfixed'> }>();
  for (const w of warns) {
    if (!w.sessionId || !w.turnUuid) continue;
    const key = `${w.sessionId}\0${w.turnUuid}`;
    const t = byTurn.get(key) ?? { sessionId: w.sessionId, turnUuid: w.turnUuid, outcomes: {} };
    t.outcomes[w.check] = corrected.includes(w) ? 'fixed' : 'unfixed';
    byTurn.set(key, t);
  }
  for (const t of byTurn.values()) store.markWarnOutcomes(t.sessionId, t.turnUuid, t.outcomes);
}

/**
 * /clear starts a new session: what the last session's checks still had to tell (and the warnings waiting for its next
 * answer) go to the new one, so the warning about the last answer before /clear is not lost. Called by the session-start
 * hook on a /clear. Returns how many warnings moved.
 */
export function carryGuardWarnings(store: Store, toSession: string): number {
  const prev = store.lastOtherSession(toSession)?.session_id;
  if (!prev) return 0;
  const reasons = store.getJson<string[]>(WARN_PREFIX + prev) ?? [];
  if (!reasons.length) return 0;
  store.deleteMeta(WARN_PREFIX + prev);
  addGuardWarnings(store, toSession, reasons.map((r) => `(/clear 전 마지막 답) ${r}`));
  const pending = store.getJson<PendingWarns>(PENDING_WARN_PREFIX + prev);
  if (pending) {
    store.deleteMeta(PENDING_WARN_PREFIX + prev);
    store.setJson(PENDING_WARN_PREFIX + toSession, pending);
  }
  return reasons.length;
}

/** One catch as the mistakes record takes it. */
function recordOne(store: Store, sessionId: string, c: { check: string; level: 'block' | 'warn'; reason: string }, logIds: number[]): void {
  // The reason's first sentence says what was wrong (the rest is how to fix it).
  const first = (c.reason.split(/(?<=[.다])\s/)[0] ?? '').trim();
  const row = answerCheck(c.check);
  store.recordMistake({
    sessionId,
    what: `${row?.name ?? c.check}(${c.level === 'block' ? '바로 기록: 다음 질문에 알림' : '알림: 다음 답에서 바로잡음'})${first ? `: ${first.slice(0, 200)}` : ''}`,
    madeBy: '비서',
    foundBy: '장치',
    group: row?.group ?? c.check,
    cause: '안 지킴',
    logIds,
    ruleRef: row?.rule ?? '',
    guard: `Stop 훅 답변 검사 ${c.check}(${c.level})`,
  });
}

/**
 * After the turn is logged (run-hook.ts), what goes into the mistakes record, found by '장치', named, grouped and tied to
 * its rule as answer-check-table.ts says (the group is the check id unless the row says):
 * - each block-level check that caught this turn, with the turn's log rows (its prompt and answer) as evidence;
 * - each warning of the last turn this answer set right (v.corrected), with that turn's rows and this answer's.
 * This turn's warnings wait (PendingWarns) until the answer after their notice says whether they were real (the user's call
 * 2026-11-18: a warning the secretary checked and found right is no mistake). Once per turn and check: a hook run again on
 * the same turn adds nothing. Returns how many were added.
 */
export function recordGuardMistakes(store: Store, sessionId: string, v: StopVerdict): number {
  if (!v.caught?.length && !v.corrected?.length) return 0;
  const logIds = store.logInfoByUuids([v.turnUuid, v.answerUuid].filter((u): u is string => !!u)).map((r) => r.id);
  const turnMark = v.turnUuid || v.answerUuid || '';
  const key = MISTAKE_MARK_PREFIX + sessionId;
  const done = store.getJson<string[]>(key) ?? [];
  let added = 0;
  const once = (mark: string, record: () => void) => {
    if (turnMark && done.includes(mark)) return;
    record();
    if (turnMark) done.push(mark);
    added++;
  };
  for (const c of v.caught ?? []) if (c.level === 'block') once(`${turnMark}:${c.check}`, () => recordOne(store, sessionId, c, logIds));
  for (const w of v.corrected ?? []) once(`${turnMark}:fixed:${w.check}`, () => recordOne(store, sessionId, { ...w, level: 'warn' }, [...new Set([...w.logIds, ...logIds])]));
  const warns = (v.caught ?? []).filter((c) => c.level === 'warn');
  if (warns.length && !(turnMark && done.includes(`${turnMark}:pending`))) {
    const turn = v.turnUuid ? { sessionId, turnUuid: v.turnUuid } : {};
    store.setJson(PENDING_WARN_PREFIX + sessionId, { told: false, warns: warns.map((c) => ({ check: c.check, reason: c.reason, logIds, ...turn })) } satisfies PendingWarns);
    if (turnMark) done.push(`${turnMark}:pending`);
  }
  // The marks of the last turns are enough to stop a repeat.
  store.setJson(key, done.slice(-40));
  return added;
}

/** Adds reasons to the warnings told on the next prompt (with those the answer checks kept, if any). */
export function addGuardWarnings(store: Store, sessionId: string, reasons: string[]): void {
  if (!reasons.length) return;
  const key = WARN_PREFIX + sessionId;
  store.setJson(key, [...(store.getJson<string[]>(key) ?? []), ...reasons]);
}

/**
 * Prompt hook: what the last answer still had wrong (told once). With the turn block (`withTurn`) the reasons go alone:
 * each is an item of its list, which says what to do with it (correct with its label, or dismiss), and the answer tool's
 * corrections write the line, so the head that says it again is left out (the user's call 2026-12-04).
 */
export function guardWarnNotice(store: Store, sessionId: string, sink?: ItemSink, withTurn = false): string {
  const key = WARN_PREFIX + sessionId;
  const reasons = store.getJson<string[]>(key);
  if (!reasons?.length) return '';
  // Each finding is an item of the turn's list (answer-compose/turn-items.ts): set right with its label, or found right.
  reasons.forEach((r, i) => {
    const label = /^(?:\([^)]*\)\s*)?\[([^\]]+)\]/.exec(r)?.[1] ?? '';
    sink?.({ kind: 'answer-check', key: `check:${label}:${i}:${r.length}:${r.slice(-12)}`, text: r.replace(/\s+/g, ' ').slice(0, 120), ...(label ? { label } : {}) });
  });
  store.deleteMeta(key);
  // The answer to this prompt decides whether the waiting warnings were real (stopGuard).
  const pendingKey = PENDING_WARN_PREFIX + sessionId;
  const pending = store.getJson<PendingWarns>(pendingKey);
  if (pending && !pending.told) store.setJson(pendingKey, { ...pending, told: true } satisfies PendingWarns);
  if (withTurn) return [`<${TAG.answerCheck}>`, ...reasons.map((r) => `- ${r}`), `</${TAG.answerCheck}>`].join('\n');
  return [
    `<${TAG.answerCheck}>`,
    '지난 답변 검사에서 걸린 것. 걸린 자리를 다시 확인해 실제로 틀렸을 때만 이번 답 맨 위에서 바로잡고(걸린 것마다 `> 바로잡음(<[ ] 안의 분류>): 무엇이 틀렸고 바른 것이 무엇인지` 한 줄. 이 줄로 바로잡은 것만 실수 기록에 남는다), 다시 확인해 맞았으면 따로 말하지 않는다. 이번 답도 아래를 고친 형식으로 쓴다:',
    ...reasons.map((r) => `- ${r}`),
    `</${TAG.answerCheck}>`,
  ].join('\n');
}
