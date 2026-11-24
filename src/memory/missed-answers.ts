/**
 * The missed-decision check (the user's call, 2026-11-22): the consolidation model leaves out different things from the same
 * talk each run, so code finds the user's answers to the secretary's labelled questions that left no memory behind.
 *
 * An answer to a question is a user row after an assistant answer that left labels open ("X. …?" lines, and the open list
 * then: the Stop hook's rule, store/open-questions.ts openAfterAnswer), up to the next assistant answer, that names one of
 * those labels: a pick ("zz1", "za1 zb2", parseAnswers) or words at a line's front ("zz - 이건 …", "zz: …",
 * parseLabelReplies). Telling a decision from a question asked back is not done here: the consolidation model looks at
 * each row once more (get_missed_answers), and what still has no memory goes to the secretary in the report.
 * An answer has a memory when a live memory names as its source (memories.source_log_id) a row of its span (answerSpan):
 * the answer, the assistant's reply to it, and the user's next turn with its reply. A decision is often saved from a
 * later row than the pick itself: the secretary's remember in its reply is linked to that turn, and a short pick ("zz1")
 * is often confirmed or completed in the next turn ("그걸로 하고 …"), where the memory then rests.
 * The consolidation model can also leave a reason why an answer needs no memory (store missed_answer_reasons): a
 * question asked back, a one-off go-ahead, already in a live memory, or changed by a later decision. Telling those
 * apart needs the meaning, so code only checks the memory number it names is live; an answer with such a reason
 * leaves the report too.
 *
 * Read only: the consolidation run (memory/consolidate-run.ts), its tool (mcp/memory-tools.ts) and the CLI's look back
 * over the last days (missed-answers) all call it.
 */
import { personText } from '../core/prompt-sender.ts';
import { openAfterAnswer, parseAnswers, parseLabelReplies, parseQuestions } from '../store/open-questions.ts';
import { COMPACT_SUMMARY_PREFIX, QUEUED_PREFIX } from '../store/conversation-log.ts';
import type { AnswerReason, AnswerReasonKind, Store } from '../store/store.ts';

export interface LabelAnswer {
  logId: number;
  sessionId: string;
  createdAt: string;
  /** What the person said (machine text taken out). */
  text: string;
  /** The open labels it names, in the order first named. */
  labels: string[];
  /** The last row of the assistant answer it follows. */
  answerLogId: number;
  /** Each named label's question as last asked in the session, when the talk read has it. */
  questions: Record<string, string>;
  /** The rows whose memories count for it (answerSpan), the answer first. */
  span: number[];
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

/**
 * Every user row with id in (afterId, throughId] that names an open label. Each session is read from its start, so the
 * open list is the one the secretary had then (a question asked before the range still counts).
 */
export function labelAnswers(store: Store, afterId: number, throughId: number): LabelAnswer[] {
  const users = store.logRange(afterId, throughId).filter((r) => r.role === 'user');
  const wanted = new Set(users.map((r) => r.id));
  const out: LabelAnswer[] = [];
  for (const sessionId of new Set(users.map((r) => r.session_id))) {
    let open: string[] = [];
    const defs: Record<string, string> = {};
    let answer: string[] = [];
    let answerLogId = 0;
    let saidSince: string[] = [];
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
        Object.assign(defs, parseQuestions(text));
        answer = [];
        saidSince = [];
      }
      const said = personText(r.content.startsWith(QUEUED_PREFIX) ? r.content.slice(QUEUED_PREFIX.length) : r.content).trim();
      if (r.content.startsWith(COMPACT_SUMMARY_PREFIX)) continue;
      saidSince.push(said);
      if (!wanted.has(r.id) || !said || !open.length) continue;
      const labels = namedLabels(said, open);
      if (!labels.length) continue;
      out.push({
        logId: r.id,
        sessionId,
        createdAt: r.created_at,
        text: said,
        labels,
        answerLogId,
        questions: Object.fromEntries(labels.filter((l) => defs[l]).map((l) => [l, defs[l]])),
        span: answerSpan(rows, i),
      });
    }
  }
  return out.sort((a, b) => a.logId - b.logId);
}

export interface AnswerCheck {
  all: LabelAnswer[];
  /** The live memories resting on each answer's span, by the answer's row (only answers with one). */
  saved: Map<number, number[]>;
  /** The answers without such a memory whose left reason holds, by the answer's row. */
  reasoned: Map<number, AnswerReason>;
  /** The rest: no memory and no reason that holds (a reason whose memory is no longer live does not). */
  missed: LabelAnswer[];
}

/** The answers in (afterId, throughId], each with its memories or the reason left for it. */
export function checkAnswers(store: Store, afterId: number, throughId: number): AnswerCheck {
  const all = labelAnswers(store, afterId, throughId);
  const byRow = store.memoriesFromRows(all.flatMap((a) => a.span));
  const saved = new Map<number, number[]>();
  for (const a of all) {
    const ids = [...new Set(a.span.flatMap((id) => byRow.get(id) ?? []))];
    if (ids.length) saved.set(a.logId, ids);
  }
  const left = store.answerReasons(all.filter((a) => !saved.has(a.logId)).map((a) => a.logId));
  const reasoned = new Map<number, AnswerReason>();
  for (const a of all) {
    const r = left.get(a.logId);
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

/** One line per answer: "- #1234 (ZZ, ZA) "zz1 za - 이건 …"". */
export function missedLines(items: LabelAnswer[], chars = 80): string[] {
  return items.map((a) => `- #${a.logId} (${a.labels.join(', ')}) "${flat(a.text, chars)}"`);
}

/**
 * The section put under a consolidation report: counted by the program (the model's counts were wrong before). '' when
 * every answer in the range has a memory.
 */
export function missedSection(items: LabelAnswer[]): string {
  if (!items.length) return '';
  return [`${MISSED_HEAD}: ${items.length}개 (질문 알파벳으로 답했는데 그 줄을 근거로 단 기억이 없음, 프로그램이 셈)`, ...missedLines(items)].join('\n');
}
