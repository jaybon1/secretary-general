/**
 * The answer tool's evidence check (feature answer-compose): each source a field names is held against the conversation's
 * numbered list (seen-list.ts) — a number is an entry the list has, and its line range is within what that entry showed;
 * a memory is one injected into the session or shown by a memory tool's result; a conversation row is one a search_log
 * call showed or a hook text quoted as a row; the user's words are in what the user said. Nothing is matched by loose
 * words any more (the user's call 2026-11-28): a short source passing as "too short to tell", a file name in a Write's
 * text, any "#N" in any result all counted as opened before.
 */
import type { Source } from './schema.ts';
import { fullResult, HOOK_NOTICE, type SeenEntry, type SeenKind, type SeenList } from './seen-list.ts';

/** Lower case, only letters and digits (Korean kept): paths, commands and quotes match however they were escaped or spaced. */
export const squash = (s: string): string => s.toLowerCase().replace(/[^0-9a-z가-힣]+/g, '');

export interface Evidence {
  list: SeenList;
  /** Memories injected into this session since its last /clear or compaction. */
  injectedIds: ReadonlySet<number>;
  /** What the user said this turn and lately in this session (besides the window's user lines). */
  userTexts: string[];
}

/** Memory tools whose result shows a memory's own line. */
const MEMORY_TOOL = /recall|remember|list_memories|get_work|list_works|get_profile|search_log|forget|update_work/;
const SEARCH_LOG = /search_log/;

/** What a source stands for when a claim leans on it (checks.ts: a relayed claim needs one the secretary opened itself). */
export type SourceKind = SeenKind | 'memory' | 'log' | 'user';

export class EvidenceIndex {
  readonly list: SeenList;
  private readonly ev: Evidence;
  private readonly byId: Map<string, SeenEntry>;
  private readonly user: string[];
  constructor(ev: Evidence) {
    this.ev = ev;
    this.list = ev.list;
    this.byId = new Map(ev.list.entries.map((e) => [e.id, e]));
    this.user = [...ev.list.userTexts, ...ev.userTexts].map(squash);
  }

  entry(id: string): SeenEntry | undefined {
    return this.byId.get(id);
  }

  /** The user's words the index reads (the window's user lines, this turn's and the session's latest), as written. */
  userLines(): string[] {
    return [...this.list.userTexts, ...this.ev.userTexts];
  }

  /** This turn's entries. */
  get turn(): SeenEntry[] {
    return this.list.entries.filter((e) => e.inTurn);
  }

  kindOf(s: Source): SourceKind {
    if ('seen' in s) return this.byId.get(s.seen)?.kind ?? 'opened';
    if ('memory' in s) return 'memory';
    if ('log' in s) return 'log';
    return 'user';
  }

  /** Whether a memory's own line was in the conversation: injected, or in a memory tool's result, or a hook's memory line ("#1234 fact(…)", "#1234 summary …"). */
  memorySeen(id: number): boolean {
    if (this.ev.injectedIds.has(id)) return true;
    const hash = new RegExp(`#${id}(?!\\d)`);
    const line = new RegExp(`#${id}\\s+[a-z]+[(\\s]`);
    return this.list.entries.some((e) => (e.kind !== 'notice' && MEMORY_TOOL.test(e.tool) && hash.test(e.result)) || (e.kind === 'notice' && line.test(e.result)));
  }

  /** Whether a conversation row was looked up: a search_log call named it or showed it. */
  lookedUp(log: number): boolean {
    const hash = new RegExp(`#${log}(?!\\d)`);
    const bare = new RegExp(`(?<!\\d)${log}(?!\\d)`);
    return this.list.entries.some((e) => SEARCH_LOG.test(e.tool) && (bare.test(e.input) || hash.test(e.result)));
  }

  /**
   * Whether a conversation row was read: looked up, or quoted as a row in a hook's text ("[#1234 …" / "[log #1234 …"), or
   * named in brackets by a hook's notice as the situation board names the rows it shows ("(#1234)", "(#1234, 2026-12-04
   * 05:47)": the user's call 2026-12-04). The bracketed form only in a hook's notice: a tool's result may name any number so.
   */
  logSeen(log: number): boolean {
    const head = new RegExp(`\\[(?:log )?#${log}(?!\\d)`);
    const named = new RegExp(`\\(#${log}(?:,[^)\\n]*)?\\)`);
    return this.lookedUp(log) || this.list.entries.some((e) => head.test(e.result) || (e.tool === HOOK_NOTICE && named.test(e.result)));
  }

  /** Why a source does not stand ('' when it does). */
  problem(s: Source): string {
    if ('seen' in s) {
      const e = this.byId.get(s.seen);
      if (!e) return `${s.seen}는 이 대화의 번호 목록에 없다`;
      if (s.lines) {
        const [a, b] = s.lines.split('-').map(Number);
        const end = b ?? a;
        if (e.range) {
          if (a < e.range[0] || end > e.range[1]) return `${s.seen}(${e.label})가 보여 준 줄은 ${e.range[0]}-${e.range[1]}이라 ${s.lines}줄을 다 보지 않았다`;
        } else {
          const text = fullResult(e);
          const shows = (n: number) => new RegExp(`(?:^|[:\\s(])${n}[:\\-\\t→)]`, 'm').test(text);
          if (!shows(a) || !shows(end)) return `${s.seen}(${e.label})의 결과에 ${s.lines}줄 번호가 없다(줄 범위는 Read로 읽은 범위나 줄 번호가 나온 결과에만 단다)`;
        }
      }
      return '';
    }
    if ('memory' in s) return this.memorySeen(s.memory) ? '' : `기억 #${s.memory}은 이 대화에 주입되거나 recall 등으로 본 적이 없다`;
    if ('log' in s) return this.logSeen(s.log) ? '' : `대화 #${s.log}은 search_log로 본 적이 없다`;
    const pieces = s.user.split(/…|\.\.\./).map(squash).filter((p) => p.length >= 2);
    return pieces.length && pieces.every((p) => this.user.some((t) => t.includes(p))) ? '' : `사용자 말 "${s.user.slice(0, 30)}"이 이 대화의 사용자 말에 없다`;
  }

  /** Whether a text (a hash, an id) is anywhere in the conversation: a tool's input or result, a hook's text, the user's words. */
  anywhere(needle: string): boolean {
    const n = needle.toLowerCase();
    return this.list.entries.some((e) => e.input.toLowerCase().includes(n) || fullResult(e).toLowerCase().includes(n)) || [...this.list.userTexts, ...this.ev.userTexts].some((t) => t.toLowerCase().includes(n));
  }
}
