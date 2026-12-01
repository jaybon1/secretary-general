/**
 * The missed-decision check (the user's call, 2026-11-22): the consolidation model leaves out different things from the same
 * talk each run, so code finds the user's answers to the secretary's labelled questions that left no memory behind. Only
 * where the answer tool did not deal with the user's words in their turn (the user's call, 2026-12-01; checkAnswers): it
 * said there what each answer left, and wrote a reason here for those it left without a memory (answer-compose/turns.ts).
 *
 * An answer to a question is a user row after an assistant answer that left labels open ("X. …?" lines, and the open list
 * then: the Stop hook's rule, store/open-questions.ts openAfterAnswer), up to the next assistant answer, that names one of
 * those labels: a pick ("zz1", "za1 zb2", parseAnswers) or words at a line's front ("zz - 이건 …", "zz: …",
 * parseLabelReplies). Telling a decision from a question asked back is not done here: the consolidation model fills a
 * cell for each answer as it reads the batch (memory/decision-cells.ts), and what still has no memory goes to the secretary
 * in the report.
 * A decision said in words counts too (spokenAnswer): the first user row after an answer that recommended something
 * ("(추천)") or asked "~할까요?", when that row is a short go-ahead or pick ("그걸로", "진행해", "~로 하자", "좋아") naming
 * no label. Without it a decision taken by "응, 그렇게 하자" left no trace anywhere.
 * An answer has a memory when a live memory names as its source (memories.source_log_id) a row of its span (answerSpan):
 * the answer, the assistant's reply to it, and the user's next turn with its reply. A decision is often saved from a
 * later row than the pick itself: the secretary's remember in its reply is linked to that turn, and a short pick ("zz1")
 * is often confirmed or completed in the next turn ("그걸로 하고 …"), where the memory then rests. Row by row, so one memory
 * about one label hides the row's other labels: those are each a cell the consolidation fills while it reads the batch
 * (memory/decision-cells.ts).
 * The consolidation model can also leave a reason why an answer needs no memory (store missed_answer_reasons): a
 * question asked back, a one-off go-ahead, already in a live memory, or changed by a later decision. Telling those
 * apart needs the meaning, so code only checks the memory number it names is live; an answer with such a reason
 * leaves the report too.
 *
 * Read only: the consolidation run (memory/consolidate-run.ts), its decision cells (mcp/memory-tools.ts) and the CLI's look
 * back over the last days (missed-answers) all call it.
 */
import { personText } from '../core/prompt-sender.ts';
import { carriedQuestions, openAfterAnswer, parseAnswers, parseLabelReplies, parseQuestions, shownAgainFrom } from '../store/open-questions.ts';
import { COMPACT_SUMMARY_PREFIX, QUEUED_PREFIX } from '../store/conversation-log.ts';
import { composedUserRows } from '../store/structured-messages.ts';
import type { AnswerReason, AnswerReasonKind, Store } from '../store/store.ts';

export interface LabelAnswer {
  logId: number;
  sessionId: string;
  createdAt: string;
  /** What the person said (machine text taken out). */
  text: string;
  /** The open labels it names, in the order first named (none for a spoken answer). */
  labels: string[];
  /** A go-ahead or pick said in words after a recommendation or a "~할까요?" (spokenAnswer), naming no label. */
  spoken?: boolean;
  /** The last row of the assistant answer it follows. */
  answerLogId: number;
  /** Each named label's question as last asked in the session, when the talk read has it (a spoken answer: SPOKEN_KEY). */
  questions: Record<string, string>;
  /** The rows whose memories count for it (answerSpan), the answer first. */
  span: number[];
  /**
   * Each named label's asking rows with the label it had there: the answer row that asked it last in the session (the row
   * the open-question list keeps), and for a carried question shown again ("A(옛 G, #1234)") the first asking row too. A
   * to-do's condition "<row>:<label>" is matched by these, not by the label alone (labels are given again each session).
   */
  asked: Record<string, Array<{ row: number; label: string }>>;
}

