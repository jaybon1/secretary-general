/**
 * 기억 정리 담당 전용 MCP 도구(propose_memory·judge_memory): 기억 후보를 내면 코드가 가까운 기억을 찾아 보여 주고, 담당이 기억마다
 * 고른 고정 판정을 받아 코드가 저장·대체·건너뜀을 한다(memory/consolidate-verdicts.ts). 정리 담당의 기억 서버(--staff
 * memory-consolidation)에만 등록한다(mcp/server.ts). 비서 자신의 서버에는 없다.
 */
import { z } from 'zod';
import { ACTION_FIELDS, actionValues, fail, ok, type ToolContext } from './tool-common.ts';
import { CANDIDATE_KINDS, DURATIONS, VERDICTS } from '../memory/consolidate-verdicts.ts';
import { QUOTE_DESCRIBE } from '../memory/source-quote.ts';
import { resolveQuestionCondition } from '../store/open-questions.ts';
import { TEXT_TODO_VERDICTS, textTodoLines, textTodos } from '../memory/consolidate-tally.ts';

export function registerConsolidateTools({ server, store, candidates, tally }: ToolContext): void {
  if (!candidates) return;
  server.registerTool(
    'propose_memory',
    {
      description:
        '기억 정리 담당 전용: 배치에서 뽑은 기억 후보 하나를 낸다. 저장하지는 않고 후보 번호(C1…)와 가까운 기존 기억 목록을 돌려준다. ' +
        '이어서 judge_memory로 그 목록의 기억마다 판정을 내면 코드가 저장·대체·건너뜀을 한다. 한 후보 = 한 사실. ' +
        '언제 말했는지는 코드가 source_log_id의 대화 시각으로 정한다.',
      inputSchema: {
        kind: z.enum(CANDIDATE_KINDS as [string, ...string[]]).describe('fact 사실 · preference 선호 · decision 결정(사용자가 고르거나 말한 것만) · event 일어난 일 · action 할 일 · person 인물 · note 기타(비서의 추천은 "비서가 ~를 권함"으로 note)'),
        content: z.string().min(1).describe('기억할 내용: 맥락 없이 읽어도 되는 완결된 한국어 문장 한두 개'),
        tags: z.array(z.string()).optional().describe('주제 1개 + 세부 1~2개'),
        importance: z.number().int().min(1).max(5).optional().describe('1 사소함 ~ 5 매우 중요 (기본 3)'),
        source_log_id: z.number().int().describe('근거가 된 대화 로그 id ([log #N]의 N, 사용자 말이 있으면 그 줄). 그 대화 시각으로 가까운 기억과 때를 견준다'),
        quote: z.string().optional().describe(QUOTE_DESCRIBE),
        ...ACTION_FIELDS,
      },
    },
    async ({ kind, content, tags, importance, source_log_id, quote, owner, due, condition }) => {
      // An action carries who is to do it and when or after what (the to-do summary reads them); refused without an owner.
      const action = kind === 'action' ? actionValues({ owner, due, condition }) : undefined;
      if (action && 'error' in action) return fail(action.error);
      // A question's label is kept as the row that asked it, as remember and the board's to-dos keep it (labels are given
      // again in a new session): resolved now, so the candidate is saved with it as proposed.
      if (action?.condition) action.condition = resolveQuestionCondition(store, action.condition);
      return ok(await candidates.propose({ kind: kind as (typeof CANDIDATE_KINDS)[number], content, tags, importance, sourceLogId: source_log_id, quote, action }));
    },
  );

  server.registerTool(
    'judge_memory',
    {
      description:
        '기억 정리 담당 전용: propose_memory로 낸 후보의 판정을 받아 코드가 실행한다. ' +
        '먼저 about에 후보가 누구·무엇에 관한 말인지 후보 글 그대로 베끼고, verdicts에는 propose_memory가 보여 준 가까운 기억마다 판정 하나와 그 기억 글이 누구·무엇에 관한지(observation_about, 그 기억 글 그대로)를 넣는다. 두 이름을 견주어 한 글자만 달라도(계정 a / 계정 b) 다른 대상이면 unrelated다. ' +
        '판정: unrelated(다른 대상, 같은 대상의 다른 면, 다른 때 따로 일어난 일 → 그대로 둠) · repeats(이미 같은 내용 → 후보를 저장하지 않음) · ' +
        'changes(같은 면의 값이 바뀜·결정을 바꿈 → 후보를 저장하고 옛 기억을 대체) · ends(옛 기억이 더는 참이 아님: 끝남·꺼짐·제거·해지·할 일을 마침 → 옛 기억을 대체). ' +
        'changes·ends로 대체되는 옛 기억에 이번 후보와 상관없이 여전히 맞는 다른 내용(다른 결정·다른 면)이 있으면 rest에 그 나머지만 완결된 문장으로 쓴다(코드가 옛 기억의 종류·태그·날짜로 새 기억을 남긴다). 없으면 비운다. ' +
        'repeats가 있어도 후보에 그 기억들에 없는 새 내용이 있으면 adds에 그 새 내용만 완결된 문장으로 쓴다(없으면 비운다). ' +
        'duration: lasting(오래 가는 사실·선호·결정·할 일, 켬/끔·설치·해지처럼 상태가 바뀐 일) · once(그 일 한 번에만 준 허락·예외, 한 번 일어난 일 → event로 저장하고 옛 기억은 대체하지 않음). ' +
        '목록의 기억이 하나라도 판정 없이 남거나 목록 밖 번호가 있으면 거절하니 고쳐 다시 부른다. 저장하지 않기로 한 후보는 withdraw_reason을 넣어 버린다.',
      inputSchema: {
        candidate: z.string().describe('propose_memory가 준 후보 번호 (예: C1)'),
        about: z.string().min(1).describe('후보가 누구·무엇에 관한 말인지, 후보 글에 적힌 그대로 (예: "계정 a 요금제")'),
        duration: z.enum(DURATIONS),
        verdicts: z
          .array(
            z.object({
              id: z.number().int().describe('가까운 기억 번호'),
              observation_about: z.string().min(1).describe('그 기억 글이 누구·무엇에 관한지, 그 기억 글에 적힌 그대로'),
              verdict: z.enum(VERDICTS),
              rest: z.string().optional().describe('changes·ends일 때만: 옛 기억에서 여전히 맞는 나머지 내용(완결된 문장). 없으면 비움'),
            }),
          )
          .describe('가까운 기억마다 판정 하나 (가까운 기억이 없으면 [])'),
        adds: z.string().optional().describe('repeats가 있을 때만: 후보가 그 기억들에 더하는 새 내용(완결된 문장). 없으면 비움'),
        withdraw_reason: z.string().min(1).optional().describe('후보를 저장하지 않고 버릴 때만: 왜 버리는지'),
      },
    },
    async ({ candidate, about, duration, verdicts, adds, withdraw_reason }) => {
      const key = candidate.trim().toUpperCase();
      const r = await candidates.judge(key, {
        about,
        duration,
        verdicts: verdicts.map((v) => ({ id: v.id, verdict: v.verdict, about: v.observation_about, rest: v.rest })),
        adds,
        withdrawReason: withdraw_reason,
      });
      if (!r.ok) {
        tally?.({ refused: 1 });
        return fail(r.text);
      }
      if (r.withdrawn) tally?.({ withdrawn: [`${r.withdrawn.key}: ${r.withdrawn.reason}`] });
      if (r.applied) {
        const saved = [...(r.applied.saved ? [r.applied.saved] : []), ...r.applied.rests.map((x) => x.id)];
        tally?.({ memories: saved, superseded: r.applied.superseded, rests: r.applied.rests.map((x) => x.id) });
        // How a replaced to-do ended (action_closes): ended is done; changed or already said by another memory is merged.
        const verdictOf = new Map(verdicts.map((v) => [v.id, v.verdict]));
        for (const id of r.applied.superseded) store.setCloseKind(id, verdictOf.get(id) === 'ends' ? 'done' : 'merged', 'consolidation');
      }
      return ok(r.text);
    },
  );

  // The to-dos whose condition only words can tell (the user's call, 2026-11-24): the run compares each with the memories
  // and the talk and says whether it seems met, still waits, or seems of no use any more. Only judged and put in the
  // report (memory/consolidate-tally.ts); the secretary closes them.
  server.registerTool(
    'get_text_todos',
    {
      description:
        '기억 정리 담당 전용: 열린 할 일 가운데 조건이 글(text)이라 프로그램이 확인하지 못하는 것의 목록을 준다. ' +
        '하나마다 recall(기억)과 search_log(대화)로 조건이 채워졌는지 견주어 judge_text_todo로 판단을 남긴다. 닫지는 않는다(비서가 정리 보고를 보고 닫는다).',
      inputSchema: {},
    },
    async () => {
      const list = textTodos(store);
      return ok(list.length ? [`열린 글 조건 할 일 ${list.length}개:`, ...textTodoLines(list)].join('\n') : '열린 글 조건 할 일 없음');
    },
  );

  server.registerTool(
    'judge_text_todo',
    {
      description:
        '기억 정리 담당 전용: get_text_todos의 할 일 하나에 판단을 남긴다. met 채워졌을 듯 · waiting 그대로 · useless 쓸모없을 듯(일이 사라졌거나 다른 할 일·결정으로 바뀜). ' +
        'reason에 그렇게 본 근거를 짧게 쓰고 근거 기억 번호(#…)나 대화 번호([log #N]의 N)를 넣는다. 프로그램이 정리 보고 끝에 붙인다. 같은 할 일을 다시 판단하면 마지막 것이 남는다.',
      inputSchema: {
        id: z.number().int().describe('할 일 기억 번호'),
        verdict: z.enum(TEXT_TODO_VERDICTS),
        reason: z.string().min(1).describe('그렇게 본 근거(짧게, 근거 기억·대화 번호 포함)'),
      },
    },
    async ({ id, verdict, reason }) => {
      if (!textTodos(store).some((a) => a.id === id)) return fail(`#${id}은 열린 글 조건 할 일이 아님(get_text_todos의 번호로 판단한다)`);
      tally?.({ textTodos: [{ id, verdict, reason: reason.trim().slice(0, 200) }] });
      return ok(`#${id} 판단 남김: ${verdict}`);
    },
  );
}
