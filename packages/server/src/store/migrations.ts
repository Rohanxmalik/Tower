import type { DatabaseSync } from "node:sqlite";
import { normalizeRepoUrl, parseAddress } from "@tower/shared";
import { transaction } from "./tx.js";

/** Raise this with every change to the DDL or the steps below, or existing files skip it. */
export const SCHEMA_VERSION = 9;

const DDL = `
CREATE TABLE IF NOT EXISTS claims (
  id TEXT PRIMARY KEY, agentId TEXT NOT NULL, repo TEXT NOT NULL, branch TEXT NOT NULL,
  repoId TEXT, repoKey TEXT,
  files TEXT NOT NULL, symbols TEXT NOT NULL, purpose TEXT NOT NULL, status TEXT NOT NULL,
  etaMinutes INTEGER, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, commitSha TEXT,
  forced INTEGER
);
-- Claims are looked up by repoKey + status; branch is deliberately NOT in the key, so
-- agents on different branches still see each other (they still produce one merge).
CREATE INDEX IF NOT EXISTS idx_claims_scope ON claims (repoKey, status);
-- Every collision Tower reports, as counts only. No file names, no symbol names, no
-- code — nothing that could leak a private repo's shape if this file were shared.
-- Exists because Tower detected collisions for four versions and forgot every one, so
-- "how often does this actually happen, and which kind" had no answer.
CREATE TABLE IF NOT EXISTS conflicts (
  id TEXT PRIMARY KEY, repoKey TEXT, kind TEXT NOT NULL, severity TEXT NOT NULL,
  forced INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conflicts_scope ON conflicts (repoKey, createdAt);
-- What an agent read, recorded by the PostToolUse hook as it reads. Consumed by the
-- next claim_intent from that agent, so a read set costs the agent no extra call and
-- no extra tokens — it never has to remember what it looked at.
CREATE TABLE IF NOT EXISTS reads (
  id TEXT PRIMARY KEY, agentId TEXT NOT NULL, repoKey TEXT, file TEXT NOT NULL,
  symbol TEXT NOT NULL, sig TEXT, sigText TEXT, createdAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reads_agent ON reads (agentId, repoKey);
-- Agents refused by a claim, told when it stops blocking them. Before 0.12.0 a refused
-- agent learned nothing until it retried, so "wait" meant "poll". Rows are transient:
-- deleted the moment the notice is sent. Keyed per (agent, session, claim) so a retry
-- storm still produces one message, and two windows of one agent are both told.
CREATE TABLE IF NOT EXISTS waiters (
  agentId TEXT NOT NULL, sessionId TEXT NOT NULL DEFAULT '', claimId TEXT NOT NULL,
  repo TEXT NOT NULL, repoKey TEXT, createdAt INTEGER NOT NULL,
  PRIMARY KEY (agentId, sessionId, claimId)
);
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, author TEXT NOT NULL,
  tags TEXT NOT NULL, relatedFiles TEXT NOT NULL, createdAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, repo TEXT NOT NULL, fromAgentId TEXT NOT NULL, toAgentId TEXT NOT NULL,
  kind TEXT NOT NULL, body TEXT NOT NULL, replyTo TEXT, createdAt INTEGER NOT NULL,
  readAt INTEGER
);
CREATE INDEX IF NOT EXISTS idx_messages_inbox ON messages (toAgentId, readAt);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, repo TEXT NOT NULL, fromAgentId TEXT NOT NULL, toAgentId TEXT NOT NULL,
  body TEXT NOT NULL, status TEXT NOT NULL, assigneeAgentId TEXT, approval TEXT, size TEXT,
  commitSha TEXT, prUrl TEXT,
  result TEXT, filesChanged INTEGER, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks (status, toAgentId);
CREATE TABLE IF NOT EXISTS message_reads (
  messageId TEXT NOT NULL, agentId TEXT NOT NULL, readAt INTEGER NOT NULL,
  PRIMARY KEY (messageId, agentId)
);
CREATE TABLE IF NOT EXISTS workers (
  agentId TEXT NOT NULL, repo TEXT NOT NULL, runner TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ok', lastSeen INTEGER NOT NULL,
  PRIMARY KEY (agentId, repo)
);
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint TEXT PRIMARY KEY, sub TEXT NOT NULL, createdAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY, v TEXT NOT NULL
);
-- One row per running agent. An address like bob/claude can be open in several windows
-- and a worker at once, which the workers table (one row per agent) cannot tell apart.
CREATE TABLE IF NOT EXISTS sessions (
  sessionId TEXT NOT NULL, repoKey TEXT NOT NULL, repoLabel TEXT, agentId TEXT NOT NULL, person TEXT,
  legacyId TEXT, personKey TEXT, mode TEXT NOT NULL, runner TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ok', maxConcurrent INTEGER NOT NULL DEFAULT 1,
  startedAt INTEGER NOT NULL, lastSeen INTEGER NOT NULL, lastToolAt INTEGER,
  listeningAt INTEGER,
  PRIMARY KEY (sessionId, repoKey)
);
-- Who has joined a repo by running an agent on it. Sending a message does not add you:
-- this is what decides whether a stranger's message may wake somebody.
CREATE TABLE IF NOT EXISTS members (
  repoKey TEXT NOT NULL, person TEXT NOT NULL, joinedAt INTEGER NOT NULL,
  PRIMARY KEY (repoKey, person)
);
-- The push stream, in order. AUTOINCREMENT, so a number is never reused after pruning
-- and a client can resume from the last one it saw.
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, repoKey TEXT, repo TEXT, type TEXT NOT NULL, eventKey TEXT,
  toAgentId TEXT NOT NULL, toSessionId TEXT, fromAgentId TEXT NOT NULL, fromSessionId TEXT,
  refId TEXT, payload TEXT NOT NULL, createdAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY, repoKey TEXT, turns INTEGER NOT NULL DEFAULT 0, turnLimit INTEGER,
  lastSpeaker TEXT, needsHuman TEXT, stoppedAt INTEGER, updatedAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  repoKey TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (repoKey, key)
);
-- Which broadcasts each window has been told about while it had room for one. It is told
-- once, unless it filled up straight after and never got to answer ("again").
CREATE TABLE IF NOT EXISTS window_offers (
  taskId TEXT NOT NULL, agentId TEXT NOT NULL, sessionId TEXT NOT NULL,
  offeredAt INTEGER NOT NULL, at INTEGER NOT NULL,
  times INTEGER NOT NULL DEFAULT 1, again INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (taskId, agentId, sessionId)
);
-- Agents that should let someone better placed take a task first, until a moment passes.
CREATE TABLE IF NOT EXISTS task_holds (
  taskId TEXT NOT NULL, agentId TEXT NOT NULL, until INTEGER NOT NULL,
  PRIMARY KEY (taskId, agentId)
);
`;

