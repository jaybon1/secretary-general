/**
 * 비서 DB의 진입점: Store 클래스가 갈래별 파일(기억 memories, 대화 기록 conversation-log, 업무·주요 현안 works,
 * 공간 workspaces, meta·사용량 meta-usage, 할 일 값 memory-actions, 캘린더 일정 calendar-events)의 함수를 메서드로 묶는다. 바깥은 여기서만 가져다 쓴다.
 */
import type { DatabaseSync } from 'node:sqlite';
import * as worksDb from './works.ts';
import type { NewWork, WorkEvent, WorkEventKind, WorkFilter, WorkPatch, WorkStatus, WorkWithWorkspace } from './works.ts';
import * as logDb from './conversation-log.ts';
import type { LogEntry, LogRowInfo } from './conversation-log.ts';
import * as memoryDb from './memories.ts';
import type { AnswerReason, AnswerReasonKind, Memory, MemoryKind, NewMemory, Profile } from './memories.ts';
import * as metaDb from './meta-usage.ts';
import * as titleDb from './user-title.ts';
import * as workDb from './workspaces.ts';
import type { Workspace, WorkspaceKind } from './workspaces.ts';
import * as guardDb from './mistake-guards.ts';
import * as actionDb from './memory-actions.ts';
import type { ActionInput, CloseKind, LiveAction, MemoryAction } from './memory-actions.ts';
import * as calendarDb from './calendar-events.ts';
import type { CalendarEvent } from './calendar-events.ts';
import * as noticeDb from './secretary-notices.ts';
import type { NewNotice, NoticeStatus, SecretaryNotice } from './secretary-notices.ts';
import type { GuardHit, Mistake, MistakeCause, NewMistake, TurnTools, WarnOutcome } from './mistake-guards.ts';

export {
  ANSWER_REASON_KINDS,
  MEMORY_KINDS,
  MEMORY_ORIGINS,
  ORIGIN_WORDS,
  evidenceOf,
  guessOrigin,
  type MemoryOrigin,
  MemoryRaceError,
  SUMMARY_MIN_MEMORIES,
  normalizeTags,
  writeMemoryTags,
  type AnswerReason,
  type AnswerReasonKind,
  type Memory,
  type MemoryKind,
  type NewMemory,
  type Profile,
} from './memories.ts';
export { SUMMARY_SPLIT_TOPICS, TOPIC_SPLIT, tagList, topicKey } from './tag-names.ts';
export {
  OPEN_STATUSES,
  REPORTED_EVENT_KINDS,
  WORK_EVENT_KINDS,
  WORK_EXECUTORS,
  WORK_STATUSES,
  isClosed,
  metaOf,
  renderMainAgenda,
  workNote,
  changedState,
  workState,
  type NewWork,
  type Work,
  type WorkEvent,
  type WorkEventKind,
  type WorkExecutor,
  type WorkFilter,
  type WorkPatch,
  type WorkState,
  type WorkStatus,
  type WorkWithWorkspace,
} from './works.ts';
export type { LogEntry, LogRowInfo } from './conversation-log.ts';
export {
  MISTAKE_CAUSES,
  MISTAKE_FINDERS,
  type GuardHit,
  type Mistake,
  type MistakeCause,
  type MistakeFinder,
  type NewMistake,
  type TurnTools,
  type WarnOutcome,
  type WarnPrecision,
} from './mistake-guards.ts';
export {
  ACTION_COND_KINDS,
  ACTION_OWNERS,
  ACTION_STATES,
  CLOSE_KINDS,
  CLOSE_WORDS,
  REVIEW_DAYS,
  actionNote,
  addLocalDays,
  normalizeReview,
  reviewTarget,
  checkCondition,
  conditionText,
  dueDate,
  localToUtc,
  normalizeDue,
  parseCondition,
  type ActionCondKind,
  type ActionCondition,
  type ActionInput,
  type ActionOwner,
  type ActionState,
  type CloseKind,
  type LiveAction,
  type MemoryAction,
} from './memory-actions.ts';
export type { CalendarEvent } from './calendar-events.ts';
export { NOTICE_KINDS, NOTICE_STATUSES, type NewNotice, type NoticeKind, type NoticeStatus, type SecretaryNotice } from './secretary-notices.ts';
export { WORKSPACE_KINDS, type Workspace, type WorkspaceKind } from './workspaces.ts';

