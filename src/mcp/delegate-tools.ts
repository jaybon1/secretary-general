/**
 * 비서 MCP 서버의 업무 도구: 작업 공간 목록·만들기, 업무 장부(works) 만들기·읽기·고치기·목록. 비서 직접·서브에이전트·run-job·업무 세션·
 * 외부 프로그램의 업무와 그 계획 단계가 모두 works의 행이고, 업무 세션 업무는 만들 때 업무 폴더와 지시서도 만든다. 주요 현안은 works의 표시 칸이다.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { PROJECT_ROOT, WORKSPACE_ROOT } from '../core/config.ts';
import { clip, fail, ok, type ToolContext } from './tool-common.ts';
import { renderMainAgenda, WORK_EXECUTORS, WORK_STATUSES, metaOf, workNote, type Store, type WorkWithWorkspace, type Workspace } from '../store/store.ts';
import { formatLocal } from '../core/kst-time.ts';
import { afterCloseCheck, applyWorkUpdate, MAIN_AGENDA_RULE, planLines, STATUS_DESCRIBE, UPDATE_WORK_SHAPE, WORK_TERMS } from '../workspace/work-update.ts';
import { parseRules } from '../store/outward.ts';
import { ruleLine } from '../outward-gate/rules.ts';
import { runDelegateCheck } from '../workspace/delegate-check-run.ts';
import { LINK_FILE, QUICK_SPEC, REPORT_FILE, SLUG, TASK_FILE, createTaskFolder, createWorkspaceFolder, locateWorkspaceFolder, readReport, staleTemplate, writeLink } from '../workspace/workspace-create.ts';

const slug = z.string().regex(SLUG, '영문 소문자·숫자·하이픈만').max(40);

const KIND_LABEL = { quick: '공용', solo: '담당 1명', team: '팀' } as const;

const formatWorkspace = (w: Workspace & { work_count: number }) => {
  const rules = parseRules(w.outward_rules);
  return (
    `공간 #${w.id} [${KIND_LABEL[w.kind]}${w.agents ? `: ${w.agents}` : ''}] ${w.title} · 업무 ${w.work_count}건 · ${formatLocal(w.updated_at)} 사용\n` +
    `   하는 일: ${w.purpose}\n   ${w.folder}` +
    (rules.length ? `\n   바깥 일 기본값: ${rules.map(ruleLine).join(' · ')}` : '')
  );
};

/**
 * One work: `업무 #<id> [<상태>] <제목> (<조건·메모>) — <누가> · <공간> · 상위 #<id> · 주요 현안 · <시각> 갱신`, and its work folder
 * when it has one; a work done in a workspace without a work folder (the secretary, a subagent or a run-job working there)
 * shows the workspace folder, so whoever picks it up knows where to work.
 */
export function formatWork(t: WorkWithWorkspace): string {
  const ws = t.workspace_title ? `${t.workspace_title}(${t.workspace_kind ? KIND_LABEL[t.workspace_kind] : '공간'})` : '';
  const note = workNote(t);
  return (
    `업무 #${t.id} [${t.status}] ${t.title}${note ? ` (${note})` : ''} — ${t.executor ?? '묶음'}${ws ? ` · ${ws}` : ''}${t.parent_id !== null ? ` · 상위 #${t.parent_id}` : ''}` +
    `${t.main_agenda ? ' · 주요 현안' : ''} · ${formatLocal(t.updated_at)} 갱신` +
    (t.folder && t.output_dir ? `\n   ${path.join(t.folder, t.output_dir)}` : t.folder ? `\n   공간 폴더: ${t.folder}` : '')
  );
}

/** The rows under a work, indented by depth, each with its place among its siblings. */
function workTree(store: Store, id: number, depth = 1, seen = new Set<number>([id])): string[] {
  return store.childWorks(id).flatMap((c) => {
    if (seen.has(c.id)) return [];
    seen.add(c.id);
    const note = workNote(c);
    return [`${'  '.repeat(depth)}${c.position}. #${c.id} [${c.status}] ${c.title}${note ? ` (${note})` : ''} — ${c.executor ?? '묶음'}`, ...workTree(store, c.id, depth + 1, seen)];
  });
}

