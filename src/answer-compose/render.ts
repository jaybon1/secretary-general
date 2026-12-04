/**
 * The answer tool's fields made into the answer's Markdown (feature answer-compose), in AGENTS.md's order and form:
 *   1. head quotes: the words another session passed on (from the turn), "> 이어서:", "> 바로잡음(…):"
 *   2. the conclusion in bold
 *   3. what this turn did (done), under its own heading right after the conclusion (drawn after the sections it read as a
 *      stray list between the last section and the questions)
 *   4. sections, each question after the section it names
 *   5. relayed reports: what the secretary opened, what the report alone says ("보고에 따르면 …"), what it could not open
 *   6. paths: a result under the results folder as its name line, this PC's block, the other PC's block and the phone link
 *   7. questions tied to no section
 *   8. the lines the program adds: the works the answer deals with → context size → memory consolidation → to-do summary
 *   9. "다음 행동 및 순서:", the remaining-questions step always first
 * The secretary writes the answer itself from the fields (the user's call 2026-11-28): this Markdown is kept with them
 * (structured_messages) and its pieces the secretary cannot work out (another PC's path, the phone link) are handed back.
 * One blank line between blocks. Tables are always drawn as tables in this step (whether a phone screen wants lists for
 * wide ones is decided after the user sees it).
 */
import path from 'node:path';
import { conditionOf, UNABLE_KIND_TEXT, type Basis, type Block, type ComposeInput, type Question, type Source, type Step, type Text, type Unable, type What } from './schema.ts';
import { isResultPath, otherPcPath, phoneLinkLine, plainPath, relUnder } from '../mistake-guards/answer-checks.ts';
import { BASIS_GUESS, BASIS_HEAD, conditionNote, JUDGMENT_HEAD, OTHER_OPTION, RECOMMENDED_MARK, unableBasis } from '../mistake-guards/answer-rules.ts';
import type { ResultPaths } from '../core/result-paths.ts';
import { clip } from '../core/text.ts';

export interface RenderContext {
  /** Each question's label, in the order of input.questions. */
  labels: string[];
  /** The user's words another session passed on, quoted at the top (the turn's kind says when). */
  voice?: string;
  /** The remaining-questions step's items ("A(알림 시각)"), already in order; empty for none. */
  remaining: string[];
  /** The lines the program adds (render puts them in place by whether anything is next). */
  contextSize?: { none: string[]; steps: string[] };
  consolidate?: string;
  todoSummary?: string;
  roots: ResultPaths & { secretaryDir?: string | null };
  /** A numbered source's line (seen-list.ts), to show what it was rather than its number. */
  seenLabel?: (id: string) => string | undefined;
  /** A work's title by its id (a wait step names its work "업무N(이름)"). */
  workTitle?: (id: number) => string | undefined;
  /** The works the answer deals with, as the program shows them (compose.ts worksShown): above the lines the program adds. */
  works?: string[];
}

const FIXED_WAIT = '결과 기다리기 (끝나면 비서가 알려 드려요. 그동안 다른 일이 있으면 말씀해 주세요)';
const NEW_SESSION = '새 비서 세션을 열어 주세요(비서 MCP 코드가 바뀌어 새 세션부터 적용돼요)';
/** The lines' forms (the "(추천)" mark, the basis and judgment lines, "기타 (직접 입력)") are the shared rules' (answer-rules.ts), which the Stop hook reads them back by. */
export { OTHER_OPTION };
export const NEXT_HEAD = '다음 행동 및 순서:';
const DONE_HEAD = '**한 일**';
/** How a report-only fact is said (the user's call 2026-11-28: a fact only the report stands behind reads as the report's). */
export const REPORTED_HEAD = '보고에 따르면';

const oneLine = (s: string) => s.replace(/\s*\r?\n\s*/g, ' ').trim();

/** "> 이어서:" is the program's: a continuing line written with it is not marked twice. */
export const continuingText = (s: string) => oneLine(s).replace(/^>?\s*이어서\s*[:：]\s*/, '');
/** The remaining-questions step is the program's: a step that says it is left out of next (compose.ts warns). */
export const REMAINING_STEP = /남은\s*질문에?\s*답/;

