/**
 * The names other places know the secretary by, in one file: cli commands (`node src/cli.ts <command>`, called by scripts,
 * scheduled tasks and skills), the prompt hook's notice ids (features.json notices, hooks/prompt-notices.ts), the install
 * check's item ids (features.json checks, a user's skip list, setup/check-items.ts), the scheduled tasks' ids
 * (features.json scheduledTasks, install-scheduled-tasks.ps1 -Task) and the tags the hooks inject
 * (`<secretary-…>`, read by AGENTS.md). Code takes them from here, never as a string of its own, so a
 * rename is one line here plus its readers outside the code (AGENTS.md, skills, scripts, features.json); npm test
 * (test/names.test.ts) finds one written out again anywhere else in src/.
 */

/** cli commands (src/cli.ts). */
export const CLI = {
  hook: 'hook',
  setupCheck: 'setup-check',
  skillLinks: 'skill-links',
  semanticSearchServer: 'semantic-search-server',
  usagePoll: 'usage-poll',
  subscriptionPick: 'subscription-pick',
  subscription: 'subscription',
  workspaceLinks: 'workspace-links',
  workspaceAuxFolders: 'workspace-aux-folders',
  memoryStats: 'memory-stats',
  userTitle: 'user-title',
  dbBackup: 'db-backup',
  ingestTranscript: 'ingest-transcript',
  rewindClean: 'rewind-clean',
  purgeLog: 'purge-log',
  catchUpTranscripts: 'catch-up-transcripts',
  situationBoardShow: 'situation-board-show',
  idleJobs: 'idle-jobs',
  memoryConsolidation: 'memory-consolidation',
  missedAnswers: 'missed-answers',
  sessionHandoffWake: 'session-handoff-wake',
  archiveWorkspace: 'archive-workspace',
  actionSet: 'action-set',
  actionList: 'action-list',
  calendarFetch: 'calendar-fetch',
  todoSummary: 'todo-summary',
  workerAsking: 'worker-asking',
  workerTranscript: 'worker-transcript',
  workerStatus: 'worker-status',
  workerAgent: 'worker-agent',
  jobStall: 'job-stall',
  backupRecord: 'backup-record',
  secretaryNotice: 'secretary-notice',
  regularJob: 'regular-job',
} as const;

/** The prompt hook's notices (hooks/prompt-notices.ts; features.json notices). */
export const NOTICE = {
  usageGuardOverride: 'usage-guard-override',
  subscriptionRouting: 'subscription-routing',
  setupCheck: 'setup-check',
  watchMissing: 'watch-missing',
  workEvents: 'work-events',
  contextSize: 'context-size',
  memoryConsolidation: 'memory-consolidation',
  rewind: 'rewind',
  purge: 'purge',
  situationBoard: 'situation-board',
  memoryCore: 'memory-core',
  answerCheckWarn: 'answer-check-warn',
  questionLabel: 'question-label',
  todoSummary: 'todo-summary',
  secretaryNotices: 'secretary-notices',
  answerTurn: 'answer-turn',
} as const;

/** The secretary's own MCP tools other places name (hooks read a turn's tool calls by them: answer-compose/). */
export const TOOL = {
  composeAnswer: 'compose_answer',
  /** Outside work: a one-time allowance on the user's words, rules per work or workspace (outward-gate/; the hook's refusal names it). */
  outwardGate: 'outward_gate',
} as const;

/** A tool of the secretary's MCP server as the transcript names it (mcp__secretary__<tool>). */
export const mcpToolName = (tool: string) => `mcp__secretary__${tool}`;

