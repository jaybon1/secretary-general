/**
 * 비서 MCP 도구 outward_gate(기능 'outward-gate', 사용자 결정 2026-12-01): 바깥 일 멈춤 장치의 한 번 허용·규칙·지금 업무 알리기.
 *
 * - allow_once: 훅이 막은 바깥 일에 사용자가 하라고 답하면, 비서가 그 사용자 말을 그대로 인용하고 업무 번호·갈래·대상을 넣어 부른다.
 *   프로그램이 최근 사용자 말(이 세션의 이번 턴 말, 대화 기록 파일, 저장된 대화)에 그 인용이 글자 그대로 있는지 확인한 뒤, 그 업무의 맞는
 *   다음 한 번만 통과시킨다(ALLOW_MINUTES 안). 업무 세션·run-job이 막혔을 때 그 업무 번호로 허용하면 그 세션의 다음 한 번이 통과한다.
 *   remember(work·workspace)를 주면 한 번 허용 대신 "다음부터 이 대상은 바로" 규칙을 업무 행이나 공간 기본값에 적는다.
 * - set_rule·remove_rule: 규칙을 적거나 뺀다(scope work·workspace). 풀어 주는 쪽(바로 적기, 멈춤 빼기)은 사용자 말 인용이 있어야 한다.
 * - show: 그 업무에서 규칙을 찾는 자리마다의 규칙과 남은 한 번 허용.
 * - focus: 비서가 직접 하는 업무에서 바깥 일을 하기 전에, 이 비서 세션(서브에이전트 포함)이 지금 하는 업무를 알린다. 훅은 이것으로 규칙을 찾는다.
 * 허용·규칙 바꿈은 그 업무의 work_events에 '바깥 일'로 남는다. 업무 세션의 기억 서버(--readonly)에는 이 도구가 없다.
 */
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { fail, ok, type ToolContext } from './tool-common.ts';
import type { Store } from '../store/store.ts';
import { OUTWARD_KINDS, OUTWARD_MODES, addPass, openPasses, putRule, rulesAt, type OutwardKind, type OutwardMode, type RulePlace } from '../store/outward.ts';
import { normalizeTarget, ruleLine } from '../outward-gate/rules.ts';
import { FOCUS_PREFIX, placesOf } from '../outward-gate/gate.ts';
import { quoteLine } from '../memory/source-quote.ts';
import { liveOpenTurn } from '../answer-compose/turns.ts';
import { personText, promptSource } from '../core/prompt-sender.ts';
import { sessionOfProcess } from '../core/claude-sessions.ts';
import { findTranscript, isTypedPrompt, parseLines, tailLines, blocks } from '../core/transcript.ts';
import { TOOL } from '../core/names.ts';

/** How long a one-time allowance waits for its action. */
export const ALLOW_MINUTES = 60;
/** How far back the user's words are looked in: this many of the session's last messages, this many hours. */
const WORDS_LAST = 6;
const WORDS_HOURS = 3;

export const OUTWARD_SHAPE = {
  action: z.enum(['allow_once', 'set_rule', 'remove_rule', 'show', 'focus']).describe('allow_once 한 번 허용 · set_rule 규칙 적기 · remove_rule 규칙 빼기 · show 규칙 보기 · focus 이 비서 세션의 지금 업무 알리기'),
  work_id: z.number().int().describe('업무 번호(works id). 막힌 안내에 나온 업무, 규칙을 정한 업무'),
  kind: z.enum(OUTWARD_KINDS).optional().describe('갈래: 보내기(메일·메시지) · 게시(SNS·사이트 글) · 올리기(git push·파일 업로드) · 지우기(바깥 서비스의 것) · 결제'),
  target: z.string().optional().describe('대상: 받는 주소(또는 @도메인), 저장소(github.com/<주인>/<저장소>), 도메인. 비우면 그 갈래 전체'),
  quote: z.string().optional().describe('사용자가 하라고 한 말 그대로(짧게, 원문에서 글자 그대로). allow_once·바로 규칙·규칙 빼기에 필수'),
  remember: z.enum(['work', 'workspace']).optional().describe('allow_once와 함께: 한 번 허용 대신 "다음부터 이 대상은 바로"를 이 업무(work)나 그 공간 기본값(workspace)에 적는다'),
  scope: z.enum(['work', 'workspace']).optional().describe('set_rule·remove_rule: 이 업무 행(기본)이나 그 업무의 공간 기본값'),
  mode: z.enum(OUTWARD_MODES).optional().describe('set_rule: 바로 · 멈춤'),
  source_log_id: z.number().int().optional().describe('근거가 된 대화 로그 id'),
};
const SHAPE = z.object(OUTWARD_SHAPE);
export type OutwardInput = z.infer<typeof SHAPE>;

export interface OutwardContext {
  /** The calling session ('' when unknown: another CLI). */
  sessionId: string;
  /** The user's recent words in that session, newest last. */
  words: string[];
  now?: number;
}

