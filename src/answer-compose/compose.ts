/**
 * The answer tool (feature answer-compose). The flow (the user's call 2026-11-28): once its work for the turn is done the
 * secretary fills the fields; the program checks them (checks.ts); the secretary reviews the findings and the fields for
 * what is missing or wrong, then writes the Markdown answer itself from the fields. No draft is handed back: what comes
 * back is whether the fields passed, each problem with where to go back to, the warnings, the review items, and the few
 * values only the program knows (the questions' labels, the remaining-questions step, a result's other-PC path and phone
 * link, the first line quoting the user's words another session passed on), and at its end the sources' own words beside
 * the claims they stand behind (source-quotes.ts), for the secretary to judge the claims again. A pass made again in the
 * same turn hands back only what changed since the pass before it (laterPassText) and quotes only the claims not quoted by
 * an earlier pass (new, or changed in words or sources). Sources name the numbers of what the conversation opened
 * (seen-list.ts): each tool result is told its number as it comes back (seen-number-hook.ts), and a refusal about sources
 * hands back the turn's numbered list. A call that passes is kept (structured_messages, with the Markdown render.ts makes of it); the Stop hook holds
 * the answer against the turn's last such call (stop-compare.ts).
 *
 * The turn id is the session's open turn: an id from an earlier turn is refused (a pass kept under it was never compared).
 * An empty turn is refused only when the calling session has a turn the hook opened (deps.session); elsewhere (a CLI with
 * no hooks, a caller whose session is unknown) it passes without a turn.
 *
 * The same problem refused three calls in a row stops the fixing: the secretary is told to ask the user one question
 * instead, and from then on that problem only warns, so the answer that asks can pass — an answer with a question.
 *
 * The memory actions run first, when the tool is called (composeWithMemory, memory-actions.ts): a refusal of the other
 * fields leaves them done, and the call made again skips them by key. One that fails is refused alone.
 *
 * The works table (the user's calls 2026-11-30): a wait and a carried-on step name an open work, a relayed report's work is
 * dealt with in the same call, a handed-off work completes only with its relay (checks.ts workProblems, memory-actions.ts
 * completionProblem); a work history row a program wrote, handled this turn other than "later", is marked handled once the
 * call passes; a work whose last open row closed this turn is added to the turn's list for its status to be decided
 * (workspace/children-done.ts); the pass hands back the works the answer deals with (worksShown).
 */
import { execFileSync } from 'node:child_process';
import type { Store } from '../store/store.ts';
import { objectParticle } from '../mistake-guards/answer-rules.ts';
import { inventedWords } from '../mistake-guards/invented-words.ts';
import { readGuardSettings } from '../mistake-guards/mistake-guard-settings.ts';
import { goneWithClosed, labelAt, labelIndex, nextLabel, openQuestionItems, questionSentenceOf } from '../store/open-questions.ts';
import { addStructuredMessage, type ShownValues } from '../store/structured-messages.ts';
import { buildSummary, renderSummary } from '../todo-summary/todo-summary.ts';
import { disabledItems } from '../core/features.ts';
import { PROJECT_ROOT } from '../core/config.ts';
import { NOTICE, TOOL } from '../core/names.ts';
import type { ResultPaths } from '../core/result-paths.ts';
import { BACK_HOW, BACK_NAME, checkFields, reviewItemsFor, SOURCE_KEYS, type Back, type Problem } from './checks.ts';
import { EvidenceIndex } from './evidence.ts';
import { listText, readSeenList, type SeenList } from './seen-list.ts';
import { labelHead, nextSteps, nothingNext, pathExtras, REMAINING_STEP, remainingStep, renderAnswer } from './render.ts';
import { quotePart } from './source-quotes.ts';
import { conditionOf, REVIEW_ITEMS, SCHEMA_VERSION, type ComposeInput, type MemoryActionInput } from './schema.ts';
import { addTurnItems, liveOpenTurn, noteQuoted, noteRefusal, notePassed, openTurn, readTurn, type TurnInfo } from './turns.ts';
import { laterKeysOf } from './turn-items.ts';
import { addLaterKeys } from '../store/turn-later.ts';
import { formatLocal } from '../core/kst-time.ts';
import type { AnswerReasonKind } from '../store/store.ts';
import { directiveWords } from './user-words.ts';
import { runMemoryActions, type ActionRecord, type MemoryRun } from './memory-actions.ts';
import { setTurnMemory } from './turns.ts';
import { planLines, workLine } from '../workspace/work-update.ts';
import { childrenDoneItems, noteChildrenDoneDecided, statusChangedSince } from '../workspace/children-done.ts';
import type { SemanticSearch } from '../semantic-search/client.ts';

/** The same problem refused this many calls in a row: stop fixing, ask the user (AGENTS.md: a problem not solved three times in a row). */
export const STUCK_AFTER = 3;