/**
 * The rows whose memories count for the answer at `rows[at]`: the answer, the assistant rows after it, then the user's
 * next turn and the assistant rows after that, within the session (`rows` is one session's, oldest first). Why so far
 * and no further: the secretary's own remember in its reply is linked to the turn it answers, and a short pick is often
 * confirmed or completed one turn later, where the memory then rests; a memory two turns on is about something else
 * as often as not, and would hide a decision really missed. A compacted summary is not a turn of the user's.
 */
export function answerSpan(rows: Array<{ id: number; role: string; content: string }>, at: number): number[] {
  const out = [rows[at].id];
  let turns = 0;
  for (const r of rows.slice(at + 1)) {
    if (r.role === 'user') {
      if (r.content.startsWith(COMPACT_SUMMARY_PREFIX)) continue;
      if (++turns > 1) break;
    }
    out.push(r.id);
  }
  return out;
}

/** The labels of `open` a user's words name: picks and words at a line's front. */
export function namedLabels(said: string, open: Iterable<string>): string[] {
  const set = new Set(open);
  return [...new Set([...parseAnswers(said), ...parseLabelReplies(said)])].filter((l) => set.has(l));
}

/** The questions key of a spoken answer: the answer's lines that recommend or ask. */
export const SPOKEN_KEY = '말로 한 답';
/** An answer line that recommends an option or asks the user to choose ("~할까요?", "넣을까요?"). */
const ASKS = /\(추천\)|[가-힣]까요\s*\?/;
/** A short go-ahead or pick in words; a longer row is a new instruction or a talk of its own more often than not. */
const GO_AHEAD = /그걸로|그거로|그것으로|추천대로|추천으로|진행해|진행하자|진행 ?ㄱ|로 하자|로 가자|그렇게 (해|하자|가자)|좋아|좋네|좋습니다|오케이|ㅇㅋ|^ok\b|^(응|웅|ㅇㅇ|네|넵|예|그래)(\s|[.!,~]|$)/i;
const SPOKEN_MAX_CHARS = 60;

/**
 * The lines of an assistant answer a spoken answer took up, when `said` is a short go-ahead or pick after an answer
 * that recommended or asked; null otherwise. A question back ("…인가?") is not a go-ahead.
 */
export function spokenAnswer(answer: string, said: string): string | null {
  const t = said.trim();
  if (!t || t.length > SPOKEN_MAX_CHARS || /\?\s*$/.test(t) || !GO_AHEAD.test(t)) return null;
  const asks = answer.split('\n').filter((l) => ASKS.test(l)).map((l) => l.trim());
  return asks.length ? asks.slice(-6).join('\n') : null;
}

/**
 * Every user row with id in (afterId, throughId] that names an open label, or (spokenAnswer) that is the first row after
 * an answer and takes it up in words. Each session is read from its start, so the open list is the one the secretary
 * had then (a question asked before the range still counts).
 */