export class Store {
  readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  // ---- memories (store/memories.ts) ----------------------------------------

  remember(input: NewMemory): { id: number; superseded: number[] } {
    return memoryDb.remember(this.db, input);
  }

  maxMemoryId(): number {
    return memoryDb.maxMemoryId(this.db);
  }

  /**
   * Active memories (summaries left out) among `ids` saved after `sinceIso`: the candidates
   * a new memory may be repeating.
   */
  recentMemories(ids: number[], sinceIso: string): Memory[] {
    return memoryDb.recentMemories(this.db, ids, sinceIso);
  }

  /** Marks a memory as no longer true. History is kept; it just stops being recalled. */
  forget(id: number, reason: string, closeAs?: { kind: CloseKind; by: string }): boolean {
    return memoryDb.forget(this.db, id, reason, closeAs);
  }
  /** The consolidation judge's writes in one transaction (memories.ts rememberJudged). */
  rememberJudged(w: memoryDb.JudgedWrite): ReturnType<typeof memoryDb.rememberJudged> {
    return memoryDb.rememberJudged(this.db, w);
  }

  supersedeWith(id: number, byId: number): boolean {
    return memoryDb.supersedeWith(this.db, id, byId);
  }
  /** A replaced or forgotten memory live again (memories.ts restoreMemory). */
  restoreMemory(id: number): boolean {
    return memoryDb.restoreMemory(this.db, id);
  }

  getMemory(id: number): Memory | undefined {
    return memoryDb.getMemory(this.db, id);
  }

  listMemories(opts?: { kind?: MemoryKind; topic?: string; includeInvalid?: boolean; limit?: number }): Memory[] {
    return memoryDb.listMemories(this.db, opts);
  }

  /** Full-text candidates, best bm25 first. `rank` is FTS5 bm25 (lower = better). */
  searchMemories(query: string, opts: { includeInvalid?: boolean; limit: number }): Array<Memory & { rank: number }> {
    return memoryDb.searchMemories(this.db, query, opts);
  }

  /** Document frequency of each term across all indexed memories, plus the corpus size. */
  corpusStats(terms: string[]): { docCount: number; docFreq: Map<string, number> } {
    return memoryDb.corpusStats(this.db, terms);
  }

  memoriesWithoutVector(model: string): Array<{ id: number; content: string; tags: string }> {
    return memoryDb.memoriesWithoutVector(this.db, model);
  }

  /** Removes vectors left by an earlier model or embedding input. */
  dropVectorsExcept(model: string): void {
    memoryDb.dropVectorsExcept(this.db, model);
  }

  saveVectors(model: string, rows: Array<{ id: number; vector: Float32Array }>): void {
    memoryDb.saveVectors(this.db, model, rows);
  }

  /** Active memories per topic (first tag), summaries not counted, with the topic's current summary id if any. */
  topics(): Array<{ topic: string; count: number; summaryId: number | null; summaryAt: string | null; latestAt: string }> {
    return memoryDb.topics(this.db);
  }

  /** Active memories of a topic made after a summary of it (its created_at): what the summary does not know yet. */
  newerInTopic(topic: string, after: string, limit = 20): number[] {
    return memoryDb.newerInTopic(this.db, topic, after, limit);
  }

  endedInTopic(topic: string, after: string, limit = 20): Array<{ id: number; by: number | null }> {
    return memoryDb.endedInTopic(this.db, topic, after, limit);
  }

