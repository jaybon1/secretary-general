/**
 * The situation board: what a new secretary session (a new conversation, /clear or a compaction) is given on its first
 * prompt to go on where the talk stopped. Since 2026-12-01 (the user's call) the program makes it straight from the DB,
 * with no model rewriting it: the works, the to-dos and the open questions have their own tables, and the answer tool
 * settles each turn's decisions and questions, so a model's summary only said again what the tables hold.
 *
 * What it holds, all read when the first prompt comes (nothing is saved between sessions):
 *   - the last talk: the user's last words and the secretary's last answer (its conclusion, questions and closing steps,
 *     from the answer tool's kept fields) in the
 *     session before (after a compaction, this session's own), the memories saved there, and the raw rows logged after
 *     that answer, which no answer has taken up yet (another server's talk, a message left unanswered);
 *   - the open works the secretary itself holds (the work sessions' ones come with the watch lines, runningTaskLines);
 *   - the secretary's own to-dos (the user's are in the to-do summary every prompt gets);
 *   - the open questions, relabelled for the new session (store/open-questions.ts carryOverQuestions);
 *   - how to read it (.agents/hook-notices/situation-board.md).
 * When it is attached is in situation-board-notice.ts; the handoff wake-up in session-handoff.ts.
 */
import { estimateTokens } from '../core/token-estimate.ts';
import { formatLocal, nowIso } from '../core/kst-time.ts';
import { NOTICE, TAG } from '../core/names.ts';
import { hookNoticeText } from '../core/hook-notice-text.ts';
import { personText } from '../core/prompt-sender.ts';
import { carryOverQuestions, closingPartAt, openQuestionLines } from '../store/open-questions.ts';
import { COMPACT_SUMMARY_PREFIX } from '../store/conversation-log.ts';
import { answerFieldsOf } from '../store/structured-messages.ts';
import { actionNote, workNote, type LogEntry, type Store } from '../store/store.ts';
import { runningTaskLines } from '../workspace/watch-check.ts';
import { workLine } from '../workspace/work-update.ts';
import { clipFlat, flat } from '../core/text.ts';

/** Set at session start for a session whose first prompt gets the board (situation-board-notice.ts boardContext). */
export const PENDING_PREFIX = 'board_pending:';
/**
 * A compaction (decided 2026-11-12) gets the board too, but the session goes on: its open questions keep their labels
 * (store/open-questions.ts) and its own earlier talk is "the last talk", not another session's. The flag's value says so.
 */
const COMPACT_MARK = 'compact ';

/**
 * SessionStart (a new session, /clear or a compaction): mark this session as waiting for the board. The board itself is
 * made on the first prompt: a remote server opens its next session ahead of time, and /clear can be followed by talk on
 * the other server, so a board made now would miss what was said before that prompt.
 */
export function markBoardPending(store: Store, sessionId: string, source?: string): void {
  // Sessions that never got a first prompt leave their flag behind; drop those older than a day.
  for (const { key, value } of store.metaWithPrefix(PENDING_PREFIX)) if (Date.now() - Date.parse(readPending(value).at) > 24 * 3600 * 1000) store.deleteMeta(key);
  store.setMeta(PENDING_PREFIX + sessionId, source === 'compact' ? `${COMPACT_MARK}${nowIso()}` : nowIso());
}

/** A waiting flag's value: when it was set and whether a compaction set it. */
export function readPending(value: string): { at: string; compact: boolean } {
  return value.startsWith(COMPACT_MARK) ? { at: value.slice(COMPACT_MARK.length), compact: true } : { at: value, compact: false };
}

/** Raw rows after the last answer the board carries at most; older ones are left out with their count. */
export const BOARD_TAIL_MAX_TOKENS = 4_000;
const USER_LINES = 3;
const USER_CHARS = 200;
const CONCLUSION_CHARS = 200;
const CLOSING_CHARS = 800;
const STEP_CHARS = 200;
const MEMORY_IDS = 15;
const WORKS_MAX = 20;
const TODOS_MAX = 20;
/** The works the secretary has in hand: started, waiting on the user, or planned next. */
const OPEN_WORK_STATUSES = ['진행', '사용자 차례', '할 일'] as const;


/** Logged messages as the board shows them: a header line with the log id, then the text. */
export function formatRows(rows: LogEntry[]): string {
  return rows.map((r) => `[#${r.id} ${formatLocal(r.created_at)} 세션 ${r.session_id.slice(0, 8)} ${r.role === 'user' ? '사용자' : '비서'}]\n${r.content}`).join('\n\n');
}

export interface BoardOptions {
  /** The session the board is for: its own rows (its first prompt) are not the last talk. */
  sessionId?: string;
  /** After a compaction: the last talk is this session's own, and its question labels stay. */
  compact?: boolean;
  /** The session whose last talk to show (a handoff names the old one); by default the latest other session. */
  lastSessionId?: string;
  /** Only to look at (situation-board-show): the open questions are listed as they are, not relabelled. */
  viewOnly?: boolean;
}

