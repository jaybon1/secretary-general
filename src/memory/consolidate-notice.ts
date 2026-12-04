/**
 * Memory consolidation as the chat sees it (prompt hook notice 'consolidate'): the reports a background
 * consolidation left in the DB, handed over when the user says "기억 정리 확인", and the fallback /consolidate
 * nudge when too much talk waits unconsolidated. The run itself is memory/consolidate-run.ts (started by the idle jobs or by\r
 * /consolidate); the steps are the consolidate skill's references/procedure.md.
 */
import { hookNoticeText } from '../core/hook-notice-text.ts';
import { personText } from '../core/prompt-sender.ts';
import type { Store } from '../store/store.ts';
import { formatLocal } from '../core/kst-time.ts';
import { NOTICE_SOURCE, TAG } from '../core/names.ts';
import { closesWithNothingNext } from '../store/open-questions.ts';
import { MISSED_HEAD } from './missed-answers.ts';

const REPORTS_KEY = 'consolidate_reports';
/**
 * Before the notices table a report's line was marked shown per session under this prefix; now the report's row says it
 * (one row for all sessions: once an answer showed it, no session asks for it again). Old marks are pruned by the idle tick.
 */
const NOTICED_PREFIX = 'consolidate_noticed:';
const NUDGED_PREFIX = 'consolidate_nudged:';
/** Per-session "told once" marks of this file, for the idle tick's housekeeping. */
export const CONSOLIDATE_MARK_PREFIXES = [NUDGED_PREFIX, NOTICED_PREFIX];
/**
 * "기억 정리 확인" as the whole message: with every space taken out (around and inside) it is exactly "기억정리확인"
 * (2026-11-06: was "정리 확인", made strict so it never fires by chance; the old phrase is ordinary talk now).
 * Inside a sentence ("기억 정리 확인해 줘") or quoted, it is ordinary talk.
 */
export function isConsolidateConfirm(text: string): boolean {
  return text.normalize('NFC').replace(/\s+/g, '') === '기억정리확인';
}

export interface ConsolidateReport {
  at: string;
  ok: boolean;
  /** Who started it: the idle jobs, or the user's /consolidate (absent in reports from before 2026-11-09). */
  by?: 'idle' | 'manual';
  /** The consolidation's final message (its report), or the failure reason. */
  text: string;
  fromLogId: number;
  throughLogId: number;
}

export function unseenReports(store: Store): ConsolidateReport[] {
  return store.getJson<ConsolidateReport[]>(REPORTS_KEY) ?? [];
}

/** Keeps a finished consolidation's report until "기억 정리 확인", and its row in the secretary's notices. */
export function saveConsolidateReport(store: Store, report: ConsolidateReport): void {
  store.setJson(REPORTS_KEY, [...unseenReports(store), report]);
  reportRow(store, report);
}

/**
 * A report's row in the secretary's notices (one per report, its time the key): pending until an answer carries the line
 * (consolidateLineShown: seen), acked once "기억 정리 확인" handed the reports over. This notice tells it, not the
 * secretary-notices one (secretary-notices/render.ts leaves this source out): its line has its own place in the answer.
 */
function reportRow(store: Store, r: ConsolidateReport) {
  return store.addNotice({
    kind: 'notify',
    source: NOTICE_SOURCE.memoryConsolidation,
    title: r.ok ? '기억 정리 끝남' : '기억 정리 실패',
    body: `${r.by === 'manual' ? '/consolidate' : r.by === 'idle' ? '쉬는 시간 정리' : '정리'} · 대화 #${r.fromLogId + 1}~#${r.throughLogId}${r.ok ? '' : ` · ${r.text.slice(0, 200)}`}`,
    dedupeKey: r.at,
  }).notice;
}

/** The reports' rows not shown in an answer yet (a report kept before the table gets its row here). */
function unshownRows(store: Store, reports: ConsolidateReport[]) {
  return reports.map((r) => reportRow(store, r)).filter((n) => n.status === 'pending');
}

/** The line a "기억 정리 확인" carries when no report waits (the overview still comes: the user looks at the to-dos). */
export const NO_REPORT = '기다리는 기억 정리 보고 없음';
/** AGENTS.md's size at the last report, kept until 2026-12-01 when the size line left the report: dropped at the next one. */
const OLD_RULES_SIZE_KEY = 'consolidate_rules_chars';

/** The line an answer carries while reports wait (its words are what the Stop hook looks for: consolidateLineShown). */
const REPORT_LINE_END = "'기억 정리 확인'을 보내 주세요.";
const NUDGE_LINE_END = '/consolidate 하세요.';
/** Where the line goes and when: only in an answer whose closing list is "없음" (the user's call, 2026-11-14). */
const LINE_PLACE =
  '"다음 행동 및 순서"가 "없음"인 답에만, 답변 마지막("다음 행동 및 순서: 없음" 위, /compact·/clear 안내가 있으면 그 윗줄)에 "{line}" 한 줄을 앞뒤 줄과 빈 줄로 띄운 따로 된 문단으로 붙인다. 할 일이 있는 답에는 붙이지 않는다(그 줄을 붙인 답이 나올 때까지 이 안내가 다시 온다).';

