/**
 * update_work's input apart from the MCP tool (mcp/delegate-tools.ts), so the answer tool's memory actions
 * (answer-compose/memory-actions.ts) change a work in the same shape and through the same call (applyWorkUpdate).
 */
import { z } from 'zod';
import { REPORTED_EVENT_KINDS, WORK_EXECUTORS, WORK_STATUSES, isClosed, type Store, type WorkWithWorkspace } from '../store/store.ts';

/** The main agenda is the user's: these words go wherever the secretary could turn it on or off. */
export const MAIN_AGENDA_RULE = '주요 현안 표시는 사용자가 올리고 내린다. 비서는 사용자에게 묻고 동의를 받은 뒤에만 바꾼다(완료·취소로 바꾼 업무는 프로그램이 같은 처리에서 내린다)';

export const STATUS_DESCRIBE =
  '할 일 · 진행 · 사용자 차례(업무 세션이 [질문]으로 멈춘 것 포함. 묶음 행에는 쓰지 않는다: 기다리는 답이나 일은 하위 업무로 두고 그 하위를 사용자 차례로) · 미룸(condition 필수) · 운영 중(완전 자동화로 수익을 내거나 외부에 서비스하는 것) · 완료(비서가 보고를 확인한 뒤에만, evidence 필수) · 취소(evidence 필수)';

/** The three words the works tools use, one line each (the user's call: what a work, an agenda item and the main agenda are). */
export const WORK_TERMS =
  '낱말: 업무 = 업무 장부(works)의 한 행(누가 하든 끝이 있는 일, 계획의 단계도 업무, 담당자(executor)가 빈 행은 묶음) · 안건 = 주요 현안 표시를 단 최상위 업무(몇 주~몇 달 가는 목표) · 주요 현안 = 안건들의 목록.';

/** update_work's input as the MCP tool takes it (a raw shape). */
export const UPDATE_WORK_SHAPE = {
  id: z.number().int().describe('업무 번호(works id)'),
  status: z.enum(WORK_STATUSES).optional().describe(STATUS_DESCRIBE),
  evidence: z.string().optional().describe('완료·취소로 바꿀 때 필수: 근거(확인한 보고서 경로, 대화 #번호 등)'),
  condition: z.string().optional().describe('미룸으로 바꿀 때 필수: 다시 꺼낼 조건'),
  session_ref: z.string().optional().describe('업무 세션을 다시 찾을 수 있는 id'),
  result: z.string().optional().describe('결과 요약 (보고서 핵심 두세 문장)'),
  title: z.string().optional(),
  goal: z.string().optional(),
  executor: z.enum(WORK_EXECUTORS).nullable().optional().describe('누가 하는지(null이면 여러 업무를 묶은 행)'),
  parent_id: z.number().int().nullable().optional().describe('옮길 상위 업무 번호(어느 목표의 일부인지, null이면 맨 위로)'),
  position: z.number().int().min(1).optional().describe('형제 가운데 몇 번째로 둘지(1부터, 뒤 형제는 한 칸씩 밀린다)'),
  main_agenda: z.boolean().optional().describe(`주요 현안에 올림(true)·내림(false). ${MAIN_AGENDA_RULE}`),
  note: z.string().optional().describe('주요 현안 줄 괄호에 보일 짧은 메모(meta.note, 빈 글이면 지움)'),
  meta: z.record(z.string(), z.unknown()).optional().describe('실행 정보(공급자·모델·사용량 등)를 meta JSON에 합친다. null 값은 그 키를 지운다'),
  event: z
    .object({ kind: z.enum(REPORTED_EVENT_KINDS), text: z.string().min(1) })
    .strict()
    .optional()
    .describe('이력에 남길 일: 보고(보고가 옴) · 실패 · 회차(반복 업무 한 번의 결과). 실패는 상태가 아니라 여기에 남긴다'),
  source_log_id: z.number().int().optional().describe('근거가 된 대화 로그 id'),
};

const UPDATE_WORK = z.object(UPDATE_WORK_SHAPE);
export type UpdateWorkInput = z.infer<typeof UPDATE_WORK>;

