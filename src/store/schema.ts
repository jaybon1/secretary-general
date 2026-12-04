import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DB_PATH } from '../core/config.ts';
import { formatLocal, nowIso } from '../core/kst-time.ts';
import { indexText } from './search-terms.ts';
import { tagList } from './tag-names.ts';
import { defaultReview } from './memory-actions.ts';

/**
 * Schema migrations, applied in order. PRAGMA user_version records how many ran.
 * Append new entries; never edit a shipped one. One that needs code (not SQL alone) is a function, run in the same transaction.
 */
type Migration = string | ((db: DatabaseSync) => void);
const MIGRATIONS: Migration[] = [
  `
  CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- Tier 1: core profile. Every update is a new version; the latest row is current.
  CREATE TABLE profile (
    version    INTEGER PRIMARY KEY,
    content    TEXT NOT NULL,
    reason     TEXT,
    tokens     INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );

  -- Tier 3: raw conversation archive. Written by the Stop hook, never by the model.
  CREATE TABLE raw_log (
    id           INTEGER PRIMARY KEY,
    session_id   TEXT NOT NULL,
    message_uuid TEXT NOT NULL UNIQUE,
    role         TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content      TEXT NOT NULL,
    created_at   TEXT NOT NULL
  );
  CREATE INDEX raw_log_session ON raw_log (session_id, id);
  CREATE VIRTUAL TABLE raw_log_fts USING fts5 (terms);

  -- Tier 2: distilled memories. Facts are invalidated (valid_to), never overwritten.
  CREATE TABLE memories (
    id               INTEGER PRIMARY KEY,
    kind             TEXT NOT NULL CHECK (kind IN ('fact', 'preference', 'decision', 'event', 'task', 'person', 'note')),
    content          TEXT NOT NULL,
    tags             TEXT NOT NULL DEFAULT '',
    importance       INTEGER NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
    valid_from       TEXT NOT NULL,
    valid_to         TEXT,
    superseded_by    INTEGER REFERENCES memories (id),
    invalid_reason   TEXT,
    source_session   TEXT,
    source_log_id    INTEGER REFERENCES raw_log (id),
    created_at       TEXT NOT NULL,
    last_accessed_at TEXT,
    access_count     INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX memories_valid ON memories (valid_to, kind);
  CREATE VIRTUAL TABLE memories_fts USING fts5 (terms);

  -- What each injection/recall cost, so budgets can be tuned from real numbers.
  CREATE TABLE usage_log (
    id         INTEGER PRIMARY KEY,
    event      TEXT NOT NULL,
    tokens     INTEGER NOT NULL,
    detail     TEXT,
    created_at TEXT NOT NULL
  );
  `,
  // Per-term document frequency, used to tell specific matches from common bigrams.
  `CREATE VIRTUAL TABLE memories_vocab USING fts5vocab (memories_fts, 'row');`,
  // Delegated work: one row per workspace folder the secretary hands to a worker session.
  `
  CREATE TABLE tasks (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL,
    title       TEXT NOT NULL,
    folder      TEXT NOT NULL UNIQUE,
    goal        TEXT NOT NULL,
    agents      TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL CHECK (status IN ('ready', 'running', 'done', 'failed', 'cancelled')),
    session_ref TEXT,
    result      TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );
  CREATE INDEX tasks_status ON tasks (status, updated_at);
  `,
  // A folder is now a reusable workspace (quick / solo / team) holding many tasks,
  // each with its own output/<date>-<name>/ directory.
  `
  CREATE TABLE workspaces (
    id         INTEGER PRIMARY KEY,
    kind       TEXT NOT NULL CHECK (kind IN ('quick', 'solo', 'team')),
    name       TEXT NOT NULL,
    title      TEXT NOT NULL,
    purpose    TEXT NOT NULL,
    folder     TEXT NOT NULL UNIQUE,
    agents     TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  INSERT INTO workspaces (kind, name, title, purpose, folder, agents, created_at, updated_at)
    SELECT CASE WHEN agents = '' THEN 'solo' ELSE 'team' END, name, title, goal, folder, agents, created_at, updated_at
    FROM tasks;

  CREATE TABLE tasks_v4 (
    id           INTEGER PRIMARY KEY,
    workspace_id INTEGER NOT NULL REFERENCES workspaces (id),
    name         TEXT NOT NULL,
    title        TEXT NOT NULL,
    goal         TEXT NOT NULL,
    output_dir   TEXT NOT NULL,
    status       TEXT NOT NULL CHECK (status IN ('ready', 'running', 'done', 'failed', 'cancelled')),
    session_ref  TEXT,
    result       TEXT,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    UNIQUE (workspace_id, output_dir)
  );
  INSERT INTO tasks_v4 (id, workspace_id, name, title, goal, output_dir, status, session_ref, result, created_at, updated_at)
    SELECT t.id, w.id, t.name, t.title, t.goal, '.', t.status, t.session_ref, t.result, t.created_at, t.updated_at
    FROM tasks t JOIN workspaces w ON w.folder = t.folder;
  DROP TABLE tasks;
  ALTER TABLE tasks_v4 RENAME TO tasks;
  CREATE INDEX tasks_status ON tasks (status, updated_at);
  CREATE INDEX tasks_workspace ON tasks (workspace_id, id);
  `,
  // Embeddings for semantic search, written by the server process (semantic-search/client.ts).
  // Keyed by model so switching models re-embeds instead of mixing vector spaces.
  `
  CREATE TABLE memory_vectors (
    memory_id INTEGER NOT NULL REFERENCES memories (id),
    model     TEXT NOT NULL,
    vector    BLOB NOT NULL,
    PRIMARY KEY (memory_id, model)
  );
  `,
  // Retired workspaces stay for their task history but drop out of the list work is handed to.
  `ALTER TABLE workspaces ADD COLUMN archived_at TEXT;`,
  // access_count now means explicit recalls only and feeds ranking; counts so far included auto-injection.
  `UPDATE memories SET access_count = 0, last_accessed_at = NULL;`,
  // Topic summaries are a memory kind; SQLite can't alter a CHECK, so rebuild the table keeping ids.
  `
  CREATE TABLE memories_v8 (
    id               INTEGER PRIMARY KEY,
    kind             TEXT NOT NULL CHECK (kind IN ('fact', 'preference', 'decision', 'event', 'task', 'person', 'note', 'summary')),
    content          TEXT NOT NULL,
    tags             TEXT NOT NULL DEFAULT '',
    importance       INTEGER NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
    valid_from       TEXT NOT NULL,
    valid_to         TEXT,
    superseded_by    INTEGER REFERENCES memories (id),
    invalid_reason   TEXT,
    source_session   TEXT,
    source_log_id    INTEGER REFERENCES raw_log (id),
    created_at       TEXT NOT NULL,
    last_accessed_at TEXT,
    access_count     INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO memories_v8 SELECT * FROM memories;
  DROP TABLE memories;
  ALTER TABLE memories_v8 RENAME TO memories;
  CREATE INDEX memories_valid ON memories (valid_to, kind);
  `,
  // The big-work board, out of the profile: one row per change, the latest row per name is its state.
  // Append-only, so every change keeps its history. The user's-turn state was once named after the user; migration 15
  // renames it in a DB made before, so this one (run only by a DB older than 10) already takes today's name.
  `
  CREATE TABLE big_work (
    id            INTEGER PRIMARY KEY,
    name          TEXT NOT NULL,
    state         TEXT NOT NULL CHECK (state IN ('진행 중', '사용자 차례', '보류', '운영 중', '끝남', '지움')),
    note          TEXT NOT NULL DEFAULT '',
    source_log_id INTEGER REFERENCES raw_log (id),
    created_at    TEXT NOT NULL
  );
  CREATE INDEX big_work_name ON big_work (name, id);
  `,
  // Conversation rows the user deleted ("비서 대화 삭제", log/purge.ts): identifiers only, so ingest never logs them again.
  // The rows themselves went to a separate file under backups/error/ that may be deleted any time; this list stays.
  `
  CREATE TABLE purged_log_ids (
    message_uuid TEXT PRIMARY KEY,
    log_id       INTEGER NOT NULL,
    session_id   TEXT NOT NULL,
    purged_at    TEXT NOT NULL
  );
  `,
  // raw_log ids are never handed out again (AUTOINCREMENT): deleting the newest rows (rewind, "비서 대화 삭제") used to
  // free their ids for the next rows, so a watermark or a quarantined row could point at a different conversation.
  // Rebuilt keeping every id (the search index, memories.source_log_id and big_work.source_log_id key on them);
  // the counter starts above every id anything recorded, deleted rows and watermarks included.
  `
  CREATE TABLE raw_log_v11 (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id   TEXT NOT NULL,
    message_uuid TEXT NOT NULL UNIQUE,
    role         TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content      TEXT NOT NULL,
    created_at   TEXT NOT NULL
  );
  INSERT INTO raw_log_v11 (id, session_id, message_uuid, role, content, created_at)
    SELECT id, session_id, message_uuid, role, content, created_at FROM raw_log ORDER BY id;
  DROP TABLE raw_log;
  ALTER TABLE raw_log_v11 RENAME TO raw_log;
  CREATE INDEX raw_log_session ON raw_log (session_id, id);
  DELETE FROM sqlite_sequence WHERE name IN ('raw_log', 'raw_log_v11');
  INSERT INTO sqlite_sequence (name, seq) SELECT 'raw_log', max(
    (SELECT coalesce(max(id), 0) FROM raw_log),
    (SELECT coalesce(max(log_id), 0) FROM purged_log_ids),
    coalesce((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'consolidated_through_log_id'), 0),
    coalesce((SELECT CASE WHEN json_valid(value) THEN CAST(json_extract(value, '$.lastLogId') AS INTEGER) END FROM meta WHERE key = 'situation_board'), 0),
    coalesce((SELECT CASE WHEN json_valid(value) THEN CAST(json_extract(value, '$.lastLogId') AS INTEGER) END FROM meta WHERE key = 'open_questions'), 0)
  );
  `,
  // Mistake guards (feature 'mistake-guards', src/mistake-guards/): the tools each turn called and what the Stop hook's checks found
  // (one row per turn, written when the turn really ends), and the mistakes record the secretary writes itself
  // (record_mistake). Both are for measuring mistakes and grading the eval set; nothing reads them to answer.
  `
  CREATE TABLE turn_tools (
    id          INTEGER PRIMARY KEY,
    session_id  TEXT NOT NULL,
    turn_uuid   TEXT NOT NULL,
    tools       TEXT NOT NULL,
    guard       TEXT NOT NULL DEFAULT '[]',
    created_at  TEXT NOT NULL,
    UNIQUE (session_id, turn_uuid)
  );
  CREATE TABLE mistakes (
    id          INTEGER PRIMARY KEY,
    happened_at TEXT NOT NULL,
    session_id  TEXT,
    what        TEXT NOT NULL,
    made_by     TEXT NOT NULL,
    found_by    TEXT NOT NULL CHECK (found_by IN ('사용자', '비서', '검수', '장치')),
    group_name  TEXT NOT NULL,
    cause       TEXT NOT NULL CHECK (cause IN ('규칙 없음', '안 지킴', '정보 부족', '도구 부족')),
    log_ids     TEXT NOT NULL DEFAULT '',
    rule_ref    TEXT NOT NULL DEFAULT '',
    harm        TEXT NOT NULL DEFAULT '',
    guard       TEXT NOT NULL DEFAULT '',
    eval_ids    TEXT NOT NULL DEFAULT '',
    recurred    INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL
  );
  CREATE INDEX mistakes_group ON mistakes (group_name, id);
  `,
  // A task whose result the user must see for themselves (screens, video, design) waits in 'review' after the report
  // is checked, and is done only once the user says so. review_needed is the plan's "검수 대기: 예"; review_since is when
  // it went into review (asked again after a few days). SQLite can't alter a CHECK, so the table is rebuilt keeping ids.
  `
  CREATE TABLE tasks_v13 (
    id            INTEGER PRIMARY KEY,
    workspace_id  INTEGER NOT NULL REFERENCES workspaces (id),
    name          TEXT NOT NULL,
    title         TEXT NOT NULL,
    goal          TEXT NOT NULL,
    output_dir    TEXT NOT NULL,
    status        TEXT NOT NULL CHECK (status IN ('ready', 'running', 'review', 'done', 'failed', 'cancelled')),
    session_ref   TEXT,
    result        TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    review_needed INTEGER NOT NULL DEFAULT 0,
    review_since  TEXT,
    UNIQUE (workspace_id, output_dir)
  );
  INSERT INTO tasks_v13 (id, workspace_id, name, title, goal, output_dir, status, session_ref, result, created_at, updated_at)
    SELECT id, workspace_id, name, title, goal, output_dir, status, session_ref, result, created_at, updated_at FROM tasks;
  DROP TABLE tasks;
  ALTER TABLE tasks_v13 RENAME TO tasks;
  CREATE INDEX tasks_status ON tasks (status, updated_at);
  CREATE INDEX tasks_workspace ON tasks (workspace_id, id);
  `,
  // 14: emptied (2026-11-10). It moved the weekly tool notice's old meta key to its new name; the one DB that had the old
  // key has run it, and at worst one old report shows again. Its slot stays: the version is counted by this array's order.
  '',
  // The big-work state "the user's turn" is '사용자 차례' (2026-11-10): it used to carry the user's own name, which belongs
  // in the profile, not in the code. SQLite can't alter a CHECK, so the table is rebuilt keeping ids and history. Any state
  // outside the other five is the old CHECK's user's-turn value, whichever name it had (a release DB already has
  // '사용자 차례' and keeps it), so the old name is never written here.
  `
  CREATE TABLE big_work_v15 (
    id            INTEGER PRIMARY KEY,
    name          TEXT NOT NULL,
    state         TEXT NOT NULL CHECK (state IN ('진행 중', '사용자 차례', '보류', '운영 중', '끝남', '지움')),
    note          TEXT NOT NULL DEFAULT '',
    source_log_id INTEGER REFERENCES raw_log (id),
    created_at    TEXT NOT NULL
  );
  INSERT INTO big_work_v15 (id, name, state, note, source_log_id, created_at)
    SELECT id, name, CASE WHEN state IN ('진행 중', '보류', '운영 중', '끝남', '지움') THEN state ELSE '사용자 차례' END, note, source_log_id, created_at
    FROM big_work ORDER BY id;
  DROP TABLE big_work;
  ALTER TABLE big_work_v15 RENAME TO big_work;
  CREATE INDEX big_work_name ON big_work (name, id);
  `,
  // No more waiting for the user's look (2026-11-12): a task is closed as done once the secretary has checked its report,
  // so the 'review' status and its two fields go. A task still in 'review' is done. Rebuilt keeping ids and records.
  `
  CREATE TABLE tasks_v16 (
    id           INTEGER PRIMARY KEY,
    workspace_id INTEGER NOT NULL REFERENCES workspaces (id),
    name         TEXT NOT NULL,
    title        TEXT NOT NULL,
    goal         TEXT NOT NULL,
    output_dir   TEXT NOT NULL,
    status       TEXT NOT NULL CHECK (status IN ('ready', 'running', 'done', 'failed', 'cancelled')),
    session_ref  TEXT,
    result       TEXT,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    UNIQUE (workspace_id, output_dir)
  );
  INSERT INTO tasks_v16 (id, workspace_id, name, title, goal, output_dir, status, session_ref, result, created_at, updated_at)
    SELECT id, workspace_id, name, title, goal, output_dir, CASE WHEN status = 'review' THEN 'done' ELSE status END,
           session_ref, result, created_at, updated_at
    FROM tasks ORDER BY id;
  DROP TABLE tasks;
  ALTER TABLE tasks_v16 RENAME TO tasks;
  CREATE INDEX tasks_status ON tasks (status, updated_at);
  CREATE INDEX tasks_workspace ON tasks (workspace_id, id);
  `,
  // Names (2026-11-12): the big-work board is the main agenda (main_agenda, "주요 현안"); the memory kind 'task' is
  // 'action' ("할 일", apart from the tasks table of delegated work); mistakes.eval_ids, unread since the eval set went,
  // is dropped. The memories table is rebuilt (SQLite can't alter a CHECK) keeping ids, so memories_fts (rowid = id),
  // memory_vectors and superseded_by still point at the same rows; it has no triggers. Contents keep the words they had.
  `
  ALTER TABLE big_work RENAME TO main_agenda;
  DROP INDEX big_work_name;
  CREATE INDEX main_agenda_name ON main_agenda (name, id);
  ALTER TABLE mistakes DROP COLUMN eval_ids;
  CREATE TABLE memories_v17 (
    id               INTEGER PRIMARY KEY,
    kind             TEXT NOT NULL CHECK (kind IN ('fact', 'preference', 'decision', 'event', 'action', 'person', 'note', 'summary')),
    content          TEXT NOT NULL,
    tags             TEXT NOT NULL DEFAULT '',
    importance       INTEGER NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
    valid_from       TEXT NOT NULL,
    valid_to         TEXT,
    superseded_by    INTEGER REFERENCES memories (id),
    invalid_reason   TEXT,
    source_session   TEXT,
    source_log_id    INTEGER REFERENCES raw_log (id),
    created_at       TEXT NOT NULL,
    last_accessed_at TEXT,
    access_count     INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO memories_v17 (id, kind, content, tags, importance, valid_from, valid_to, superseded_by, invalid_reason,
                            source_session, source_log_id, created_at, last_accessed_at, access_count)
    SELECT id, CASE WHEN kind = 'task' THEN 'action' ELSE kind END, content, tags, importance, valid_from, valid_to, superseded_by,
           invalid_reason, source_session, source_log_id, created_at, last_accessed_at, access_count
    FROM memories ORDER BY id;
  DROP TABLE memories;
  ALTER TABLE memories_v17 RENAME TO memories;
  CREATE INDEX memories_valid ON memories (valid_to, kind);
  `,
  // 2026-11-13 (the user's calls): (1) a decision memory keeps a short quote of the user's own words, checked
  // by code to stand word for word in a logged user message (memory/source-quote.ts): its own table, so the memories table
  // is not rebuilt and older memories simply have none. status: 'pending' until the turn it was saved in is logged (the
  // Stop hook links it), 'found' with the row and line it stands on, 'missing' when it is in none. (2) The mistakes record
  // had one kind of slip, a recommendation made without checking its source, under four group names; they become one
  // ('확인 없이 추천', mistake-guards/answer-check-table.ts RECOMMEND_UNCHECKED), and the repeat flag is counted again.
  `
  CREATE TABLE IF NOT EXISTS memory_quotes (
    memory_id  INTEGER PRIMARY KEY REFERENCES memories (id),
    quote      TEXT NOT NULL,
    status     TEXT NOT NULL CHECK (status IN ('pending', 'found', 'missing')),
    log_id     INTEGER REFERENCES raw_log (id),
    line       INTEGER,
    checked_at TEXT
  );
  UPDATE mistakes SET group_name = '확인 없이 추천'
    WHERE group_name IN ('근거 없는 추천', '확인 없이 추천', '추천 근거 안 봄', 'basis-unopened');
  UPDATE mistakes SET recurred = CASE WHEN id = (
      SELECT m2.id FROM mistakes m2 WHERE m2.group_name = '확인 없이 추천' ORDER BY m2.happened_at, m2.id LIMIT 1
    ) THEN 0 ELSE 1 END
    WHERE group_name = '확인 없이 추천';
  `,
  // 2026-11-14 (the user's calls): the to-do summary (feature todo-summary). (1) An action memory's owner, due date and
  // condition, in a table of its own so the memories table is not rebuilt: an action memory without a row is simply not
  // in the summary. The row follows its memory: once the memory is invalidated or replaced the summary leaves it out.
  // state is the condition's (waiting, met: checked by code, maybe_met: the board model thinks so); marked_* say who set it
  // and on which conversation row. done_* is the board model's "seems done", only shown: the secretary checks and closes
  // the memory. (2) Calendar occurrences fetched from the iCal address, one row per occurrence (a recurring event
  // expanded), times as UTC ISO (an all-day one from 00:00 KST of its date).
  `
  CREATE TABLE IF NOT EXISTS memory_actions (
    memory_id     INTEGER PRIMARY KEY REFERENCES memories (id),
    owner         TEXT NOT NULL CHECK (owner IN ('user', 'secretary')),
    due_at        TEXT,
    cond_kind     TEXT CHECK (cond_kind IN ('date', 'task_done', 'commit_in_main', 'question_answered', 'text')),
    cond_value    TEXT,
    state         TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'met', 'maybe_met')),
    marked_by     TEXT,
    marked_at     TEXT,
    marked_log_id INTEGER REFERENCES raw_log (id),
    done_log_id   INTEGER REFERENCES raw_log (id),
    done_at       TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS calendar_events (
    id            INTEGER PRIMARY KEY,
    uid           TEXT NOT NULL,
    recurrence_at TEXT NOT NULL,
    start_at      TEXT NOT NULL,
    end_at        TEXT,
    all_day       INTEGER NOT NULL DEFAULT 0,
    title         TEXT NOT NULL,
    location      TEXT,
    fetched_at    TEXT NOT NULL,
    UNIQUE (uid, recurrence_at)
  );
  CREATE INDEX IF NOT EXISTS calendar_events_start ON calendar_events (start_at);
  `,
  // 2026-11-14 (the user's call): a work session stopped on a [질문] waits for the user, not running: the status 'asking'
  // (the watch check sets it when it sees the question, the secretary sets running again when it hands the answer back).
  // SQLite can't alter a CHECK, so tasks is rebuilt keeping ids and records, like migration 16.
  `
  CREATE TABLE tasks_v20 (
    id           INTEGER PRIMARY KEY,
    workspace_id INTEGER NOT NULL REFERENCES workspaces (id),
    name         TEXT NOT NULL,
    title        TEXT NOT NULL,
    goal         TEXT NOT NULL,
    output_dir   TEXT NOT NULL,
    status       TEXT NOT NULL CHECK (status IN ('ready', 'running', 'asking', 'done', 'failed', 'cancelled')),
    session_ref  TEXT,
    result       TEXT,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    UNIQUE (workspace_id, output_dir)
  );
  INSERT INTO tasks_v20 (id, workspace_id, name, title, goal, output_dir, status, session_ref, result, created_at, updated_at)
    SELECT id, workspace_id, name, title, goal, output_dir, status, session_ref, result, created_at, updated_at
    FROM tasks ORDER BY id;
  DROP TABLE tasks;
  ALTER TABLE tasks_v20 RENAME TO tasks;
  CREATE INDEX tasks_status ON tasks (status, updated_at);
  CREATE INDEX tasks_workspace ON tasks (workspace_id, id);
  `,
  // 2026-11-18 (the user's calls, before v0.12.0): tags and the word indexes (migrateTagsAndIndexes).
  (db) => migrateTagsAndIndexes(db),
  // 2026-11-18 (the user's call): the answer checks' English and path slips were recorded under the checks' ids ('english',
  // 'path-prose', 'path-pair', 'path-link') apart from the groups people wrote them under; they become those groups
  // (mistake-guards/answer-check-table.ts ENGLISH_ANSWER, PATH_FORM), and the repeat flag is counted again in each, as
  // migration 18 did: the first by time is not a repeat, every later one is.
  `
  UPDATE mistakes SET group_name = '영어 답' WHERE group_name = 'english';
  UPDATE mistakes SET group_name = '경로 표기' WHERE group_name IN ('path-prose', 'path-pair', 'path-link');
  UPDATE mistakes SET recurred = CASE WHEN id = (
      SELECT m2.id FROM mistakes m2 WHERE m2.group_name = mistakes.group_name ORDER BY m2.happened_at, m2.id LIMIT 1
    ) THEN 0 ELSE 1 END
    WHERE group_name IN ('영어 답', '경로 표기');
  `,
  // 2026-11-22 (the user's call): the consolidation model leaves, for an answer to a labelled question it saves no memory
  // from, one reason (memory/missed-answers.ts): a question asked back, a one-off go-ahead, already in a live memory, or
  // changed by a later decision (the last two name that memory). An answer with a reason that holds leaves the report
  // and the CLI's list. One row per answer row, the last reason counting; it goes when the row is deleted.
  `
  CREATE TABLE IF NOT EXISTS missed_answer_reasons (
    log_id    INTEGER PRIMARY KEY REFERENCES raw_log (id),
    reason    TEXT NOT NULL CHECK (reason IN ('question_back', 'one_off', 'already_saved', 'changed_later')),
    memory_id INTEGER REFERENCES memories (id),
    set_at    TEXT NOT NULL
  );
  `,
  // 2026-11-24 (the user's calls): to-dos end closed, and the secretary does not forget them (migrateActionReviewAndCloses).
  (db) => migrateActionReviewAndCloses(db),
  // 2026-11-26 (the user's calls): the secretary's notices in one table (src/secretary-notices/). A scheduled task, a script
  // or a hook's record leaves one row: kind 'wake' (a recent secretary session is woken to answer it) or 'notify' (attached
  // to the next question, and to the phone only for the sources the phone-push settings pick). status: pending (not
  // delivered yet), sent (a wake handed to a session), failed (a wake that could not be handed over), seen (the secretary
  // was shown it), acked (the user said they saw it; only rows with needs_ack wait for this). escalated_at: a wake that
  // failed for good was sent to the phone channels and left for the next question. dedupe_key keeps one row per event of
  // a source (a report's time, a record line's time). secretary_notice_cursors: how far each record file was read into rows.
  `
  CREATE TABLE secretary_notices (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    kind              TEXT NOT NULL CHECK (kind IN ('wake', 'notify')),
    source            TEXT NOT NULL,
    title             TEXT NOT NULL,
    body              TEXT NOT NULL DEFAULT '',
    status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'seen', 'acked')),
    needs_ack         INTEGER NOT NULL DEFAULT 0 CHECK (needs_ack IN (0, 1)),
    attempts          INTEGER NOT NULL DEFAULT 0,
    last_error        TEXT,
    dedupe_key        TEXT,
    delivered_session TEXT,
    claimed_at        TEXT,
    escalated_at      TEXT,
    pushed_at         TEXT,
    seen_at           TEXT,
    acked_at          TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL,
    UNIQUE (source, dedupe_key)
  );
  CREATE INDEX secretary_notices_status ON secretary_notices (status, id);
  CREATE TABLE secretary_notice_cursors (
    source     TEXT PRIMARY KEY,
    through    TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  // 2026-11-26 (the user's call): who decided each memory and every conversation row it rests on (migrateMemoryOrigin).
  (db) => migrateMemoryOrigin(db),
  // 2026-11-28 (the user's calls): the answer tool's tables and memory ids never handed out again (migrateAnswerTables).
  (db) => migrateAnswerTables(db),
  // 2026-11-30 (the user's calls): every piece of work in one table, works, with its history in work_events; tasks and
  // main_agenda move into it and go (migrateWorks).
  (db) => migrateWorks(db),
  // 2026-12-01 (the user's calls): the outside-work rules of a workspace, and the history's kind for them (migrateOutwardRules).
  (db) => migrateOutwardRules(db),
  // 2026-12-01: mistake ids never handed out again, and the never-used question origin column goes (migrateMistakeIds).
  (db) => migrateMistakeIds(db),
  // 2026-12-01 (the user's calls): the situation board is made from the DB when shown, and the tag boundary checks are
  // done; their stored state goes (migrateBoardAndTagChecks).
  (db) => migrateBoardAndTagChecks(db),
  // 2026-12-04 (the user's calls): a conditional question closed because its condition can no longer be met keeps that
  // reason, 'condition-unmet', apart from one the closing list left out (migrateQuestionCloseReasons).
  (db) => migrateQuestionCloseReasons(db),
  // 2026-12-04 (the user's call): measurement rows nothing writes or reads any more go (migrateOldUsageRows).
  (db) => migrateOldUsageRows(db),
];

/**
 * usage_log events of finished measurements: nothing in the code writes or reads them now (a semantic-search trial, and
 * how long the old situation board's model was waited for). Their rows only took room.
 */
export const OLD_USAGE_EVENTS = ['semantic_trial', 'board_wait'];

/** Migration 33. The usage_log rows of OLD_USAGE_EVENTS go; every other row stays as it is. */
function migrateOldUsageRows(db: DatabaseSync): void {
  db.prepare('DELETE FROM usage_log WHERE event IN (SELECT value FROM json_each(?))').run(JSON.stringify(OLD_USAGE_EVENTS));
}

/**
 * Migration 32. session_questions.close_reason's CHECK list gets 'condition-unmet' (store/open-questions.ts CLOSE_REASONS):
 * a conditional question closed because the question it leans on was answered with another option, or left the list
 * without an answer, was kept as 'not-in-list' before, as if the secretary's closing list had left it out. The table is
 * made again from its own statement (every column, constraint and default as it is) with only that list changed, every
 * row and id kept, its index made again, and the next id goes on from where it was. Rows already closed stay as they are.
 */
function migrateQuestionCloseReasons(db: DatabaseSync): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'session_questions'").get() as { sql: string };
  const old = "CHECK (close_reason IN ('answered', 'not-in-list', 'expired', 'purged'))";
  if (!table.sql.includes(old)) throw new Error('migration 32: session_questions.close_reason CHECK not found in its statement');
  const made = table.sql
    .replace(/^CREATE TABLE\s+"?session_questions"?/i, 'CREATE TABLE session_questions_v32')
    .replace(old, "CHECK (close_reason IN ('answered', 'not-in-list', 'expired', 'purged', 'condition-unmet'))");
  const extras = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = 'session_questions' AND type IN ('index', 'trigger') AND sql IS NOT NULL").all() as Array<{ sql: string }>;
  const cols = (db.prepare('PRAGMA table_info(session_questions)').all() as Array<{ name: string }>).map((c) => `"${c.name}"`).join(', ');
  const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'session_questions'").get() as { seq: number } | undefined;
  db.exec(made);
  db.exec(`INSERT INTO session_questions_v32 (${cols}) SELECT ${cols} FROM session_questions ORDER BY id`);
  db.exec('DROP TABLE session_questions');
  db.exec('ALTER TABLE session_questions_v32 RENAME TO session_questions');
  for (const e of extras) db.exec(e.sql);
  db.exec("DELETE FROM sqlite_sequence WHERE name IN ('session_questions', 'session_questions_v32')");
  db.prepare("INSERT INTO sqlite_sequence (name, seq) SELECT 'session_questions', max(coalesce(max(id), 0), ?) FROM session_questions").run(seq?.seq ?? 0);
}

/**
 * The meta keys of the situation board's model rewrite (2026-12-01, the user's call: the program makes the board from the
 * DB when a session starts, nothing is kept between): the saved board and its job, the last board with the to-do
 * sections, the verdicts on its lines, the new to-dos it left unsaved, the board each session was shown.
 */
export const OLD_BOARD_KEYS = ['situation_board', 'board_job', 'board_ok_claude_version', 'situation_board_before_todo', 'board_verdicts', 'board_todo_dropped', 'board_todo_unparsed', 'board_reset_at'];
export const OLD_BOARD_PREFIXES = ['board_shown:'];

/**
 * Migration 31. (1) The situation board's stored state goes (OLD_BOARD_KEYS, OLD_BOARD_PREFIXES): an old board's text kept
 * would also hold talk a later "비서 대화 삭제" could no longer empty it of. The sessions' "board waiting" flags
 * (board_pending:) stay: the first prompt still takes them. (2) memory_tag_checks goes: the memories whose tag boundaries
 * migration 21 split by spaces were all set by the consolidation, and no step reads the list any more.
 */
function migrateBoardAndTagChecks(db: DatabaseSync): void {
  db.prepare('DELETE FROM meta WHERE key IN (SELECT value FROM json_each(?))').run(JSON.stringify(OLD_BOARD_KEYS));
  for (const p of OLD_BOARD_PREFIXES) db.prepare('DELETE FROM meta WHERE substr(key, 1, ?) = ?').run(p.length, p);
  db.exec('DROP TABLE IF EXISTS memory_tag_checks');
}

/**
 * Migration 30. (1) mistakes.id gets AUTOINCREMENT, as memories did in migration 27: a mistake deleted at the end
 * (the answer tool's memory action taken back: deleteMistake) would free its id for the next one, and a mistake number
 * said in the talk would then name another mistake. Rebuilt from the table's own statement (every column, constraint and
 * default as it is), every row and id kept, its index made again. (2) session_questions.origin goes: nothing ever wrote or
 * read it (a question's origin is kept in its answer's fields, structured_messages.json).
 */
function migrateMistakeIds(db: DatabaseSync): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'mistakes'").get() as { sql: string };
  const made = table.sql.replace(/^CREATE TABLE\s+"?mistakes"?/i, 'CREATE TABLE mistakes_v30').replace(/\bid\s+INTEGER\s+PRIMARY\s+KEY\b(?!\s+AUTOINCREMENT)/i, 'id INTEGER PRIMARY KEY AUTOINCREMENT');
  if (!/AUTOINCREMENT/i.test(made)) throw new Error('migration 30: mistakes.id not found in its statement');
  const extras = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = 'mistakes' AND type IN ('index', 'trigger') AND sql IS NOT NULL").all() as Array<{ sql: string }>;
  const cols = (db.prepare('PRAGMA table_info(mistakes)').all() as Array<{ name: string }>).map((c) => `"${c.name}"`).join(', ');
  db.exec(made);
  db.exec(`INSERT INTO mistakes_v30 (${cols}) SELECT ${cols} FROM mistakes ORDER BY id`);
  db.exec('DROP TABLE mistakes');
  db.exec('ALTER TABLE mistakes_v30 RENAME TO mistakes');
  for (const e of extras) db.exec(e.sql);
  db.exec("DELETE FROM sqlite_sequence WHERE name IN ('mistakes', 'mistakes_v30')");
  db.exec("INSERT INTO sqlite_sequence (name, seq) SELECT 'mistakes', coalesce(max(id), 0) FROM mistakes");
  db.exec('ALTER TABLE session_questions DROP COLUMN origin');
}

/**
 * Migration 29 (the user's calls 2026-12-01): outside work that cannot be taken back (sending, posting, uploading,
 * deleting in an outside service, paying) is stopped unless a rule says to go ahead (outward-gate/). A workspace keeps its
 * default rules in a column of its own, outward_rules (a JSON list; only the secretary's tool writes it: a work session
 * has no way to); a work keeps its own in its meta. What was allowed and every rule changed is a work_events row of the
 * new kind '바깥 일': the table is made again with that kind in its CHECK list, every row and id kept.
 */
function migrateOutwardRules(db: DatabaseSync): void {
  db.exec('ALTER TABLE workspaces ADD COLUMN outward_rules TEXT CHECK (outward_rules IS NULL OR json_valid(outward_rules))');
  const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'work_events'").get() as { seq: number } | undefined;
  db.exec(`
    CREATE TABLE work_events_v29 (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      work_id       INTEGER NOT NULL REFERENCES works (id),
      kind          TEXT NOT NULL CHECK (kind IN ('상태', '보고', '실패', '회차', '주요 현안', '바깥 일')),
      status        TEXT,
      text          TEXT NOT NULL DEFAULT '',
      actor         TEXT NOT NULL,
      source_log_id INTEGER REFERENCES raw_log (id),
      handled_at    TEXT,
      created_at    TEXT NOT NULL
    );
    INSERT INTO work_events_v29 (id, work_id, kind, status, text, actor, source_log_id, handled_at, created_at)
      SELECT id, work_id, kind, status, text, actor, source_log_id, handled_at, created_at FROM work_events ORDER BY id;
    DROP TABLE work_events;
    ALTER TABLE work_events_v29 RENAME TO work_events;
    CREATE INDEX work_events_work ON work_events (work_id, id);
    CREATE INDEX work_events_unhandled ON work_events (handled_at, id);
    DELETE FROM sqlite_sequence WHERE name IN ('work_events', 'work_events_v29');
  `);
  // The next id goes on from where it was (a row deleted at the end never gives its id again).
  db.prepare("INSERT INTO sqlite_sequence (name, seq) SELECT 'work_events', max(coalesce(max(id), 0), ?) FROM work_events").run(seq?.seq ?? 0);
}

/** The works table, its history and the rules its triggers hold (store/works.ts reads and writes them). */
const WORKS_TABLES = `
  CREATE TABLE works (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    parent_id       INTEGER REFERENCES works (id),
    position        INTEGER NOT NULL DEFAULT 0,
    title           TEXT NOT NULL,
    goal            TEXT NOT NULL DEFAULT '',
    status          TEXT NOT NULL CHECK (status IN ('할 일', '진행', '사용자 차례', '미룸', '운영 중', '완료', '취소')),
    executor        TEXT CHECK (executor IN ('비서', '서브에이전트', 'run-job', '업무 세션', '외부 프로그램')),
    workspace_id    INTEGER REFERENCES workspaces (id),
    name            TEXT,
    output_dir      TEXT,
    session_ref     TEXT,
    result          TEXT,
    evidence        TEXT,
    defer_condition TEXT,
    main_agenda     INTEGER NOT NULL DEFAULT 0 CHECK (main_agenda IN (0, 1)),
    meta            TEXT CHECK (meta IS NULL OR json_valid(meta)),
    source_log_id   INTEGER REFERENCES raw_log (id),
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    UNIQUE (workspace_id, output_dir)
  );
  CREATE INDEX works_parent ON works (parent_id, position, id);
  CREATE INDEX works_status ON works (status, updated_at);
  CREATE INDEX works_session ON works (session_ref);
  CREATE TABLE work_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    work_id       INTEGER NOT NULL REFERENCES works (id),
    kind          TEXT NOT NULL CHECK (kind IN ('상태', '보고', '실패', '회차', '주요 현안')),
    status        TEXT,
    text          TEXT NOT NULL DEFAULT '',
    actor         TEXT NOT NULL,
    source_log_id INTEGER REFERENCES raw_log (id),
    handled_at    TEXT,
    created_at    TEXT NOT NULL
  );
  CREATE INDEX work_events_work ON work_events (work_id, id);
  CREATE INDEX work_events_unhandled ON work_events (handled_at, id);
  CREATE TRIGGER works_rules_insert BEFORE INSERT ON works BEGIN
    SELECT RAISE(ABORT, '미룸은 다시 꺼낼 조건(defer_condition)이 있어야 해요') WHERE NEW.status = '미룸' AND trim(coalesce(NEW.defer_condition, '')) = '';
    SELECT RAISE(ABORT, '완료·취소는 근거(evidence)가 있어야 해요') WHERE NEW.status IN ('완료', '취소') AND trim(coalesce(NEW.evidence, '')) = '';
    SELECT RAISE(ABORT, '상위 업무가 완료라 그 아래에 열린 업무를 둘 수 없어요') WHERE NEW.status NOT IN ('완료', '취소') AND NEW.parent_id IS NOT NULL AND (SELECT status FROM works WHERE id = NEW.parent_id) = '완료';
  END;
  CREATE TRIGGER works_rules_update BEFORE UPDATE OF status, defer_condition, evidence, parent_id ON works BEGIN
    SELECT RAISE(ABORT, '미룸은 다시 꺼낼 조건(defer_condition)이 있어야 해요') WHERE NEW.status = '미룸' AND trim(coalesce(NEW.defer_condition, '')) = '';
    SELECT RAISE(ABORT, '완료·취소는 근거(evidence)가 있어야 해요') WHERE NEW.status IN ('완료', '취소') AND trim(coalesce(NEW.evidence, '')) = '';
    SELECT RAISE(ABORT, '하위 업무가 모두 완료·취소여야 완료로 바꿀 수 있어요') WHERE NEW.status = '완료' AND EXISTS (SELECT 1 FROM works c WHERE c.parent_id = NEW.id AND c.status NOT IN ('완료', '취소'));
    SELECT RAISE(ABORT, '상위 업무가 완료라 그 아래에 열린 업무를 둘 수 없어요') WHERE NEW.status NOT IN ('완료', '취소') AND NEW.parent_id IS NOT NULL AND (SELECT status FROM works WHERE id = NEW.parent_id) = '완료';
  END;