  vectors(model: string, includeInvalid?: boolean): Array<{ id: number; vector: Float32Array }> {
    return memoryDb.vectors(this.db, model, includeInvalid);
  }

  touch(ids: number[]): void {
    memoryDb.touch(this.db, ids);
  }

  /** Active memories saved in a session (linked by the Stop hook or /consolidate). */
  sessionMemoryIds(sessionId: string): number[] {
    return memoryDb.sessionMemoryIds(this.db, sessionId);
  }

  // ---- tags (store/memories.ts, the tag tables of migration 21) ----------------

  /** A memory's tags in order (the first its topic). */
  tagsOf(memoryId: number): string[] {
    return memoryDb.tagsOf(this.db, memoryId);
  }

  /** Tags written again at the end of a live memory's content taken off (kept as tags); null when it has none. */
  stripTrailingTags(memoryId: number): { content: string; tags: string[] } | null {
    return memoryDb.stripTrailingTags(this.db, memoryId);
  }

  /** Topic summaries unlinked from the conversation rows an old link step tied them to. Returns how many changed. */
  unlinkSummaries(ids: number[]): number {
    return memoryDb.unlinkSummaries(this.db, ids);
  }

  /** Live memories other than topic summaries with their topic tag and kind. */
  liveTopicTags(): Array<{ id: number; kind: MemoryKind; topic: string }> {
    return memoryDb.liveTopicTags(this.db);
  }

  /** Pairs of close memories the consolidation has judged, as "older:newer". */
  checkedPairs(): Set<string> {
    return memoryDb.checkedPairs(this.db);
  }

  recordPairCheck(olderId: number, newerId: number, verdict: string): void {
    memoryDb.recordPairCheck(this.db, olderId, newerId, verdict);
  }

  /** The live memories each of these conversation rows gave (source_log_id), by row. */
  memoriesFromRows(logIds: number[]): Map<number, number[]> {
    return memoryDb.memoriesFromRows(this.db, logIds);
  }

  /** Why the consolidation left an answer row without a memory (memory/missed-answers.ts checks it first). */
  setAnswerReason(logId: number, reason: AnswerReasonKind, memoryId: number | null): void {
    memoryDb.setAnswerReason(this.db, logId, reason, memoryId);
  }

  answerReasons(logIds: number[]): Map<number, AnswerReason> {
    return memoryDb.answerReasons(this.db, logIds);
  }

  // ---- action values (store/memory-actions.ts) --------------------------------

  /** An action memory's owner, due date, condition and state; only the given fields change (a new row needs its owner). */
  setAction(memoryId: number, input: ActionInput): MemoryAction {
    return actionDb.setAction(this.db, memoryId, input);
  }

  getAction(memoryId: number): MemoryAction | undefined {
    return actionDb.getAction(this.db, memoryId);
  }

  /** A model's "seems done" (the memory consolidation's): shown only, the secretary checks and closes the memory. */
  markActionDone(memoryId: number, logId: number | null): boolean {
    return actionDb.markActionDone(this.db, memoryId, logId);
  }

  /** Every live action memory, oldest first, with its row if it has one. */
  liveActions(): LiveAction[] {
    return actionDb.liveActions(this.db);
  }

  /** Keeps how a to-do memory was closed; false for a memory that is not a to-do. */
  setCloseKind(memoryId: number, kind: CloseKind, by: string): boolean {
    return actionDb.setCloseKind(this.db, memoryId, kind, by);
  }

  getCloseKind(memoryId: number): CloseKind | undefined {
    return actionDb.getCloseKind(this.db, memoryId);
  }

  /** Closed to-do memories counted by how they were closed. */
  closedActionCounts(): ReturnType<typeof actionDb.closedActionCounts> {
    return actionDb.closedActionCounts(this.db);
  }

  // ---- calendar (store/calendar-events.ts) ------------------------------------

