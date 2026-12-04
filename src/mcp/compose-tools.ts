/**
 * 마감 도구 compose_answer(기능 answer-compose): 비서가 할 일을 마친 뒤 답의 내용을 답 파일(answer-compose/answer-file.ts)에 쓰고 그 경로로 부르면 검사해 통과·거절(문제마다 돌아갈 곳),
 * 알림, 재검토 항목, 프로그램이 정한 값을 돌려준다(answer-compose/compose.ts). 초안은 주지 않는다: 비서가 재검토한 뒤 JSON을 보고
 * 답을 직접 쓰고, Stop 훅이 그 답을 통과한 JSON과 대조한다.
 */
import { composeWithMemory } from '../answer-compose/compose.ts';
import { z } from 'zod';
import { COMPOSE_SHAPE } from '../answer-compose/schema.ts';
import { ensureAnswersDir, readAnswerFile, removeOldAnswerFiles, ANSWER_FILE_DAYS } from '../answer-compose/answer-file.ts';
import { TOOL } from '../core/names.ts';
import { sessionOfProcess } from '../core/claude-sessions.ts';
import { fail, ok, type ToolContext } from './tool-common.ts';
import { nearTodoBlock, nearTodoLines, NEAR_SEARCH_MS } from '../answer-compose/near-todos.ts';
import { semanticClient, semanticReady } from '../semantic-search/client.ts';