/** Clipped from the front: a long path keeps its end (the file name) as source-quotes.ts headOf does. */
const clipFront = (s: string, n: number) => (s.length > n ? `…${s.slice(-(n - 1))}` : s);

/** A source in a line: a numbered one as what it was (its label, clipped from the front so a path keeps its file name), the rest by their kind and id. */
export function sourceShort(s: Source, seenLabel?: (id: string) => string | undefined): string {
  if ('seen' in s) {
    const l = seenLabel?.(s.seen);
    const base = l ? clipFront(oneLine(l).replace(/^(Read|Grep|Glob|PowerShell|Bash) /, ''), 50) : s.seen;
    return `${base}${s.lines ? ` ${s.lines.replace(/-/g, '~')}줄` : ''}`;
  }
  if ('memory' in s) return `기억 #${s.memory}`;
  if ('log' in s) return `대화 #${s.log}`;
  return `사용자 말 "${clip(oneLine(s.user), 40)}"`;
}

/** What could not be opened, in words. */
export function whatShort(w: What): string {
  if ('file' in w) return path.basename(w.file.replace(/\\/g, '/'));
  if ('commit' in w) return `커밋 ${w.commit.slice(0, 7)}`;
  if ('memory' in w) return `기억 #${w.memory}`;
  if ('log' in w) return `대화 #${w.log}`;
  if ('web' in w) return w.web;
  if ('screen' in w) return w.screen;
  return w.thing;
}

/** "<kind>: <detail>": why it could not be opened. */
const unableReason = (u: Unable) => `${UNABLE_KIND_TEXT[u.why.kind]}: ${oneLine(u.why.detail)}`;
/** "<what>, 이유: <kind>: <detail>". */
export const unableShort = (u: Unable) => `${whatShort(u.what)}, 이유: ${unableReason(u)}`;

/** A text field as written: a guess or an unchecked claim says so at its end, with why. */
export function textOf(t: Text): string {
  if (typeof t === 'string') return t;
  if (t.sure === 'guess') return `${t.text} (짐작${t.no_source ? `: ${oneLine(t.no_source)}` : ''})`;
  if (t.sure === 'unchecked') return `${t.text} (확인 안 됨${t.unable ? `: ${unableShort(t.unable)}` : ''})`;
  return t.text;
}