export function labelAnswers(store: Store, afterId: number, throughId: number): LabelAnswer[] {
  const users = store.logRange(afterId, throughId).filter((r) => r.role === 'user');
  const wanted = new Set(users.map((r) => r.id));
  const out: LabelAnswer[] = [];
  for (const sessionId of new Set(users.map((r) => r.session_id))) {
    // A new session starts with the questions carried into it (store/open-questions.ts carriedQuestions), as the Stop
    // hook's list did: then "a1" answers the question first asked in an earlier session even when the first answer did
    // not show it again. A session with no record starts empty.
    const carried = carriedQuestions(store, sessionId);
    let open: string[] = carried.map((q) => q.label);
    const defs: Record<string, string> = Object.fromEntries(carried.map((q) => [q.label, q.text]));
    const askedAt: Record<string, Array<{ row: number; label: string }>> = Object.fromEntries(
      carried.map((q) => [q.label, [q.label, ...[...q.formerly].reverse()].filter((l, i, a) => a.indexOf(l) === i).map((label) => ({ row: q.logId, label }))]),
    );
    let answer: string[] = [];
    let answerLogId = 0;
    let saidSince: string[] = [];
    let lastAnswer = '';
    // Read to the session's end: the span of an answer near throughId runs past it.
    const rows = store.sessionBetween(sessionId, 0, Number.MAX_SAFE_INTEGER).filter((r) => r.session_id === sessionId);
    for (const [i, r] of rows.entries()) {
      if (r.id > throughId) break;
      if (r.role === 'assistant') {
        answer.push(r.content);
        answerLogId = r.id;
        continue;
      }
      if (answer.length) {
        // One answer may be several rows (prose around tool calls, the recap): read together.
        const text = answer.join('\n');
        const answered = new Set(saidSince.flatMap(parseAnswers));
        open = openAfterAnswer(open, text, (l) => answered.has(l));
        const asked = parseQuestions(text);
        Object.assign(defs, asked);
        // A carried question keeps its first row under both labels: a condition saved before the new session reads "<row>:G",
        // one saved after it "<row>:A" (the open list keeps the first row under the new label).
        for (const [l, line] of Object.entries(asked))
          askedAt[l] = [{ row: answerLogId, label: l }, ...shownAgainFrom(line).flatMap((x) => [{ row: x.row, label: l }, ...(x.label && x.label !== l ? [{ row: x.row, label: x.label }] : [])])];
        lastAnswer = text;
        answer = [];
        saidSince = [];
      }
      const said = personText(r.content.startsWith(QUEUED_PREFIX) ? r.content.slice(QUEUED_PREFIX.length) : r.content).trim();
      if (r.content.startsWith(COMPACT_SUMMARY_PREFIX)) continue;
      saidSince.push(said);
      if (!wanted.has(r.id) || !said) continue;
      const labels = open.length ? namedLabels(said, open) : [];
      const base = { logId: r.id, sessionId, createdAt: r.created_at, text: said, answerLogId, span: answerSpan(rows, i), asked: {} as LabelAnswer['asked'] };
      if (labels.length) {
        out.push({ ...base, labels, questions: Object.fromEntries(labels.filter((l) => defs[l]).map((l) => [l, defs[l]])), asked: Object.fromEntries(labels.filter((l) => askedAt[l]).map((l) => [l, askedAt[l]])) });
        continue;
      }
      // Only the first row after the answer takes it up; a later one is a talk of its own.
      const asks = saidSince.length === 1 ? spokenAnswer(lastAnswer, said) : null;
      if (asks) out.push({ ...base, labels: [], spoken: true, questions: { [SPOKEN_KEY]: asks } });
    }
  }
  return out.sort((a, b) => a.logId - b.logId);
}

export interface AnswerCheck {
  /** The answers whose turn the answer tool did not deal with (the others are left out of every list here). */
  all: LabelAnswer[];
  /** The live memories resting on each answer's span, by the answer's row. */
  saved: Map<number, number[]>;
  /** The answers without such a memory whose left reason holds, by the answer's row. */
  reasoned: Map<number, AnswerReason>;
  /** The rest: no memory and no reason that holds (a reason whose memory is no longer live does not). */
  missed: LabelAnswer[];
}

/**
 * The user rows in (afterId, throughId] whose words the answer tool did not deal with in their turn: the ones the
 * consolidation still looks at for missed decisions.
 */
export function uncomposedUserRows(store: Store, afterId: number, throughId: number): number[] {
  const users = store.logRange(afterId, throughId).filter((r) => r.role === 'user' && !r.content.startsWith(COMPACT_SUMMARY_PREFIX));
  const composed = composedUserRows(store.db, users);
  return users.filter((r) => !composed.has(r.id)).map((r) => r.id);
}