/** Sections of a report (its own words or the program's lines under it) whose lines the secretary acts on. */
const CELL_HEADS = ['바뀐 듯한 안건', '개선 후보', '대화에 나온 할 일 판단', '글 조건 할 일 훑기', '나머지로 새로 생긴 할 일', MISSED_HEAD, '정리 멈춤'] as const;
/** Program-written headings: what follows them on the heading line is a count or an aside, not an item. */
const PROGRAM_HEADS = new Set<string>(['대화에 나온 할 일 판단', '글 조건 할 일 훑기', '나머지로 새로 생긴 할 일', MISSED_HEAD]);
/** In the to-do judgement sections only these lines are kept ("그대로", "판단 안 함" are left out). */
const JUDGED = /끝났을 듯|채워졌을 듯|쓸모없을 듯/;
const LIST_LINE = /^\s*([-*·•]|\d+[.)])\s|^\s+\S/;
const plain = (line: string) => line.replace(/^[\s#>]+/, '').replace(/[*_`]+/g, '').trim();
/** After a heading: a count, an aside in brackets, then a colon or nothing ("나머지로 새로 생긴 할 일 2개(…):"). */
const HEAD_TAIL = /^\s*(\d+개)?\s*(\([^)]*\))?\s*([:：]|$)/;
/** The heading a line is, not a sentence that starts with its words ("개선 후보는 없다"). */
const headOf = (line: string) => {
  const p = plain(line);
  return CELL_HEADS.find((h) => p.startsWith(h) && HEAD_TAIL.test(p.slice(h.length)));
};

/**
 * The lines of one report the secretary acts on (the user's call, 2026-12-01: the reports were handed over whole, about
 * 32,000 characters for nine, and the answer that spelled them out was too heavy): each section under CELL_HEADS with its
 * list lines, a judgement section with only its done·met·useless lines. New memories, replacements, remaining questions,
 * topic summaries, close pairs and the review lines are left out. [] when the report has none (an old report's headings too).
 */
export function reportCells(text: string): string[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const head = headOf(lines[i]);
    if (!head) continue;
    const rest = plain(lines[i]).slice(head.length);
    const count = rest.match(/^\s*[:：]?\s*(\d+)개/)?.[1];
    const inline = PROGRAM_HEADS.has(head) ? '' : rest.replace(HEAD_TAIL, '').trim();
    const items: string[] = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      if (!lines[j].trim()) {
        // A blank line inside a list (a model may space its items) goes on; one before anything else ends the section.
        const next = lines.slice(j + 1).find((l) => l.trim());
        if (next && LIST_LINE.test(next) && !headOf(next)) continue;
        break;
      }
      if (!LIST_LINE.test(lines[j]) || headOf(lines[j])) break;
      items.push(lines[j].replace(/\s+$/, ''));
    }
    i = j - 1;
    if (head === '정리 멈춤') {
      out.push(`정리 멈춤: ${inline}`);
      continue;
    }
    const kept = head === '대화에 나온 할 일 판단' || head === '글 조건 할 일 훑기' ? items.filter((l) => JUDGED.test(l)) : items;
    const inlineItem = inline && !/^없음\.?$/.test(inline) ? inline : '';
    if (!kept.length && !inlineItem) continue;
    out.push(`${head}${count ? ` ${count}개` : ''}:`, ...(inlineItem ? [`- ${inlineItem}`] : []), ...kept);
  }
  return out;
}

const TALLY = /\[프로그램이 센 이번 정리 결과\] 새 기억 (\d+)개[^·\n]*· 대체 (\d+)개 · 무효 (\d+)개/;
/** A failed report's reason: its words before the program's lines, cut. */
const failReason = (r: ConsolidateReport) => r.text.split('[프로그램이 센')[0].replace(/\s+/g, ' ').trim().slice(0, 150);
const reportHead = (r: ConsolidateReport) =>
  `[${formatLocal(r.at)} ${r.by === 'manual' ? '/consolidate ' : r.by === 'idle' ? '쉬는 시간 ' : ''}정리 ${r.ok ? '끝남' : '실패'} · 대화 #${r.fromLogId + 1}~#${r.throughLogId}]`;

