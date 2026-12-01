/**
 * 기억 정리 담당 전용 MCP 도구(propose_memory·judge_memory): 기억 후보를 내면 코드가 가까운 기억을 찾아 보여 주고, 담당이 기억마다
 * 고른 고정 판정을 받아 코드가 저장·대체·건너뜀을 한다(memory/consolidate-verdicts.ts). 정리 담당의 기억 서버(--staff
 * memory-consolidation)에만 등록한다(mcp/server.ts). 비서 자신의 서버에는 없다.
 */
import { z } from 'zod';
import { ACTION_FIELDS, actionValues, fail, ok, type ToolContext } from './tool-common.ts';
import { CANDIDATE_KINDS, DURATIONS, VERDICTS } from '../memory/consolidate-verdicts.ts';
import { QUOTE_DESCRIBE } from '../memory/source-quote.ts';
import { MEMORY_ORIGINS } from '../store/store.ts';
import { resolveQuestionCondition } from '../store/open-questions.ts';
import { TALK_TODO_VERDICTS, TALK_TODO_WORDS, talkTodoLines, talkTodos } from '../memory/talk-todos.ts';
import { reviewInstructions } from '../memory/consolidate-review.ts';
import { TODO_CLOSE_KINDS } from '../memory/todo-cells.ts';
import type { CloseKind } from '../store/store.ts';