/** update_work done: the work after, or undefined when there is no such work. Throws what the rules refuse. */
export function applyWorkUpdate(store: Store, a: UpdateWorkInput): WorkWithWorkspace | undefined {
  const meta = a.note === undefined ? a.meta : { ...(a.meta ?? {}), note: a.note.trim() ? a.note.trim() : null };
  return store.updateWork(a.id, {
    status: a.status,
    evidence: a.evidence,
    condition: a.condition,
    sessionRef: a.session_ref,
    result: a.result,
    title: a.title,
    goal: a.goal,
    executor: a.executor,
    parentId: a.parent_id,
    position: a.position,
    mainAgenda: a.main_agenda,
    meta,
    event: a.event,
    sourceLogId: a.source_log_id,
  });
}

/** One work in a line: "업무N(소개 페이지) [진행]". */
export const workLine = (w: { id: number; title: string; status: string }): string => `업무${w.id}(${w.title}) [${w.status}]`;

/** How many lines a remaining-works tree shows before "외 N개". */
export const TREE_MAX = 15;

/**
 * The open works under a work (not finished: 완료·취소 left out with what is under them), indented by depth below `indent`,
 * at most `max` lines and then "… 외 N개". The way the works are shown when the whole remaining plan is wanted: a report came in,
 * a new session's first question, the plan made again (the user's call: otherwise one line of the work at hand).
 */
export function openSubtree(store: Store, id: number, indent = '  ', max = TREE_MAX): string[] {
  const lines: string[] = [];
  let more = 0;
  const seen = new Set<number>([id]);
  const walk = (parent: number, depth: number) => {
    for (const c of store.childWorks(parent)) {
      if (seen.has(c.id) || isClosed(c.status)) continue;
      seen.add(c.id);
      if (lines.length < max) lines.push(`${indent}${'  '.repeat(depth)}- ${workLine(c)}`);
      else more++;
      walk(c.id, depth + 1);
    }
  };
  walk(id, 0);
  if (more) lines.push(`${indent}- … 외 ${more}개`);
  return lines;
}

/** The plan a work is part of: its top work in a line and every open work under it (openSubtree). */
export function planLines(store: Store, id: number, max = TREE_MAX): string[] {
  const top = store.ancestorWorks(id).at(-1) ?? store.getWork(id);
  if (!top) return [];
  return [`- ${workLine(top)}`, ...openSubtree(store, top.id, '  ', max)];
}

/**
 * What to look at once a work closed: the work above it (whether its own status moved on: every row under it closed, or
 * the next step to start) and the main agenda it is on (whether to ask the user to take it off). '' when neither.
 */
export function afterCloseCheck(store: Store, w: WorkWithWorkspace): string {
  if (!isClosed(w.status)) return '';
  const lines: string[] = [];
  if (w.parent_id !== null) {
    const parent = store.getWork(w.parent_id);
    const open = store.childWorks(w.parent_id).filter((c) => !isClosed(c.status));
    if (parent)
      lines.push(
        open.length
          ? `상위 업무 #${parent.id}(${parent.title}) 남은 하위 ${open.length}개: ${open.map((c) => `#${c.id}(${c.title}) ${c.status}`).join(', ')}. 다음 단계를 시작할지 본다.`
          : isClosed(parent.status)
            ? `상위 업무 #${parent.id}(${parent.title})의 하위가 모두 끝났다(상위는 이미 ${parent.status}).`
            : `상위 업무 #${parent.id}(${parent.title}) [${parent.status}]의 하위가 모두 끝났다. 상위 업무의 상태를 정한다: 이 턴의 마감 도구 처리할 것에 [상위 업무]로 오르고, 같은 호출 memory의 task나 update_work로 상태를 고치면 update, 그대로 두면 keep과 까닭으로 처리한다.`,
      );
  }
  if (w.main_agenda) lines.push(`이 업무는 주요 현안에 올라 있다. 내릴지 사용자에게 묻는다(${MAIN_AGENDA_RULE}).`);
  return lines.join('\n');
}
