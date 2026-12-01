/**
 * The sources' own words handed back with a pass (feature answer-compose, the user's call 2026-11-28: the sources are held
 * against the conversation, and their lines come back beside the claims). For each claim a source stands behind — a
 * recommendation's basis, a report question's judgment, a claim checked with sources — a short piece of what the source
 * says: the lines a numbered entry showed (those of the range named, or its start; a command's end), a memory's text (an
 * ended one says so and what replaced it: a claim resting on an old memory shows), the start of a conversation row, the
 * user's line. The program only puts the claim and the source's words side by side; judging again is the secretary's
 * (the same model may miss the same slip). Only on a pass (a refusal round would add it every time), each source once,
 * at most 80 lines, the recommendations' bases first.
 */
import { claims } from './checks.ts';
import { sourceShort } from './render.ts';
import { fullResult, shownRange, type SeenEntry } from './seen-list.ts';
import { squash, type EvidenceIndex } from './evidence.ts';
import type { ComposeInput, Source } from './schema.ts';

/** Lines one source shows at most. */
export const QUOTE_LINES_PER_SOURCE = 12;
/** Lines the whole part has at most (the context it adds to every pass). */
export const QUOTE_LINES_TOTAL = 80;
/** A conversation row's start. */
export const LOG_CHARS = 300;
const LINE_CHARS = 200;

export interface QuoteDeps {
  evidence: EvidenceIndex | null;
  memory: (id: number) => { content: string; valid_to: string | null; superseded_by?: number | null } | undefined;
  log: (id: number) => { role?: string; content: string } | undefined;
}

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
const SHELL = /^(Bash|PowerShell)$/;

/** The claims with sources, the recommendations' bases first. */
function sourcedClaims(input: ComposeInput, labels: string[]): Array<{ what: string; sources: Source[] }> {
  const first: Array<{ what: string; sources: Source[] }> = [];
  const rest: Array<{ what: string; sources: Source[] }> = [];
  (input.questions ?? []).forEach((q, qi) => {
    q.options.forEach((o, oi) => {
      if (o.basis?.kind === 'checked') (o.recommended ? first : rest).push({ what: `${labels[qi] ?? '?'} 선택지 ${oi + 1} 근거 "${clip(o.basis.text, 40)}"`, sources: o.basis.sources });
    });
    if (q.judgment) rest.push({ what: `${labels[qi] ?? '?'} 비서 판단 "${clip(q.judgment.text, 40)}"`, sources: q.judgment.sources });
  });
  for (const c of claims(input)) if (typeof c.t !== 'string' && c.t.sure === 'checked' && c.t.sources?.length) rest.push({ what: `${c.at} "${clip(c.t.text, 40)}"`, sources: c.t.sources });
  return [...first, ...rest];
}

const keyOf = (s: Source) => ('seen' in s ? `seen:${s.seen}:${s.lines ?? ''}` : 'memory' in s ? `memory:${s.memory}` : 'log' in s ? `log:${s.log}` : `user:${squash(s.user)}`);

/** A line's number in a Read result ("  190\t…", "190→…"). */
const readNo = (l: string) => /^\s*(\d+)(?:\t|→)/.exec(l)?.[1];
/** A line's number in a search result ("path:12:…", "path-12-…", Select-String's "path:12:…"). */
const grepNo = (l: string) => /^[^\t\n]*?[:-](\d+)[:-]/.exec(l)?.[1];

/** The lines an entry showed of [a, b]: numbered lines, or a command's printed lines by its range ([] when none is found). */
export function entryLines(e: SeenEntry, a: number, b: number): string[] {
  const lines = fullResult(e).split(/\r?\n/);
  const pick = (no: (l: string) => string | undefined) => {
    const seen = new Set<number>();
    return lines.filter((l) => {
      const n = Number(no(l));
      if (!(n >= a && n <= b) || seen.has(n)) return false;
      seen.add(n);
      return true;
    });
  };
  if (e.tool === 'Read' || shownRange(e.result)) return pick(readNo);
  if (e.range) return lines.slice(Math.max(0, a - e.range[0]), Math.max(0, b - e.range[0] + 1));
  return pick(grepNo);
}