`;

/**
 * Migration 28 (the user's calls 2026-11-30): one table for every piece of work, whoever does it (the secretary, a
 * subagent, a run-job, a work session, an outside program), one row per work and a plan's steps as rows under it
 * (parent_id, any depth; position orders siblings). Its status is one of seven words; deferring needs a condition,
 * closing needs evidence, and a work is done only once every row under it is done or cancelled (triggers). The main
 * agenda is a column the user sets. work_events keeps the history (status changes, reports, failures, a repeated
 * work's runs); handled_at stays empty on what still needs the secretary.
 *
 * Moved, nothing dropped: every tasks row keeps its id (a work session's work: ready 할 일, running 진행, asking 사용자 차례,
 * done 완료, cancelled 취소; failed was final, so it is 취소 with a 실패 event holding its result); each main-agenda item becomes one
 * row (no executor: a group of work) numbered after the last task, with its latest state (진행 중 진행, 사용자 차례, 보류 미룸 with
 * its note as the condition, 운영 중, 끝남 완료, 지움 취소), the main agenda on while it was on the board, its latest note kept
 * in meta (in the evidence once closed), and every row of its history as a 상태 event. memory_actions gets work_id (a
 * to-do tied to a work); a task_done condition's value already names a works id, since the ids are kept.
 */
function migrateWorks(db: DatabaseSync): void {
  db.exec(WORKS_TABLES);
  const has = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  const add = db.prepare(`INSERT INTO works (id, parent_id, position, title, goal, status, executor, workspace_id, name, output_dir, session_ref,
      result, evidence, defer_condition, main_agenda, meta, source_log_id, created_at, updated_at)
    VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const event = db.prepare(`INSERT INTO work_events (work_id, kind, status, text, actor, source_log_id, handled_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  let position = 0;
  let lastId = 0;
  if (has('tasks')) {
    const TASK_STATUS: Record<string, string> = { ready: '할 일', running: '진행', asking: '사용자 차례', done: '완료', cancelled: '취소', failed: '취소' };
    const tasks = db.prepare('SELECT * FROM tasks ORDER BY id').all() as Array<{
      id: number; workspace_id: number; name: string; title: string; goal: string; output_dir: string; status: string;
      session_ref: string | null; result: string | null; created_at: string; updated_at: string;
    }>;
    for (const t of tasks) {
      const status = TASK_STATUS[t.status] ?? '취소';
      const closed = status === '완료' || status === '취소';
      const evidence = !closed ? null : t.status === 'failed' ? '옛 tasks에서 옮김(실패로 끝난 업무)' : '옛 tasks에서 옮김';
      add.run(t.id, ++position, t.title, t.goal, status, '업무 세션', t.workspace_id, t.name, t.output_dir, t.session_ref, t.result, evidence, null, 0, null, null, t.created_at, t.updated_at);
      if (t.status === 'failed') event.run(t.id, '실패', null, t.result ?? '', '비서', null, t.updated_at, t.updated_at);
      lastId = Math.max(lastId, t.id);
    }
    db.exec('DROP TABLE tasks');
  }
  if (has('main_agenda')) {
    const AGENDA_STATUS: Record<string, string> = { '진행 중': '진행', '사용자 차례': '사용자 차례', 보류: '미룸', '운영 중': '운영 중', 끝남: '완료', 지움: '취소' };
    const rows = db.prepare('SELECT * FROM main_agenda ORDER BY id').all() as Array<{ id: number; name: string; state: string; note: string; source_log_id: number | null; created_at: string }>;
    const byName = new Map<string, typeof rows>();
    for (const r of rows) byName.set(r.name, [...(byName.get(r.name) ?? []), r]);
    // In order of first appearance, as the board showed them; the history after, in its own order (event ids follow time).
    const workOf = new Map<string, number>();
    for (const [name, history] of byName) {
      const first = history[0];
      const last = history.at(-1)!;
      const status = AGENDA_STATUS[last.state] ?? '진행';
      const note = last.note.trim();
      const closed = status === '완료' || status === '취소';
      const id = ++lastId;
      add.run(
        id, ++position, name, '', status, null, null, null, null, null, null,
        closed ? `옛 주요 현안에서 옮김(${last.state})${note ? `: ${note}` : ''}` : null,
        status === '미룸' ? note || '옛 주요 현안에서 보류(다시 꺼낼 조건이 적혀 있지 않음)' : null,
        closed ? 0 : 1,
        !closed && status !== '미룸' && note ? JSON.stringify({ note }) : null,
        first.source_log_id, first.created_at, last.created_at,
      );
      workOf.set(name, id);
    }
    for (const h of rows) event.run(workOf.get(h.name)!, '상태', AGENDA_STATUS[h.state] ?? '진행', h.note, '비서', h.source_log_id, h.created_at, h.created_at);
    db.exec('DROP TABLE main_agenda');
  }
  db.exec("DELETE FROM sqlite_sequence WHERE name IN ('works', 'work_events')");
  db.exec("INSERT INTO sqlite_sequence (name, seq) SELECT 'works', coalesce(max(id), 0) FROM works");
  db.exec("INSERT INTO sqlite_sequence (name, seq) SELECT 'work_events', coalesce(max(id), 0) FROM work_events");
  if (has('memory_actions')) db.exec('ALTER TABLE memory_actions ADD COLUMN work_id INTEGER REFERENCES works (id)');
}

/**
 * Migration 27, three parts (the user's calls 2026-11-28).
 * (1) structured_messages: a message kept as the fields it was made from, one row per draft. kind is what it is (first
 * 'secretary_answer', the answer tool's drafts: answer-compose/); json the fields as given, markdown what was made of
 * them. Once the Stop hook finds the answer that went out is the draft (whitespace aside), markdown is emptied (the
 * conversation row raw_log_id holds the text); one that went out otherwise keeps it, to be compared later.
 * (2) session_questions: the questions a session asked and waits on (asked_by: who asked, 'secretary' for now; asked_to:
 * who is to answer, 'user'), in place of the meta value open_questions (store/open-questions.ts). One open row per label,
 * one closed row per label (the latest close), as the meta value kept them; what was in it moves here, nothing dropped.
 * Where the Stop hook has read the conversation to stays in meta (open_questions_cursor).
 * (3) memories.id gets AUTOINCREMENT, as raw_log did in migration 11: a memory row deleted at the end would free its id
 * for the next one, and a memory number said in the talk would then name another memory. Rebuilt from the table's own
 * statement (its later columns included), every row and id kept, its indexes made again.
 */
function migrateAnswerTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE structured_messages (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      kind           TEXT NOT NULL CHECK (kind IN ('secretary_answer')),
      schema_version INTEGER NOT NULL,
      session_id     TEXT,
      turn_id        TEXT,
      raw_log_id     INTEGER REFERENCES raw_log (id),
      source         TEXT NOT NULL,
      json           TEXT NOT NULL,
      markdown       TEXT,
      created_at     TEXT NOT NULL
    );
    CREATE INDEX structured_messages_turn ON structured_messages (session_id, turn_id, id);
    CREATE TABLE session_questions (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      asked_by        TEXT NOT NULL,
      asked_to        TEXT NOT NULL,
      session_id      TEXT,
      label           TEXT NOT NULL,
      short           TEXT,
      text            TEXT NOT NULL DEFAULT '',
      origin          TEXT,
      options         TEXT,
      state           TEXT NOT NULL CHECK (state IN ('open', 'closed')),
      close_reason    TEXT CHECK (close_reason IN ('answered', 'not-in-list', 'expired', 'purged')),
      closed_at       TEXT,
      closed_log_id   INTEGER,
      answered_log_id INTEGER,
      asked_log_id    INTEGER,
      formerly        TEXT,
      asked_at        TEXT,
      updated_at      TEXT NOT NULL,
      UNIQUE (asked_by, asked_to, state, label)
    );
    CREATE INDEX session_questions_asked ON session_questions (asked_log_id);
  `);
  // (2) The meta value's questions, as they were.
  const now = nowIso();
  const old = db.prepare("SELECT value FROM meta WHERE key = 'open_questions'").get() as { value: string } | undefined;
  if (old) {
    let state: {
      lastLogId?: number;
      open?: string[];
      defs?: Record<string, { text?: string; session?: string; at?: string; logId?: number; formerly?: string[]; name?: string }>;
      closed?: Record<string, { at?: string; reason?: string; evidence?: number; logId?: number; formerly?: string[] }>;
    } = {};
    try {
      state = JSON.parse(old.value);
    } catch {
      // An unreadable value is kept under another key rather than lost.
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('open_questions_unreadable', ?)").run(old.value);
    }
    const add = db.prepare(`INSERT INTO session_questions
      (asked_by, asked_to, session_id, label, short, text, state, close_reason, closed_at, closed_log_id, answered_log_id, asked_log_id, formerly, asked_at, updated_at)
      VALUES ('secretary', 'user', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const list = (v: string[] | undefined) => (v?.length ? JSON.stringify(v) : null);
    for (const label of new Set(state.open ?? [])) {
      const d = state.defs?.[label];
      add.run(d?.session ?? null, label, d?.name ?? null, d?.text ?? '', 'open', null, null, null, null, d?.logId ?? null, list(d?.formerly), d?.at ?? null, now);
    }
    const reasons = new Set(['answered', 'not-in-list', 'expired', 'purged']);
    for (const [label, c] of Object.entries(state.closed ?? {})) {
      const reason = reasons.has(c.reason ?? '') ? c.reason! : 'expired';
      const answered = reason === 'answered' ? (c.evidence ?? null) : null;
      add.run(null, label, null, '', 'closed', reason, c.at ?? now, answered === null ? (c.evidence ?? null) : null, answered, c.logId ?? null, list(c.formerly), null, now);
    }
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('open_questions_cursor', ?)").run(String(state.lastLogId ?? 0));
    db.prepare("DELETE FROM meta WHERE key = 'open_questions'").run();
  }
  // (3) memories with AUTOINCREMENT, from its own statement.
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memories'").get() as { sql: string };
  const made = table.sql.replace(/^CREATE TABLE\s+"?memories"?/i, 'CREATE TABLE memories_v27').replace(/\bid\s+INTEGER\s+PRIMARY\s+KEY\b(?!\s+AUTOINCREMENT)/i, 'id INTEGER PRIMARY KEY AUTOINCREMENT');
  if (!/AUTOINCREMENT/i.test(made)) throw new Error('migration 27: memories.id not found in its statement');
  const extras = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = 'memories' AND type IN ('index', 'trigger') AND sql IS NOT NULL").all() as Array<{ sql: string }>;
  const cols = (db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map((c) => `"${c.name}"`).join(', ');
  db.exec(made);
  db.exec(`INSERT INTO memories_v27 (${cols}) SELECT ${cols} FROM memories ORDER BY id`);
  db.exec('DROP TABLE memories');
  db.exec('ALTER TABLE memories_v27 RENAME TO memories');
  for (const e of extras) db.exec(e.sql);
  db.exec("DELETE FROM sqlite_sequence WHERE name IN ('memories', 'memories_v27')");
  db.exec("INSERT INTO sqlite_sequence (name, seq) SELECT 'memories', coalesce(max(id), 0) FROM memories");
}

/**
 * Migration 26. memories.origin: who decided what a memory says, user_said (the user said it) · user_chose (the user
 * picked it: a labelled answer or an option) · assistant_proposed (the secretary recommended it) · assistant_did (the
 * secretary took it on its own); NULL when not known. memories.evidence_log_ids: a JSON array of the conversation rows
 * it rests on besides its own source_log_id, carried over from the memories it replaced, so a rewrite or a merge never
 * loses where its parts came from.
 *
 * Existing rows are filled only where the database already tells: a decision whose quote of the user's words was found
 * is the user's (picked when the quote is a labelled answer like "b1"), a memory written "비서가 … 권함" or "비서가 …
 * 정해 진행" is the secretary's; the rest stay NULL. Evidence: the found quote's row when it is another row, and the rows
 * of every memory it replaced (superseded_by), through the whole chain. No row is changed otherwise.
 */
function migrateMemoryOrigin(db: DatabaseSync): void {
  db.exec(`
    ALTER TABLE memories ADD COLUMN origin TEXT CHECK (origin IN ('user_said', 'user_chose', 'assistant_proposed', 'assistant_did'));
    ALTER TABLE memories ADD COLUMN evidence_log_ids TEXT;
  `);
  const rows = db.prepare('SELECT id, kind, content, source_log_id, superseded_by FROM memories ORDER BY id').all() as Array<{ id: number; kind: string; content: string; source_log_id: number | null; superseded_by: number | null }>;
  const quotes = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_quotes'").get()
    ? new Map((db.prepare("SELECT memory_id, quote, log_id FROM memory_quotes WHERE status = 'found'").all() as Array<{ memory_id: number; quote: string; log_id: number | null }>).map((q) => [q.memory_id, q]))
    : new Map<number, { quote: string; log_id: number | null }>();
  const setOrigin = db.prepare('UPDATE memories SET origin = ? WHERE id = ?');
  const setEvidence = db.prepare('UPDATE memories SET evidence_log_ids = ? WHERE id = ?');
  const replacedBy = new Map<number, number[]>();
  for (const r of rows) if (r.superseded_by !== null) replacedBy.set(r.superseded_by, [...(replacedBy.get(r.superseded_by) ?? []), r.id]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const evidence = new Map<number, number[]>();
  // Oldest first: a memory replaced was made before what replaced it, so its own rows are known when they are carried.
  const rowsOf = (id: number, seen: Set<number>): number[] => {
    if (evidence.has(id)) return evidence.get(id)!;
    const out = new Set<number>();
    const q = quotes.get(id);
    if (q?.log_id) out.add(q.log_id);
    for (const old of replacedBy.get(id) ?? []) {
      if (seen.has(old)) continue;
      seen.add(old);
      const o = byId.get(old)!;
      if (o.source_log_id !== null) out.add(o.source_log_id);
      for (const x of rowsOf(old, seen)) out.add(x);
    }
    const self = byId.get(id)?.source_log_id;
    if (self !== null && self !== undefined) out.delete(self);
    const list = [...out].sort((a, b) => a - b);
    evidence.set(id, list);
    return list;
  };
  for (const r of rows) {
    const q = quotes.get(r.id);
    // A decision is the user's only with its quote found; the words about the secretary are read on other kinds only (a
    // decision often names a recommendation it took or turned down).
    const origin =
      r.kind === 'decision' ? (q ? (/^\s*[a-z]{1,3}\d{1,2}\b/i.test(q.quote) ? 'user_chose' : 'user_said') : null)
      : r.kind === 'summary' ? null
      : /비서가\s[^.。]{0,80}?권(함|했|한다)/u.test(r.content) ? 'assistant_proposed'
      : /비서가\s[^.。]{0,80}?정해\s?(진행|넣|줄|바꿨|했)/u.test(r.content) ? 'assistant_did'
      : null;
    if (origin) setOrigin.run(origin, r.id);
    // A topic summary rests on its topic's memories, not on rows: it gets none.
    const ev = r.kind === 'summary' ? [] : rowsOf(r.id, new Set([r.id]));
    if (ev.length) setEvidence.run(JSON.stringify(ev), r.id);
  }
}

/**
 * Migration 24. (1) memory_actions.review_at: the local date ("YYYY-MM-DD") the secretary looks at one of its own to-dos
 * again, for the ones nothing else brings back (a condition only in words, or neither a due date nor a condition:
 * store/memory-actions.ts reviewTarget). Such to-dos already open get the date their memory was made plus REVIEW_DAYS,
 * as a new one without a date gets. (2) action_closes: how a to-do memory was closed (done, dropped, merged into another
 * memory, wrong), one row per memory, so the ways to-dos end can be counted (only a reason text was kept before).
 */
function migrateActionReviewAndCloses(db: DatabaseSync): void {
  db.exec(`
    ALTER TABLE memory_actions ADD COLUMN review_at TEXT;
    CREATE TABLE action_closes (
      memory_id  INTEGER PRIMARY KEY REFERENCES memories (id),
      kind       TEXT NOT NULL CHECK (kind IN ('done', 'dropped', 'merged', 'wrong')),
      closed_by  TEXT NOT NULL,
      closed_at  TEXT NOT NULL
    );
  `);
  const open = db
    .prepare(
      `SELECT a.memory_id AS id, m.created_at FROM memory_actions a JOIN memories m ON m.id = a.memory_id
       WHERE m.valid_to IS NULL AND m.superseded_by IS NULL AND a.owner = 'secretary'
         AND a.due_at IS NULL AND (a.cond_kind IS NULL OR a.cond_kind = 'text')`,
    )
    .all() as Array<{ id: number; created_at: string }>;
  const set = db.prepare('UPDATE memory_actions SET review_at = ? WHERE memory_id = ?');
  for (const r of open) set.run(defaultReview(r.created_at), r.id);
}

/**
 * Migration 21. (1) A memory's tags move from one space-joined string (memories.tags) to the tag tables: `tags` (each name
 * once; `alias_of` makes a name another's alias, read as that one) and `memory_tags` (a memory's tags in order, the first,
 * position 0, its topic). The old string could not tell a tag of two words ("할 일", "모종 가게") from two tags, so it is split
 * by spaces for now; live memories with two tags or more go on `memory_tag_checks`, where the memory consolidation sets
 * the right boundaries a few a run (consolidate skill references/procedure.md). Joined again by spaces the tags read as
 * before, so the word index and the meaning vectors stay as they were (a string that held a word twice, "비서 실수 줄이기
 * 범용 비서 배포판", keeps one; its index entry and vector are kept too, made again when its tags are next set).
 * `memory_pair_checks` keeps which pairs of close memories the consolidation has judged (memory/memory-pairs.ts).
 * (2) The two word indexes keep no copy of the text (contentless FTS5, `content=''` with `contentless_delete=1`): only
 * bm25 and the rowid were ever read, and the copy was bigger than the conversation itself. The index entries are copied
 * as they are, so searches find what they found before. (3) usage_log gets an index on its event (each prompt reads the
 * session's auto_recall rows).
 */
function migrateTagsAndIndexes(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE tags (
      id         INTEGER PRIMARY KEY,
      name       TEXT NOT NULL UNIQUE,
      alias_of   INTEGER REFERENCES tags (id),
      created_at TEXT NOT NULL,
      CHECK (alias_of IS NULL OR alias_of != id)
    );
    CREATE TABLE memory_tags (
      memory_id INTEGER NOT NULL REFERENCES memories (id),
      tag_id    INTEGER NOT NULL REFERENCES tags (id),
      position  INTEGER NOT NULL CHECK (position >= 0),
      is_topic  INTEGER NOT NULL CHECK (is_topic = (position = 0)),
      PRIMARY KEY (memory_id, tag_id),
      UNIQUE (memory_id, position)
    ) WITHOUT ROWID;
    CREATE INDEX memory_tags_tag ON memory_tags (tag_id, memory_id);
    CREATE TABLE memory_tag_checks (
      memory_id INTEGER PRIMARY KEY REFERENCES memories (id),
      tags      INTEGER NOT NULL
    );
    CREATE TABLE memory_pair_checks (
      older_id   INTEGER NOT NULL REFERENCES memories (id),
      newer_id   INTEGER NOT NULL REFERENCES memories (id),
      verdict    TEXT NOT NULL CHECK (verdict IN ('unrelated', 'repeats', 'changes')),
      checked_at TEXT NOT NULL,
      PRIMARY KEY (older_id, newer_id)
    );
    CREATE INDEX usage_log_event ON usage_log (event, id);
  `);
  const now = nowIso();
  const addTag = db.prepare('INSERT INTO tags (name, created_at) VALUES (?, ?) ON CONFLICT (name) DO NOTHING');
  const tagId = db.prepare('SELECT id FROM tags WHERE name = ?');
  const link = db.prepare('INSERT INTO memory_tags (memory_id, tag_id, position, is_topic) VALUES (?, ?, ?, ?)');
  const toCheck = db.prepare('INSERT INTO memory_tag_checks (memory_id, tags) VALUES (?, ?)');
  const indexed = new Set((db.prepare('SELECT rowid AS id FROM memories_fts').all() as Array<{ id: number }>).map((r) => r.id));
  const reindex: Array<{ id: number; terms: string }> = [];
  const memories = db.prepare('SELECT id, content, tags, valid_to FROM memories ORDER BY id').all() as Array<{ id: number; content: string; tags: string; valid_to: string | null }>;
  for (const m of memories) {
    const names = tagList(m.tags.split(' '));
    names.forEach((name, position) => {
      addTag.run(name, now);
      link.run(m.id, (tagId.get(name) as { id: number }).id, position, position === 0 ? 1 : 0);
    });
    if (m.valid_to === null && names.length >= 2) toCheck.run(m.id, names.length);
    // Index entries are copied as they are (a memory whose old string held a word twice keeps it in its entry until its
    // tags are set again), so every search ranks as before; only a memory missing from the index is indexed now.
    if (!indexed.has(m.id)) reindex.push({ id: m.id, terms: indexText(m.content, names.join(' ')) });
  }
  db.exec(`
    DROP TABLE memories_vocab;
    CREATE VIRTUAL TABLE memories_fts_v21 USING fts5 (terms, content='', contentless_delete=1);
    INSERT INTO memories_fts_v21 (rowid, terms) SELECT rowid, terms FROM memories_fts;
    DROP TABLE memories_fts;
    ALTER TABLE memories_fts_v21 RENAME TO memories_fts;
    CREATE VIRTUAL TABLE memories_vocab USING fts5vocab (memories_fts, 'row');
    CREATE VIRTUAL TABLE raw_log_fts_v21 USING fts5 (terms, content='', contentless_delete=1);
    INSERT INTO raw_log_fts_v21 (rowid, terms) SELECT rowid, terms FROM raw_log_fts;
    DROP TABLE raw_log_fts;
    ALTER TABLE raw_log_fts_v21 RENAME TO raw_log_fts;
    ALTER TABLE memories DROP COLUMN tags;
  `);
  const index = db.prepare('INSERT INTO memories_fts (rowid, terms) VALUES (?, ?)');
  for (const r of reindex) index.run(r.id, r.terms);
}

