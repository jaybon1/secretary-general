/**
 * The sources' own words handed back with a pass (feature answer-compose, the user's call 2026-11-28: the sources are held
 * against the conversation, and their lines come back beside the claims). For each claim a source stands behind — a
 * recommendation's basis, a report question's judgment, a claim checked with sources — a short piece of what the source
 * says: a memory's text (an ended one says so and what replaced it: a claim resting on an old memory shows), the start
 * of a conversation row, the user's line. A numbered source (a tool result the conversation holds already) gets no words:
 * only the claims it stands behind, by their place ("[t41] ← s1.1 · s2.1.2"), for the secretary to look at that result
 * above. The program only puts the claim and the source's words side by side; judging again is the secretary's (the same
 * model may miss the same slip). Only on a pass (a refusal round would add it every time), each source once,
 * at most 80 lines, the recommendations' bases first. A pass made again in the same turn leaves out the claims an earlier
 * pass quoted whole (same words, same sources): those were judged against their words already; a new or changed claim
 * is quoted.
 */
import { claims } from './checks.ts';
import { sourceShort } from './render.ts';
import { squash, type EvidenceIndex } from './evidence.ts';
import type { ComposeInput, Source } from './schema.ts';
import { clipFlat } from '../core/text.ts';

// A numbered source (a tool result this conversation holds already) shows no line of it (the user's calls 2026-12-04:
// twelve lines again on every pass made the pass as long as the answer; then a one-line gist, then none: the whole result
// is in the conversation above, and its pairs with the claims are what the secretary goes back with). A memory's text and
// a conversation row, which the conversation may not hold, keep their excerpt.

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

interface SourcedClaim {
  /** Where the claim stands, short: "s1.2", "A 선택지 1 근거" (a numbered source's line names its claims by it). */
  at: string;
  /** Its place and the start of its words (a memory's, a row's, the user's line names its claims by it). */
  what: string;
  sources: Source[];
  /** The claim's words and sources, wherever it stands: a pass made again knows it was quoted already. */
  sig: string;
}

const keyOf = (s: Source) => ('seen' in s ? `seen:${s.seen}:${s.lines ?? ''}` : 'memory' in s ? `memory:${s.memory}` : 'log' in s ? `log:${s.log}` : `user:${squash(s.user)}`);
// A numbered source's label goes in too: after a compaction in the turn the same number may name another entry.
const sigOf = (text: string, sources: Source[], label: (id: string) => string | undefined) =>
  `${squash(text)}|${sources.map((s) => `${keyOf(s)}${'seen' in s ? `=${label(s.seen) ?? ''}` : ''}`).sort().join(',')}`;

/** The claims with sources, the recommendations' bases first. */
function sourcedClaims(input: ComposeInput, labels: string[], label: (id: string) => string | undefined = () => undefined): SourcedClaim[] {
  const first: SourcedClaim[] = [];
  const rest: SourcedClaim[] = [];
  const claim = (at: string, text: string, sources: Source[]) => ({ at, what: `${at} "${clipFlat(text, 40)}"`, sources, sig: sigOf(text, sources, label) });
  (input.questions ?? []).forEach((q, qi) => {
    q.options.forEach((o, oi) => {
      if (o.basis?.kind === 'checked') (o.recommended ? first : rest).push(claim(`${labels[qi] ?? '?'} 선택지 ${oi + 1} 근거`, o.basis.text, o.basis.sources));
    });
    if (q.judgment) rest.push(claim(`${labels[qi] ?? '?'} 비서 판단`, q.judgment.text, q.judgment.sources));
  });
  for (const c of claims(input)) if (typeof c.t !== 'string' && c.t.sure === 'checked' && c.t.sources?.length) rest.push(claim(c.at, c.t.text, c.t.sources));
  return [...first, ...rest];
}