/** The user's last words in a session: the open turn's, its transcript's typed prompts and the logged ones, each kept once. */
export function recentUserWords(store: Store, sessionId: string, now = Date.now(), configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')): string[] {
  if (!sessionId) return [];
  const out: string[] = [];
  const turn = liveOpenTurn(store, sessionId, now);
  out.push(...(turn?.said ?? []));
  try {
    const file = turn?.transcriptPath ?? findTranscript(path.join(configDir, 'projects'), sessionId);
    if (file) {
      const prompts = parseLines(tailLines(file)).filter(isTypedPrompt);
      for (const p of prompts.slice(-WORDS_LAST)) {
        const text = blocks(p.message?.content).map((b) => (b.type === 'text' ? (b.text ?? '') : '')).join('\n');
        if (promptSource(text) !== 'machine') out.push(personText(text));
      }
    }
  } catch {
    // No transcript to read: the other places still count.
  }
  const since = now - WORDS_HOURS * 3600_000;
  for (const r of store.sessionTail(sessionId, WORDS_LAST, 'user')) if (Date.parse(r.created_at) >= since && promptSource(r.content) !== 'machine') out.push(personText(r.content));
  return [...new Set(out.map((w) => w.trim()).filter(Boolean))];
}

/** Why a quote cannot be taken ('' when it stands word for word in one of the words). */
function quoteProblem(quote: string | undefined, c: OutwardContext): string {
  const q = (quote ?? '').trim();
  if (!q) return '사용자가 하라고 한 말(quote)이 필요해요. 사용자 말을 원문에서 글자 그대로 짧게 넣어요.';
  if (q.length > 200) return 'quote가 너무 길어요(200자 안). 하라고 한 부분만 넣어요.';
  if (!c.sessionId) return '이 세션을 알 수 없어 사용자 말을 확인하지 못했어요(훅이 없는 도구). 사용자에게 직접 하라고 받은 뒤에도 이 장치로는 허용할 수 없으니, 사용자가 직접 하게 안내해요.';
  if (!c.words.some((w) => quoteLine(w, q) !== null)) return `"${q}"가 이 세션의 최근 사용자 말(최근 ${WORDS_LAST}개, ${WORDS_HOURS}시간 안)에 없어요. 사용자가 실제로 한 말을 글자 그대로 넣거나, 아직 답을 받지 않았으면 먼저 사용자에게 물어요.`;
  return '';
}

function placeOf(store: Store, workId: number, scope: 'work' | 'workspace' | undefined): { place: RulePlace; label: string } {
  if (scope !== 'workspace') return { place: { work: workId }, label: `업무 #${workId}` };
  const w = store.getWork(workId)!;
  const wsId = w.workspace_id ?? store.ancestorWorks(workId).find((a) => a.workspace_id !== null)?.workspace_id ?? null;
  const ws = wsId !== null ? store.getWorkspace(wsId) : undefined;
  if (!ws) throw new Error(`업무 #${workId}(과 그 상위 업무)에 공간이 없어 공간 기본값에 적을 수 없어요. scope work로 업무 행에 적거나, 공간에서 하는 업무로 기록해요.`);
  return { place: { workspace: ws.id }, label: `공간 #${ws.id}(${ws.title}) 기본값` };
}

function showLines(store: Store, workId: number): string[] {
  const w = store.getWork(workId)!;
  const lines = [`업무 #${w.id}(${w.title}) 바깥 일 규칙(찾는 순서: 업무 → 상위 업무 → 공간 기본값, 없으면 멈춤):`];
  for (const p of placesOf(store.db, w)) lines.push(`- ${p.label}: ${p.rules.length ? p.rules.map(ruleLine).join(' · ') : '없음'}`);
  const passes = openPasses(store.db, w.id);
  lines.push(passes.length ? `남은 한 번 허용: ${passes.map((p) => `${p.kind} ${p.target ?? '(전체)'}`).join(' · ')}` : '남은 한 번 허용: 없음');
  return lines;
}

const kindRequired = (k: OutwardKind | undefined): OutwardKind => {
  if (!k) throw new Error('kind(갈래)가 필요해요: 보내기 · 게시 · 올리기 · 지우기 · 결제');
  return k;
};