  replaceCalendarRange(fromIso: string, toIso: string, events: CalendarEvent[], fetchedAt: string): number {
    return calendarDb.replaceCalendarRange(this.db, fromIso, toIso, events, fetchedAt);
  }

  calendarEventsBetween(fromIso: string, toIso: string): CalendarEvent[] {
    return calendarDb.calendarEventsBetween(this.db, fromIso, toIso);
  }

  // ---- profile (store/memories.ts) -----------------------------------------

  getProfile(): Profile | undefined {
    return memoryDb.getProfile(this.db);
  }

  updateProfile(content: string, reason: string): Profile {
    return memoryDb.updateProfile(this.db, content, reason);
  }

  // ---- works and the main agenda (store/works.ts) ----------------------------------

  /** A new work, and its steps (rows under it, in the order given) in the same transaction. */
  createWork(w: NewWork, opts?: { steps?: Array<Omit<NewWork, 'parentId' | 'position'>>; actor?: string }): { work: WorkWithWorkspace; steps: WorkWithWorkspace[] } {
    return worksDb.createWork(this.db, w, opts);
  }

  getWork(id: number): WorkWithWorkspace | undefined {
    return worksDb.getWork(this.db, id);
  }

  /** Only the given fields change (history rows for status, main agenda and reported events); undefined if there is no such work. */
  updateWork(id: number, patch: WorkPatch, actor?: string): WorkWithWorkspace | undefined {
    return worksDb.updateWork(this.db, id, patch, actor);
  }

  /** Most recently updated first. */
  listWorks(f?: WorkFilter): WorkWithWorkspace[] {
    return worksDb.listWorks(this.db, f);
  }

  /** The latest update of a work and the works below it (store/works.ts treeUpdatedAt). */
  workTreeUpdatedAt(id: number): string | undefined {
    return worksDb.treeUpdatedAt(this.db, id);
  }

  /** The rows right under a work, in order. */
  childWorks(id: number): WorkWithWorkspace[] {
    return worksDb.childWorks(this.db, id);
  }

  /** The works a work sits under, nearest first. */
  ancestorWorks(id: number): ReturnType<typeof worksDb.ancestorWorks> {
    return worksDb.ancestorWorks(this.db, id);
  }

  /** A work's history, oldest first (the last `limit` rows when given). */
  workEvents(workId: number, limit?: number): WorkEvent[] {
    return worksDb.workEvents(this.db, workId, limit);
  }

  /** One history row; what the secretary writes is handled as it is written, a program's waits for the secretary unless it says `handled`. */
  addWorkEvent(e: { workId: number; kind: WorkEventKind; status?: WorkStatus | null; text?: string; actor?: string; sourceLogId?: number | null; handled?: boolean }): WorkEvent {
    return worksDb.addWorkEvent(this.db, e);
  }

  /** The history rows still waiting for the secretary (a program wrote them), oldest first, with their work's title and status. */
  unhandledWorkEvents(limit?: number): ReturnType<typeof worksDb.unhandledWorkEvents> {
    return worksDb.unhandledWorkEvents(this.db, limit);
  }

  /** History rows marked handled (those already handled are left as they are); returns how many changed. */
  handleWorkEvents(ids: number[], at?: string): number {
    return worksDb.handleWorkEvents(this.db, ids, at);
  }

  /** The main agenda: the works it is turned on for, oldest first. */
  mainAgenda(): WorkWithWorkspace[] {
    return worksDb.mainAgendaWorks(this.db);
  }

  // ---- raw log (store/conversation-log.ts) ----------------------------------------------

  /** Idempotent: entries already archived (same message_uuid) are skipped. */
  appendLog(entries: Array<Omit<LogEntry, 'id'>>): number {
    return logDb.appendLog(this.db, entries);
  }

  searchLog(query: string, opts: { limit: number; sessionId?: string }): Array<LogEntry & { rank: number }> {
    return logDb.searchLog(this.db, query, opts);
  }