/** A source's own words, as lines (at most QUOTE_LINES_PER_SOURCE). */
export function quoteOf(s: Source, d: QuoteDeps): string[] {
  const cap = (xs: string[]) => {
    const kept = xs.map((l) => (l.length > LINE_CHARS ? `${l.slice(0, LINE_CHARS)}…` : l));
    return kept.length > QUOTE_LINES_PER_SOURCE ? [...kept.slice(0, QUOTE_LINES_PER_SOURCE - 1), `(… ${kept.length - QUOTE_LINES_PER_SOURCE + 1}줄 더)`] : kept;
  };
  if ('seen' in s) {
    const e = d.evidence?.entry(s.seen);
    if (!e) return ['(번호 목록에 없음)'];
    if (s.lines) {
      const [a, b] = s.lines.split('-').map(Number);
      const got = entryLines(e, a, b ?? a);
      return got.length ? cap(got) : ['(그 줄을 결과에서 찾지 못함)'];
    }
    const lines = fullResult(e).replace(/\s+$/, '').split(/\r?\n/);
    if (!lines.join('').trim()) return ['(결과 없음)'];
    // A command's end says how it went; anything else, its start.
    const part = SHELL.test(e.tool) ? lines.slice(-QUOTE_LINES_PER_SOURCE) : lines.slice(0, QUOTE_LINES_PER_SOURCE);
    return cap(part);
  }
  if ('memory' in s) {
    const m = d.memory(s.memory);
    if (!m) return ['(없는 기억)'];
    const ended = m.valid_to ? `무효${m.superseded_by ? `(대체 #${m.superseded_by})` : ''}: ` : '';
    return [`${ended}${clip(m.content, LOG_CHARS)}`];
  }
  if ('log' in s) {
    const r = d.log(s.log);
    return r ? [`${r.role ? `[${r.role}] ` : ''}${clip(r.content, LOG_CHARS)}`] : ['(없는 대화 줄)'];
  }
  const piece = s.user.split(/…|\.\.\./).map(squash).find((p) => p.length >= 2) ?? squash(s.user);
  const line = (d.evidence?.userLines() ?? []).flatMap((t) => t.split(/\r?\n/)).find((l) => piece && squash(l).includes(piece));
  return [line ? clip(line, LINE_CHARS) : '(사용자 말에서 찾지 못함)'];
}

/** A source as the part names it: a numbered one by its number, its lines and its label's end (a path keeps its file name). */
function headOf(s: Source, seenLabel?: (id: string) => string | undefined): string {
  if (!('seen' in s)) return sourceShort(s);
  const l = (seenLabel?.(s.seen) ?? '').replace(/\s+/g, ' ').trim();
  const short = l.length > 70 ? `…${l.slice(-69)}` : l;
  return `[${s.seen}]${s.lines ? ` ${s.lines.replace(/-/g, '~')}줄` : ''}${short ? ` ${short}` : ''}`;
}

/** The part as the pass's text ends with it ([] when no claim has a source). */
export function sourceQuotes(input: ComposeInput, labels: string[], d: QuoteDeps): string[] {
  const order: string[] = [];
  const bySource = new Map<string, { s: Source; what: string[] }>();
  for (const c of sourcedClaims(input, labels))
    for (const s of c.sources) {
      const k = keyOf(s);
      const at = bySource.get(k);
      if (at) {
        if (!at.what.includes(c.what)) at.what.push(c.what);
      } else {
        bySource.set(k, { s, what: [c.what] });
        order.push(k);
      }
    }
  if (!order.length) return [];
  const seenLabel = d.evidence ? (id: string) => d.evidence!.entry(id)?.label : undefined;
  const out: string[] = [];
  let shown = 0;
  for (const k of order) {
    const { s, what } = bySource.get(k)!;
    const head = `- ${headOf(s, seenLabel)} ← ${what.slice(0, 3).join(' · ')}${what.length > 3 ? ` 외 ${what.length - 3}곳` : ''}`;
    const quote = quoteOf(s, d).map((l) => `    ${l}`);
    const room = QUOTE_LINES_TOTAL - out.length - 1;
    if (room < 2) break;
    out.push(head, ...quote.slice(0, room - 1));
    shown++;
  }
  const left = order.length - shown;
  return [
    '근거 원문(비서만 봄: 주장마다 출처가 정말 그렇게 말하는지 다시 본다. 다르면 칸을 고쳐 다시 부른다. 답에는 옮기지 않는다):',
    ...out,
    ...(left ? [`- 더 있음 ${left}개(줄 수 한도 ${QUOTE_LINES_TOTAL}줄)`] : []),
  ];
}