/** The tool's work, apart from the MCP plumbing (tests call it with the user's words given). */
export function handleOutward(store: Store, a: OutwardInput, c: OutwardContext): string {
  const w = store.getWork(a.work_id);
  if (!w) throw new Error(`업무 #${a.work_id} 없음`);
  const isOpen = w.status !== '완료' && w.status !== '취소';
  const target = a.target?.trim() ? normalizeTarget(a.target) : undefined;
  const now = c.now ?? Date.now();
  switch (a.action) {
    case 'show':
      return showLines(store, w.id).join('\n');
    case 'focus': {
      if (!c.sessionId) throw new Error('이 세션을 알 수 없어 지금 업무를 알릴 수 없어요(훅이 없는 도구).');
      if (!isOpen) throw new Error(`업무 #${w.id}은 이미 ${w.status}예요. 지금 하는 업무 번호를 주세요.`);
      store.setJson(FOCUS_PREFIX + c.sessionId, { work: w.id, at: new Date(now).toISOString() });
      return [`이 세션의 지금 업무: 업무 #${w.id}(${w.title}). 바깥 일 훅이 이 업무의 규칙으로 판단해요.`, ...showLines(store, w.id)].join('\n');
    }
    case 'allow_once': {
      const kind = kindRequired(a.kind);
      if (!isOpen) throw new Error(`업무 #${w.id}은 이미 ${w.status}예요. 막힌 안내에 나온 업무 번호를 주세요.`);
      const problem = quoteProblem(a.quote, c);
      if (problem) throw new Error(problem);
      const quote = a.quote!.trim();
      const said = `사용자 말: "${quote}"`;
      const lines: string[] = [];
      if (a.remember) {
        const { place, label } = placeOf(store, w.id, a.remember);
        putRule(store.db, place, { kind, target, mode: '바로', quote }, w.id, `규칙(${label}): ${ruleLine({ kind, target, mode: '바로' })} · 다음부터 바로 · ${said}`, a.source_log_id);
        lines.push(`${label}에 규칙을 적었어요: ${ruleLine({ kind, target, mode: '바로' })}. 이 대상은 다음부터 묻지 않고 바로 해요.`);
      } else {
        const until = new Date(now + ALLOW_MINUTES * 60_000).toISOString();
        addPass(store.db, w.id, { kind, target: target ?? null, quote, at: new Date(now).toISOString(), until }, `한 번 허용: ${kind} ${target ?? '(전체)'} · ${said}`, a.source_log_id);
        lines.push(`업무 #${w.id}(${w.title})에 한 번 허용을 넣었어요: ${kind} ${target ?? '(그 갈래 전체)'}, ${ALLOW_MINUTES}분 안의 맞는 다음 한 번. 막혔던 일을 다시 하거나, 업무 세션이면 다시 하라고 전해요.`);
      }
      // The secretary's own work: this session's work becomes that one, so its next try finds the allowance.
      if (c.sessionId && (w.executor === null || w.executor === '비서' || w.executor === '서브에이전트')) store.setJson(FOCUS_PREFIX + c.sessionId, { work: w.id, at: new Date(now).toISOString() });
      return lines.join('\n');
    }
    case 'set_rule': {
      const kind = kindRequired(a.kind);
      if (!a.mode) throw new Error('mode(바로·멈춤)가 필요해요.');
      const mode: OutwardMode = a.mode;
      if (mode === '바로') {
        const problem = quoteProblem(a.quote, c);
        if (problem) throw new Error(problem);
      }
      const { place, label } = placeOf(store, w.id, a.scope);
      const quote = a.quote?.trim();
      const old = putRule(store.db, place, { kind, target, mode, quote }, w.id, `규칙(${label}): ${ruleLine({ kind, target, mode })}${quote ? ` · 사용자 말: "${quote}"` : ''}`, a.source_log_id);
      return `${label}에 규칙을 적었어요: ${ruleLine({ kind, target, mode })}${old ? ` (전: ${old.mode})` : ''}.`;
    }
    case 'remove_rule': {
      const kind = kindRequired(a.kind);
      const { place, label } = placeOf(store, w.id, a.scope);
      const there = rulesAt(store.db, place).find((r) => r.kind === kind && (r.target ?? '') === (target ?? ''));
      if (!there) throw new Error(`${label}에 ${kind} ${target ?? '(전체)'} 규칙이 없어요. action show로 적힌 규칙을 봐요.`);
      if (there.mode === '멈춤') {
        const problem = quoteProblem(a.quote, c);
        if (problem) throw new Error(problem);
      }
      putRule(store.db, place, { kind, target, mode: null }, w.id, `규칙 뺌(${label}): ${ruleLine(there)}${a.quote ? ` · 사용자 말: "${a.quote.trim()}"` : ''}`, a.source_log_id);
      return `${label}에서 규칙을 뺐어요: ${ruleLine(there)}.`;
    }
  }
}

export function registerOutwardTools({ server, store }: ToolContext): void {
  server.registerTool(
    TOOL.outwardGate,
    {
      description:
        '바깥 일(보내기·게시·올리기·지우기·결제) 멈춤 장치. 훅이 바깥 일을 막으면 사용자에게 "할까요? 다음부터 이 대상은 바로 할까요?"를 묻고, ' +
        '하라는 답을 받은 뒤 allow_once(work_id, kind, target, quote=사용자 말 그대로)로 그 업무의 다음 한 번을 허용한다(다음부터 바로면 remember: work·workspace). ' +
        '프로그램이 최근 사용자 말에 quote가 있는지 확인한다. set_rule·remove_rule로 규칙을 적고 빼고, show로 본다. ' +
        '비서가 직접 하는 업무에서 바깥 일을 하기 전에는 focus(work_id)로 이 세션의 지금 업무를 알린다.',
      inputSchema: OUTWARD_SHAPE,
    },
    async (a: OutwardInput) => {
      // The calling session is the Claude process that started this server; another CLI's parent gives none.
      const sessionId = sessionOfProcess(process.ppid);
      try {
        return ok(handleOutward(store, a, { sessionId, words: recentUserWords(store, sessionId) }));
      } catch (err) {
        return fail((err as Error).message);
      }
    },
  );
}
