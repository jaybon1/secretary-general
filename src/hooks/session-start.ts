/**
 * What the session-start hook injects: the core profile, the main agenda (works marked for it), a status line, this PC's result paths when
 * set (resultPathsBlock), the records a person never looks at read into the secretary's notices (a DB backup gone stale,
 * the hook failures since the last session start: secretary-notices/sources.ts; the first prompt attaches them), and for a new
 * conversation the situation board (marked here, made and injected on the first prompt by session-continuity/situation-board-notice.ts).
 * The memories injected on every prompt are in prompt-memory.ts.
 */
import { boardBlock, markBoardPending } from '../session-continuity/situation-board.ts';
import { renderMainAgenda, type Store } from '../store/store.ts';
import { openSubtree } from '../workspace/work-update.ts';
import { staleSuffix } from '../todo-summary/overview.ts';
import { estimateTokens } from '../core/token-estimate.ts';
import { formatLocal } from '../core/kst-time.ts';
import { accountLabel, chatProvider } from '../usage/usage-files.ts';
import { NOTICE, TAG } from '../core/names.ts';
import { hookNoticeText } from '../core/hook-notice-text.ts';
import { forgetContextNudge } from './context-size-nudge.ts';
import { readResultPaths, type ResultPaths } from '../core/result-paths.ts';
import { noteHookError } from '../core/hook-errors.ts';
import { syncFileSources } from '../secretary-notices/sources.ts';
import { carryGuardWarnings } from '../mistake-guards/stop-guard.ts';
import { sessionKindBlock } from './session-kind.ts';

/** A record's line, or '' when reading it failed (recorded; the profile and the rest still go out). */
function recordLine(part: string, read: () => string): string {
  try {
    return read();
  } catch (err) {
    noteHookError('session-start', err, part);
    return '';
  }
}

/** SessionStart sources after which earlier injections are no longer in context. */
const CONTEXT_RESETS = new Set(['clear', 'compact']);

export function sessionStartContext(store: Store, sessionId?: string, source?: string): string {
  if (sessionId && source && CONTEXT_RESETS.has(source)) store.logUsage('context_reset', 0, { session: sessionId, source });
  // The session id stays the same over a compaction, and so would the step already nudged (decided 2026-11-12).
  if (sessionId && source === 'compact') forgetContextNudge(store, sessionId);
  // A /clear right after an answer the checks warned about: the warning goes to this session's first prompt.
  if (sessionId && source === 'clear') recordLine('guard-warn-carry', () => String(carryGuardWarnings(store, sessionId)));
  const profile = store.getProfile();
  const s = store.stats();
  // The records a person never looks at (a DB backup gone stale, the hook failures since the last count) become rows of the
  // secretary's notices, which the first prompt attaches (secretary-notices/sources.ts).
  recordLine(NOTICE.secretaryNotices, () => (syncFileSources(store, { sessionStart: true }), ''));
  const parts = [
    `<${TAG.profile}>`,
    profile
      ? `핵심 프로필 v${profile.version} (${formatLocal(profile.created_at, true)} 갱신)\n${profile.content}`
      : `핵심 프로필이 아직 없습니다. ${hookNoticeText('first-use', 'empty-profile')}`,
    `</${TAG.profile}>`,
    mainAgendaBlock(store),
    `<${TAG.status}>${chatProvider() === 'subscription' ? '' : `이 세션: ${accountLabel(chatProvider())} · `}활성 기억 ${s.memoriesActive}개 · 정리 대기 대화 ${s.unconsolidated}건</${TAG.status}>`,
  ];
  const kind = recordLine('session-kind', () => sessionKindBlock());
  if (kind) parts.push(kind);
  const paths = resultPathsBlock(readResultPaths());
  if (paths) parts.push(paths);
  // A brand-new conversation, and a compacted one (decided 2026-11-12: the summary loses detail), wakes up with the
  // situation board, which the first prompt makes and injects; not a resume. Without a session id (no first prompt will
  // know it), the board now.
  if (!source || source === 'startup' || source === 'clear' || source === 'compact') {
    if (sessionId) markBoardPending(store, sessionId, source);
    else if (source !== 'compact') parts.push(boardBlock(store));
  }
  const text = parts.join('\n');
  store.logUsage('session_start', estimateTokens(text), { profileVersion: profile?.version ?? 0 });
  return text;
}

/**
 * This PC's result paths for the AGENTS.md line on attaching paths (core/result-paths.ts: this PC's results folder, the
 * other PC's path to it, the phone address), so the rules carry no PC's path. '' when neither the other PC's path nor the
 * phone address is set (a release as installed): the answer then gives this PC's path only, as before.
 */
export function resultPathsBlock(p: ResultPaths): string {
  if (!p.otherPcRoot && !p.phoneRoot) return '';
  const parts = [`이 PC: ${p.aiRoot}`, ...(p.otherPcRoot ? [`다른 PC: ${p.otherPcRoot}`] : []), ...(p.phoneRoot ? [`폰 주소: ${p.phoneRoot}`] : [])];
  return [
    `<${TAG.resultPaths}>`,
    `결과물 상위 폴더(이 PC 전용 설정에서 읽음, 그 안 경로는 이 셋을 앞에 붙여 바꿔 쓴다): ${parts.join(' · ')}`,
    `</${TAG.resultPaths}>`,
  ].join('\n');
}

/** How many open works the main agenda block shows under each item before "… 외 N개" (the user's call: keep the block small). */
export const MAIN_AGENDA_TREE_MAX = 5;

/**
 * Read from the DB at every session start, so a /clear or compact right after a change already sees it. Under each line
 * the open works below it (the whole remaining plan: a new session's first question is one of the times it is shown).
 */
export function mainAgendaBlock(store: Store): string {
  const rows = store.mainAgenda();
  const lines = renderMainAgenda(rows)
    .split('\n')
    .flatMap((line, i) => (rows[i] ? [line + staleSuffix(store, rows[i]), ...openSubtree(store, rows[i].id, '  ', MAIN_AGENDA_TREE_MAX)] : [line]));
  return [
    `<${TAG.mainAgenda}>`,
    rows.length
      ? `주요 현안 (줄 앞 [#번호]는 업무 번호, 들여쓴 줄은 그 아래 남은 업무. 상태가 바뀌면 그 자리에서 update_work로 고친다. 주요 현안에 올리고 내리는 것은 사용자가 정한다)\n${lines.join('\n')}`
      : '주요 현안이 비어 있어요. 사용자가 올리자고 한 업무가 있으면 update_work의 main_agenda로 올린다.',
    `</${TAG.mainAgenda}>`,
  ].join('\n');
}
