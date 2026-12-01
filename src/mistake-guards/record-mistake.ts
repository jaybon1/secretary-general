/**
 * record_mistake's input and what it writes (feature mistake-guards), apart from the MCP tool, so the answer tool's memory
 * actions (answer-compose/memory-actions.ts) record a mistake the same way the tool does (mcp/mistake-tools.ts).
 */
import { z } from 'zod';
import { formatLocal } from '../core/kst-time.ts';
import { searchTerms } from '../store/search-terms.ts';
import { MISTAKE_CAUSES, MISTAKE_FINDERS, type Mistake, type MistakeCause, type MistakeFinder, type Store } from '../store/store.ts';
import { addInventedWords } from './invented-words.ts';

/** record_mistake's input as the MCP tool takes it (a raw shape). */
export const RECORD_MISTAKE_SHAPE = {
  what: z.string().min(1).describe('무엇이 틀렸는지 한 문장'),
  group: z.string().min(1).describe('분류 이름(같은 종류의 실수끼리 같게)'),
  made_by: z.string().min(1).describe('낸 쪽: 비서 / 업무 세션:<공간 이름> / run-job / 서브에이전트 / 상황판'),
  found_by: z.enum(MISTAKE_FINDERS).describe('찾은 쪽: 사용자 / 비서 / 검수(보고를 열어 보다가) / 장치(훅·검사 스크립트)'),
  cause: z.enum(MISTAKE_CAUSES).describe('원인: 규칙 없음 / 안 지킴(규칙은 있는데 그 순간 안 지킴) / 정보 부족 / 도구 부족'),
  log_ids: z.array(z.number().int()).optional().describe('근거 대화 번호(search_log의 #번호)'),
  rule_ref: z.string().optional().describe('관련 규칙 위치(예: AGENTS.md "답 쓰는 법 > 질문", delegate 스킬). 없으면 비움'),
  harm: z.string().optional().describe('피해(예: 사용자가 다시 물음, 잘못된 폴더가 남음)'),
  guard: z.string().optional().describe('이 규칙을 옮긴 장치(훅·스크립트 이름). 아직 없으면 비움'),
  happened_at: z.string().optional().describe('실수가 난 시각(ISO). 비우면 지금'),
  session_id: z.string().optional().describe('실수가 난 세션 id'),
  invented_words: z
    .array(z.string().min(1).max(20))
    .optional()
    .describe('지어낸 말 실수일 때만: 사용자가 되물은 그 말(두 글자 이상, 예: "목적 칸". 한 글자 낱말은 그것이 든 묶음 말로 적는다). 답변 검사가 다음부터 질문·선택지·근거 줄에서 풀이 없이 나오면 알린다'),
};

export interface RecordMistakeArgs {
  what: string;
  group: string;
  made_by: string;
  found_by: MistakeFinder;
  cause: MistakeCause;
  log_ids?: number[];
  rule_ref?: string;
  harm?: string;
  guard?: string;
  happened_at?: string;
  session_id?: string;
  invented_words?: string[];
}

export function formatMistake(m: Mistake): string {
  const extra = [
    m.log_ids ? `근거 #${m.log_ids.split(',').join(' #')}` : '',
    m.rule_ref ? `규칙: ${m.rule_ref}` : '',
    m.harm ? `피해: ${m.harm}` : '',
    m.guard ? `장치: ${m.guard}` : '장치 없음',
    m.recurred ? '재발' : '',
  ].filter(Boolean);
  return `[#${m.id} ${formatLocal(m.happened_at)}] (${m.group_name}) ${m.what}\n  낸 쪽 ${m.made_by} · 찾은 쪽 ${m.found_by} · 원인 ${m.cause} · ${extra.join(' · ')}`;
}

/**
 * Existing group names that look like `group` (sharing a word part), for a group recorded for the first time: one kind of
 * slip under several names went uncounted as a repeat (four names for one, merged by migration 18). Best first, at most 5.
 */
export function similarGroups(group: string, names: readonly string[]): string[] {
  const mine = new Set(searchTerms(group));
  if (!mine.size) return [];
  return names
    .filter((n) => n !== group)
    .map((n) => {
      const theirs = new Set(searchTerms(n));
      const shared = [...mine].filter((t) => theirs.has(t)).length;
      return { n, score: shared / Math.max(1, Math.min(mine.size, theirs.size)) };
    })
    .filter((x) => x.score >= 0.34)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map((x) => x.n);
}

/** Records one mistake as record_mistake does: its row, and the lines the tool answers with. */
export function recordMistakeCall(store: Store, a: RecordMistakeArgs): { mistake: Mistake; text: string } {
  const groupsBefore = store.mistakeGroups().map((g) => g.group_name);
  const m = store.recordMistake({
    what: a.what,
    group: a.group,
    madeBy: a.made_by,
    foundBy: a.found_by,
    cause: a.cause,
    logIds: a.log_ids,
    ruleRef: a.rule_ref,
    harm: a.harm,
    guard: a.guard,
    happenedAt: a.happened_at,
    sessionId: a.session_id,
  });
  const same = store.listMistakes({ group: m.group_name, limit: 1000 }).length;
  const added = a.invented_words?.length ? addInventedWords(store, a.invented_words) : [];
  // One letter alone is not added (it stands in too many ordinary words): say so, so it is written again as a phrase.
  const oneLetter = (a.invented_words ?? []).map((w) => w.trim()).filter((w) => w && [...w].length < 2);
  const similar = groupsBefore.includes(m.group_name) ? [] : similarGroups(m.group_name, groupsBefore);
  return {
    mistake: m,
    text: [
      `실수 #${m.id} 기록${m.recurred ? ` (재발: '${m.group_name}' ${same}번째)` : ''}`,
      formatMistake(m),
      ...(added.length ? [`지어낸 말 목록에 더함: ${added.join(', ')}(답변 검사가 다음 답부터 알림)`] : []),
      ...(oneLetter.length ? [`한 글자라 지어낸 말 목록에 더하지 않음: ${oneLetter.join(', ')}. 답변 검사는 사용자가 되물은 묶음 말(예: "목적 칸")만 보니, 그 말로 적는다.`] : []),
      ...(similar.length
        ? [`새 분류 이름이다. 비슷한 기존 분류: ${similar.map((n) => `'${n}'`).join(', ')}. 같은 종류면 update_mistake의 group으로 그 이름으로 옮긴다(이름이 갈리면 재발로 안 센다).`]
        : []),
    ].join('\n'),
  };
}