  /**
   * Run after a turn is archived: the memories this session saved during the turn (ids from its transcript, created after
   * its prompt and not yet linked) point at that prompt, so their source conversation can be opened later.
   */
  linkTurnMemories(sessionId: string, ids: number[]): number {
    return logDb.linkTurnMemories(this.db, sessionId, ids);
  }

  /** Log rows of these transcript messages (a recap's derived uuid included), oldest first, without their text. */
  logInfoByUuids(uuids: string[]): LogRowInfo[] {
    return logDb.logInfoByUuids(this.db, uuids);
  }

  /** Still-valid memories linked to these log entries, or among `ids`, with when they were saved. */
  memoriesForRewind(logIds: number[], ids: number[]): Array<{ id: number; created_at: string }> {
    return logDb.memoriesForRewind(this.db, logIds, ids);
  }

  /**
   * Removes log entries for good, keeps ingest from logging them again, and invalidates `forgetIds`, in one
   * transaction. Only log/purge.ts deleteLogRows calls it (it copies the rows aside first).
   */
  dropLogRows(logIds: number[], forgetIds: number[], reason: string, at: string): { forgotten: number[] } {
    return logDb.dropLogEntries(this.db, logIds, forgetIds, reason, at);
  }

  /** The conversation around one log entry, within its session, oldest first. */
  logAround(logId: number, before: number, after: number): LogEntry[] {
    return logDb.logAround(this.db, logId, before, after);
  }

  /** The most recently active session other than `excludeId`, with its last entry time. */
  lastOtherSession(excludeId?: string, role?: 'user' | 'assistant'): { session_id: string; last_at: string } | undefined {
    return logDb.lastOtherSession(this.db, excludeId, role);
  }

  /** Each of these sessions' newest conversation row time (sessions with none left out). */
  lastLogAtBySession(ids: string[]): Map<string, string> {
    return logDb.lastLogAtBySession(this.db, ids);
  }

  /** The last `n` entries of a session (id or 8-char prefix), oldest first. */
  sessionTail(sessionId: string, n: number, role?: 'user' | 'assistant'): LogEntry[] {
    return logDb.sessionTail(this.db, sessionId, n, role);
  }

  /** A session's last answer: its newest assistant row, the end-of-turn recap row passed over. */
  lastAnswer(sessionId: string): LogEntry | undefined {
    return logDb.lastAnswer(this.db, sessionId);
  }

  /** A session's entries with id in (afterId, beforeId), oldest first. */
  sessionBetween(sessionId: string, afterId: number, beforeId: number, role?: 'user' | 'assistant'): LogEntry[] {
    return logDb.sessionBetween(this.db, sessionId, afterId, beforeId, role);
  }

  /** When the newest log entry was written (any session), or undefined for an empty log. */
  lastLogAt(): string | undefined {
    return logDb.lastLogAt(this.db);
  }

  /** Every log entry after `logId`, across sessions, oldest first. */
  logAfter(logId: number): LogEntry[] {
    return logDb.logAfter(this.db, logId);
  }

  /** Log entries with id in (afterId, throughId], across sessions, oldest first. */
  logRange(afterId: number, throughId: number): LogEntry[] {
    return logDb.logRange(this.db, afterId, throughId);
  }

  /** The last log id written before `iso` (0 when none was). */
  lastLogIdBefore(iso: string): number {
    return logDb.lastLogIdBefore(this.db, iso);
  }

  /** Log entries after the consolidation watermark, oldest first. */
  unconsolidatedLog(limit: number): LogEntry[] {
    return logDb.unconsolidatedLog(this.db, limit);
  }

  consolidatedThrough(): number {
    return logDb.consolidatedThrough(this.db);
  }

  markConsolidated(throughLogId: number): void {
    logDb.markConsolidated(this.db, throughLogId);
  }

  // ---- workspaces (store/workspaces.ts) ------- --------------------------------------

  createWorkspace(w: { kind: WorkspaceKind; name: string; title: string; purpose: string; folder: string; agents: string[] }): Workspace {
    return workDb.createWorkspace(this.db, w);
  }