/** The answers in (afterId, throughId] the answer tool did not deal with, each with its memories or the reason left for it. */
export function checkAnswers(store: Store, afterId: number, throughId: number): AnswerCheck {
  const left = new Set(uncomposedUserRows(store, afterId, throughId));
  const all = labelAnswers(store, afterId, throughId).filter((a) => left.has(a.logId));
  const byRow = store.memoriesFromRows(all.flatMap((a) => a.span));
  const saved = new Map<number, number[]>();
  for (const a of all) {
    const ids = [...new Set(a.span.flatMap((id) => byRow.get(id) ?? []))];
    if (ids.length) saved.set(a.logId, ids);
  }
  const given = store.answerReasons(all.filter((a) => !saved.has(a.logId)).map((a) => a.logId));
  const reasoned = new Map<number, AnswerReason>();
  for (const a of all) {
    const r = given.get(a.logId);
    if (r && !reasonProblem(store, a, r.reason, r.memory_id)) reasoned.set(a.logId, r);
  }
  return { all, saved, reasoned, missed: all.filter((a) => !saved.has(a.logId) && !reasoned.has(a.logId)) };
}

/** The answers in (afterId, throughId] with no memory on their span and no reason that holds. */
export function missedAnswers(store: Store, afterId: number, throughId: number): LabelAnswer[] {
  return checkAnswers(store, afterId, throughId).missed;
}

/** The reasons an answer may need no memory, in the words the report and the CLI use. */
export const REASON_WORDS: Record<AnswerReasonKind, string> = {
  question_back: '되묻기',
  one_off: '한 번뿐인 승인·진행',
  already_saved: '이미 기억에 있음',
  changed_later: '나중 결정으로 바뀜',
};

/**
 * What is wrong with a reason for an answer, '' when it holds: already_saved and changed_later name a memory, which must
 * be live (a reason resting on a memory since replaced or forgotten no longer says the decision is kept); a later
 * decision's memory comes from a row after the answer, or was saved after it when it names no row.
 */
export function reasonProblem(store: Store, a: Pick<LabelAnswer, 'logId' | 'createdAt'>, reason: AnswerReasonKind, memoryId: number | null): string {
  if (reason !== 'already_saved' && reason !== 'changed_later') return '';
  if (memoryId === null) return `${reason}에는 기억 번호(memory_id)가 필요하다`;
  const m = store.getMemory(memoryId);
  if (!m) return `기억 #${memoryId}이 없다`;
  if (m.valid_to !== null) return `기억 #${memoryId}은 살아 있는 기억이 아니다(무효·대체됨${m.superseded_by ? `, 지금 기억 #${m.superseded_by}` : ''})`;
  if (reason === 'changed_later' && (m.source_log_id !== null ? m.source_log_id <= a.logId : m.created_at <= a.createdAt))
    return `기억 #${memoryId}은 답 대화 #${a.logId}보다 나중의 결정이 아니다`;
  return '';
}

const flat = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** The report's heading for what the secretary is to look at (the report checks read it by this name). */
export const MISSED_HEAD = '비서가 확인할 답 대화';

/** One line per answer: "- #1234 (ZZ, ZA) "zz1 za - 이건 …"", a spoken one "- #1234 (말로 한 답) "그걸로 하자"". */
export function missedLines(items: LabelAnswer[], chars = 80): string[] {
  return items.map((a) => `- #${a.logId} (${a.spoken ? SPOKEN_KEY : a.labels.join(', ')}) "${flat(a.text, chars)}"`);
}

/**
 * The section put under a consolidation report: counted by the program (the model's counts were wrong before). '' when
 * every answer in the range has a memory.
 */
export function missedSection(items: LabelAnswer[]): string {
  if (!items.length) return '';
  return [`${MISSED_HEAD}: ${items.length}개 (질문 알파벳이나 짧은 승인으로 답한 줄 가운데 그 답과 뒤 한 턴을 근거로 단 기억도, 기억하지 않을 까닭도 없는 줄, 줄마다 프로그램이 셈)`, ...missedLines(items)].join('\n');
}