export interface ComposeDeps {
  roots?: ResultPaths & { secretaryDir?: string | null };
  /** Whether the to-do summary goes on an answer with nothing next (feature todo-summary's notice on). */
  todoSummary?: boolean;
  /**
   * The session that called ('' or absent when unknown): the MCP tool gives its parent Claude process's session
   * (mcp/compose-tools.ts). Only that session's open turn refuses an empty turn, so a CLI with no hooks, or a call while
   * another session has a turn open, still passes.
   */
  session?: () => string;
  now?: number;
  /** What the memory actions did in this call (composeWithMemory runs them; a call without memory actions has none). */
  memory?: MemoryRun;
  /** The memory actions' duplicate check (null: none; left out: the semantic-search client, as the remember tool waits). */
  search?: SemanticSearch | null;
}

/** A pass also says which memories this turn saved (what the near to-dos are looked up for: near-todos.ts). */
export type ComposeResult = { ok: true; text: string; markdown: string; draftId: number; saved: number[] } | { ok: false; text: string };

/** The labels this answer's questions get: the ones given, the rest the session's next free ones in order. */
export function questionLabels(input: ComposeInput, first: string): string[] {
  const given = new Set((input.questions ?? []).map((q) => q.label).filter(Boolean));
  let i = labelIndex(first);
  return (input.questions ?? []).map((q) => {
    if (q.label) return q.label;
    while (given.has(labelAt(i))) i++;
    return labelAt(i++);
  });
}

/** "A(알림 시각)": the remaining step's item for an open question, by its short name or the start of its sentence. */
const shortOf = (text: string) => {
  const s = text.replace(/\s+/g, ' ').replace(/[?？].*$/, '').trim();
  return s.length > 15 ? `${s.slice(0, 15)}…` : s;
};

const problemLine = (p: Problem) => `[${BACK_NAME[p.back]}] ${p.text}`;

/** The earlier turns' entries a refusal about sources shows when it needs them (wrongEarlier). */
export const EARLIER_SHOWN = 40;

/** Whether a refused problem names a number of an earlier turn or one the list lacks (the secretary may have meant an earlier one). */
function wrongEarlier(list: SeenList, refuse: Problem[]): boolean {
  const byId = new Map(list.entries.map((e) => [e.id, e]));
  return refuse.some((p) => [...p.text.matchAll(/(?<![\w-])t\d+(?!\w)/g)].some((m) => !byId.get(m[0])?.inTurn));
}
const BACK_LEGEND = `돌아갈 곳: ${(Object.keys(BACK_NAME) as Back[]).map((b) => `${BACK_NAME[b]}=${BACK_HOW[b]}`).join(' · ')}`;

/** The reports the turn received, as a line for the secretary to see how the program read them. */
function reportsLine(list: SeenList): string {
  const names = list.entries.filter((e) => e.inTurn && e.kind === 'report').map((e) => e.label.slice(0, 60));
  return names.length ? `이 턴에 받은 보고: ${names.join(' · ')}` : '이 턴에 받은 보고: 없음';
}

/**
 * The remaining step's items wrote in the next steps are the program's: taken out (with a warning) rather than refused,
 * since the secretary writes the step from the values handed back anyway.
 */
function withoutRemainingStep(input: ComposeInput): { input: ComposeInput; dropped: boolean } {
  if (input.next === 'none') return { input, dropped: false };
  const steps = input.next.steps.filter((s) => !REMAINING_STEP.test(s.text));
  if (steps.length === input.next.steps.length) return { input, dropped: false };
  return { input: { ...input, next: steps.length ? { steps } : 'none' }, dropped: true };
}

/**
 * The open questions this turn's answers close, by how handled dealt with the user-answer items: an answer kept (saved)
 * or left unkept for a reason other than asking back (one_off, already_saved, changed_later: a user answer takes no other)
 * closes its question, whether it was a pick ("b1") or words after a label ("b - …", 기타(직접 입력)); one handled as
 * question_back stays open so the secretary can ask it again under the same label. A pick with no such item handled keeps
 * closing by the pick (turn.answered), as before.
 */
export function answeredByHandled(turn: Pick<TurnInfo, 'answered' | 'items'> | undefined, input: Pick<ComposeInput, 'handled'>): Set<string> {
  const closes = new Set(Object.keys(handledAnswerWords(turn, input)));
  const asksBack = askedBackLabels(turn, input);
  for (const l of turn?.answered ?? []) if (!asksBack.has(l)) closes.add(l);
  return closes;
}

/**
 * The labels whose user answer handled says was asked back (not_saved question_back): the Stop hook keeps them out of the
 * questions a pick ("b1") closes as answered (store/open-questions.ts updateOpenQuestions), as the remaining step does here.
 */