/** The install check's items (setup/check-items.ts; features.json checks, `setup-check --skip`). */
export const CHECK = {
  features: 'features',
  db: 'db',
  npmPackages: 'npm-packages',
  semanticSearchModel: 'semantic-search-model',
  skills: 'skills',
  entryPoints: 'entry-points',
  releaseFiles: 'release-files',
  secretaryDirEnv: 'secretary-dir-env',
  workspaceLinks: 'workspace-links',
  workspaceAuxFolders: 'workspace-aux-folders',
  providerPersonalData: 'provider-personal-data',
  serverTask: 'server-task',
  serverRunning: 'server-running',
  backupTask: 'backup-task',
  idleJobsTask: 'idle-jobs-task',
  usageHooks: 'usage-hooks',
  phonePush: 'phone-push',
  providerKey: 'provider-key',
} as const;

/**
 * The scheduled tasks' ids (features.json scheduledTasks id, scripts/scheduled/install-scheduled-tasks.ps1 -Task; the
 * registered name is features.json's name with the secretary id after it, setup/check-items.ts).
 */
export const TASK = {
  server: 'server',
  backup: 'backup',
  idleJobs: 'idle-jobs',
  ntfy: 'ntfy',
} as const;

/** The staff members: src/staff/<name>.json, run through run-job -Staff <name> in workspaces/_staff/<name>. */
export const STAFF = {
  memoryConsolidation: 'memory-consolidation',
  memoryReview: 'memory-review',
} as const;

/** The feature ids (features.json) the code itself asks about: whether the feature is turned on. */
export const FEATURE = {
  phonePush: 'phone-push',
  usagePoll: 'usage-poll',
  idleJobs: 'idle-jobs',
  dashboard: 'dashboard',
  mistakeGuards: 'mistake-guards',
  todoSummary: 'todo-summary',
  noticeWake: 'notice-wake',
  answerCompose: 'answer-compose',
  outwardGate: 'outward-gate',
} as const;

/**
 * The sources of the secretary's notices (secretary_notices.source, src/secretary-notices/): scripts pass them to
 * `secretary-notice add --source`, the phone-push settings' noticeSources pick them, and the prompt hook finds each one's
 * words in .agents/hook-notices/ by them. A new scheduled job may use a name of its own.
 */
export const NOTICE_SOURCE = {
  jobStall: 'job-stall',
  workerWatch: 'worker-watch',
  waitJob: 'wait-job',
  memoryConsolidation: 'memory-consolidation',
  dbBackup: 'db-backup',
  hookError: 'hook-error',
  /** A work going or waiting on the user with no history for long (idle/work-checks.ts). */
  workStall: 'work-stall',
  /** A work whose runs failed several times in a row (idle/work-checks.ts). */
  workFailing: 'work-failing',
  /** A work going or waiting on the user whose rows under it have all closed (idle/work-checks.ts). */
  workChildrenDone: 'work-children-done',
  /** A regular job's report (idle/regular-jobs.ts): a wake. */
  regularJob: 'regular-job',
} as const;

/** The tags the hooks wrap what they inject in: `<secretary-…>` (AGENTS.md says what each asks of the secretary). */
export const TAG = {
  profile: 'secretary-profile',
  mainAgenda: 'secretary-main-agenda',
  status: 'secretary-status',
  sessionKind: 'secretary-session-kind',
  resultPaths: 'secretary-paths',
  situationBoard: 'secretary-board',
  memory: 'secretary-memory',
  semanticSearchServer: 'secretary-semantic-search-server',
  watch: 'secretary-watch',
  usage: 'secretary-usage',
  contextSize: 'secretary-context-size',
  questionLabel: 'secretary-question-label',
  answerCheck: 'secretary-answer-check',
  setup: 'secretary-setup',
  rewind: 'secretary-rewind',
  purge: 'secretary-purge',
  purgePreview: 'secretary-purge-preview',
  purgeCode: 'secretary-purge-code',
  purgeDone: 'secretary-purge-done',
  consolidate: 'secretary-consolidate',
  consolidateReport: 'secretary-consolidate-report',
  todoSummary: 'secretary-todo',
  todoDue: 'secretary-todo-due',
  hookError: 'secretary-hook-error',
  notice: 'secretary-notice',
  turn: 'secretary-turn',
} as const;