/**
 * The secretary's last answer as the board shows it, from the fields the answer tool kept for it (the user's call
 * 2026-12-01: read from the fields, not cut from the text): its conclusion, the questions it asked, and its closing steps as
 * they went out (the remaining-questions step and a wait step in the program's words). An answer with no fields tied to it
 * (made without the answer tool, a CLI with no hooks) is read from its text instead (answerTextLines).
 */
function answerLines(store: Store, reply: LogEntry): string[] {
  const f = answerFieldsOf(store.db, reply.id);
  if (!f) return answerTextLines(reply.content);
  return [
    `  결론: ${clipFlat(f.conclusion.replace(/\*\*/g, ''), CONCLUSION_CHARS)}`,
    ...(f.questions.length ? [`  질문: ${f.questions.map((q) => `${q.label}(${q.short})`).join(', ')}`] : []),
    ...(f.steps.length ? ['  다음 행동 및 순서:', ...f.steps.map((s, i) => `    ${i + 1}. ${clipFlat(s, STEP_CHARS)}`)] : ['  다음 행동 및 순서: 없음']),
  ];
}

/**
 * An answer without fields, from its text: its first line (the conclusion) and its closing part (the works it dealt with
 * and "다음 행동 및 순서"), or its last words when it has no closing list.
 */
function answerTextLines(text: string): string[] {
  const first = text.split('\n').find((l) => l.trim()) ?? '';
  const closing = closingPartAt(text);
  const tail = closing >= 0 ? text.slice(closing).trim() : flat(text).slice(-300);
  const lines = [`  첫 줄: ${clipFlat(first.replace(/\*\*/g, ''), CONCLUSION_CHARS)}`];
  if (tail && flat(tail) !== flat(first)) {
    const cut = tail.length > CLOSING_CHARS ? `${tail.slice(0, CLOSING_CHARS)}…` : tail;
    lines.push(closing >= 0 ? '  끝부분:' : '  끝부분(다음 행동 목록 없음):', ...cut.split('\n').filter((l) => l.trim()).map((l) => `    ${l.trim()}`));
  }
  return lines;
}

/** The raw rows after the last answer, newest kept within BOARD_TAIL_MAX_TOKENS (oldest first). */
function tailRows(rows: LogEntry[]): { rows: LogEntry[]; left: number } {
  const kept: LogEntry[] = [];
  let used = 0;
  for (const r of [...rows].reverse()) {
    const cost = estimateTokens(formatRows([r]));
    if (kept.length && used + cost > BOARD_TAIL_MAX_TOKENS) break;
    kept.unshift(r);
    used += cost;
  }
  return { rows: kept, left: rows.length - kept.length };
}