export function askedBackLabels(turn: Pick<TurnInfo, 'items'> | undefined, input: Pick<ComposeInput, 'handled'>): Set<string> {
  const out = new Set<string>();
  const items = new Map((turn?.items ?? []).map((i) => [i.n, i]));
  for (const h of input.handled ?? []) {
    const i = items.get(h.item);
    if (i?.kind === 'user-answer' && i.label && h.not_saved?.kind === 'question_back') out.add(i.label.toUpperCase());
  }
  return out;
}

/**
 * The questions handled closes (saved, or not_saved other than question_back), each with the user's words that answered it:
 * the Stop hook finds their row and closes the question as answered on it (store/open-questions.ts), so an answer in words
 * fills a to-do waiting for that question as a pick does.
 */
export function handledAnswerWords(turn: Pick<TurnInfo, 'items'> | undefined, input: Pick<ComposeInput, 'handled'>): Record<string, string> {
  const out: Record<string, string> = {};
  const items = new Map((turn?.items ?? []).map((i) => [i.n, i]));
  for (const h of input.handled ?? []) {
    const i = items.get(h.item);
    if (i?.kind !== 'user-answer' || !i.label) continue;
    if (h.saved?.length || (h.not_saved && h.not_saved.kind !== 'question_back')) out[i.label.toUpperCase()] = i.words ?? '';
  }
  return out;
}

/** The open questions the answer closes: open_questions' close and defer (an old settled field comes in as close: schema.ts parseComposeInput). */
export function closedByAnswer(input: Pick<ComposeInput, 'open_questions'>): string[] {
  return (input.open_questions ?? []).filter((j) => j.do !== 'keep').map((j) => j.label.toUpperCase());
}

/** The key of the memory action a deferred question's to-do is saved under (one per label: a call made again matches it). */
export const DEFER_KEY_PREFIX = 'defer-question:';

/**
 * A deferred question becomes a to-do of the secretary's (the user's call 2026-12-01): asked again once its condition is
 * met. Each is a remember memory action under its own key (memory-actions.ts), so a call made again skips it, a changed
 * condition rewrites it and a defer taken back (keep or close on the next call) ends it. The words name the question by
 * its sentence, the row that asked it and its label then ("알파벳 B": "질문 B" is refused as words without meaning
 * later, memory/label-words.ts); its source row is the one that asked it. A label not open now makes none (refused by the checks).
 */
export function deferActions(input: Pick<ComposeInput, 'open_questions'>, open: Array<{ label: string; text: string; logId?: number }>): MemoryActionInput[] {
  const byLabel = new Map(open.map((q) => [q.label, q]));
  return (input.open_questions ?? []).flatMap((j) => {
    const q = byLabel.get(j.label.toUpperCase());
    if (j.do !== 'defer' || !q || !j.condition?.trim()) return [];
    const where = [q.logId ? `대화 #${q.logId}에서 물음` : '', `그때 알파벳 ${q.label}`].filter(Boolean).join(', ');
    const content = `비서 할 일: 보류한 질문을 조건이 채워지면 사용자에게 다시 묻는다. 질문: "${questionSentenceOf(q.text)}"(${where}). 다시 물을 조건: ${j.condition.trim()}. 보류한 까닭: ${j.why.trim()}`;
    return [
      {
        key: `${DEFER_KEY_PREFIX}${q.label}`,
        remember: {
          kind: 'action' as const,
          owner: 'secretary' as const,
          condition: { kind: 'text' as const, value: j.condition.trim() },
          content,
          tags: j.tags?.length ? j.tags : ['보류 질문'],
          allow_similar: true,
          ...(q.logId ? { source_log_id: q.logId } : {}),
        },
      },
    ];
  });
}

/**
 * The works this answer deals with, as the answer shows them (the user's call: the work at hand in one line; the whole
 * remaining plan only when a report comes in, on a new session's first question, or when the plan is made again). Here: a
 * relayed report's work and a work a task action moved (parent_id, position) get their plan's remaining works
 * (work-update.ts planLines); a wait's, a step's and a changed work's get one line. A new session's first question gets the
 * plans with the main agenda at session start (hooks/session-start.ts). [] when the answer names no work.
 */