const STEP = z
  .object({
    title: z.string().min(1),
    goal: z.string().optional(),
    executor: z.enum(WORK_EXECUTORS).optional().describe('누가 하는지(비우면 묶음)'),
  })
  .strict();

const SESSION_ONLY = ['name', 'intent', 'out_of_scope', 'user_words', 'context', 'done_criteria', 'proof', 'risks', 'product', 'plan_first', 'lock_tests', 'brief_tags'] as const;

/** list_workspaces, create_workspace, create_work, update_work, list_works, get_work. */
export function registerDelegateTools({ server, store }: ToolContext): void {
  server.registerTool(
    'list_workspaces',
    {
      description:
        '일을 맡길 수 있는 작업 공간(공용 폴더, 담당 1명 공간, 팀 공간) 목록. 위임 계획을 세우기 전에 먼저 보고, ' +
        '하는 일이 맞는 기존 공간이 있으면 그 공간을 추천한다.',
    },
    async () => {
      const rows = store.listWorkspaces();
      return ok(rows.length ? rows.map(formatWorkspace).join('\n') : '작업 공간 없음 (공용 폴더는 첫 간단 업무 때 자동으로 생김)');
    },
  );

  server.registerTool(
    'create_workspace',
    {
      description:
        '새 작업 공간(폴더)을 만든다: 운영 규칙(AGENTS.md, CLAUDE.md는 이를 불러오기만 함)과, 팀이면 역할별 에이전트 정의(.claude/agents/). ' +
        '맞는 기존 공간이 없고, 새 공간 계획이 파고들기(plan-grill)로 정해졌을 때만 호출한다. 간단한 일은 create_work의 quick을 쓴다. ' +
        '폴더는 기본적으로 비서 폴더 옆 workspaces 폴더에 <name>-<YYYYMMDD>로 생긴다.',
      inputSchema: {
        kind: z.enum(['solo', 'team']).describe('solo 담당 1명 · team 역할별 팀'),
        name: slug.describe('폴더 이름에 쓰일 공간 이름 (예: web-team)'),
        title: z.string().min(1).describe('공간 이름 (한국어, 예: 웹페이지 제작팀)'),
        purpose: z.string().min(1).describe('이 공간이 맡는 일의 종류. 나중에 비슷한 일을 이 공간에 맡길지 판단하는 기준이 된다'),
        context: z.string().optional().describe('이 공간의 모든 업무에 공통으로 필요한 맥락 (선택)'),
        code: z.boolean().optional().describe('코드를 만드는 공간이면 true: 운영 규칙에 "코드를 쓸 때" 항목이 들어간다 (계획에 적어 파고들기로 정한다)'),
        scale: z
          .enum(['small', 'medium', 'large'])
          .optional()
          .describe('code: true일 때만. small(기본, 하루~며칠) · medium(몇 주, verify·영향 범위·로컬 브랜치) · large(몇 달, + 용어 문서·스펙 도구·worktree). 계획에 적어 파고들기로 정한다'),
        verify: z.array(z.string().min(1)).optional().describe('업무마다 보고 전에 돌릴 검증 명령 (예: npm test). 아직 모르면 생략'),
        agents: z
          .array(
            z.object({
              name: slug.describe('역할 id (예: designer)'),
              description: z.string().min(1).describe('팀장이 언제 이 역할에 맡기면 되는지'),
              prompt: z.string().min(1).describe('이 역할의 지시문'),
              model: z.string().optional().describe('sonnet · opus · haiku (생략하면 세션 모델)'),
              effort: z.string().optional().describe('low · medium · high · xhigh · max (기준: sonnet high, opus medium, 추론이 깊은 일은 opus high)'),
              tools: z.array(z.string()).optional().describe('허용 도구 (생략하면 전부)'),
            }),
          )
          .optional()
          .describe('team일 때만 (하나 이상)'),
        parent_dir: z.string().optional().describe('사용자가 위치를 직접 지정했을 때만. 절대 경로'),
      },
    },
    async ({ kind, name, title, purpose, context, code, scale, verify, agents, parent_dir }) => {
      const stale = staleTemplate();
      if (stale) throw new Error(stale.replace('공간 AGENTS.md를 옛 글로 쓰지 않았어요', '새 공간을 옛 규칙으로 만들지 않았어요'));
      const spec = { kind, name, title, purpose, context, code, scale, verify, agents, parentDir: parent_dir };
      const ws = createWorkspaceFolder(spec);
      const w = store.createWorkspace({ kind, name, title, purpose, folder: ws.folder, agents: (agents ?? []).map((a) => a.name) });
      return ok(`공간 #${w.id} 생성: ${ws.folder}\n만든 파일: ${ws.files.join(', ')}\n다음: create_work로 이 공간에 업무를 맡긴다.`);
    },
  );

  server.registerTool(
    'create_work',
    {
      description:
        '업무 장부(works)에 업무 하나를 만든다. 누가 하든(비서·서브에이전트·run-job·업무 세션·외부 프로그램, 비우면 여러 업무를 묶는 행) 업무 하나가 한 행이고, ' +
        '계획의 단계는 그 아래 행이다: steps로 단계 목록을 한꺼번에 만들거나 parent_id로 한 단계를 넣는다(position을 주면 그 자리에 끼우고 뒤 단계를 민다). ' +
        '업무 세션에 맡기는 업무는 workspace_id(기존 공간) 또는 quick=true(공용 폴더)와 name·goal·done_criteria·proof를 함께 주면 업무 폴더(product가 있으면 output/records/<product>/<YYYYMMDD>-<name>/, 없으면 output/research/<YYYYMMDD>-<name>/)와 지시서(TASK.md)를 만든다. ' +
        '비서·서브에이전트·run-job이 공간에서 하는 일은 executor와 workspace_id만 주면 업무 폴더·지시서 없이 그 공간을 기록한다. ' +
        '계획에 이미 있는 단계에 업무 폴더를 붙일 때는 for_step에 그 업무 번호를 준다(새 행을 만들지 않는다). ' +
        '맡기는 일은 계획이 파고들기(plan-grill)로 정해진 뒤에 만든다. 업무 세션 업무는 결과 끝에 붙는 지시서 대조(delegate-check brief)를 보고 TASK.md를 고친 뒤 그 공간 폴더에서 시작하고 update_work로 기록한다. ' +
        WORK_TERMS,
      inputSchema: {
        title: z.string().min(1).describe('업무 제목 (한국어)'),
        goal: z.string().optional().describe('무엇을 왜 하는지. 업무 세션이면 필수: 담당자가 이것만 읽고 시작할 수 있게'),
        executor: z.enum(WORK_EXECUTORS).optional().describe('누가 하는지. 비우면 여러 업무를 묶는 행(workspace_id나 quick을 주면 업무 세션). 비서·서브에이전트·run-job에 workspace_id를 주면 그 공간에서 하는 일로 기록만 한다'),
        status: z.enum(WORK_STATUSES).optional().describe(`처음 상태(기본 할 일). ${STATUS_DESCRIBE}`),
        condition: z.string().optional().describe('status가 미룸이면 필수: 다시 꺼낼 조건'),
        parent_id: z.number().int().optional().describe('이 업무가 어느 목표(상위 업무)의 일부인지. 어느 공간에서 하는지는 parent가 아니라 workspace가 맡는다'),
        position: z.number().int().min(1).optional().describe('형제 가운데 몇 번째(1부터). 비우면 맨 뒤'),
        steps: z.array(STEP).optional().describe('이 업무 아래 계획 단계 목록(순서대로). 대화·기억에는 단계 순서 대신 돌려받은 업무 번호를 적는다'),
        main_agenda: z.boolean().optional().describe(`true면 주요 현안에 올린다. ${MAIN_AGENDA_RULE}`),
        note: z.string().optional().describe('주요 현안 줄 괄호에 보일 짧은 메모(meta.note)'),
        meta: z.record(z.string(), z.unknown()).optional().describe('실행 정보(공급자·모델·사용량 등) JSON'),
        source_log_id: z.number().int().optional().describe('근거가 된 대화 로그 id'),
        for_step: z.number().int().optional().describe('계획에 이미 있는 단계(업무 번호)에 업무 폴더를 붙일 때 그 번호'),
        workspace_id: z
          .number()
          .int()
          .optional()
          .describe('일하는 공간 id (list_workspaces). executor가 비었거나 업무 세션이면 그 공간에 업무 폴더와 지시서를 만들어 맡기고, 비서·서브에이전트·run-job이면 업무 폴더·지시서 없이 공간만 기록한다'),
        quick: z.boolean().optional().describe('간단한 일을 공용 폴더의 업무 세션에 맡길 때 true (업무 세션 전용)'),
        name: slug.optional().describe('업무 세션: 업무 이름 (결과 폴더 이름에 쓰임, 예: cafe-intro-page)'),
        intent: z.string().optional().describe('업무 세션: 의도: 사용자가 왜 이 일을 하려는지, 결과를 어디에 쓰려는지 (지시서 "의도" 칸. 비우면 delegate-check brief가 알린다)'),
        out_of_scope: z.array(z.string().min(1)).optional().describe('업무 세션: 범위 밖: 이번에 하지 않을 것 1~3줄 (지시서 "범위 밖" 칸)'),
        user_words: z.string().optional().describe('업무 세션: 사용자 원문: 요청한 말 그대로와 대화 번호(#번호), 요약하지 않는다 (지시서 "사용자 원문" 칸). 개인정보를 넣으면 안 되는 공급자면 그 업무에 필요한 말만'),
        context: z.string().optional().describe('업무 세션: 담당자에게 필요한 기억 몇 줄만 (사용자 선호, 관련 결정 등)'),
        done_criteria: z.array(z.string().min(1)).optional().describe('업무 세션이면 필수: 완료 기준 목록'),
        proof: z.array(z.string().min(1)).optional().describe('업무 세션이면 필수: 완료 확인 방법: 무엇을 실행하면 무엇이 보여야 끝인지 (예: "npm test가 통과", "final.mp4가 60초 이하")'),
        risks: z.array(z.string().min(1)).optional().describe('업무 세션: 알려진 위험 (선택)'),
        product: slug.optional().describe('업무 세션: 이 업무가 만들거나 고치는 제품 이름 (본체는 output/products/<product>/). 제품이 아닌 실험·조사면 비운다'),
        plan_first: z.boolean().optional().describe('업무 세션: true면 plan.md를 쓰고 [질문] 계획 승인으로 멈춘다 (새 공간의 첫 업무, 코드 공간에서 기존 코드를 여러 파일 고치는 업무)'),
        lock_tests: z.boolean().optional().describe('업무 세션: true면 테스트 파일 수정을 막는다. start-worker.ps1에 -LockTests도 준다'),
        brief_tags: z.array(z.string().min(1)).optional().describe('업무 세션: 결과에 붙는 지시서 대조에 쓸 기억 태그(공간 주제 태그, 업무 태그). 비우면 업무 제목으로 찾는다'),
      },
    },
    async (a) => {
      if (a.workspace_id !== undefined && a.quick) throw new Error('workspace_id와 quick 중 하나만 지정하세요.');
      // Another executor (the secretary itself, a subagent, run-job) may work in a workspace too: the row keeps which one, without a work folder or brief.
      const otherExecutor = !!a.executor && a.executor !== '업무 세션';
      if (otherExecutor && a.quick) throw new Error(`quick은 업무 세션의 업무예요(executor ${a.executor}와 함께 쓸 수 없어요). 공간을 기록하려면 workspace_id를 주세요.`);
      const session = !otherExecutor && (a.workspace_id !== undefined || !!a.quick);
      if (a.for_step !== undefined && !session) throw new Error('for_step은 업무 세션의 업무 폴더를 붙일 때만 써요: workspace_id 또는 quick을 함께 주세요(executor는 비우거나 업무 세션).');
      const meta = a.note ? { ...(a.meta ?? {}), note: a.note } : a.meta;
      if (!session) {
        for (const k of SESSION_ONLY) if (a[k] !== undefined) throw new Error(`${k}는 업무 세션에 맡길 때(workspace_id 또는 quick, executor는 비우거나 업무 세션)만 써요.`);
        const space = a.workspace_id !== undefined ? store.getWorkspace(a.workspace_id) : undefined;
        if (a.workspace_id !== undefined && !space) throw new Error(`공간 #${a.workspace_id} 없음`);
        if (space?.archived_at) throw new Error(`공간 #${space.id}은 보관된 공간이에요. list_workspaces에서 맞는 공간을 고르세요.`);
        const made = store.createWork(
          { title: a.title, goal: a.goal, executor: a.executor ?? null, workspaceId: space?.id ?? null, status: a.status, condition: a.condition, parentId: a.parent_id, position: a.position, mainAgenda: a.main_agenda, meta, sourceLogId: a.source_log_id },
          { steps: a.steps },
        );
        // A step put into a plan is the plan made again: the plan's remaining works are shown whole.
        const plan = a.parent_id !== undefined ? ['계획의 남은 업무:', ...planLines(store, made.work.id)] : [];
        return ok([formatWork(made.work), ...made.steps.map((s) => `  ${s.position}. #${s.id} [${s.status}] ${s.title} — ${s.executor ?? '묶음'}`), ...plan].join('\n'));
      }
      if (!a.name || !a.goal?.trim() || !a.done_criteria?.length || !a.proof?.length) throw new Error('업무 세션 업무에는 name·goal·done_criteria·proof가 필요해요.');
      if (a.steps?.length && a.for_step !== undefined) throw new Error('for_step과 steps는 함께 쓸 수 없어요.');
      const step = a.for_step !== undefined ? store.getWork(a.for_step) : undefined;
      if (a.for_step !== undefined) {
        if (!step) throw new Error(`업무 #${a.for_step} 없음`);
        if (step.output_dir) throw new Error(`업무 #${step.id}에는 이미 업무 폴더가 있어요: ${step.output_dir}`);
        if (step.status === '완료' || step.status === '취소') throw new Error(`업무 #${step.id}은 이미 ${step.status}예요.`);
      }
      let w = a.workspace_id !== undefined ? store.getWorkspace(a.workspace_id) : store.quickWorkspace();
      if (!w && a.quick) {
        const ws = createWorkspaceFolder(QUICK_SPEC);
        w = store.createWorkspace({ ...QUICK_SPEC, folder: ws.folder, agents: [] });
      }
      if (!w) throw new Error(`공간 #${a.workspace_id} 없음`);
      if (w.archived_at) throw new Error(`공간 #${w.id}은 보관된 공간이에요. list_workspaces에서 맞는 공간을 고르세요.`);
      if (!fs.existsSync(w.folder)) {
        // Recorded on another computer or before the secretary moved.
        const found = locateWorkspaceFolder(w.folder) ?? (w.kind === 'quick' ? createWorkspaceFolder(QUICK_SPEC).folder : null);
        if (!found) throw new Error(`공간 #${w.id} 폴더를 찾지 못했어요: ${w.folder}. 폴더를 이 컴퓨터의 ${WORKSPACE_ROOT}로 옮기거나 새 공간을 만드세요.`);
        w = store.moveWorkspace(w.id, found);
      }
      // The workspace's tools find this secretary in its secretary-link.local.json: written or put right before each work.
      const linked = writeLink(w.folder, PROJECT_ROOT);
      const tf = createTaskFolder(w.folder, {
        name: a.name, title: a.title, goal: a.goal, intent: a.intent, outOfScope: a.out_of_scope, userWords: a.user_words, context: a.context, doneCriteria: a.done_criteria, proof: a.proof,
        risks: a.risks, product: a.product, planFirst: a.plan_first, lockTests: a.lock_tests,
      });
      const fields = { executor: '업무 세션' as const, workspaceId: w.id, name: a.name, outputDir: tf.outputDir };
      const t = step
        ? store.updateWork(step.id, { ...fields, title: a.title, goal: a.goal, mainAgenda: a.main_agenda, meta, sourceLogId: a.source_log_id })!
        : store.createWork(
            { ...fields, title: a.title, goal: a.goal, status: a.status, condition: a.condition, parentId: a.parent_id, position: a.position, mainAgenda: a.main_agenda, meta, sourceLogId: a.source_log_id },
            { steps: a.steps },
          ).work;
      // The brief check on the TASK.md just written, attached so it runs for every work (the skill: read the table, fix TASK.md).
      const briefCheck = runDelegateCheck(['brief', path.join(w.folder, tf.outputDir, TASK_FILE), ...(a.brief_tags?.length ? a.brief_tags.flatMap((t) => ['--tag', t]) : ['--query', a.title])]);
      return ok(
        [
          `업무 #${t.id} 준비됨 — 공간 #${w.id} ${w.title}${step ? ' (계획 단계에 업무 폴더를 붙임)' : ''}`,
          `공간 폴더(세션 cwd): ${w.folder}`,
          `업무 폴더: ${tf.outputDir}/ (지시서 ${TASK_FILE})`,
          ...(a.product ? [`제품 폴더: output/products/${a.product}/`] : []),
          ...(staleTemplate() ? [`주의: ${staleTemplate()}`] : []),
          ...(linked ? [`비서 위치 파일:${LINK_FILE}을 이 비서로 새로 썼다(공간 도구가 비서의 진입점 폴더(bin)를 찾는 파일, .gitignore에 넣음).`] : []),
          `세션 지시 예: "${tf.outputDir}/${TASK_FILE}의 업무를 이 폴더의 AGENTS.md 규칙대로 수행하고, 끝나면 같은 폴더에 ${REPORT_FILE}를 써라."`,
          '다음: 업무 세션을 시작하고, update_work로 status=진행과 session_ref를 기록한다.',
          ...(a.lock_tests ? ['테스트 잠금: start-worker.ps1에 -LockTests를 준다.'] : []),
          ...(briefCheck !== null ? [`--- 지시서 대조 (delegate-check brief) ---\n${briefCheck}`] : []),
        ].join('\n'),
      );
    },
  );

  server.registerTool(
    'update_work',
    {
      description:
        '업무 장부의 업무 하나를 고친다(준 칸만). 시작하면 진행(+session_ref), 업무 세션이 [질문]으로 멈추면 사용자 차례, 답이나 새 지시를 보내 다시 일하면 진행, ' +
        '미루면 미룸(+condition), 끝나면 비서가 보고를 확인한 뒤 완료(+evidence, result 요약), 그만두면 취소(+evidence). 실패·보고 도착·반복 업무 회차는 상태가 아니라 event로 남긴다. ' +
        '보고를 전하는 턴에는 이 도구 대신 compose_answer의 memory task로 같은 입력을 넣는다(맡긴 업무의 완료는 그 보고의 relay와 함께일 때만 받는다). ' +
        '묶음 행(executor가 빈 행)은 사용자 차례로 바꾸지 않는다(거절된다): 기다리는 답이나 일은 하위 업무로 두고 그 하위를 사용자 차례로 한다. ' +
        '하위를 닫아 상위의 하위가 모두 끝나면 그 상위가 이 턴의 마감 도구 처리할 것에 오르고, 상위 상태를 고치거나(update) 그대로 둘 까닭(keep)을 적어야 통과한다. ' +
        `parent_id·position으로 옮기거나 단계 순서를 바꾼다. ${MAIN_AGENDA_RULE}(main_agenda). ${WORK_TERMS}`,
      inputSchema: UPDATE_WORK_SHAPE,
    },
    async (a) => {
      const t = applyWorkUpdate(store, a);
      if (!t) return fail(`업무 #${a.id} 없음`);
      const check = afterCloseCheck(store, t);
      // Moved within its plan (or to another): the plan made again, its remaining works shown whole.
      const plan = a.parent_id !== undefined || a.position !== undefined ? ['계획의 남은 업무:', ...planLines(store, t.id)] : [];
      return ok([formatWork(t), ...(check ? [check] : []), ...plan].join('\n'));
    },
  );

  server.registerTool(
    'list_works',
    {
      description:
        '업무 장부의 업무 목록 (최근 갱신 순). "그 업무 어떻게 됐어?" 같은 질문에 먼저 쓴다. main_agenda=true면 주요 현안(세션 시작 때 이미 주입되므로 보통은 불필요). ' +
        `open=true면 끝나지 않은 업무만, parent_id면 그 업무 바로 아래 단계만. ${WORK_TERMS}`,
      inputSchema: {
        status: z.enum(WORK_STATUSES).optional(),
        open: z.boolean().optional().describe('true 끝나지 않은 업무만 · false 완료·취소만'),
        main_agenda: z.boolean().optional().describe('true면 주요 현안만'),
        workspace_id: z.number().int().optional(),
        parent_id: z.number().int().optional().describe('이 업무 바로 아래 단계만'),
        executor: z.enum(WORK_EXECUTORS).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
    },
    async ({ status, open, main_agenda, workspace_id, parent_id, executor, limit }) => {
      if (main_agenda && [status, open, workspace_id, parent_id, executor].every((x) => x === undefined)) {
        const rows = store.mainAgenda();
        return ok(rows.length ? renderMainAgenda(rows) : '(주요 현안이 비어 있음)');
      }
      const rows = store.listWorks({ status, open, mainAgenda: main_agenda, workspaceId: workspace_id, parentId: parent_id, executor, limit });
      return ok(rows.length ? rows.map(formatWork).join('\n') : '해당하는 업무 없음');
    },
  );

  server.registerTool(
    'get_work',
    {
      description: `업무 하나의 상세(상위 업무, 하위 단계 트리, 최근 이력)와, 업무 세션 업무면 담당자가 쓴 보고서(${REPORT_FILE})와 그 보고 대조(delegate-check report: 지웠다는 주장과 실제, 없는 경로, 남은 임시 폴더)를 가져온다. 업무 세션이 끝났다고 알려 오면 이걸로 결과를 확인한다.`,
      inputSchema: { id: z.number().int() },
    },
    async ({ id }) => {
      const t = store.getWork(id);
      if (!t) return fail(`업무 #${id} 없음`);
      const up = store.ancestorWorks(id);
      const tree = workTree(store, id);
      const events = store.workEvents(id, 10);
      const meta = metaOf(t);
      // Recorded before the workspace folder moved; create_work updates the record, this only reads.
      const space = t.folder ? (locateWorkspaceFolder(t.folder) ?? t.folder) : null;
      const report = space && t.output_dir ? readReport(space, t.output_dir) : null;
      // The report check, attached so it runs for every report (the skill: open what it caught before relaying).
      const outDir = space && t.output_dir ? path.join(space, t.output_dir) : null;
      const reportCheck = report && outDir ? runDelegateCheck(['report', path.join(outDir, REPORT_FILE), '--root', outDir]) : null;
      return ok(
        [
          formatWork(t),
          up.length ? `상위: ${up.map((u) => `#${u.id}(${u.title})`).join(' ← ')}` : null,
          t.goal ? `목표: ${t.goal}` : null,
          t.defer_condition ? `미룸 조건: ${t.defer_condition}` : null,
          t.evidence ? `근거: ${t.evidence}` : null,
          t.session_ref ? `세션: ${t.session_ref}` : null,
          t.result ? `결과 기록: ${t.result}` : null,
          Object.keys(meta).length ? `meta: ${JSON.stringify(meta)}` : null,
          tree.length ? `하위 단계:\n${tree.join('\n')}` : null,
          events.length
            ? `이력(최근 ${events.length}개):\n${events.map((e) => `  ${formatLocal(e.created_at)} ${e.kind}${e.status ? ` ${e.status}` : ''}${e.text ? `: ${clip(e.text, 120)}` : ''} (${e.actor}${e.handled_at ? '' : ', 처리 전'}${e.source_log_id ? `, #${e.source_log_id}` : ''})`).join('\n')}`
            : null,
          t.output_dir ? (report ? `--- ${REPORT_FILE} ---\n${clip(report, 6000)}` : `(${REPORT_FILE} 아직 없음)`) : null,
          reportCheck !== null ? `--- 보고 대조 (delegate-check report) ---\n${reportCheck}` : null,
        ]
          .filter(Boolean)
          .join('\n'),
      );
    },
  );
}