  getWorkspace(id: number): Workspace | undefined {
    return workDb.getWorkspace(this.db, id);
  }

  /** Points a workspace at its folder's new location (the secretary was moved). */
  moveWorkspace(id: number, folder: string): Workspace {
    return workDb.moveWorkspace(this.db, id, folder);
  }

  /** Retires a workspace whose folder was moved aside to `folder`; its works keep pointing at it. */
  archiveWorkspace(id: number, folder: string): Workspace {
    return workDb.archiveWorkspace(this.db, id, folder);
  }

  quickWorkspace(): Workspace | undefined {
    return workDb.quickWorkspace(this.db);
  }

  /** Workspaces still taking work, most recently used first, with how many works each has handled. */
  listWorkspaces(): Array<Workspace & { work_count: number }> {
    return workDb.listWorkspaces(this.db);
  }

  // ---- the user's title (store/user-title.ts) --------------------------------------

  /** The name the user is called by, kept in the DB (meta user_title), or null. */
  userTitle(): string | null {
    return titleDb.getUserTitle(this.db);
  }

  /** Sets it (the trailing 님 taken off); 사용자 itself clears it. Returns what is kept. */
  setUserTitle(title: string): string | null {
    return titleDb.setUserTitle(this.db, title);
  }

  clearUserTitle(): void {
    titleDb.clearUserTitle(this.db);
  }

  // ---- meta / usage (store/meta-usage.ts) ----------------------------------------

  getMeta(key: string): string | undefined {
    return metaDb.getMeta(this.db, key);
  }

  setMeta(key: string, value: string): void {
    metaDb.setMeta(this.db, key, value);
  }

  /** A meta value stored as JSON (see setJson). */
  getJson<T>(key: string): T | undefined {
    return metaDb.getJson<T>(this.db, key);
  }

  setJson(key: string, value: unknown): void {
    metaDb.setJson(this.db, key, value);
  }

  /**
   * The "tell once" notices: true (and `mark` saved under `key`) unless the saved mark already
   * covers this one (`covered`, by default: the same mark).
   */
  markOnce(key: string, mark: string, covered?: (last: string) => boolean): boolean {
    return metaDb.markOnce(this.db, key, mark, covered);
  }

  /** Drops per-session meta keys (prefix + session id) of sessions with nothing logged for `idleMs`. Returns how many. */
  pruneSessionMeta(prefixes: string[], idleMs: number, now?: number): number {
    return metaDb.pruneSessionMeta(this.db, prefixes, idleMs, now);
  }

  deleteMeta(key: string): void {
    metaDb.deleteMeta(this.db, key);
  }

  metaWithPrefix(prefix: string): Array<{ key: string; value: string }> {
    return metaDb.metaWithPrefix(this.db, prefix);
  }

  logUsage(event: string, tokens: number, detail?: unknown): void {
    metaDb.logUsage(this.db, event, tokens, detail);
  }

  /**
   * Memory ids auto-injected into this session since its context was last
   * reset (/clear, compaction). Those are still in the conversation, so
   * injecting them again would only pay for them twice.
   */
  injectedIds(sessionId: string): Set<number> {
    return metaDb.injectedIds(this.db, sessionId);
  }

  /** The usage_log id of this session's last /clear or compaction (0: none): what was injected before it is gone. */
  lastContextReset(sessionId: string): number {
    return metaDb.lastContextReset(this.db, sessionId);
  }

  // ---- the secretary's notices (store/secretary-notices.ts) ------------------------------

  /** Adds a notice row; a dedupe key the source already used gives the row already there (added: false). */
  addNotice(n: NewNotice): { notice: SecretaryNotice; added: boolean } {
    return noticeDb.addNotice(this.db, n);
  }

  getNotice(id: number): SecretaryNotice | undefined {
    return noticeDb.getNotice(this.db, id);
  }