export function worksShown(store: Store, input: ComposeInput): string[] {
  const full: number[] = [];
  const one: number[] = [];
  for (const r of input.relay ?? []) if (r.work !== undefined) full.push(r.work);
  for (const a of input.memory ?? []) {
    if ('task' in a) (a.task.parent_id !== undefined || a.task.position !== undefined ? full : one).push(a.task.id);
    if ('agenda' in a) one.push(a.agenda.id);
  }
  if (input.next !== 'none')
    for (const s of input.next.steps) {
      if (s.wait) one.push(s.wait.work);
      if (s.work !== undefined) one.push(s.work);
    }
  const topOf = (id: number) => store.ancestorWorks(id).at(-1)?.id ?? id;
  const roots = new Set<number>();
  const trees: string[] = [];
  for (const id of full) {
    if (!store.getWork(id) || roots.has(topOf(id))) continue;
    roots.add(topOf(id));
    trees.push(...planLines(store, id));
  }
  const singles = [...new Set(one)].filter((id) => !roots.has(topOf(id))).flatMap((id) => {
    const w = store.getWork(id);
    return w ? [workLine(w)] : [];
  });
  // One heading for both: one work per list line, and a reported or replanned work's tree (its remaining steps indented)
  // under the same heading, so the two never read as different parts of the answer.
  const lines = [...singles.map((s) => `- ${s}`), ...trees];
  return lines.length ? ['다루는 업무:', ...lines] : [];
}

/** What the memory actions did, as lines for the tool's answer (none when the call had none). */
function memoryLines(run: MemoryRun | undefined, refused: boolean): string[] {
  if (!run?.lines.length) return [];
  return [refused ? '기억 처리(실행됨: 다시 부를 때 같은 key·같은 내용은 건너뛴다):' : '기억 처리(이 호출에서 실행):', ...run.lines.map((l) => `- ${l}`)];
}