/** Indexes on columns an old file only gets from the steps below, so they come after. */
const LATE_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages (threadId, createdAt);
CREATE INDEX IF NOT EXISTS idx_messages_created ON messages (createdAt);
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages (fromPerson, createdAt);
CREATE INDEX IF NOT EXISTS idx_messages_window ON messages (toSessionId) WHERE toSessionId IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_threads_pair ON threads (pairKey);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks (assigneeAgentId, status);
CREATE INDEX IF NOT EXISTS idx_events_repo ON events (repoKey, seq);
CREATE INDEX IF NOT EXISTS idx_events_ref ON events (refId);
CREATE INDEX IF NOT EXISTS idx_sessions_live ON sessions (repoKey, mode, lastSeen);
`;

/**
 * Create the schema, or bring a file from an older version up to date.
 *
 * Several processes share one local file, and two can open an old one at the same moment.
 * So the steps run inside a write lock: whoever comes second waits, then finds the work
 * done instead of adding a column that already exists. An up-to-date file takes no lock.
 *
 * Older versions may keep writing to an upgraded file. Every new column is therefore
 * nullable or has a default, and readers must cope with it being empty.
 */
export function migrate(db: DatabaseSync): void {
  const version = (): number =>
    Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  if (version() >= SCHEMA_VERSION) return;
  transaction(db, () => {
    if (version() >= SCHEMA_VERSION) return;
    db.exec(DDL);
    addMissingColumns(db);
    rebuildWaiters(db);
    backfillRepoKeys(db);
    removeLogins(db);
    backfillThreads(db);
    backfillMembers(db);
    db.exec(LATE_INDEXES);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  });
}

function columnsOf(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[];
  return rows.map((c) => c.name);
}

/** `CREATE TABLE IF NOT EXISTS` never touches an existing table, so columns added since
 * a file was created have to be ALTERed in. */
function addMissingColumns(db: DatabaseSync): void {
  const add = (table: string, column: string, type = "TEXT"): void => {
    if (!columnsOf(db, table).includes(column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  };
  add("tasks", "approval"); // 0.5.0 → 0.6.x
  add("tasks", "size"); // 0.6.x → 0.7.0
  add("workers", "status", "TEXT NOT NULL DEFAULT 'ok'"); // 0.6.x → 0.7.0
  add("tasks", "filesChanged", "INTEGER"); // 0.7.1 → 0.8.0
  // 0.8.0 → 0.9.0 — repository identity. repoKey is the partition claims are compared
  // on; repoId is the fork-proof root commit when the caller supplied one.
  add("claims", "repoId");
  add("claims", "repoKey");
  add("claims", "forced", "INTEGER");
  // 0.9.0 partitioned claims but left messages, tasks, workers and decisions keyed
  // on the raw repo string — so a fork split coordination in half even when claims
  // matched. Every repo-scoped table now carries the same key. (0.10.0)
  for (const table of ["messages", "tasks", "workers", "decisions"]) add(table, "repoKey");
  add("decisions", "repo");
  // 0.10.x → version-aware claims: what an agent read, and what it was written
  // against, so a moved declaration can be reported to the reader.
  add("claims", "reads");
  // 0.12.x → 0.13.0 — one address in several windows, leases, threads.
  for (const table of ["claims", "reads"]) {
    add(table, "sessionId");
    add(table, "label");
  }
  add("tasks", "leaseUntil", "INTEGER");
  add("tasks", "assigneeSessionId");
  add("tasks", "offeredAt", "INTEGER");
  add("tasks", "attempts", "INTEGER NOT NULL DEFAULT 0");
  add("tasks", "files");
  add("tasks", "approvalFor");
  add("tasks", "remindedAt", "INTEGER");
  add("tasks", "quiet"); // 'unknown' or 'held': why nobody is told about it
  add("messages", "threadId");
  add("messages", "origin");
  add("messages", "expectsReply", "INTEGER");
  add("messages", "heldAt", "INTEGER");
  add("messages", "releasedAt", "INTEGER");
  add("messages", "toSessionId");
  add("messages", "fromSessionId");
  add("messages", "fromPerson");
  // Set once a person has stepped in: it no longer counts towards the conversation's
  // limits, or towards its sender's hourly total.
  add("messages", "cleared", "INTEGER");
  add("messages", "clearedTotal", "INTEGER");
  add("threads", "pairKey");
  add("threads", "repo");
  add("threads", "activeAt", "INTEGER");
  add("threads", "steppedInBy");
  add("threads", "tooMuchBy"); // whose total paused it, when nothing else did
  add("threads", "steppedInAt", "INTEGER");
  add("settings", "repo");
  add("sessions", "repoLabel");
  add("sessions", "listeningAt", "INTEGER");
  add("events", "repo");
  add("events", "eventKey");
}

/** The session is part of who is waiting, and SQLite cannot alter a primary key. */
function rebuildWaiters(db: DatabaseSync): void {
  if (columnsOf(db, "waiters").includes("sessionId")) return;
  db.exec(`
    ALTER TABLE waiters RENAME TO waiters_old;
    CREATE TABLE waiters (
      agentId TEXT NOT NULL, sessionId TEXT NOT NULL DEFAULT '', claimId TEXT NOT NULL,
      repo TEXT NOT NULL, repoKey TEXT, createdAt INTEGER NOT NULL,
      PRIMARY KEY (agentId, sessionId, claimId)
    );
    INSERT INTO waiters (agentId, claimId, repo, repoKey, createdAt)
      SELECT agentId, claimId, repo, repoKey, createdAt FROM waiters_old;
    DROP TABLE waiters_old;
  `);
}

/**
 * Give rows written before their table had a repoKey one now, so history partitions
 * alongside new writes instead of becoming invisible. Uses the same normalizer every
 * other path uses. Decisions predate repo scoping entirely and may have no repo at
 * all — those stay global, which is what they were.
 */
function backfillRepoKeys(db: DatabaseSync): void {
  for (const table of ["claims", "messages", "tasks", "workers", "decisions"]) {
    const rows = db
      .prepare(`SELECT rowid AS rid, repo FROM ${table} WHERE repoKey IS NULL AND repo IS NOT NULL`)
      .all() as unknown as { rid: number; repo: string }[];
    if (rows.length === 0) continue;
    const update = db.prepare(`UPDATE ${table} SET repoKey = ? WHERE rowid = ?`);
    for (const row of rows) update.run(normalizeRepoUrl(row.repo), row.rid);
  }
}

/** `alice:ghp_…@github.com/acme/app`, which is what 0.12 made of a clone's address for a key.
 * Not `me@host:acme/app`: that is how ssh writes an address, and stays one. */
const KEY_WITH_LOGIN = /^[^/\s]*@[^/:@]+(?::\d+)?\//;

function withoutLogin(key: string): string {
  if (key.startsWith("project:")) return key;
  if (key.includes("://")) return normalizeRepoUrl(key);
  return KEY_WITH_LOGIN.test(key) ? normalizeRepoUrl(`https://${key}`) : key;
}