  /** Newest first. */
  listNotices(opts?: { open?: boolean; source?: string; limit?: number }): SecretaryNotice[] {
    return noticeDb.listNotices(this.db, opts);
  }

  updateNotice(id: number, patch: Parameters<typeof noticeDb.updateNotice>[2], now?: string): SecretaryNotice | undefined {
    return noticeDb.updateNotice(this.db, id, patch, now);
  }

  /** Takes a row for delivery (true for one caller only, until `staleMs` passes). */
  claimNotice(id: number, staleMs: number, now?: number): boolean {
    return noticeDb.claimNotice(this.db, id, staleMs, now);
  }

  /** How far a record file was read into notice rows. */
  noticeCursor(source: string): string | undefined {
    return noticeDb.getCursor(this.db, source);
  }

  setNoticeCursor(source: string, through: string): void {
    noticeDb.setCursor(this.db, source, through);
  }

  /** Rows with these statuses, oldest first. */
  noticesWithStatus(statuses: NoticeStatus[]): SecretaryNotice[] {
    return noticeDb.noticesWithStatus(this.db, statuses);
  }

  // ---- mistake guards (store/mistake-guards.ts) -----------------------------------------

  /** One turn's tool names and check results (the Stop hook, when the turn really ends). */
  saveTurnTools(t: { sessionId: string; turnUuid: string; tools: string[]; guard: GuardHit[] }): void {
    guardDb.saveTurnTools(this.db, t);
  }

  /** Newest first. */
  turnTools(opts?: { sessionId?: string; limit?: number }): TurnTools[] {
    return guardDb.turnTools(this.db, opts);
  }

  guardHitSummary(since: string): ReturnType<typeof guardDb.guardHitSummary> {
    return guardDb.guardHitSummary(this.db, since);
  }

  /** How one turn's Stop warnings came out, by check (stop-guard.ts, once the answer after their notice ends). */
  markWarnOutcomes(sessionId: string, turnUuid: string, outcomes: Record<string, WarnOutcome>): number {
    return guardDb.markWarnOutcomes(this.db, sessionId, turnUuid, outcomes);
  }

  /** Per Stop warning since a time: turns caught, set right next, not set right (list_mistakes, the dashboard). */
  warnPrecision(since: string): ReturnType<typeof guardDb.warnPrecision> {
    return guardDb.warnPrecision(this.db, since);
  }

  recordMistake(m: NewMistake): Mistake {
    return guardDb.recordMistake(this.db, m);
  }

  updateMistake(id: number, patch: { group?: string; guard?: string; recurred?: boolean; harm?: string; ruleRef?: string }): Mistake | undefined {
    return guardDb.updateMistake(this.db, id, patch);
  }

  /** Newest first. */
  listMistakes(opts?: { group?: string; cause?: MistakeCause; limit?: number }): Mistake[] {
    return guardDb.listMistakes(this.db, opts);
  }

  mistakeGroups(): ReturnType<typeof guardDb.mistakeGroups> {
    return guardDb.mistakeGroups(this.db);
  }

  /** Counts across every part of the DB (the stats tool, the CLI, the hooks' notices). */
  stats() {
    const one = (sql: string, ...params: number[]) => Number((this.db.prepare(sql).get(...params) as { n: number }).n);
    return {
      memoriesActive: one('SELECT count(*) n FROM memories WHERE valid_to IS NULL'),
      memoriesInvalidated: one('SELECT count(*) n FROM memories WHERE valid_to IS NOT NULL'),
      logEntries: one('SELECT count(*) n FROM raw_log'),
      unconsolidated: one('SELECT count(*) n FROM raw_log WHERE id > ?', this.consolidatedThrough()),
      profileVersion: this.getProfile()?.version ?? 0,
      injectedTokensLast7d: one(
        `SELECT coalesce(sum(tokens), 0) n FROM usage_log WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')`,
      ),
    };
  }
}