/** The schema a fully migrated DB has (its PRAGMA user_version). */
export const SCHEMA_VERSION = MIGRATIONS.length;

/** `upTo` stops at an older schema (tests of a migration); everything else takes them all. */
export function openDb(file: string = DB_PATH, upTo: number = MIGRATIONS.length): DatabaseSync {
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      PRAGMA synchronous = NORMAL;
    `);
    migrate(db, upTo);
  } catch (err) {
    // A failed migration (or pragma) must not leave the file held open: the caller only gets the error.
    db.close();
    throw err;
  }
  return db;
}

function userVersion(db: DatabaseSync): number {
  return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
}

/**
 * The DB as a daily backup names it (secretary-YYYYMMDD-HHMM.db, local time) in `dir`, by default backups/ beside
 * the DB, so scripts/scheduled/backup-db.ps1 rotates it and sends it to the main PC like the others. VACUUM INTO reads one
 * consistent snapshot without blocking other connections. With `reuse`, a file of the same minute counts as done.
 */
export function backupDb(db: DatabaseSync, dir?: string, reuse = false): string {
  const target = dir ?? path.join(path.dirname(db.location() ?? '.'), 'backups');
  fs.mkdirSync(target, { recursive: true });
  const stamp = formatLocal(nowIso()).replace(/[-:]/g, '').replace(' ', '-');
  const file = path.join(target, `secretary-${stamp}.db`);
  if (reuse && fs.existsSync(file)) return file;
  try {
    db.prepare('VACUUM INTO ?').run(file);
  } catch (err) {
    // Another process (a hook, the MCP server) made it in the same moment.
    if (!(reuse && fs.existsSync(file))) throw err;
  }
  return file;
}

function migrate(db: DatabaseSync, upTo: number): void {
  const current = userVersion(db);
  if (current >= upTo) return;
  // An existing DB (not a fresh one) is copied before any migration runs; a failed copy stops the migration.
  if (current > 0 && db.location()) backupDb(db, undefined, true);
  // Table rebuilds drop a referenced table; foreign keys can only be switched off outside a transaction.
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    for (let v = current; v < upTo; v++) {
      transaction(db, () => {
        // Another process (MCP server, a hook) may have run it while this one waited for the write lock.
        if (userVersion(db) > v) return;
        const m = MIGRATIONS[v];
        if (typeof m === 'string') db.exec(m);
        else m(db);
        const broken = db.prepare('PRAGMA foreign_key_check').all();
        if (broken.length) throw new Error(`migration ${v + 1} broke ${broken.length} foreign keys`);
        db.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

/**
 * A read-then-write of shared state (a meta JSON value other processes rewrite too: the open questions, a job's claim) in
 * one transaction, so two processes cannot both read the old value and the later write drop the earlier one. Inside a
 * caller's transaction it simply runs (SQLite has no nested BEGIN).
 */
export function atomic<T>(db: DatabaseSync, fn: () => T): T {
  return db.isTransaction ? fn() : transaction(db, fn);
}

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