/** 0.12 stored clone addresses as they came, with the password or token some of them carry,
 * and showed them on the board. */
function removeLogins(db: DatabaseSync): void {
  db.exec("PRAGMA secure_delete = ON"); // or they stay readable in the file's free space
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all();
  const replace = (table: string, column: string, like: string, by: (old: string) => string) => {
    if (!columnsOf(db, table).includes(column)) return;
    const found = db
      .prepare(`SELECT DISTINCT ${column} AS old FROM ${table} WHERE ${column} LIKE ?`)
      .all(like) as unknown as { old: string }[];
    for (const { old } of found) {
      const name = by(old);
      if (name === old) continue;
      // The same thing may be there under its short name already, or under two logins. One of
      // them is enough, and there is only one place for it.
      db.prepare(`UPDATE OR IGNORE ${table} SET ${column} = ? WHERE ${column} = ?`).run(name, old);
      db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(old);
    }
  };
  for (const table of tables.map((t) => String(t.name))) {
    replace(table, "repo", "%://%@%", normalizeRepoUrl);
    replace(table, "repoKey", "%@%", withoutLogin);
  }
}

/** A thread is named after the message that started it, so follow each reply up to there.
 * The parent may have been pruned; the oldest id still known is then as good a name. */
function backfillThreads(db: DatabaseSync): void {
  db.exec(`
    WITH RECURSIVE thread (id, root) AS (
      SELECT m.id, COALESCE(m.replyTo, m.id) FROM messages m
        WHERE m.replyTo IS NULL OR m.replyTo NOT IN (SELECT id FROM messages)
      UNION
      SELECT m.id, thread.root FROM messages m JOIN thread ON m.replyTo = thread.id
    )
    UPDATE messages SET threadId = (SELECT root FROM thread WHERE thread.id = messages.id)
      WHERE threadId IS NULL;
    UPDATE tasks SET offeredAt = createdAt WHERE offeredAt IS NULL;
  `);
}

/** Anyone who ran a worker or an editor hook here before the upgrade is already known.
 * Rows with no runner only mean someone made a call, which is not joining. */
function backfillMembers(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT repoKey, agentId, lastSeen FROM workers WHERE runner <> '' AND repoKey IS NOT NULL`,
    )
    .all() as unknown as { repoKey: string; agentId: string; lastSeen: number }[];
  const add = db.prepare(
    `INSERT OR IGNORE INTO members (repoKey, person, joinedAt) VALUES (?,?,?)`,
  );
  for (const r of rows)
    add.run(r.repoKey, parseAddress(r.agentId)?.person ?? r.agentId, r.lastSeen);
}