/** Whether a commit is in a repository (git cat-file); false when git cannot tell. */
function commitIn(dir: string, hash: string): boolean {
  if (!/^[0-9a-f]{4,40}$/i.test(hash)) return false;
  try {
    execFileSync('git', ['cat-file', '-e', `${hash}^{commit}`], { cwd: dir, stdio: 'ignore', timeout: 5000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/** The turn the call is for (undefined: a call without one), or why it is refused before anything runs. */
function resolveTurn(store: Store, given: ComposeInput, deps: ComposeDeps): { turn?: TurnInfo } | { refused: string } {
  if (given.turn) {
    const turn = readTurn(store, given.turn);
    if (!turn) return { refused: `[${TOOL.composeAnswer}] turn "${given.turn}"를 모른다. 이번 질문에 붙은 <secretary-turn id="…">의 id를 그대로 넣는다(훅이 없는 CLI면 비운다).` };
    const open = openTurn(store, turn.sessionId);
    if (open?.id !== turn.id)
      return { refused: `[${TOOL.composeAnswer}] turn "${given.turn}"는 지난 턴의 id다(이 세션에서 지금 열린 턴은 ${open ? `"${open.id}"` : '없음'}). 이번 질문에 붙은 <secretary-turn id="…">의 id를 넣어 다시 부른다.` };
    return { turn };
  }
  // An empty turn passes turnless only where no hook opened one: refused when the calling session has its turn open.
  // The refusal leaves the open turn's id out: a subagent shares its parent's session and has no turn block, and with the
  // id it could pass under the parent's turn and replace the pass the Stop hook compares the parent's answer with.
  const sessionId = deps.session?.() ?? '';
  const open = sessionId ? liveOpenTurn(store, sessionId, deps.now) : undefined;
  if (open)
    return { refused: `[${TOOL.composeAnswer}] turn을 비웠는데 이 세션에는 훅이 연 턴이 있다. 이번 질문에 붙은 <secretary-turn id="…">의 id를 turn에 넣어 다시 부른다. 서브에이전트라면 이 도구를 부르지 않고 보고를 바로 낸다.` };
  return {};
}

/**
 * The tool as the MCP server calls it: the turn checked, the memory actions run (their records kept in the turn after each
 * one), then the fields checked with what they did (composeAnswer).
 */
export async function composeWithMemory(store: Store, given: ComposeInput, deps: ComposeDeps = {}): Promise<ComposeResult> {
  const resolved = resolveTurn(store, given, deps);
  if ('refused' in resolved) return { ok: false, text: resolved.refused };
  const turn = resolved.turn;
  const prior = turn?.memory ?? {};
  // A deferred open question runs as one more memory action: the secretary's to-do that asks it again.
  const defers = deferActions(given, openQuestionItems(store));
  if (!given.memory?.length && !defers.length && !Object.keys(prior).length) return composeAnswer(store, given, deps);
  const memory = await runMemoryActions(
    store,
    defers.length ? { ...given, memory: [...(given.memory ?? []), ...defers] } : given,
    prior,
    {
      said: turn ? (turn.said ?? []) : null,
      items: turn?.items ?? [],
      relayWorks: new Set((given.relay ?? []).flatMap((r) => (r.work !== undefined ? [r.work] : []))),
      ...(turn ? { keep: (records: Record<string, ActionRecord>) => setTurnMemory(store, turn.id, records) } : {}),
    },
    { ...(deps.search !== undefined ? { search: deps.search } : {}), ...(deps.now !== undefined ? { now: deps.now } : {}) },
  );
  return composeAnswer(store, given, { ...deps, memory });
}

/** What a pass handed back that a later pass of the turn holds its own against (TurnInfo.passed.shown). */
export type PassShown = NonNullable<NonNullable<TurnInfo['passed']>['shown']>;

/** A value's name: its words before the first colon ("- 질문 알파벳"), or its whole first line. */
const valueKey = (v: string) => v.split('\n')[0].replace(/:.*$/, '');

/**
 * A later pass of the same turn (the user's call 2026-12-04): the fixed heading, the review list and the values already
 * handed back are not again; only what changed since the pass before it — the program's values changed or gone (the
 * questions' labels, the remaining step, the lines to add: always, when they changed), a warning not told then, the report
 * line if it changed, and this call's memory actions and new source quotes (`rest`).
 */
export function laterPassText(draftId: number, earlier: { id: number; shown: PassShown }, now: PassShown, rest: string[]): string {
  const changed = now.values.filter((v) => !earlier.shown.values.includes(v));
  const keys = new Set(now.values.map(valueKey));
  const gone = earlier.shown.values.filter((v) => !keys.has(valueKey(v))).map((v) => `- 없어짐: ${v.split('\n')[0].replace(/^- /, '')}`);
  const warns = now.warns.filter((w) => !earlier.shown.warns.includes(w));
  return [
    `[${TOOL.composeAnswer}] 통과 #${draftId}(앞 통과 #${earlier.id}에서 바뀐 값만: 그 밖의 안내·재검토·값은 앞 통과 그대로다).`,
    ...(now.reports && now.reports !== earlier.shown.reports ? [now.reports] : []),
    ...(warns.length ? ['새 알림:', ...warns] : []),
    ...(changed.length || gone.length ? ['바뀐 프로그램 값(답에 그대로 쓴다):', ...changed, ...gone] : ['프로그램이 정한 값: 앞 통과와 같음']),
    ...rest,
  ].join('\n');
}

export function composeAnswer(store: Store, given: ComposeInput, deps: ComposeDeps = {}): ComposeResult {
  const resolved = resolveTurn(store, given, deps);
  if ('refused' in resolved) return { ok: false, text: resolved.refused };
  // A turn read again: the memory actions may have kept their records in it.
  let turn = resolved.turn && (readTurn(store, resolved.turn.id) ?? resolved.turn);
  // A work whose last open row closed this turn (by update_work or a task above) goes into the turn's list: its own
  // status is the secretary's to decide in this call (workspace/children-done.ts).
  if (turn) {
    const drafts = childrenDoneItems(store, turn.at);
    if (drafts.length) turn = addTurnItems(store, turn.id, drafts) ?? turn;
  }
  if (given.memory?.length && !deps.memory) return { ok: false, text: `[${TOOL.composeAnswer}] memory 칸은 composeWithMemory로 실행한다(MCP 도구는 그렇게 부른다).` };
  const records = deps.memory?.records ?? turn?.memory ?? {};
  const { input, dropped } = withoutRemainingStep(given);
  const settings = readGuardSettings();
  const roots = deps.roots ?? { aiRoot: settings.aiRoot, otherPcRoot: settings.otherPcRoot, phoneRoot: settings.phoneRoot, secretaryDir: settings.secretaryDir };
  const list = turn?.transcriptPath ? readSeenList(turn.transcriptPath) : null;
  const firstFree = turn ? nextLabel(store, turn.sessionId) : 'A';
  const labels = questionLabels(input, firstFree);
  const reportReceived = list ? list.reportReceived : null;
  const evidence = list
    ? new EvidenceIndex({
        list,
        injectedIds: turn ? store.injectedIds(turn.sessionId) : new Set(),
        userTexts: [...(turn?.said ?? []), ...(turn ? store.sessionTail(turn.sessionId, 40, 'user').map((e) => e.content) : [])],
      })
    : null;
  const repo = roots.secretaryDir || PROJECT_ROOT;
  // The earlier questions an answer may name: the open ones and those the user answered this turn (bare labels warn).
  const openItems = turn ? openQuestionItems(store) : [];
  const labelNames: Record<string, string> = Object.fromEntries(openItems.map((q) => [q.label, q.name || shortOf(q.text)]));
  for (const i of turn?.items ?? []) if (i.kind === 'user-answer' && i.label && !(i.label in labelNames)) labelNames[i.label] = '';
  const turnAt = turn?.at;
  const checked = checkFields(input, {
    labelNames,
    evidence,
    labels,
    inventedWords: inventedWords(store),
    roots,
    reportReceived,
    said: turn ? (turn.said ?? []) : null,
    memory: (id) => store.getMemory(id),
    openLabels: turn ? openItems.map((q) => q.label) : null,
    openQuestions: turn ? openItems : null,
    answered: turn?.answered ?? [],
    firstFree,
    logExists: (id) => !!store.db.prepare('SELECT 1 FROM raw_log WHERE id = ?').get(id),
    commitExists: (hash) => commitIn(repo, hash),
    items: turn ? (turn.items ?? []) : null,
    directive: directiveWords((turn?.said ?? []).join('\n')).length > 0,
    action: (id) => store.getAction(id),
    notice: (id) => store.getNotice(id),
    task: (id) => store.getWork(id),
    ...(turnAt ? { workStatusChanged: (id: number) => statusChangedSince(store, id, turnAt) } : {}),
    today: formatLocal(deps.now ?? Date.now(), true),
    records,
  });
  // A memory action that failed is refused alone (the others ran): fixed or dropped, the call is made again.
  for (const f of deps.memory?.failed ?? []) checked.refuse.push({ key: `memory:${f.key}`, back: 'json', text: `memory ${f.key}(${f.kind}) 처리 못 함: ${f.text}` });
  if (dropped) checked.warn.push({ key: 'remaining-step', back: 'json', text: 'next에 넣은 "남은 질문에 답해 주세요" 단계는 뺐다(그 단계는 아래 프로그램이 정한 값을 쓴다).' });

  // Three refusals in a row for the same problem: told to stop and ask once; after that the problem only warns, and the answer asks.
  const before = turn?.streak ?? {};
  const stuck = checked.refuse.filter((p) => (before[p.key] ?? 0) >= STUCK_AFTER);
  const refuse = checked.refuse.filter((p) => (before[p.key] ?? 0) < STUCK_AFTER);
  if (stuck.length && !input.questions?.length)
    refuse.push({ key: 'stuck-question', back: 'json', text: `같은 문제로 ${STUCK_AFTER}번 막혀 막지 않게 된 문제(${stuck.map((p) => p.key).join(', ')})가 있다. 그 문제를 사용자에게 묻는 질문을 questions에 하나 넣는다.` });
  const warn = [...stuck.map((p) => ({ ...p, text: `(${STUCK_AFTER}번 연속 걸려 막지 않음: 사용자에게 묻는다) ${p.text}` })), ...checked.warn];
  if (refuse.length) {
    const streak = Object.fromEntries([...checked.refuse, ...refuse].map((p) => [p.key, (before[p.key] ?? 0) + 1]));
    const hit = refuse.filter((p) => streak[p.key] >= STUCK_AFTER && p.key !== 'stuck-question');
    if (turn) noteRefusal(store, turn.id, [...new Set(refuse.map((p) => p.back))], streak);
    // The numbered list only on a refusal about sources (each tool result was told its number as it came back:
    // seen-number-hook.ts); the earlier turns' part only when a refused source names an earlier turn's number or one the list lacks.
    // A support problem names the items it can point to itself (s1.2, d1: no seen numbers), so it brings no list.
    const showList = list && refuse.some((p) => SOURCE_KEYS.test(p.key));
    const earlier = showList && list && wrongEarlier(list, refuse) ? EARLIER_SHOWN : 0;
    return {
      ok: false,
      text: [
        `[${TOOL.composeAnswer}] 통과하지 못했다${turn ? `(이 턴 ${(turn.refused ?? 0) + 1}번째)` : ''}. 문제마다 [돌아갈 곳]대로 한 뒤 다시 부른다:`,
        ...refuse.map((p, i) => `${i + 1}. ${problemLine(p)}`),
        ...(hit.length
          ? [`같은 문제가 이 턴에 ${STUCK_AFTER}번 연속 걸렸다(${hit.map((p) => p.key).join(', ')}). 고치기를 멈추고, 막힌 것을 conclusion에 쓰고 그 문제를 질문 하나로 사용자에게 묻는 칸으로 다시 부른다(이 문제는 다음 호출부터 막지 않는다).`]
          : []),
        ...(warn.length ? ['알림:', ...warn.map((w) => `- ${problemLine(w)}`)] : []),
        ...memoryLines(deps.memory, true),
        ...(showList ? [listText(list, earlier)] : []),
        BACK_LEGEND,
      ].join('\n'),
    };
  }

  // Passed: the remaining questions are the open ones less those the user answered this turn or the answer closes or
  // defers, then this answer's: of the judged ones only those kept go on.
  const byUser = answeredByHandled(turn, input);
  const openNow = openQuestionItems(store);
  // A conditional question kept while the question it leans on is closed or deferred here (not answered by the user)
  // goes too (the user's call 2026-12-04): its condition can no longer be met. The Stop hook closes it as condition-unmet.
  const goneWith = goneWithClosed(
    openNow.filter((q) => !byUser.has(q.label)),
    new Set(closedByAnswer(input).filter((l) => !byUser.has(l))),
  );
  const answered = new Set([...byUser, ...closedByAnswer(input), ...goneWith.map((g) => g.label)]);
  const asked = new Set(labels);
  const remaining = [
    ...openNow
      .filter((q) => !answered.has(q.label) && !asked.has(q.label))
      .map((q) => `${q.label}(${q.name || shortOf(q.text)})`),
    ...(input.questions ?? []).map((q, i) => `${labels[i]}(${q.short})`),
  ];
  // The to-do summary goes on an answer with nothing next when the turn's to-do notice showed one (made again now: a to-do
  // closed this turn is out of it); without a turn, by whether the notice is on.
  const todoOn = deps.todoSummary ?? (turn ? !!turn.attach.todoSummary : !disabledItems('notices').has(NOTICE.todoSummary));
  const ctx = {
    labels,
    remaining,
    roots,
    ...(turn?.voice ? { voice: turn.voice } : {}),
    ...(turn?.attach.contextSize ? { contextSize: turn.attach.contextSize } : {}),
    ...(turn?.attach.consolidate ? { consolidate: turn.attach.consolidate } : {}),
    ...(evidence ? { seenLabel: (id: string) => evidence.entry(id)?.label } : {}),
    workTitle: (id: number) => store.getWork(id)?.title,
    works: worksShown(store, input),
  };
  const todoSummary = todoOn && nothingNext(input, ctx) ? renderSummary(buildSummary(store, Date.now(), answered)) : undefined;
  const markdown = renderAnswer(input, { ...ctx, ...(todoSummary ? { todoSummary } : {}) });
  // Kept with the fields: what the program added as the answer shows it (the questions' labels, the closing steps with the
  // remaining step and the wait steps' words), for the situation board to show the last answer from the fields.
  const shown: ShownValues = { labels, steps: nextSteps(input, ctx) };
  const draftId = addStructuredMessage(store.db, { kind: 'secretary_answer', schemaVersion: SCHEMA_VERSION, sessionId: turn?.sessionId ?? null, turnId: turn?.id ?? null, source: TOOL.composeAnswer, json: { ...input, shown }, markdown });
  // What the handled list leaves for later: items put off are not listed again in this context; the reasons a user
  // answer left no memory wait for the Stop hook to write them on the answer's row (turns.ts flushAnswerReasons).
  const items = new Map((turn?.items ?? []).map((i) => [i.n, i]));
  const answerReasons: Array<{ words: string; reason: AnswerReasonKind; memoryId: number | null }> = [];
  const later: string[] = [];
  const handledEvents: number[] = [];
  const decided: number[] = [];
  for (const h of input.handled ?? []) {
    const i = items.get(h.item);
    if (!i) continue;
    if (h.do === 'later') later.push(...laterKeysOf(i));
    // A work's history row dealt with (told, asked, the work changed) is marked handled; one put off stays waiting.
    else if (i.kind === 'work-event' && i.arg) handledEvents.push(Number(i.arg));
    // A work above decided on (changed or kept): the idle jobs do not tell it again in the same state.
    else if (i.kind === 'work-parent' && i.ref !== undefined) decided.push(i.ref);
    if (i.kind === 'user-answer' && h.not_saved && i.words) answerReasons.push({ words: i.words, reason: h.not_saved.kind as AnswerReasonKind, memoryId: h.not_saved.memory_id ?? null });
  }
  if (turn) addLaterKeys(store, turn.sessionId, later);
  if (handledEvents.length) store.handleWorkEvents(handledEvents);
  noteChildrenDoneDecided(store, decided);

  // The program's values, one item each (the closing lines one item): a later pass of the turn hands back only those changed.
  const values: string[] = [];
  if (labels.length) values.push(`- 질문 알파벳: ${(input.questions ?? []).map((q, i) => `${labels[i]}(${q.short})`).join(', ')}`);
  // A conditional question's line carries its condition after the label (the Stop hook looks for it): its head handed back.
  const conditional = (input.questions ?? []).flatMap((q, i) => (conditionOf(q) ? [`${labelHead(q, labels[i])}. …?`] : []));
  if (conditional.length) values.push(`- 조건부 질문 줄 머리(그대로 쓴다): ${conditional.join(' · ')}`);
  if (goneWith.length) values.push(...goneWith.map((g) => `- 조건부 질문 ${g.label}도 함께 닫음(앞 질문 ${g.on}${objectParticle(g.on)} 닫아서): 답에서 이 한 줄로 알린다`));
  values.push(remaining.length ? `- 다음 행동 및 순서 1번: ${remainingStep(remaining)}` : '- 남은 질문 없음(남은 질문 단계를 쓰지 않는다)');
  for (const p of [...(input.paths ?? []), ...(input.relay ?? []).filter((r) => r.report_path).map((r) => ({ name: `${r.name} 보고서`, path: r.report_path! }))]) {
    const x = pathExtras(p.path, roots);
    if (x.otherPc || x.phone) values.push(`- 경로 "${p.name}": ${[x.otherPc ? `다른 PC 경로 ${x.otherPc}` : '', x.phone ? `폰 링크 줄 ${x.phone}` : ''].filter(Boolean).join(' · ')}`);
  }
  // The lines that end the answer (above "다음 행동 및 순서"): the context-size lines, and for an answer with nothing next
  // the memory-consolidation line and the to-do summary.
  const none = nothingNext(input, ctx);
  const tail = [...ctx.works, ...(ctx.works.length && ctx.contextSize ? [''] : []), ...(ctx.contextSize ? (none ? ctx.contextSize.none : ctx.contextSize.steps) : []), ...(none && ctx.consolidate ? [ctx.consolidate] : []), ...(todoSummary ? ['', ...todoSummary.split('\n')] : [])];
  if (tail.length) values.push(['- 답 끝("다음 행동 및 순서" 줄 바로 위)에 그대로 붙일 줄(앞뒤 빈 줄로 띄운다):', ...tail.map((l) => (l ? `  ${l}` : ''))].join('\n'));
  const review = reviewItemsFor(input, reportReceived).map((item) => {
    const v = input.review?.[item];
    return `- ${REVIEW_ITEMS[item]}? (적은 판단: ${v?.ok ? '참' : '거짓'} — ${v?.why ?? ''})`;
  });
  const said = (turn?.said ?? []).join(' / ').replace(/\s+/g, ' ').trim();
  // An earlier pass of this turn (the last before this one): this pass hands back only what changed since it.
  const earlier = turn?.passed?.shown ? { id: turn.passed.id, shown: turn.passed.shown } : undefined;
  // The sources' own words beside the claims (a pass only: a refusal round would add them every time).
  // A pass made again in the turn: only the claims not quoted by an earlier pass (new, or changed in words or sources).
  const { lines: quotes, quoted } = quotePart(
    input,
    labels,
    {
      evidence,
      memory: (id) => store.getMemory(id),
      log: (id) => store.db.prepare('SELECT role, content FROM raw_log WHERE id = ?').get(id) as { role?: string; content: string } | undefined,
    },
    new Set(turn?.quoted ?? []),
    !!earlier,
  );
  if (turn && quoted.length) noteQuoted(store, turn.id, quoted);
  const reports = list ? reportsLine(list) : '';
  const warnLines = warn.map((w) => `- ${problemLine(w)}`);
  const shownNow: PassShown = { values, warns: warnLines, reports };
  if (turn) {
    const answeredWords = handledAnswerWords(turn, input);
    const askedBack = [...askedBackLabels(turn, input)];
    notePassed(store, turn.id, { id: draftId, labels, remaining, ...(todoSummary ? { todoSummary } : {}), ...(Object.keys(answeredWords).length ? { answeredWords } : {}), ...(askedBack.length ? { askedBack } : {}), shown: shownNow }, answerReasons);
  }
  const text = earlier
    ? laterPassText(draftId, earlier, shownNow, [...memoryLines(deps.memory, false), ...quotes])
    : [
    `[${TOOL.composeAnswer}] 통과 #${draftId}. 초안은 주지 않는다. 아래 알림과 재검토로 JSON에 빠진 것·틀린 것이 없는지 비판적으로 다시 보고(고칠 것이 있으면 고쳐 다시 부른다), 그 JSON을 보고 사람이 읽는 마크다운 답을 직접 쓴다. Stop 훅이 낸 답을 이 JSON과 대조한다(첫 줄과 결론·질문 알파벳·선택지·추천 근거 줄·비서 판단 줄·다음 행동 단계·"확인 안 됨"·"짐작" 수).`,
    ...(reports ? [reports] : []),
    ...(warnLines.length ? ['알림:', ...warnLines] : []),
    '재검토(적은 판단이 맞는지 근거를 다시 본다):',
    ...(said ? [`- 이번 턴 사용자 말: "${said.length > 120 ? `${said.slice(0, 120)}…` : said}"`] : []),
    ...review,
    '- 질문이 모두 questions에, 사용자가 할 일이 모두 next에 들었고, 답에 쓸 설명이 sections에 빠짐없이 있는가?',
    ...memoryLines(deps.memory, false),
    '프로그램이 정한 값(답에 그대로 쓴다):',
    ...values,
    ...(warn.length ? [BACK_LEGEND] : []),
    ...quotes,
  ].join('\n');
  const made = Object.values(records).flatMap((r) => (r.kind === 'remember' && r.made !== undefined ? [r.made] : []));
  const numbers = (xs: Array<number | string>) => xs.filter((x): x is number => typeof x === 'number');
  const saved = [...new Set([...numbers(input.user_words?.saved ?? []), ...(input.handled ?? []).flatMap((h) => numbers(h.saved ?? [])), ...(list?.remembered ?? []), ...made])];
  return { ok: true, text, markdown, draftId, saved };
}