function blockLines(b: Block): string[] {
  if ('p' in b) return [textOf(b.p)];
  if ('list' in b) {
    return b.list.flatMap((item, i) => [`${b.ordered ? `${i + 1}.` : '-'} ${textOf(item)}`, ...(b.sub?.[i] ?? []).map((s) => `${b.ordered ? '   ' : '  '}- ${textOf(s)}`)]);
  }
  if ('table' in b) return table(b.table.head, b.table.rows.map((r) => r.map(textOf)));
  if ('compare' in b) return table(['구분', ...b.compare.items], b.compare.rows.map((r) => [r.attr, ...r.values.map(textOf)]));
  return [`\`\`\`${b.lang ?? ''}`, ...b.code.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n'), '```'];
}

function table(head: string[], rows: string[][]): string[] {
  const cell = (s: string) => oneLine(s).replace(/\|/g, '\\|');
  const width = Math.max(head.length, ...rows.map((r) => r.length));
  const pad = (r: string[]) => Array.from({ length: width }, (_, i) => cell(r[i] ?? ''));
  return [`| ${pad(head).join(' | ')} |`, `|${' --- |'.repeat(width)}`, ...rows.map((r) => `| ${pad(r).join(' | ')} |`)];
}

function basisLines(b: Basis, seenLabel?: RenderContext['seenLabel']): string[] {
  if (b.kind === 'checked') return [`   ${BASIS_HEAD} ${b.text} (${b.sources.map((s) => sourceShort(s, seenLabel)).join(' · ')})`];
  if (b.kind === 'unable') return [`   ${BASIS_HEAD} ${unableBasis(whatShort(b.what), unableReason(b))}`];
  const why = b.no_source ? ` ${oneLine(b.no_source)}` : '';
  return [`   ${BASIS_HEAD} ${BASIS_GUESS}${why}${b.text ? ` ${b.text}` : ''}`];
}

/**
 * The note after a question's label: a carried question's origin ("옛 G, #1234") and a conditional question's condition
 * ("A가 1일 때만"), joined by ", " (the open-question list reads the origin's "#1234" in it, the Stop hook the condition).
 */
export function labelHead(q: Question, label: string): string {
  const cond = conditionOf(q);
  const notes = [...(q.carried ? [`옛 ${q.carried.old}, #${q.carried.log}`] : []), ...(cond ? [conditionNote(cond)] : [])];
  return notes.length ? `${label}(${notes.join(', ')})` : label;
}

export const questionText = (t: string) => (/[?？]\s*$/.test(t) ? t.trim() : `${t.trim()}?`);

/** A judgment as its text (a draft kept before schema 3 has it as a plain string). */
export const judgmentText = (j: Question['judgment'] | string | undefined): string => (typeof j === 'string' ? j : (j?.text ?? ''));

function questionLines(q: Question, label: string, seenLabel?: RenderContext['seenLabel']): string[] {
  const head = labelHead(q, label);
  const out: string[] = [];
  if (q.background) out.push(textOf(q.background).trim(), '');
  out.push(`${head}. ${questionText(q.text)}`);
  if (q.judgment) out.push(`${JUDGMENT_HEAD} ${oneLine(judgmentText(q.judgment))}`);
  q.options.forEach((o, i) => {
    out.push(`${i + 1}. ${o.text}${o.recommended ? ` ${RECOMMENDED_MARK}` : ''}`);
    for (const d of o.details ?? []) out.push(`   - ${textOf(d)}`);
    if (o.basis) out.push(...basisLines(o.basis, seenLabel));
  });
  out.push(`${q.options.length + 1}. ${OTHER_OPTION}`);
  return out;
}

/** A result path's other-PC path and phone link line (a path outside the results folder has neither). */
export function pathExtras(p: string, roots: RenderContext['roots']): { otherPc?: string; phone?: string } {
  const rel = roots.aiRoot ? relUnder(p, roots.aiRoot) : null;
  if (!rel || !isResultPath(plainPath(rel), roots.secretaryDir ? path.basename(roots.secretaryDir) : null)) return {};
  return { ...(roots.otherPcRoot ? { otherPc: otherPcPath(roots.otherPcRoot, rel) } : {}), ...(roots.phoneRoot ? { phone: phoneLinkLine(roots.phoneRoot, rel) } : {}) };
}

function pathLines(name: string, p: string, roots: RenderContext['roots']): string[] {
  const x = pathExtras(p, roots);
  const out = [name, '```', p, '```'];
  if (x.otherPc) out.push('```', x.otherPc, '```');
  if (x.phone) out.push(x.phone);
  return out;
}

const RELAY_FROM: Record<string, string> = { subagent: '서브에이전트', 'run-job': 'run-job', 'work-session': '업무 세션', peer: '다른 세션' };

/** A wait step's work as the answer names it: "업무N(소개 페이지)" (a draft kept before schema 6 has its words in `task`). */
export function waitName(wait: NonNullable<Step['wait']> | { task: string }, workTitle?: (id: number) => string | undefined): string {
  if ('task' in wait) return wait.task;
  const title = workTitle?.(wait.work);
  return title ? `업무${wait.work}(${clip(oneLine(title), 30)})` : `업무${wait.work}`;
}

export function stepText(s: Step, workTitle?: (id: number) => string | undefined): string {
  if (s.kind === 'new_session') return NEW_SESSION;
  const base = s.wait ? `${waitName(s.wait, workTitle)} ${FIXED_WAIT}` : s.text;
  return s.eta ? `${base} (약 ${s.eta})` : base;
}

/** The remaining-questions step of "다음 행동 및 순서" (always its first). */
export const remainingStep = (remaining: string[]) => `남은 질문에 답해 주세요: ${remaining.join(', ')}`;

/** Whether the answer ends with nothing next (no step, no remaining question): the lines only such an answer gets. */
export const nothingNext = (input: ComposeInput, ctx: Pick<RenderContext, 'remaining'>) => input.next === 'none' && !ctx.remaining.length;

/**
 * The steps of "다음 행동 및 순서" as the answer shows them: the remaining-questions step first, then each step's text (a wait's
 * and a new session's are the program's words). The pass keeps them with the fields (compose.ts), so the situation board
 * shows the last answer's steps as they went out.
 */
export function nextSteps(input: ComposeInput, ctx: Pick<RenderContext, 'remaining' | 'workTitle'>): string[] {
  return [...(ctx.remaining.length ? [remainingStep(ctx.remaining)] : []), ...(input.next === 'none' ? [] : input.next.steps.filter((s) => !REMAINING_STEP.test(s.text)).map((s) => stepText(s, ctx.workTitle)))];
}

export function renderAnswer(input: ComposeInput, ctx: RenderContext): string {
  const parts: string[][] = [];
  const head: string[] = [];
  if (input.continuing) head.push(`> 이어서: ${continuingText(textOf(input.continuing))}`);
  for (const c of input.corrections ?? []) head.push(`> 바로잡음(${c.label}): ${oneLine(c.text)}`);
  if (head.length) parts.push(head);
  parts.push([`**${oneLine(input.conclusion).replace(/^\*+|\*+$/g, '')}**`]);
  const done = input.done ?? [];
  if (done.length) parts.push([DONE_HEAD, ...done.map((d) => `- ${d.text}${d.kind === 'commit' && d.ref ? ` (커밋 ${d.ref.slice(0, 7)})` : ''}`)]);

  const questions = input.questions ?? [];
  const sections = input.sections ?? [];
  const blockCount = sections.reduce((n, s) => n + s.blocks.length, 0);
  const titled = sections.filter((s) => s.title).length;
  const showTitles = titled >= 2 && !(questions.length === 0 && blockCount <= 3);
  const placed = new Set<number>();
  sections.forEach((s, si) => {
    if (showTitles && s.title) parts.push([`### ${s.title}`]);
    for (const b of s.blocks) parts.push(blockLines(b));
    questions.forEach((q, qi) => {
      if (q.after_section === si + 1) {
        parts.push(questionLines(q, ctx.labels[qi], ctx.seenLabel));
        placed.add(qi);
      }
    });
  });

  for (const r of input.relay ?? []) {
    const lines = [
      `**${RELAY_FROM[r.from]} "${r.name}" 보고**`,
      ...r.checked.map((t) => `- ${textOf(t)}`),
      ...(r.reported ?? []).map((t) => `- ${REPORTED_HEAD} ${t}`),
      ...(r.unchecked ?? []).map((u) => `- ${u.text} (확인 안 됨: ${unableShort(u.unable)})`),
    ];
    for (const i of r.improvements ?? []) lines.push(`- 개선 후보: ${i.text} (질문 ${i.question})`);
    if (r.long_term?.length) lines.push('- 장기적 관점의 제안:', ...r.long_term.map((t) => `  - ${textOf(t)}`));
    parts.push(lines);
  }

  const paths = [...(input.paths ?? []), ...(input.relay ?? []).filter((r) => r.report_path).map((r) => ({ name: `${r.name} 보고서`, path: r.report_path! }))];
  for (const p of paths) parts.push(pathLines(p.name, p.path, ctx.roots));

  questions.forEach((q, qi) => {
    if (!placed.has(qi)) parts.push(questionLines(q, ctx.labels[qi], ctx.seenLabel));
  });

  const none = nothingNext(input, ctx);
  if (ctx.works?.length) parts.push(ctx.works);
  if (ctx.contextSize) parts.push(none ? ctx.contextSize.none : ctx.contextSize.steps);
  if (none && ctx.consolidate) parts.push([ctx.consolidate]);
  if (none && ctx.todoSummary) parts.push(ctx.todoSummary.split('\n'));

  const steps = nextSteps(input, ctx);
  parts.push(steps.length ? [NEXT_HEAD, ...steps.map((s, i) => `${i + 1}. ${s}`)] : [`${NEXT_HEAD} 없음`]);
  return parts.map((p) => p.join('\n')).join('\n\n');
}
