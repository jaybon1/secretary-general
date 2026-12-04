/**
 * Command-line entry point: `node src/cli.ts <command> …`. Every command, what it takes and what it does is one entry of
 * COMMANDS below; the usage line (`node src/cli.ts` with no command, or a word it does not know) is made from them.
 * Each command loads its own modules when it runs (`await import` in its run): a light command (worker-status, a hook)
 * does not load every other command's code first. Only small core files are imported at the top.
 *
 * A command that fails prints one line, `오류: <message> (<file:line>)`, and exits 1; the whole trace goes to the records
 * folder's cli-errors.log (core/cli-errors.ts). A hook's failure is kept apart (core/hook-errors.ts) and exits 0.
 *
 * Only the hooks and the commands that write make secretary.db when it is missing. The ones that only look (an entry's
 * viewOnly: any --dry-run, memory-stats, situation-board-show, db-backup, purge-log without --confirm …) say there is none
 * and skip what needs it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { cliErrorLine, noteCliError } from './core/cli-errors.ts';
import { DB_PATH, PROJECT_ROOT } from './core/config.ts';
import { readJsonStrict } from './core/json-file.ts';
import type { ConsolidateJob } from './memory/consolidate-run.ts';
import { CLI } from './core/names.ts';
import type { ActionInput, ActionOwner, ActionState, CloseKind, Store } from './store/store.ts';
import { WORKER_TRANSCRIPT_WHAT, workerTranscript } from './workspace/worker-transcript.ts';
import type { BackupRun } from './core/backup-record.ts';

/**
 * One command. `args` are the words after its name. A command with `db` opens the database and gets the store; its
 * `viewOnly` says when a run only looks (a missing database is then said and skipped, not made empty).
 */
type Command = (
  | { usage: string; db?: false; run: (args: string[]) => void | Promise<void> }
  | { usage: string; db: true; viewOnly?: (args: string[]) => boolean; run: (args: string[], store: Store) => void | Promise<void> }
) & {
  /** A usage kept in the command's own module: read only when the usage is printed, so the module loads with its command. */
  usageFrom?: () => Promise<string>;
};