/** One line for all the reports: how many, the program's counts added up (each report's tally line), failures with why. */
export function totalsLine(reports: ConsolidateReport[]): string {
  let added = 0;
  let replaced = 0;
  let forgotten = 0;
  for (const r of reports) {
    const m = r.text.match(TALLY);
    if (!m) continue;
    added += Number(m[1]);
    replaced += Number(m[2]);
    forgotten += Number(m[3]);
  }
  const failed = reports.filter((r) => !r.ok);
  const fails = failed.length ? ` · 실패 ${failed.length}개(${failed.map((r) => `${formatLocal(r.at)}: ${failReason(r)}`).join(' / ')})` : '';
  return `[기억 정리 합계] 보고 ${reports.length}개 · 새 기억 ${added}개 · 대체 ${replaced}개 · 무효 ${forgotten}개${fails}`;
}

/**
 * Prompt hook. "기억 정리 확인" gets the waiting reports cut to what the secretary acts on (reportCells) with their totals,
 * and what the user asks next ("이제 뭘 해야 하지"): `overview`, the to-dos, main agenda and core profile, made by the
 * prompt hook since todo-summary/ sits above this folder. With no report waiting it gets the overview alone (the user's
 * call, 2026-12-01). With reports waiting, any other prompt gets the one line to put above the /compact·/clear nudge,
 * every prompt until an answer carries it (the Stop hook marks it shown: consolidateLineShown), so an answer with things
 * to do, which leaves it out, does not lose it.
 */
export function consolidateNotice(store: Store, sessionId: string, prompt: string, overview: () => string = () => ''): string {
  return reportState(store, sessionId, prompt, overview).text;
}

/** What the prompt hook gets of the memory consolidation: the block, and the line an answer carries while it waits. */
export interface ConsolidateState {
  /** The report on "기억 정리 확인", or the line's notice for a turn without the answer tool; '' for nothing to tell. */
  text: string;
  /**
   * The line for an answer with nothing next while reports wait (or the fallback nudge's): the answer tool takes it as a
   * value (hooks/prompt-notices.ts), so a turn with the tool needs no notice for it.
   */
  line?: string;
}

/** consolidateNotice, else the fallback /consolidate nudge (consolidateNudge), with the line each asks an answer to carry. */
export function consolidateState(store: Store, sessionId: string, prompt: string, overview: () => string = () => ''): ConsolidateState {
  const r = reportState(store, sessionId, prompt, overview);
  return r.text ? r : nudgeState(store, sessionId);
}

function reportState(store: Store, sessionId: string, prompt: string, overview: () => string): ConsolidateState {
  const reports = unseenReports(store);
  // The person's typed words only: a report or task notice may quote "기억 정리 확인".
  const confirm = isConsolidateConfirm(personText(prompt));
  // What to do: .agents/hook-notices/memory-consolidation-report.md (core/hook-notice-text.ts).
  if (confirm && reports.length === 0)
    return { text: [`<${TAG.consolidateReport}>`, hookNoticeText('memory-consolidation-report', 'none'), '', NO_REPORT, '', overview(), `</${TAG.consolidateReport}>`].join('\n') };
  if (reports.length === 0) return { text: '' };
  if (confirm) {
    const at = new Date().toISOString();
    for (const r of reports) {
      const row = reportRow(store, r);
      if (row.status !== 'acked') store.updateNotice(row.id, { status: 'acked', acked_at: at, ...(row.seen_at ? {} : { seen_at: at }), delivered_session: row.delivered_session ?? sessionId }, at);
    }
    store.deleteMeta(REPORTS_KEY);
    store.deleteMeta(OLD_RULES_SIZE_KEY);
    const cells = reports.flatMap((r) => {
      const c = reportCells(r.text);
      const head = `${reportHead(r)}${r.ok ? '' : ` 이유: ${failReason(r)}`}`;
      return c.length ? [head, ...c, ''] : [`${head}${r.ok ? ' 비서가 손댈 항목 없음' : ''}`];
    });
    const text = [
      `<${TAG.consolidateReport}>`,
      '기억 정리(쉬는 시간 정리나 /consolidate)의 보고와 할 일 보기다. 사용자가 "기억 정리 확인"을 청했다. 보고 원문은 프로그램이 합계 한 줄과 비서가 손댈 항목만 남기고 줄였다.',
      hookNoticeText('memory-consolidation-report', 'todo'),
      '',
      totalsLine(reports),
      '',
      overview(),
      '',
      '[비서가 손댈 항목] (보고마다, 사용자에게 그대로 옮기지 않는다)',
      ...cells,
      `</${TAG.consolidateReport}>`,
    ]
      .join('\n')
      .replace(/\n{3,}/g, '\n\n');
    return { text };
  }
  if (!unshownRows(store, reports).length) return { text: '' };
  const failed = reports.filter((r) => !r.ok);
  const line = failed.length
    ? `기억 정리가 실패했어요(${failed[failed.length - 1].text.slice(0, 80)}). 필요하신 경우 ${REPORT_LINE_END}`
    : `기억 정리가 끝났어요${reports.length > 1 ? `(${reports.length}번)` : ''}. 필요하신 경우 ${REPORT_LINE_END}`;
  return { text: `<${TAG.consolidate}>기억 정리 보고가 기다린다. ${LINE_PLACE.replace('{line}', line)}</${TAG.consolidate}>`, line };
}