export function registerConsolidateTools({ server, store, candidates, tally, review }: ToolContext): void {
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
        origin: z.enum(MEMORY_ORIGINS).optional().describe('누가 정했나: user_said 사용자가 말함 · user_chose 사용자가 고름(알파벳 답·선택지) · assistant_proposed 비서가 권함 · assistant_did 비서가 스스로 함. 비우면 프로그램이 종류·글로 짐작한다. decision에는 사용자 쪽만 된다'),
        ...ACTION_FIELDS,
      },
    },
    async ({ kind, content, tags, importance, source_log_id, quote, origin, owner, due, condition }) => {
      // An action carries who is to do it and when or after what (the to-do summary reads them); refused without an owner.
      const action = kind === 'action' ? actionValues({ owner, due, condition }) : undefined;
      if (action && 'error' in action) return fail(action.error);
      // A question's label is kept as the row that asked it, as remember keeps it (labels are given
      // again in a new session): resolved now, so the candidate is saved with it as proposed.
      if (action?.condition) action.condition = resolveQuestionCondition(store, action.condition);
      return ok(await candidates.propose({ kind: kind as (typeof CANDIDATE_KINDS)[number], content, tags, importance, sourceLogId: source_log_id, quote, action, origin }));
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
        'changes·ends로 대체되는 옛 기억에 이번 후보와 상관없이 여전히 맞는 다른 내용(다른 결정·다른 면)이 있으면 merged에 후보 글에 그 나머지를 합쳐 다시 쓴 한 기억 글을 쓴다(코드가 후보 대신 그 글을 저장한다. 나머지를 따로 떼어 남기지 않는다). 없으면 비운다. 대체되는 옛 기억의 숫자·날짜·시각·#번호가 저장할 글에 없으면 거절하니, 바뀌어서 버리는 값은 dropped에 적는다. ' +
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
            }),
          )
          .describe('가까운 기억마다 판정 하나 (가까운 기억이 없으면 [])'),
        merged: z.string().optional().describe('changes·ends로 대체하는 옛 기억에 여전히 맞는 나머지가 있을 때만: 후보 글에 그 나머지를 합쳐 다시 쓴 완결된 글. 없으면 비움'),
        dropped: z.string().optional().describe('대체되는 옛 기억의 숫자·날짜·시각·#번호·업무N 가운데 바뀌어서 일부러 버리는 값(예: \"22:30, 30일\"). 새 글에 없는 옛 값을 여기 적지 않으면 거절된다'),
        adds: z.string().optional().describe('repeats가 있을 때만: 후보가 그 기억들에 더하는 새 내용(완결된 문장). 없으면 비움'),
        withdraw_reason: z.string().min(1).optional().describe('후보를 저장하지 않고 버릴 때만: 왜 버리는지'),
      },
    },
    async ({ candidate, about, duration, verdicts, merged, dropped, adds, withdraw_reason }) => {
      const key = candidate.trim().toUpperCase();
      const r = await candidates.judge(key, {
        about,
        duration,
        verdicts: verdicts.map((v) => ({ id: v.id, verdict: v.verdict, about: v.observation_about })),
        merged,
        dropped,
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

  // The to-dos the run's talk named (the user's call, 2026-12-01; memory/talk-todos.ts): done, condition met, still
  // waiting, or of no use. Done and met are marked on the to-do for the secretary's notice; nothing is closed here.
  const range = () => candidates.runRange?.() ?? null;
  const handed = (r: [number, number]) => talkTodos(store, r[0], r[1]);
  server.registerTool(
    'get_talk_todos',
    {
      description:
        '기억 정리 담당 전용: 이번 정리가 읽은 대화에 나온 열린 할 일(대화에 번호가 나오거나 그 대화에서 저장된 것)의 목록을 준다. 배치를 모두 정리한 뒤 부른다. ' +
        '하나마다 그 대화(search_log)와 기억(recall)으로 끝났는지, 조건이 채워졌는지 견주어 judge_talk_todo로 판단을 남긴다. 닫지는 않는다(비서가 확인해서 닫는다).',
      inputSchema: {},
    },
    async () => {
      const left = candidates.runLeft?.() ?? 0;
      if (left) return fail(`이번 정리를 시작할 때 있던 대화가 아직 ${left}건 남았다. get_unconsolidated_log로 다음 배치를 받아 정리하고 mark_consolidated한 뒤 부른다.`);
      // What the upkeep after the batches wrote (close pairs) is reviewed here, the run's last step.
      if (review?.batches) {
        const refusal = await review.gate({ label: '배치 뒤 단계(짝 다시 판정)', rows: null, cellLines: [] }, reviewInstructions());
        if (refusal) return fail(refusal);
      }
      const r = range();
      const list = r ? handed(r) : [];
      tally?.({ talkTodosHanded: list.map((a) => a.id) });
      return ok(list.length ? [`대화 #${r![0] + 1}~#${r![1]}에 나온 열린 할 일 ${list.length}개:`, ...talkTodoLines(list)].join('\n') : '이번 정리한 대화에 나온 열린 할 일 없음');
    },
  );

  server.registerTool(
    'judge_talk_todo',
    {
      description:
        `기억 정리 담당 전용: get_talk_todos의 할 일 하나에 판단을 남긴다. ${TALK_TODO_VERDICTS.map((v) => `${v} ${TALK_TODO_WORDS[v]}`).join(' · ')}(useless: 일이 사라졌거나 다른 할 일·결정으로 바뀜). ` +
        'done·met은 그렇게 보여 주는 대화 번호를 log_id에 넣는다(프로그램이 그 할 일에 끝난 듯·조건 채워진 듯 표시를 남겨 비서가 확인하게 한다. met은 조건을 기다리는 할 일만). ' +
        'reason에 그렇게 본 근거를 짧게 쓰고 근거 기억 번호(#…)나 대화 번호([log #N]의 N)를 넣는다. 프로그램이 정리 보고 끝에 붙인다. 같은 할 일을 다시 판단하면 마지막 것이 남는다.',
      inputSchema: {
        id: z.number().int().describe('할 일 기억 번호'),
        verdict: z.enum(TALK_TODO_VERDICTS),
        reason: z.string().min(1).describe('그렇게 본 근거(짧게, 근거 기억·대화 번호 포함)'),
        log_id: z.number().int().optional().describe('done·met: 끝났다·조건이 채워졌다고 보여 주는 이번 정리한 대화의 번호([log #N]의 N)'),
      },
    },
    async ({ id, verdict, reason, log_id }) => {
      const r = range();
      const a = r ? handed(r).find((x) => x.id === id) : undefined;
      if (!r || !a) return fail(`#${id}은 이번 정리한 대화에 나온 열린 할 일이 아님(get_talk_todos의 번호로 판단한다)`);
      // The secretary closes it from the report by the memory or talk the run names: a reason without one leaves the secretary to look it all up again.
      if (!/\d/.test(reason)) return fail('reason에 그렇게 본 근거 기억 번호(#…)나 대화 번호([log #N]의 N)를 넣는다(비서가 그 번호로 확인하고 닫는다).');
      const marks = verdict === 'done' || verdict === 'met';
      if (marks && (log_id === undefined || log_id <= r[0] || log_id > r[1])) return fail(`${verdict}에는 그렇게 보여 주는 이번 정리한 대화(#${r[0] + 1}~#${r[1]})의 번호를 log_id에 넣는다.`);
      if (verdict === 'met' && !(a.action?.cond_kind && a.action.state === 'waiting')) return fail(`#${id}은 조건을 기다리는 할 일이 아니다(조건 ${a.action?.cond_kind ? a.action.state : '없음'}). 끝났으면 done, 아니면 waiting으로 판단한다.`);
      if (verdict === 'done') store.markActionDone(id, log_id!);
      if (verdict === 'met') store.setAction(id, { state: 'maybe_met', by: 'consolidation', logId: log_id! });
      tally?.({ talkTodos: [{ id, verdict, reason: reason.trim().slice(0, 200), ...(marks ? { logId: log_id! } : {}) }] });
      return ok(`#${id} 판단 남김: ${TALK_TODO_WORDS[verdict]}${marks ? `(대화 #${log_id}, 할 일에 표시함)` : ''}`);
    },
  );

  if (!review) return;
  // The review's problems are fixed by the run itself (memory/consolidate-review.ts): a memory it saved wrongly is taken
  // back, one it replaced wrongly made live again; a better text goes through propose_memory → judge_memory as usual.
  server.registerTool(
    'review_fix',
    {
      description:
        '기억 정리 담당 전용: 검수가 찾은 문제를 고칠 때만 쓴다. retract: 이번 정리가 저장한 틀린 기억(추천을 결정으로, 뜻 모를 조각, 중복, 사실 오류)을 거둔다(바른 글이 필요하면 propose_memory로 다시 낸다) · ' +
        'restore: 이번 정리가 잘못 대체·무효로 만든 기억(할 일 닫기 칸으로 닫은 할 일 포함)을 되살린다 · ' +
        'close: 검수 자료의 열린 할 일(O…)이 배치 대화로 끝났거나 쓸모없어졌을 때 닫는다(close_as에 갈래). 다른 기억은 건드리지 않는다.',
      inputSchema: {
        memory_id: z.number().int(),
        action: z.enum(['retract', 'restore', 'close']),
        close_as: z.enum(TODO_CLOSE_KINDS as [string, ...string[]]).optional().describe('close만: done 완료 · dropped 안 하기로 함 · merged 다른 기억에 합쳐짐'),
        reason: z.string().min(1).describe('무엇이 틀렸는지(검수 문제 번호 R…와 함께)'),
      },
    },
    async ({ memory_id, action, close_as, reason }) => {
      const problem = review.ownMemory(memory_id, action);
      if (problem) return fail(problem);
      if (action === 'close') {
        if (!close_as) return fail('close에는 close_as(done·dropped·merged)를 넣는다.');
        store.forget(memory_id, `검수로 닫음: ${reason.trim().slice(0, 200)}`, { kind: close_as as CloseKind, by: 'consolidation' });
        tally?.({ forgotten: [memory_id] });
        return ok(`할 일 #${memory_id}을 닫음(${close_as})`);
      }
      if (action === 'retract') {
        store.forget(memory_id, `검수로 거둠: ${reason.trim().slice(0, 200)}`);
        tally?.({ forgotten: [memory_id] });
        return ok(`#${memory_id}을 거둠(무효)`);
      }
      store.restoreMemory(memory_id);
      tally?.({ restored: [memory_id] });
      return ok(`#${memory_id}을 되살림`);
    },
  );
  server.registerTool(
    'answer_review',
    {
      description:
        '기억 정리 담당 전용: 검수가 돌려보낸 문제(R1…)마다 답한다. 고쳤으면 fixed true, 원문을 다시 보고 받아들이지 않으면 reason에 그 까닭(근거 대화 번호와 함께). 받아들이지 않은 문제와 까닭은 정리 보고에 붙는다. 모든 문제에 답해야 mark_consolidated(또는 get_talk_todos, 주제 요약이면 remember)가 넘어간다.',
      inputSchema: {
        answers: z
          .array(z.object({ problem: z.string().describe('문제 번호 (R1…)'), fixed: z.boolean().optional(), reason: z.string().optional().describe('받아들이지 않는 까닭') }))
          .min(1),
      },
    },
    async ({ answers }) => {
      const r = review.answer(answers.map((a) => ({ problem: a.problem, fixed: a.fixed === true ? true : undefined, reason: a.reason })));
      if ('error' in r) return fail(r.error);
      return ok(r.left.length ? `남은 문제: ${r.left.join(', ')}` : '모든 문제에 답했다 → 같은 도구(mark_consolidated·get_talk_todos, 주제 요약이면 remember)를 다시 부른다');
    },
  );
}