/** "## 직전 대화": where the last talk stopped, for the first answer's "> 이어서:" line. */
function lastTalkLines(store: Store, o: BoardOptions): string[] {
  // The session of the last answer (another server's later words with no answer yet come in the raw rows after it).
  const sid = o.lastSessionId ?? (o.compact && o.sessionId ? o.sessionId : (store.lastOtherSession(o.sessionId, 'assistant') ?? store.lastOtherSession(o.sessionId))?.session_id);
  const head = '## 직전 대화';
  if (!sid) return [head, '없음(이전 대화 기록이 없다)'];
  // The last answer, not the app's end-of-turn recap row after it.
  const reply = store.lastAnswer(sid);
  const last = store.sessionTail(sid, 1)[0];
  const lines = [head, `${o.compact && sid === o.sessionId ? '압축 전 이 세션' : '직전 세션'} ${sid.slice(0, 8)} (마지막 대화 ${last ? formatLocal(last.created_at) : '모름'})`];
  const said = store
    .sessionTail(sid, USER_LINES + 3, 'user')
    .filter((u) => !reply || u.id < reply.id)
    .flatMap((u) => {
      const words = u.content.startsWith(COMPACT_SUMMARY_PREFIX) ? '' : personText(u.content).trim();
      return words ? [`  - (#${u.id}) "${clipFlat(words, USER_CHARS)}"`] : [];
    })
    .slice(-USER_LINES);
  if (said.length) lines.push('- 그 답 앞 사용자의 마지막 말(마지막 줄이 그 일을 부른 요청이기 쉽다):', ...said);
  if (reply) lines.push(`- 비서의 마지막 답 (#${reply.id}, ${formatLocal(reply.created_at)}):`, ...answerLines(store, reply));
  const ids = store.sessionMemoryIds(sid).slice(-MEMORY_IDS);
  if (ids.length) lines.push(`- 그 세션에서 저장한 기억: ${ids.map((i) => `#${i}`).join(' ')}`);
  // What came after that answer and no answer took up: another server's talk, the user's message left unanswered.
  const after = store.logAfter(reply?.id ?? last?.id ?? 0).filter((r) => r.session_id !== o.sessionId || (o.compact && r.session_id === sid));
  if (after.length) {
    const t = tailRows(after);
    lines.push(
      `${RAW_HEAD} (#${t.rows[0].id}~#${t.rows.at(-1)!.id}, ${t.rows.length}개${t.left ? `, 앞 ${t.left}개 생략: search_log(log_id)로 본다` : ''}. 위 답보다 나중 일이니 어긋나면 이것을 따른다)`,
      formatRows(t.rows),
      RAW_END,
    );
  }
  lines.push(`이어지는 이야기면 search_log(session_id="${sid.slice(0, 8)}")로 그 세션의 최근 대화를, recall(ids)로 기억을 조회해 확인한다.`);
  return lines;
}

const RAW_HEAD = '[마지막 답 뒤 대화 원문]';
const RAW_END = '[원문 끝]';

/**
 * The board with its raw rows after the last answer taken out, for a prompt hook output that would pass the app's limit
 * (hooks/prompt-notices.ts: past it the app moves the whole output to a file and shows its first 2 KB only). One line
 * says which rows they were and how to read them; the board as it was when it has none.
 */
export function boardWithoutRawTail(board: string): string {
  const start = board.indexOf(`\n${RAW_HEAD} `);
  const end = board.lastIndexOf(`\n${RAW_END}`);
  if (start < 0 || end < start) return board;
  const head = board.slice(start + 1, board.indexOf('\n', start + 1));
  const m = /\(#(\d+)~#(\d+), (\d+)개(, 앞 \d+개 생략)?/.exec(head);
  const line = m
    ? `${RAW_HEAD} #${m[1]}~#${m[2]} ${m[3]}개${m[4] ?? ''}: 질문 훅 출력 한도 때문에 원문을 뺐다. search_log(log_id=${m[1]})부터 조회해 읽는다(위 답보다 나중 일이니 어긋나면 이것을 따른다)`
    : `${RAW_HEAD} 질문 훅 출력 한도 때문에 원문을 뺐다. search_log로 조회해 읽는다(위 답보다 나중 일이니 어긋나면 이것을 따른다)`;
  return `${board.slice(0, start + 1)}${line}${board.slice(end + 1 + RAW_END.length)}`;
}

/** "## 열린 업무": the works the secretary holds (a work session's work is in the watch lines below the board). */
function workLines(store: Store): string[] {
  const works = store.listWorks({ status: OPEN_WORK_STATUSES, limit: 200 }).filter((w) => w.executor !== '업무 세션');
  const shown = works.slice(0, WORKS_MAX).map((w) => {
    const note = workNote(w);
    return `- ${workLine(w)}${w.executor ? ` · ${w.executor}` : ''}${note ? ` — ${clipFlat(note, 80)}` : ''} · ${formatLocal(w.updated_at, true).slice(5)} 갱신`;
  });
  const more = works.length > WORKS_MAX ? [`- … 외 ${works.length - WORKS_MAX}개(list_works로 본다)`] : [];
  return ['## 열린 업무 (진행·사용자 차례·할 일, 최근 갱신 순. 업무 세션의 업무는 아래 도는 업무 줄에 있다)', ...(shown.length ? [...shown, ...more] : ['없음'])];
}

/** "## 비서 할 일": the secretary's own live to-dos (the user's are in the to-do summary). */
function todoLines(store: Store): string[] {
  const all = store.liveActions();
  const mine = all.filter((a) => a.action?.owner === 'secretary');
  const users = all.filter((a) => a.action?.owner === 'user').length;
  const shown = mine.slice(-TODOS_MAX).map((a) => `- #${a.id} [${actionNote({ ...a.action!, review_at: null })}] ${clipFlat(a.content, 120)}`);
  const more = mine.length > TODOS_MAX ? [`- … 앞 ${mine.length - TODOS_MAX}개 더(recall로 본다)`] : [];
  return [`## 비서 할 일 (사용자 할 일 ${users}개는 할 일 요약에 있다)`, ...(shown.length ? [...more, ...shown] : ['없음'])];
}

/**
 * The board as one block. The open questions carried into a new session are relabelled here (once, on its first prompt);
 * `viewOnly` lists them as they are.
 */
export function boardBlock(store: Store, o: BoardOptions = {}): string {
  const questions = o.viewOnly ? (openQuestionLines(store).length ? ['남은 질문(보기만, 알파벳 그대로):', ...openQuestionLines(store)] : []) : carryOverQuestions(store, o.sessionId, o.compact);
  return [
    `<${TAG.situationBoard}>`,
    `상황판 (프로그램이 DB에서 바로 만듦, ${formatLocal(nowIso())} 기준). 근거 번호는 search_log(log_id)로 조회한다.`,
    ...lastTalkLines(store, o),
    ...workLines(store),
    ...todoLines(store),
    ...questions,
    ...runningTaskLines(store),
    // How to read the board: .agents/hook-notices/situation-board.md (the words live there, core/hook-notice-text.ts).
    hookNoticeText(NOTICE.situationBoard, 'reading'),
    `</${TAG.situationBoard}>`,
  ].join('\n');
}