/**
 * Stop hook: the answer that ended the turn carries the report line or the fallback nudge line, so it was shown to the
 * user in this session: the notices stop until a newer report, or the next step of waiting talk.
 */
export function consolidateLineShown(store: Store, sessionId: string, answer: string): void {
  const reports = unseenReports(store);
  if (reports.length && answer.includes(REPORT_LINE_END)) {
    const at = new Date().toISOString();
    for (const row of unshownRows(store, reports)) store.updateNotice(row.id, { status: 'seen', seen_at: at, delivered_session: sessionId }, at);
  }
  if (answer.includes(NUDGE_LINE_END)) {
    const step = Math.floor(store.stats().unconsolidated / CONSOLIDATE_STEP);
    store.setMeta(NUDGED_PREFIX + sessionId, `${store.consolidatedThrough()}:${step}`);
  }
}

/**
 * "The latest answer ended with '다음 행동 및 순서: 없음' and no prompt came since": the idle jobs start a consolidation on it
 * as on 30 quiet minutes (idle/idle-jobs.ts), since talk that goes on may never pause that long, and such an answer
 * closes a topic, so the decisions in it have settled. Holds the answer's log id: an answer the last consolidation
 * already read does not start another.
 */
const NOTHING_NEXT_KEY = 'consolidate_nothing_next';
export interface NothingNextMark {
  logId: number;
  at: string;
}

/** Stop hook, once the turn is logged: marks an answer that ends with "없음", clears the mark for any other answer. */
export function noteNothingNext(store: Store, sessionId: string, answer: string): void {
  const row = closesWithNothingNext(answer) ? store.lastAnswer(sessionId) : undefined;
  if (row) store.setJson(NOTHING_NEXT_KEY, { logId: row.id, at: row.created_at } satisfies NothingNextMark);
  else store.deleteMeta(NOTHING_NEXT_KEY);
}

/** Prompt hook: a new prompt (in any session) reopens the talk, so the answer before it no longer closes anything. */
export function clearNothingNext(store: Store): void {
  store.deleteMeta(NOTHING_NEXT_KEY);
}

/** The mark when its answer is newer than what the last consolidation read; else undefined. */
export function nothingNextMark(store: Store): NothingNextMark | undefined {
  const m = store.getJson<NothingNextMark>(NOTHING_NEXT_KEY);
  return m && typeof m.logId === 'number' && m.logId > store.consolidatedThrough() ? m : undefined;
}

/**
 * Consolidations waiting, counted in steps of this many entries for the fallback nudge below; also how many the idle jobs
 * wait for before they start one (idle/idle-jobs.ts CONSOLIDATE_MIN), so the nudge counts in the idle job's units.
 */
export const CONSOLIDATE_STEP = 60;
/**
 * The /consolidate nudge is only a fallback for the idle consolidation: at every CONSOLIDATE_STEP entries, starting at
 * twice the step, when the idle job has evidently not run (talk never paused 30 minutes nor rested after a "없음" answer, the scheduled task is missing,
 * or it keeps failing); told on every prompt until an answer of the session carries it (consolidateLineShown).
 */
const FALLBACK_STEPS = 2;

export function consolidateNudge(store: Store, sessionId: string): string {
  return nudgeState(store, sessionId).text;
}

function nudgeState(store: Store, sessionId: string): ConsolidateState {
  const pending = store.stats().unconsolidated;
  const step = Math.floor(pending / CONSOLIDATE_STEP);
  if (step < FALLBACK_STEPS) return { text: '' };
  // The stored step belongs to one consolidation point; after a /consolidate the count starts over.
  const through = String(store.consolidatedThrough());
  const covered = (last: string) => {
    const [at, seen] = last.split(':');
    return at === through && Number(seen) >= step;
  };
  const last = store.getMeta(NUDGED_PREFIX + sessionId);
  if (last && covered(last)) return { text: '' };
  const line = `정리 안 된 대화가 ${pending}건 쌓였는데 자동 정리가 아직 안 돌았어요. 적당할 때 ${NUDGE_LINE_END}`;
  const text = `<${TAG.consolidate}>정리 안 된 대화가 ${pending}건인데 쉬는 시간 자동 정리가 아직 돌지 않았다(대화가 30분 넘게 멈춘 적도 "다음 행동 및 순서: 없음" 답 뒤 쉰 적도 없거나, 예약 작업 'Secretary Idle Jobs (비서 고유 번호)'가 없거나 실패). ${LINE_PLACE.replace('{line}', line)}</${TAG.consolidate}>`;
  return { text, line };
}