export function registerComposeTools(ctx: ToolContext): void {
  ensureAnswersDir();
  ctx.server.registerTool(
    TOOL.composeAnswer,
    {
      description:
        '비서 답의 마감 도구. 할 일을 마친 뒤 답의 내용을 JSON 파일(턴 안내가 알려 준 ~/.secretary/<비서 번호>/answers/<턴 id>.json, 모양은 file_shape 항목의 설명)에 Write로 쓰고 file에 그 경로를 넣어 부르면 프로그램이 검사해 통과·거절을 돌려준다(초안은 주지 않는다). 항목을 도구 입력에 바로 넣지 않는다: 거절될 때마다 답 전체를 다시 보내면 대화가 그만큼 커지기 때문이다. ' +
        `거절되면 걸린 항목만 Edit로 고치고(파일 전체를 다시 쓰지 않는다) 같은 file로 다시 부른다. 파일은 ${ANSWER_FILE_DAYS}일 뒤 프로그램이 지운다. ` +
        '거절되면 문제마다 적힌 돌아갈 곳대로 한다: JSON(항목만 고침) · 확인(파일·기록을 열어 보고 다시 채움) · 실행(도구로 실제 처리하고 다시 채움) · 턴 처음(질문을 다시 읽음). 같은 문제가 3번 연속 걸리면 고치기를 멈추고 질문 하나로 사용자에게 묻는다. ' +
        '통과하면 알림·재검토 항목으로 JSON에 빠진 것·틀린 것이 없는지 비판적으로 다시 보고(고칠 것이 있으면 고쳐 다시 부름), 그 JSON과 돌려받은 프로그램 값(질문 알파벳·남은 질문 단계·다른 PC 경로·폰 링크)을 보고 사람이 읽는 마크다운 답을 직접 쓴다. Stop 훅이 그 답을 통과한 JSON과 대조한다(질문 알파벳·선택지·추천 근거 줄·비서 판단 줄·다음 행동 단계). 같은 턴에 다시 통과하면 앞 통과에서 바뀐 값·새 알림·새 근거만 돌려준다(나머지는 앞 통과 그대로). ' +
        '증거는 항목으로 낸다. 출처는 번호로 단다: 프로그램이 이 대화(압축 뒤)에서 연 것에 붙인 번호({ "seen": "t3" }, 줄 범위는 그 번호가 보여 준 줄 안), 기억·대화 번호, 사용자 말. 번호는 도구 결과마다 훅이 붙이는 [출처 t3](그 앞에 온 안내·알림의 번호도 함께)에서 고른다. 출처 문제로 거절되면 이 턴 번호 목록이 온다(훅이 없는 도구는 그 목록에서 고른다). ' +
        '주장마다 아는 방법을 단다: checked는 sources, unchecked(확인 안 됨)는 unable(못 본 자료와 못 연 이유 갈래: 열 수 있는 자료면 거절), guess(짐작)는 no_source(확인할 자료가 원래 없는 까닭). 문단·목록·표 칸·continuing·background·선택지 details·long_term이 같은 검사를 거치고, 지금 상태를 말하는 글은 sure를 단다. ' +
        '보고를 받은 턴은 relay가 필수다: checked는 비서가 열어 본 자리만(출처가 보고뿐이면 거절), 보고만 근거인 것은 reported("보고에 따르면"), 못 본 것은 unchecked(못 본 자료·이유). 보고 질문의 judgment는 text와 sources. conclusion은 support에 기대는 항목 번호("s1.2"·"r1.c1"·"d1", 섹션 자리는 1부터 센다)를 적는다(가리킬 것이 없는 답만 비움). ' +
        '답 속 커밋 해시는 이 대화 도구 출력에, push했다는 말은 git push 실행 기록이 있어야 한다. 사용자 말이 있는 턴은 user_words(저장한 기억 번호, 또는 저장 안 함 까닭)가, 날짜 표현이 있으면 calendar도 필수다. review에는 프로그램이 볼 수 없는 것을 참/거짓과 한 줄 이유로 적는다. turn은 이번 턴 id만 받는다. ' +
        '턴 안내에 "처리할 것" 목록이 있으면 handled에 번호마다 처리를 적는다(do: 목록이 그 항목에 적은 것, 나중·맞음·그대로는 why, 사용자 답은 saved나 not_saved). 프로그램이 이 턴 도구 기록·DB와 대조한다(닫았다는 할 일이 아직 열려 있으면 거절 등). ' +
        '턴 안내에 "열린 질문" 목록이 있으면 이 답에서 같은 알파벳으로 다시 묻지 않는 질문마다 open_questions에 판단을 적는다: keep(아직 답을 기다림, why에 까닭) · close(필요 없어짐·말로 답을 받음) · defer(지금 일과 이어지지 않아 나중에 다시 물음: condition에 다시 물을 조건 글, 프로그램이 질문을 닫고 비서 할 일로 남긴다). 빠지면 거절된다. keep한 것만 남은 질문 단계에 오른다. ' +
        '이 턴의 기억 처리(remember·forget·주요 현안·실수·할 일 다시 볼 날·표시 되돌림·알림 확인·업무 상태)는 memory 항목에 key를 붙여 넣으면 부를 때 바로 실행된다(입력은 그 도구와 같고 검사도 같다). 하나가 실패하면 그것만 거절되고 나머지는 실행된다. 다시 부를 때 같은 key·같은 내용은 건너뛰고, 바뀐 내용은 그 key가 한 것만 고쳐 쓰고, 빠진 key는 무른다. handled의 saved와 처리에는 기억 번호 대신 그 key를 쓴다(사용자 답에서 온 결정은 quote를 비우면 그 사용자 말 줄로 채운다). 캘린더는 따로 부르고 done·user_words.calendar로 적는다. ' +
        '업무 장부와 맞춘다: next의 기다리기(wait.work)와 비서가 이어서 할 단계(kind continue, work)에는 열린 업무 번호를 단다(없으면 create_work로 먼저 적는다). 서브에이전트·run-job·업무 세션 보고를 전하면 relay.work와 같은 호출의 memory task(보고 이력·상태)로 그 업무를 고치고, 맡긴 업무의 완료는 그 relay와 함께일 때만 받는다. ' +
        '짧은 답도 파일로 이 도구를 거친다: conclusion, next, review.answers_question(사용자 말이 있으면 user_words)만 채우면 된다.',
      inputSchema: {
        file: z.string().min(1).describe('답 JSON 파일의 경로(턴 안내가 알려 준 것)'),
        file_shape: z.object(COMPOSE_SHAPE).strict().optional().describe('설명용 항목이라 채우지 않는다: 파일에 쓸 JSON의 모양'),
      },
    },
    async (args: { file: string; file_shape?: unknown }) => {
      if (args.file_shape !== undefined) return fail(`[${TOOL.composeAnswer}] file_shape는 설명용 항목이다. 그 내용을 답 파일에 쓰고 file만 넣어 다시 부른다.`);
      removeOldAnswerFiles();
      const read = readAnswerFile(args.file);
      if ('refused' in read) return fail(`[${TOOL.composeAnswer}] ${read.refused}`);
      // The calling session is the Claude process that started this server; another CLI's parent gives none.
      const r = await composeWithMemory(ctx.store, read.input, { session: () => sessionOfProcess(process.ppid) });
      if (!r.ok) return fail(r.text);
      // Open to-dos close in meaning to what this turn saved: told, never refused, only when the search server is up already.
      const near = r.saved.length && semanticReady() ? await nearTodoLines(ctx.store, r.saved, semanticClient(NEAR_SEARCH_MS, '마감 도구 가까운 할 일')) : [];
      return ok([r.text, nearTodoBlock(near)].filter(Boolean).join('\n'));
    },
  );
}