/** A source's own words, as lines: a memory's text, a row's start, the user's line ([] for a numbered source: none). */
export function quoteOf(s: Source, d: QuoteDeps): string[] {
  if ('seen' in s) return d.evidence?.entry(s.seen) ? [] : ['(번호 목록에 없음)'];
  if ('memory' in s) {
    const m = d.memory(s.memory);
    if (!m) return ['(없는 기억)'];
    const ended = m.valid_to ? `무효${m.superseded_by ? `(대체 #${m.superseded_by})` : ''}: ` : '';
    return [`${ended}${clipFlat(m.content, LOG_CHARS)}`];
  }
  if ('log' in s) {
    const r = d.log(s.log);
    return r ? [`${r.role ? `[${r.role}] ` : ''}${clipFlat(r.content, LOG_CHARS)}`] : ['(없는 대화 줄)'];
  }
  const piece = s.user.split(/…|\.\.\./).map(squash).find((p) => p.length >= 2) ?? squash(s.user);
  const line = (d.evidence?.userLines() ?? []).flatMap((t) => t.split(/\r?\n/)).find((l) => piece && squash(l).includes(piece));
  return [line ? clipFlat(line, LINE_CHARS) : '(사용자 말에서 찾지 못함)'];
}

/** A source as the part names it: a numbered one by its number and its lines (its result is in the conversation above). */
function headOf(s: Source): string {
  if (!('seen' in s)) return sourceShort(s);
  return `[${s.seen}]${s.lines ? ` ${s.lines.replace(/-/g, '~')}줄` : ''}`;
}

/** The part as the pass's text ends with it ([] when no claim has a source). */
export function sourceQuotes(input: ComposeInput, labels: string[], d: QuoteDeps): string[] {
  return quotePart(input, labels, d).lines;
}

/** The part's heading on a turn's first pass (a later pass says only what it holds: the secretary has read this once). */
const FIRST_HEAD = '근거 원문(비서만 봄: 주장마다 출처가 정말 그렇게 말하는지 다시 본다. t 번호는 출처와 주장의 짝뿐이니 대화의 그 도구 결과를 본다. 다르면 칸을 Edit로 고쳐 다시 부른다. 답에는 옮기지 않는다):';

/**
 * The part, leaving out the claims an earlier pass of the turn quoted already (`skip`: their sig, same words and same
 * sources), and the sigs of the claims this part quotes whole (every source of theirs shown) for the next pass to skip.
 * `later`: a pass after the turn's first (compose.ts): a short heading, and nothing at all when no claim is new.
 */
export function quotePart(input: ComposeInput, labels: string[], d: QuoteDeps, skip: ReadonlySet<string> = new Set(), later = false): { lines: string[]; quoted: string[] } {
  const all = sourcedClaims(input, labels, (id) => d.evidence?.entry(id)?.label);
  const fresh = all.filter((c) => !skip.has(c.sig));
  const skipped = all.length - fresh.length;
  const order: string[] = [];
  const bySource = new Map<string, { s: Source; what: string[] }>();
  for (const c of fresh)
    for (const s of c.sources) {
      const k = keyOf(s);
      // A numbered source names its claims by their place alone: the secretary reads that result above, not words here.
      const name = 'seen' in s ? c.at : c.what;
      const at = bySource.get(k);
      if (at) {
        if (!at.what.includes(name)) at.what.push(name);
      } else {
        bySource.set(k, { s, what: [name] });
        order.push(k);
      }
    }
  const head = later || skipped ? `근거 원문(새로 생기거나 바뀐 주장만${skipped ? `, 앞 통과에서 본 ${skipped}개는 뺌` : ''}):` : FIRST_HEAD;
  if (!order.length) return { lines: [], quoted: [] };
  const out: string[] = [];
  const shownKeys = new Set<string>();
  for (const k of order) {
    const { s, what } = bySource.get(k)!;
    // A numbered source's places are short: all of them; the others' (with their words) up to three.
    const cut = 'seen' in s ? what.length : 3;
    const line = `- ${headOf(s)} ← ${what.slice(0, cut).join(' · ')}${what.length > cut ? ` 외 ${what.length - cut}곳` : ''}`;
    const quote = quoteOf(s, d).map((l) => `    ${l}`);
    const room = QUOTE_LINES_TOTAL - out.length - 1;
    if (room < 2) break;
    out.push(line, ...quote.slice(0, room - 1));
    shownKeys.add(k);
  }
  const left = order.length - shownKeys.size;
  return {
    lines: [head, ...out, ...(left ? [`- 더 있음 ${left}개(줄 수 한도 ${QUOTE_LINES_TOTAL}줄)`] : [])],
    quoted: fresh.filter((c) => c.sources.every((s) => shownKeys.has(keyOf(s)))).map((c) => c.sig),
  };
}
