/**
 * Trimming the turns the secretary already saved (the user's plan, 2026-11-27; a setting, off by default: measured before
 * it is turned on). Most memories are saved by the secretary during the chat (linked to the turn's prompt row by the Stop
 * hook, memories.source_session set); the consolidation then reads those turns whole again to find what is missing. With
 * the setting on, get_unconsolidated_log hands such a turn as the user's words, the memories saved from it (their text)
 * and, in place of the secretary's long answer, a line saying it was left out, the answer's labelled questions kept (the
 * next turn's "A1 B2" answers them) and how to read it whole (search_log log_id full). What the program finds by itself
 * reads the database, not this text: the missed-answer look (memory/missed-answers.ts), the decision cells' answer
 * cells, the to-do close cells (memory/todo-cells.ts) and the review (memory/consolidate-review.ts) see the whole turn.
 */
import type { LogEntry, Memory, Store } from '../store/store.ts';
import { parseQuestions } from '../store/open-questions.ts';
import { RECAP_PREFIX } from '../store/conversation-log.ts';

/** The turn recap row (log/transcript-entries.ts): short, kept whole. */
const RECAP = RECAP_PREFIX;
const CLIP = 300;
const clip = (s: string) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > CLIP ? `${t.slice(0, CLIP)}…` : t;
};

/** Live memories the secretary saved during the chat (source_session set), by the prompt row they are linked to. */
export function chatSavedByRow(store: Store, logIds: number[]): Map<number, Memory[]> {
  const out = new Map<number, Memory[]>();
  if (!logIds.length) return out;
  const rows = store.db
    .prepare(
      // The to-dos the situation board's model rewrite saved until 2026-12-01 carry a session too: not the secretary's saves.
      `SELECT id, source_log_id FROM memories m WHERE valid_to IS NULL AND kind != 'summary' AND source_session IS NOT NULL
       AND source_log_id IN (SELECT value FROM json_each(?))
       AND NOT EXISTS (SELECT 1 FROM memory_actions a WHERE a.memory_id = m.id AND a.marked_by = 'board') ORDER BY id`,
    )
    .all(JSON.stringify(logIds)) as Array<{ id: number; source_log_id: number }>;
  for (const r of rows) {
    const m = store.getMemory(r.id);
    if (m) out.set(r.source_log_id, [...(out.get(r.source_log_id) ?? []), m]);
  }
  return out;
}

/**
 * For each row of `rows` (oldest first): what the batch shows of it when trimming. A user row with chat-saved memories
 * gets them listed under it; each assistant row of that turn (until the session's next user row) is replaced by a line,
 * the recap kept. Rows not in the map are shown as they are.
 */
export function trimmedTurns(store: Store, rows: LogEntry[]): Map<number, string> {
  const saved = chatSavedByRow(store, rows.filter((r) => r.role === 'user').map((r) => r.id));
  const out = new Map<number, string>();
  const turnSaved = new Map<string, Memory[] | undefined>();
  for (const r of rows) {
    if (r.role === 'user') {
      const mine = saved.get(r.id);
      turnSaved.set(r.session_id, mine);
      if (mine) out.set(r.id, `${r.content}\n(이 턴에서 비서가 대화 중 저장한 기억)\n${mine.map((m) => `- #${m.id} ${m.kind}: ${clip(m.content)}`).join('\n')}`);
      continue;
    }
    const mine = turnSaved.get(r.session_id);
    if (!mine || r.content.startsWith(RECAP)) continue;
    const questions = Object.entries(parseQuestions(r.content)).map(([label, q]) => `${label}. ${clip(q)}`);
    out.set(
      r.id,
      [
        `(비서 답 본문 ${r.content.length}자 줄임: 이 턴에서 비서가 대화 중 기억 ${mine.map((m) => `#${m.id}`).join(', ')}을 저장했다. 그 기억에 없는 결정·할 일·비서가 스스로 정해 한 일이 이 답에 있을 듯하면 search_log(log_id=${r.id}, full=true)로 전문을 읽는다.)`,
        ...(questions.length ? ['이 답의 알파벳 질문(다음 턴의 답이 가리킴):', ...questions] : []),
      ].join('\n'),
    );
  }
  return out;
}