/** The word after `name` in `args` (from index `from` on); undefined when the name is not there. */
const option = (args: string[], name: string, from = 0): string | undefined => {
  const i = args.indexOf(name, from);
  return i >= 0 ? args[i + 1] : undefined;
};
/** Like option, and the name and its word are taken out of `args`. */
const takeOption = (args: string[], name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
/** A usage error whose place (core/cli-errors.ts firstPlace) is the command that threw it, not this helper. */
const usageError = (name: string): Error => {
  const err = new Error(`usage: ${name} ${COMMANDS[name].usage}`);
  Error.captureStackTrace(err, usageError);
  return err;
};
const always = () => true;

const COMMANDS: Record<string, Command> = {
  // Called by Claude Code hooks (JSON on stdin). A memory hiccup must never block the conversation: report and exit 0.
  // Claude Code shows no stderr of a hook that exits 0, so the failure goes into the records folder, and the session-start
  // and prompt hooks say in one line what is missing (core/hook-errors.ts).
  [CLI.hook]: {
    usage: 'session-start|prompt|stop',
    async run([name]) {
      const { currentHookSession, hookFailureOutput, runHook } = await import('./hooks/run-hook.ts');
      const { noteHookError } = await import('./core/hook-errors.ts');
      try {
        await runHook(name);
      } catch (err) {
        process.stderr.write(`[secretary] ${name} hook failed: ${(err as Error).stack ?? err}\n`);
        noteHookError(name, err, undefined, { session: currentHookSession() });
        const out = hookFailureOutput(name);
        if (out) process.stdout.write(out);
      }
    },
  },
  // The install check (what the session-start notice is built from). No database: a fresh copy can check itself before its first session.
  [CLI.setupCheck]: {
    usage: '[--skip <id,…> | --unskip <id,…|all>]',
    async run(args) {
      const { offFeatureChecks } = await import('./core/features.ts');
      const { checkSetup, formatReport, saveReport, setSkip, setupOptions } = await import('./setup/setup-check.ts');
      const o = setupOptions();
      const flag = args.findIndex((a) => a === '--skip' || a === '--unskip');
      if (flag >= 0) {
        const ids = (args[flag + 1] ?? '').split(',').filter(Boolean);
        if (!ids.length) throw usageError(CLI.setupCheck);
        console.log(`뺀 항목: ${setSkip(o.cacheFile, ids, args[flag] === '--unskip').join(', ') || '(없음)'}`);
        return;
      }
      const cache = saveReport(await checkSetup(o), o.cacheFile);
      console.log(formatReport(cache, cache.skip, offFeatureChecks(o.root)));
    },
  },
  // This folder's skills (install check item 'skills'): skills in .agents/skills, .claude/skills a link to it, common skills
  // from common-skills.json; a real .claude/skills folder's skills moved into .agents/skills, an off feature's skill to
  // .agents/skills-off (back when on). --dry-run only lists. No database.
  [CLI.skillLinks]: {
    usage: '[--dry-run]',
    async run(args) {
      const { commonSkillsDirOf } = await import('./workspace/secretary-link.ts');
      const { commonSkillProblem, fixCommonSkills } = await import('./workspace/common-skills.ts');
      const { fixSkillLinks, formatSkillLinkFix } = await import('./workspace/skill-links.ts');
      const { fixFeatureSkills, formatFeatureSkills } = await import('./setup/feature-skills.ts');
      const dry = args.includes('--dry-run');
      // An optional feature's skill to its place first (on: .agents/skills, off: .agents/skills-off; setup/feature-skills.ts).
      const placed = fixFeatureSkills(PROJECT_ROOT, dry);
      for (const line of formatFeatureSkills(placed.plan, !dry)) console.log(line);
      for (const f of placed.failed) console.log(`실패: ${f}`);
      if (placed.failed.length) process.exitCode = 1;
      const fix = fixSkillLinks(PROJECT_ROOT, { dryRun: dry });
      for (const line of formatSkillLinkFix(fix, dry)) console.log(line);
      await shippedCommonSkills(dry);
      const common = commonSkillProblem(PROJECT_ROOT, commonSkillsDirOf(PROJECT_ROOT));
      if (common) {
        if (!dry) fixCommonSkills(PROJECT_ROOT, commonSkillsDirOf(PROJECT_ROOT));
        const left = dry ? common : commonSkillProblem(PROJECT_ROOT, commonSkillsDirOf(PROJECT_ROOT));
        console.log(`공통 스킬(common-skills.json): ${dry ? `고칠 것 (${common})` : left ? `고쳤고 남은 것 (${left})` : `고침 (${common})`}`);
      }
      if (fix.failed.length) process.exitCode = 1;
    },
  },
  // What the work-session scripts (scripts/worker/) read from a work session's transcript, only through this: its last
  // answer, the last call's context size, the file; received: 있음|없음 and the file, whether a line carries the text
  // (send-worker checks its message reached the session). Nothing printed and exit code 2 when none
  // (workspace/worker-transcript.ts). No database.
  [CLI.workerTranscript]: {
    usage: `<${WORKER_TRANSCRIPT_WHAT.join('|')}> <config folder> <work session id> [<session uuid>] [--text <글> (received)]`,
    run(args) {
      const rest = args.slice(1);
      const text = takeOption(rest, '--text');
      const [configDir, id, sessionId] = rest;
      const what = WORKER_TRANSCRIPT_WHAT.find((w) => w === args[0]);
      if (!what || !configDir || !id || (what === 'received' && !text)) throw usageError(CLI.workerTranscript);
      const lines = workerTranscript(what, configDir, id, sessionId, text);
      if (lines) for (const line of lines) console.log(line);
      else process.exitCode = 2;
    },
  },
  // run-job's result text read back from its transcript (scripts/run-job/run-job.ps1): when background events woke the
  // session after its report and those turns called no tool, the report goes first and their answers below it
  // (workspace/run-job-result.ts). Prints changed (written to the out file) | same | none (no transcript). No database.
  [CLI.runJobResult]: {
    usage: '<config folder> <session uuid> <claude -p result file> <out file>',
    async run(args) {
      const { runJobResult } = await import('./workspace/run-job-result.ts');
      const [configDir, sessionId, resultFile, outFile] = args;
      if (!configDir || !sessionId || !resultFile || !outFile) throw usageError(CLI.runJobResult);
      console.log(runJobResult(configDir, sessionId, resultFile, outFile));
    },
  },
  // The watcher's verdict (scripts/worker/watch-worker.ps1) as one JSON line: gone, approval, rest or working, how far the
  // session wrote, a summary for the notice; the list and the screen from <exe>, or from the files in tests
  // (workspace/worker-status.ts). No database.
  [CLI.workerStatus]: {
    usage: '<config folder> <work session id> [--claude <exe>] [--prev <signature>] [--agents-file <file>] [--screen-file <file>]',
    async run(args) {
      const { readAgentsWith, readScreenWith, workerStatus } = await import('./workspace/worker-status.ts');
      const [configDir, id] = args;
      const [claude, prev, agentsFile, screenFile] = ['--claude', '--prev', '--agents-file', '--screen-file'].map((n) => option(args, n, 2));
      if (!configDir || !id || (!claude && !agentsFile)) throw usageError(CLI.workerStatus);
      // PowerShell's Out-File may start the file with a byte order mark (readJsonStrict takes it off).
      const agents = agentsFile ? readJsonStrict<unknown>(agentsFile) : readAgentsWith(claude!);
      const readScreen = (): string | null => {
        if (screenFile) return fs.existsSync(screenFile) ? fs.readFileSync(screenFile, 'utf8') : null;
        return claude ? readScreenWith(claude, id) : null;
      };
      console.log(JSON.stringify(workerStatus({ configDir, id, agents, readScreen, prevSignature: prev })));
    },
  },
  // A work session's entry in `claude agents --json` of this process's config folder (worker-lib.ps1 Get-WorkerAgent), as
  // one JSON line, by findAgent's id rules (short id, uuid, bg:, name); nothing printed and exit code 2 when none
  // (workspace/worker-status.ts). No database.
  [CLI.workerAgent]: {
    usage: '<work session id | name> [--claude <exe>] [--agents-file <file>]',
    async run(args) {
      const { findAgent, readAgentsWith } = await import('./workspace/worker-status.ts');
      const [claude, agentsFile] = [option(args, '--claude', 1), option(args, '--agents-file', 1)];
      if (!args[0] || (!claude && !agentsFile)) throw usageError(CLI.workerAgent);
      const agents = agentsFile ? readJsonStrict<unknown>(agentsFile) : readAgentsWith(claude!);
      const hit = findAgent(agents, args[0]);
      if (hit) console.log(JSON.stringify(hit));
      else process.exitCode = 2;
    },
  },
  // The secretary's notices (secretary-notices/): a script or scheduled task adds one (add: a wake is delivered apart at
  // once, a notify row waits for the next question; --if-launcher-gone <pid>: only when that Claude process no longer runs
  // a session, for a watcher whose session is gone, and only from a folder inside this secretary), the list, one in full,
  // closing ones the user saw (ack), one delivery now (deliver, run apart by add; without --id what the idle jobs would do),
  // a watcher taking the pending wakes of a source for its own live session (claim: exit 2 when none), and whether a
  // Claude process still runs a session (alive: exit 2 when not).
  [CLI.secretaryNotice]: {
    usage:
      'add --kind wake|notify --source <name> --title <text> [--body <text> | --body-file <file>] [--needs-ack] [--key <dedupe>] [--no-deliver] [--if-launcher-gone <claude pid> --from-dir <folder>] | list [--open] [--source <name>] [--n <count>] | show <id> | ack <id>… | deliver [--id <id>] | claim --source <name> --session <id> | alive <claude pid>',
    async run(args) {
      const { secretaryNoticeCommand } = await import('./secretary-notices/command.ts');
      const viewOnly = args[0] === 'list' || args[0] === 'show';
      if (viewOnly && !fs.existsSync(DB_PATH)) return console.log(noDbLine('이 명령은 아무것도 하지 않았어요'));
      const lines = await secretaryNoticeCommand(args, { withStore, usage: () => usageError(CLI.secretaryNotice) });
      for (const line of lines.out) console.log(line);
      if (lines.code) process.exitCode = lines.code;
    },
  },
  // One DB backup run's result (core/backup-record.ts), from scripts/scheduled/backup-db.ps1. No database.
  [CLI.backupRecord]: {
    usage: '--file <json>',
    async run(args) {
      const { recordBackup } = await import('./core/backup-record.ts');
      const file = option(args, '--file');
      if (!file) throw usageError(CLI.backupRecord);
      console.log(JSON.stringify(recordBackup(readJsonStrict<BackupRun>(file))));
    },
  },
  // The semantic-search server: started by the secretary server (--parent, lives as long as <pid>, else idles out), or on
  // demand by the first recall; --refetch downloads the model first.
  [CLI.semanticSearchServer]: {
    usage: '[--parent <pid>] [--refetch]',
    async run(args) {
      const { runServer } = await import('./semantic-search/client.ts');
      const parent = args[0] === '--parent' ? Number(args[1]) || undefined : undefined;
      await runServer(parent, args.includes('--refetch'));
    },
  },
  // The usage reader (feature usage-poll): the checked providers every 5 minutes, one per PC; ends with <pid>, or at once
  // when the feature is off. Started by the secretary server. No database.
  [CLI.usagePoll]: {
    usage: '[--parent <pid>]',
    async run(args) {
      const { runUsagePoll } = await import('./usage/usage-poller.ts');
      const parent = args[0] === '--parent' ? Number(args[1]) || undefined : undefined;
      if (args[0] !== undefined && !parent) throw usageError(CLI.usagePoll);
      runUsagePoll(parent);
    },
  },
  // The provider "auto" means now (providers.json's default, or -Provider auto): the subscription with the most room,
  // feature multi-subscription; Use-Provider in providers.ps1 runs it. --root: the secretary folder whose providers.json to
  // read (Use-Provider passes its own, the same as this one outside the tests). No database.
  [CLI.subscriptionPick]: {
    usage: '[--root <secretary folder>]',
    async run(args) {
      const { subscriptionPick } = await import('./usage/subscription-routing.ts');
      const has = args.includes('--root');
      const root = option(args, '--root');
      if (has && !root) throw usageError(CLI.subscriptionPick);
      console.log(subscriptionPick(Date.now(), undefined, { account: root ? { root } : undefined }));
    },
  },
  // Attach or detach an AI subscription (feature multi-subscription, usage/subscription-command.ts): add writes the provider,
  // its key file and README row, the usage reader's list and the usage guard, then prints the login command the person runs;
  // remove lists what it would remove and removes only with --yes (exit 1 when it stops: the provider is the default). No database.
  [CLI.subscription]: {
    usage: 'add <name> --cli <kind> --personal-data <true|false> [--label <text>] [--config-dir <folder>] | remove <name> [--yes]',
    async run(args) {
      const { subscriptionAdd, subscriptionRemove } = await import('./usage/subscription-command.ts');
      const [action, name, ...rest] = args;
      if (!name || name.startsWith('--')) throw usageError(CLI.subscription);
      if (action === 'add') {
        const cli = option(rest, '--cli');
        if (!cli) throw usageError(CLI.subscription);
        const pd = option(rest, '--personal-data');
        if (pd !== undefined && pd !== 'true' && pd !== 'false') throw new Error('--personal-data는 true 아니면 false예요.');
        const lines = subscriptionAdd(name, { cli, personalData: pd === undefined ? undefined : pd === 'true', label: option(rest, '--label'), configDir: option(rest, '--config-dir') });
        console.log(lines.join('\n'));
        return;
      }
      if (action === 'remove') {
        const r = subscriptionRemove(name, rest.includes('--yes'));
        console.log(r.lines.join('\n'));
        if (r.blocked) process.exitCode = 1;
        return;
      }
      throw usageError(CLI.subscription);
    },
  },
  // Each workspace's secretary-link.local.json (and its .gitignore line), where its tools find this secretary, and its
  // AGENTS.md secretary blocks kept to the template; --dry-run only lists. Reads the database read-only
  // (secretary-link.ts linkedFolders); with none it does run-job's home folder only.
  [CLI.workspaceLinks]: {
    usage: '[--dry-run]',
    async run(args) {
      const { LINK_FILE, linkedFolders, linkFor, linkProblem, writeLink } = await import('./workspace/secretary-link.ts');
      const dry = args.includes('--dry-run');
      // A general release's common skills into _skills first, so the workspaces' links to them can be made (an update's finish runs this).
      await shippedCommonSkills(dry);
      if (!fs.existsSync(DB_PATH)) console.log(noDbLine('공간 목록은 건너뛰고 run-job 기본 폴더만 봐요'));
      const folders = linkedFolders(DB_PATH, PROJECT_ROOT);
      let fixed = 0;
      for (const f of folders) {
        const problem = linkProblem(f, PROJECT_ROOT);
        if (!problem) continue;
        if (!dry) writeLink(f, PROJECT_ROOT);
        const left = dry ? null : linkProblem(f, PROJECT_ROOT);
        if (!left) fixed++;
        console.log(`${dry ? '고칠 것' : left ? '못 고침' : '고침'}: ${f} (${left ?? problem})`);
      }
      const { bin, id } = linkFor(PROJECT_ROOT);
      console.log(`공간 ${folders.length}개 중 ${dry ? '고칠 것' : '고친 것'} ${fixed}개 (${LINK_FILE}: ${JSON.stringify({ bin, id })})`);
    },
  },
  // The aux folders beside the workspaces (install check 'workspace-aux-folders'): the staff folders made or put right,
  // _run-job-home made when missing (setup/aux-folders.ts); --dry-run only lists. No database.
  [CLI.workspaceAuxFolders]: {
    usage: '[--dry-run]',
    async run(args) {
      const { fixAuxFolders, formatFolderPlan, planAuxFolders } = await import('./setup/aux-folders.ts');
      const dry = args.includes('--dry-run');
      const lines = formatFolderPlan(dry ? planAuxFolders(PROJECT_ROOT) : fixAuxFolders(PROJECT_ROOT), !dry);
      console.log(lines.length ? lines.join('\n') : '고칠 것 없음');
    },
  },
  [CLI.memoryStats]: {
    usage: '',
    db: true,
    viewOnly: always,
    run(_args, store) {
      console.log(JSON.stringify(store.stats(), null, 2));
    },
  },
  [CLI.dbBackup]: {
    usage: '',
    db: true,
    viewOnly: always,
    async run(_args, store) {
      const { backupDb } = await import('./store/schema.ts');
      console.log(backupDb(store.db, path.join(PROJECT_ROOT, 'backups')));
    },
  },
  // The name the user is called by, kept in the DB only (meta user_title; the rules and code say 사용자): shown, set, or
  // cleared (store/user-title.ts). The checks that read memories written with it.
  [CLI.userTitle]: {
    usage: '[<호칭> | --clear]',
    db: true,
    viewOnly: (args) => args.length === 0,
    run(words, store) {
      if (words[0] === '--clear') store.clearUserTitle();
      else if (words.length) store.setUserTitle(words.join(' '));
      const t = store.userTitle();
      console.log(t ? `호칭: ${t} (글 검사는 '사용자'와 '${t}'(뒤의 '님' 있어도)을 사용자로 읽어요)` : `호칭 없음 (글 검사는 '사용자'만 읽어요). 넣기: node src/cli.ts ${CLI.userTitle} <호칭>`);
    },
  },
  [CLI.ingestTranscript]: {
    usage: '<transcript.jsonl>',
    db: true,
    async run([file], store) {
      const { ingestTranscript } = await import('./log/ingest-transcript.ts');
      if (!file) throw usageError(CLI.ingestTranscript);
      console.log(ingestTranscript(store, file));
    },
  },
  // Drop branches a rewind abandoned in one transcript, the way purge-log deletes (rows kept in backups/error/); run
  // directly by the user or the secretary (the hooks do the same on their own). Rows as id, time, who and length only,
  // as "비서 대화 삭제" lists them: never the text.
  [CLI.rewindClean]: {
    usage: '<transcript.jsonl> [--dry-run] [--keep-memories]',
    db: true,
    viewOnly: (args) => args.includes('--dry-run'),
    async run(args, store) {
      const { rowLine } = await import('./log/purge.ts');
      const { cleanRewound } = await import('./log/rewind.ts');
      const { formatLocal } = await import('./core/kst-time.ts');
      if (!args[0]) throw usageError(CLI.rewindClean);
      const dryRun = args.includes('--dry-run');
      const r = cleanRewound(store, args[0], { dryRun, keepMemories: args.includes('--keep-memories') });
      for (const b of r.branches) console.log(`갈래 ${b.root.slice(0, 8)} (${b.via}, ${formatLocal(b.from)}~${formatLocal(b.to)}): 줄 ${b.uuids.length}개, remember 결과 ${b.memoryIds.map((i) => `#${i}`).join(', ') || '없음'}`);
      for (const e of r.rows) console.log(`  ${rowLine(e)}`);
      console.log(`무효 처리할 기억: ${r.memoryIds.map((i) => `#${i}`).join(', ') || '없음'}`);
      console.log(`남은 질문에서 ${dryRun ? '뺄' : '뺀'} 것: ${r.questions.join(', ') || '없음'}`);
      if (!dryRun) console.log(`지운 줄 ${r.quarantine ? r.rows.length : 0}개, 무효 처리 ${r.forgotten.map((i) => `#${i}`).join(', ') || '없음'}`);
      if (r.quarantine) console.log(`지운 줄 보관(격리 DB, 비서는 읽지 않고 언제 지워도 돼요): ${r.quarantine}`);
    },
  },
  // What the "비서 대화 삭제" phrase does, run directly by the user or the secretary: preview (rows, first letters of their
  // words, approval code); delete (lists unless --confirm; rows kept in backups/error/); restore (put deleted rows back
  // from that file). No row text is printed.
  [CLI.purgeLog]: {
    usage: '[preview|restore] <2턴 | 120 | 120-135> [--here <session id> | --session <id>] [--confirm]',
    db: true,
    viewOnly: (args) => !args.includes('--confirm'),
    async run(given, store) {
      const { executePurge, formatPlan, formatResult, parseSpec, planPurge } = await import('./log/purge.ts');
      const { restorePurged } = await import('./log/log-delete.ts');
      const { runPreview } = await import('./log/purge-initials.ts');
      const { formatLocal } = await import('./core/kst-time.ts');
      const args = [...given];
      const confirm = args.includes('--confirm');
      const sessionPrefix = takeOption(args, '--session');
      const here = takeOption(args, '--here');
      // --summarize (the old Haiku summaries) is still taken and ignored, for an order written before 2026-11-06.
      const words = args.filter((a) => a !== '--confirm' && a !== '--summarize');
      if (words[0] === 'preview') {
        const spec = parseSpec(words.slice(1).join(' '));
        if (!spec) throw new Error('usage: purge-log preview <2턴 | 120 | 120-135> [--here <session id> | --session <id>]  (PowerShell에서는 # 없이)');
        console.log(runPreview(store, spec, { here, sessionPrefix }));
        return;
      }
      if (words[0] === 'restore') {
        const spec = parseSpec(words.slice(1).join(' '));
        if (!spec || spec.kind === 'turns') throw new Error('usage: purge-log restore <120 | 120-135> [--confirm]');
        const [from, to] = spec.kind === 'turn' ? [spec.id, spec.id] : [spec.from, spec.to];
        const rows = restorePurged(store, from, to, !confirm);
        if (!rows.length) console.log(`격리 DB에 #${from}~#${to}이 없어요.`);
        const label = { restore: '되돌릴 것', restored: '되돌림', 'in-log': '이미 대화 기록에 있음' } as const;
        for (const r of rows) console.log(`- #${r.logId}${r.newId && r.newId !== r.logId ? ` → #${r.newId}` : ''} ${formatLocal(r.created_at)} ${r.role} ${r.chars}자: ${label[r.state]}`);
        if (!confirm && rows.some((r) => r.state === 'restore')) console.log('되돌리려면 --confirm을 붙여 다시 실행하세요. 무효 처리된 기억은 그대로 둬요.');
        return;
      }
      const spec = parseSpec(words.join(' '));
      if (!spec) throw new Error('usage: purge-log <2턴 | 120 | 120-135> [--session <id>] [--confirm]  (PowerShell에서는 # 없이)');
      const plan = planPurge(store, spec, { sessionPrefix });
      if ('error' in plan) throw new Error(plan.error);
      console.log(formatPlan(plan));
      if (confirm) console.log(formatResult(executePurge(store, plan)));
      else console.log('지우려면 --confirm을 붙여 다시 실행하세요.');
    },
  },
  // server-control.ps1 restart: log every secretary transcript right after the server stops, so the turn that asked for
  // the restart (cut off before its Stop hook) is not lost.
  [CLI.catchUpTranscripts]: {
    usage: '',
    db: true,
    async run(_args, store) {
      const { catchUpTranscripts } = await import('./log/catch-up.ts');
      console.log(JSON.stringify({ added: catchUpTranscripts(store, undefined, 0) }));
    },
  },
  // Print the board a new session would get now (made from the DB; the open questions as they are, not relabelled).
  [CLI.situationBoardShow]: {
    usage: '',
    db: true,
    viewOnly: always,
    async run(_args, store) {
      const { boardBlock } = await import('./session-continuity/situation-board.ts');
      console.log(boardBlock(store, { viewOnly: true }));
    },
  },
  // Idle jobs (memory consolidation when talk has paused, and the DB-only looks): every 5 minutes from Task Scheduler
  // ('Secretary Idle Jobs (<secretary id>)').
  [CLI.idleJobs]: {
    usage: '',
    db: true,
    async run(_args, store) {
      const { formatLocal, nowIso } = await import('./core/kst-time.ts');
      const { runIdleJobs } = await import('./idle/idle-jobs.ts');
      const { secretaryStateDir } = await import('./core/paths.ts');
      const did = await runIdleJobs(store, { bgJobsRoot: path.join(secretaryStateDir(), 'bg-jobs') });
      console.log(`${formatLocal(nowIso())} ${did.join(', ')}`);
    },
  },
  // The regular jobs (idle/regular-jobs.ts): the list in this-secretary.local.json that the idle jobs run, each at its own
  // interval. list shows them and their last run; add/set/on/off/remove change the list (and the job's work row); run runs one
  // now in this process (--claimed: the idle tick claimed it and started this process).
  [CLI.regularJob]: {
    usage: '',
    usageFrom: async () => (await import('./idle/regular-jobs.ts')).REGULAR_JOB_USAGE,
    db: true,
    viewOnly: ([sub]) => sub === 'list',
    async run(args, store) {
      const { regularJobCommand } = await import('./idle/regular-jobs.ts');
      for (const line of await regularJobCommand(args, store)) console.log(line);
    },
  },
  // One memory consolidation now by the staff member of that name, unless one is running (memory/consolidate-run.ts),
  // started directly by the user or the secretary; --detach (the consolidate skill's /consolidate): started apart, returns at once.
  [CLI.memoryConsolidation]: {
    usage: '[--detach]',
    db: true,
    async run([arg], store) {
      const { formatLocal, nowIso } = await import('./core/kst-time.ts');
      const { runConsolidate, spawnConsolidate } = await import('./memory/consolidate-run.ts');
      const running = (j?: ConsolidateJob) =>
        `이미 도는 정리가 있어요(${j ? `${formatLocal(j.startedAt)}부터, ${j.by === 'idle' ? '쉬는 시간 정리' : j.by === 'manual' ? '/consolidate' : '시작한 곳 모름'}` : '기록 없음'}). 새로 띄우지 않았어요.`;
      if (arg === '--detach') {
        const s = spawnConsolidate(store);
        console.log(s.started ? `기억 정리를 뒤에서 시작했어요(pid ${s.pid}). 끝나면 다음 답에 '기억 정리 확인' 안내가 붙어요.` : running(s.running));
        return;
      }
      if (arg !== undefined) throw usageError(CLI.memoryConsolidation);
      const r = await runConsolidate(store, 'manual');
      console.log(`${formatLocal(nowIso())} ${r.report === null ? running(r.running) : r.report.ok ? 'consolidate' : 'consolidate-failed'}`);
    },
  },
  // Look back over the last days for answers to labelled questions that left no memory, in the turns the answer tool did
  // not deal with (memory/missed-answers.ts), the same check each consolidation run makes over the talk it read. Only reads.
  [CLI.missedAnswers]: {
    usage: '[--days <N, default 14>] [--from <log id> --to <log id>] [--all]',
    db: true,
    viewOnly: always,
    async run(args, store) {
      const { checkAnswers, missedLines, REASON_WORDS } = await import('./memory/missed-answers.ts');
      const { ANSWER_REASON_KINDS } = await import('./store/store.ts');
      const [days, from, to] = ['--days', '--from', '--to'].map((n) => option(args, n));
      if ((from === undefined) !== (to === undefined) || (days !== undefined && from !== undefined)) throw usageError(CLI.missedAnswers);
      const n = Number(days ?? 14);
      if (!(n > 0)) throw usageError(CLI.missedAnswers);
      const after = from !== undefined ? Number(from) - 1 : store.lastLogIdBefore(new Date(Date.now() - n * 86_400_000).toISOString());
      const through = to !== undefined ? Number(to) : Number.MAX_SAFE_INTEGER;
      if (!Number.isInteger(after) || !Number.isInteger(through)) throw usageError(CLI.missedAnswers);
      const { all, saved, reasoned, missed } = checkAnswers(store, after, through);
      const range = from !== undefined ? `대화 #${from}~#${to}` : `지난 ${n}일(대화 #${after + 1}부터)`;
      const spoken = all.filter((a) => a.spoken).length;
      console.log(
        `${range}: 질문 알파벳이나 짧은 승인으로 답한 사용자 말 가운데 마감 도구가 처리하지 않은 턴의 말 ${all.length}개(짧은 승인 ${spoken}개), ` +
          `그 답과 뒤 한 턴을 근거로 단 기억이 없는 말 ${all.length - saved.size}개`,
      );
      const counts = ANSWER_REASON_KINDS.map((k) => [k, [...reasoned.values()].filter((r) => r.reason === k).length] as const).filter(([, c]) => c);
      console.log(`정리 담당이 기억 없이 둔 이유가 있어 뺀 말 ${reasoned.size}개${counts.length ? `: ${counts.map(([k, c]) => `${REASON_WORDS[k]} ${c}`).join(' · ')}` : ''}`);
      console.log(`남은 말(기억도 이유도 없음) ${missed.length}개`);
      if (args.includes('--all')) {
        const tail = (id: number) => {
          const r = reasoned.get(id);
          if (saved.has(id)) return ` → 기억 ${saved.get(id)!.map((i) => `#${i}`).join(' ')}`;
          return r ? ` → 이유: ${REASON_WORDS[r.reason]}${r.memory_id ? ` #${r.memory_id}` : ''}` : ' → 기억 없음';
        };
        for (const a of all) console.log(`${missedLines([a])[0]}${tail(a.logId)}`);
      } else if (missed.length) console.log(missedLines(missed).join('\n'));
    },
  },
  // New session after a handoff: log the old one and print the board made from it.
  [CLI.sessionHandoffWake]: {
    usage: '<old session id>',
    db: true,
    async run([old], store) {
      const { sessionHandoffWake } = await import('./session-continuity/session-handoff.ts');
      if (!old) throw usageError(CLI.sessionHandoffWake);
      console.log(sessionHandoffWake(store, old));
    },
  },
  // An action memory's owner, due date, condition, state and review date (store/memory-actions.ts), set by the secretary
  // or the user (moving the old to-dos into the table, fixing a mark, looking at a to-do again later); --closed-as keeps
  // how a closed to-do ended when it was closed without it.
  [CLI.actionSet]: {
    usage:
      '<memory id> [--owner user|secretary] [--due <YYYY-MM-DD|YYYY-MM-DDTHH:MM+09:00|none>] [--cond <kind:value|none>] [--state waiting|met|maybe_met] [--clear-done] [--review <YYYY-MM-DD>] [--log <row id>] | <memory id> --closed-as done|dropped|merged|wrong',
    db: true,
    async run(args, store) {
      const { formatLocal, nowIso } = await import('./core/kst-time.ts');
      const { ACTION_OWNERS, ACTION_STATES, CLOSE_KINDS, CLOSE_WORDS, normalizeReview, parseCondition } = await import('./store/store.ts');
      const { todoListLines } = await import('./todo-summary/todo-summary.ts');
      const id = Number(args[0]);
      if (!Number.isInteger(id) || id <= 0) throw usageError(CLI.actionSet);
      const [owner, state, due, cond, log, review, closedAs] = ['--owner', '--state', '--due', '--cond', '--log', '--review', '--closed-as'].map((n) => option(args, n, 1));
      if (closedAs !== undefined) {
        if (!CLOSE_KINDS.includes(closedAs as CloseKind)) throw new Error(`--closed-as는 ${CLOSE_KINDS.join('|')}`);
        if (store.getMemory(id)?.valid_to == null) throw new Error(`#${id}은 닫힌 기억이 아님(갈래는 닫힌 할 일에 남긴다: forget·supersedes의 close_as)`);
        if (!store.setCloseKind(id, closedAs as CloseKind, 'cli')) throw new Error(`#${id}은 할 일(action) 기억이 아님`);
        console.log(`#${id} 닫는 갈래: ${CLOSE_WORDS[closedAs as CloseKind]}`);
        return;
      }
      if (owner && !ACTION_OWNERS.includes(owner as ActionOwner)) throw new Error(`--owner는 ${ACTION_OWNERS.join('|')}`);
      if (state && !ACTION_STATES.includes(state as ActionState)) throw new Error(`--state는 ${ACTION_STATES.join('|')}`);
      if (review !== undefined && normalizeReview(review) <= formatLocal(nowIso(), true)) throw new Error(`--review는 오늘 뒤의 날로 준다: ${review}`);
      const input: ActionInput = {
        by: 'cli',
        ...(owner ? { owner: owner as ActionOwner } : {}),
        ...(state ? { state: state as ActionState } : {}),
        ...(due !== undefined ? { due: due === 'none' ? null : due } : {}),
        ...(cond !== undefined ? { condition: cond === 'none' ? null : parseCondition(cond) } : {}),
        ...(args.includes('--clear-done') ? { clearDone: true } : {}),
        ...(review !== undefined ? { review } : {}),
        ...(log !== undefined ? { logId: Number(log) } : {}),
      };
      store.setAction(id, input);
      console.log(todoListLines(store, true).find((l) => l.startsWith(`- #${id} `)) ?? `#${id} 저장`);
    },
  },
  // Every live action memory with its values; --closed counts the closed ones by how they ended (action_closes).
  [CLI.actionList]: {
    usage: '[--closed]',
    db: true,
    viewOnly: always,
    async run(args, store) {
      const { CLOSE_KINDS, CLOSE_WORDS } = await import('./store/store.ts');
      const { todoListLines } = await import('./todo-summary/todo-summary.ts');
      if (args.includes('--closed')) {
        const { counts, without } = store.closedActionCounts();
        const parts = CLOSE_KINDS.map((k) => `${CLOSE_WORDS[k]} ${counts[k]}`);
        console.log(`닫힌 할 일: ${parts.join(' · ')} · 갈래 없음 ${counts.none}`);
        if (without.length) console.log(`갈래 없음(최근 20개): ${without.slice(-20).map((i) => `#${i}`).join(' ')}`);
        return;
      }
      console.log(todoListLines(store, true).join('\n'));
    },
  },
  // The to-do summary as the prompt hook builds it.
  [CLI.todoSummary]: {
    usage: '',
    db: true,
    viewOnly: always,
    async run(_args, store) {
      const { buildSummary, renderSummary } = await import('./todo-summary/todo-summary.ts');
      console.log(renderSummary(buildSummary(store)));
    },
  },
  // Fetch the calendar's events now, when a key is set (todo-summary/calendar.ts; never prints the address). The Stop hook
  // starts this apart after a turn that changed the calendar; the idle jobs fetch every 30 minutes.
  [CLI.calendarFetch]: {
    usage: '',
    db: true,
    async run(_args, store) {
      const { fetchCalendar } = await import('./todo-summary/calendar.ts');
      const r = await fetchCalendar(store);
      console.log(r === 'skipped' ? '일정 받기 건너뜀: 키 설정 없음' : r.ok ? `일정 ${r.count}개 받음 (${r.ms}ms)` : `일정 받기 실패: ${r.error}`);
    },
  },
  // watch-worker.ps1 at idle: when the session's transcript in that config folder ends on a [질문], its going (진행) work goes
  // to 사용자 차례 (workspace/worker-asking.ts); nothing printed when nothing changed. send-worker.ps1 after a message went in
  // (--answered): the session's works waiting on the user go back to 진행.
  [CLI.workerAsking]: {
    usage: '<work session id> <config folder> [<session uuid>] | <work session id> --answered',
    db: true,
    async run([id, configDir, sessionId], store) {
      const { markAnswered, markAskingFromTranscript } = await import('./workspace/worker-asking.ts');
      if (!id || !configDir) throw usageError(CLI.workerAsking);
      const lines = configDir === '--answered' ? markAnswered(store, id) : markAskingFromTranscript(store, id, configDir, sessionId);
      for (const line of lines) console.log(line);
    },
  },
  // The caller moves the workspace's folder first; this records where it went and hides it from list_workspaces.
  [CLI.archiveWorkspace]: {
    usage: '<id> <moved folder>',
    db: true,
    run([idText, folder], store) {
      const id = Number(idText);
      if (!id || !folder || !fs.existsSync(folder)) throw usageError(CLI.archiveWorkspace);
      const w = store.archiveWorkspace(id, path.resolve(folder));
      console.log(`공간 #${w.id} ${w.title} 보관 → ${w.folder}`);
    },
  },
};

/** Every command with what it takes, for a missing or unknown command. */
async function usageText(): Promise<string> {
  const lines = await Promise.all(
    Object.entries(COMMANDS).map(async ([name, c]) => {
      const usage = c.usageFrom ? await c.usageFrom() : c.usage;
      return `  ${name}${usage ? ` ${usage}` : ''}`;
    }),
  );
  return `usage: node src/cli.ts <command> …\n${lines.join('\n')}`;
}

async function main(): Promise<void> {
  const [name, ...args] = process.argv.slice(2);
  const cmd = name !== undefined && Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!cmd) {
    console.error(await usageText());
    process.exitCode = 1;
    return;
  }
  if (!cmd.db) {
    await cmd.run(args);
    return;
  }
  // Commands that only look (or back up) never make a database: a missing one is said and skipped, not created empty.
  if (cmd.viewOnly?.(args) && !fs.existsSync(DB_PATH)) {
    console.log(noDbLine('이 명령은 아무것도 하지 않았어요'));
    return;
  }
  const store = await openStore();
  try {
    await cmd.run(args, store);
  } finally {
    store.db.close();
  }
}

/** A general release's common skills copied into workspaces/_skills when missing there (workspace/common-skills.ts; the original ships none, so nothing is said). */
async function shippedCommonSkills(dry: boolean): Promise<void> {
  const { commonSkillsDirOf } = await import('./workspace/secretary-link.ts');
  const { installShippedCommonSkills, shippedCommonSkillProblem } = await import('./workspace/common-skills.ts');
  const dir = commonSkillsDirOf(PROJECT_ROOT);
  const problem = shippedCommonSkillProblem(PROJECT_ROOT, dir);
  if (!problem) return;
  const made = dry ? [] : installShippedCommonSkills(PROJECT_ROOT, dir);
  const left = dry ? problem : shippedCommonSkillProblem(PROJECT_ROOT, dir);
  console.log(`배포판 공통 스킬(${dir}): ${dry ? `고칠 것 (${problem})` : `${made.length ? `깖 ${made.join(', ')}` : '깐 것 없음'}${left ? ` · 남은 것 (${left})` : ''}`}`);
}

/** The database, opened (made when missing) for a command that needs it; loaded only then. */
async function openStore(): Promise<Store> {
  const [{ Store }, { openDb }] = await Promise.all([import('./store/store.ts'), import('./store/schema.ts')]);
  return new Store(openDb());
}

/** A store for a command that opens the database only for some of its work; closed after `fn`. */
async function withStore<T>(fn: (store: Store) => T | Promise<T>): Promise<T> {
  const store = await openStore();
  try {
    return await fn(store);
  } finally {
    store.db.close();
  }
}

const noDbLine = (what: string) =>`비서 DB가 없어요(${DB_PATH}). 보기만 하는 명령이라 새로 만들지 않고, ${what}.`;

try {
  await main();
} catch (err) {
  process.stderr.write(`${cliErrorLine(err)}\n`);
  try {
    noteCliError(err, process.argv.slice(2));
  } catch {
    // The record could not be written: the line above is still there.
  }
  process.exitCode = 1;
}
