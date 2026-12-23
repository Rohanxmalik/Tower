import type { DatabaseSync } from "node:sqlite";
import {
  normalizeRepoUrl,
  parseAddress,
  resolveRepoKey,
  type SessionMode,
  type WorkerStatus,
} from "@tower/shared";
import type { RepoScope } from "./scope.js";
import { SESSION_LIVE_MS } from "./tasks.js";

/** Two people sharing an address are worth a warning only while both are around. */
const SAME_ADDRESS_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface Session {
  sessionId: string;
  repoKey: string;
  /** The repo's remote name. Tasks from senders that know no more are filed under it. */
  repoLabel: string | null;
  agentId: string;
  /** `null` for an old free-form id, which names no person. */
  person: string | null;
  legacyId: string | null;
  mode: SessionMode;
  runner: string;
  status: WorkerStatus;
  maxConcurrent: number;
  startedAt: number;
  lastSeen: number;
  lastToolAt: number | null;
}

export interface SessionBeat extends RepoScope {
  sessionId: string;
  agentId: string;
  mode: SessionMode;
  runner: string;
  status: WorkerStatus;
  maxConcurrent?: number;
  legacyId?: string;
  personKey?: string;
}

/** A free-form id stands for itself. */
const personOf = (agentId: string): string => parseAddress(agentId)?.person ?? agentId;

/**
 * Who is running right now, and who belongs to each repo.
 *
 * An address such as `bob/claude` names an agent, not a process: it can be open in two
 * windows and a worker at once. Anything that must not be confused between them, such as
 * claims, leases and who gets a task, is keyed on the session as well.
 */
export class SessionStore {
  private oldNames = true;

  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number,
  ) {}

  /**
   * Stop honouring the names people went by before 0.13, and forget those already here.
   * For a server that knows who its people are: anyone can say they used to be "Bob Smith",
   * nothing can confirm it, and whoever says so is handed his mail and his tasks.
   */
  ignoreOldNames(): void {
    this.oldNames = false;
    this.db.prepare(`UPDATE sessions SET legacyId = NULL WHERE legacyId IS NOT NULL`).run();
  }

  /** Record that a session is alive. Returns a warning when its address isn't its own. */
  beat(input: SessionBeat): string | undefined {
    const now = this.now();
    const repoKey = resolveRepoKey(input.repoId, input.repo, input.projectId);
    const person = parseAddress(input.agentId)?.person ?? null;
    // Two things report for one window: the MCP server, which listens, and the hooks, which
    // can't know that. A hook's "interactive" doesn't undo a "listening" from moments ago.
    this.db
      .prepare(
        `INSERT INTO sessions (sessionId,repoKey,repoLabel,agentId,person,legacyId,personKey,mode,runner,status,maxConcurrent,startedAt,lastSeen,listeningAt)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(sessionId,repoKey) DO UPDATE SET repoLabel=excluded.repoLabel, agentId=excluded.agentId,
           person=excluded.person, legacyId=excluded.legacyId, personKey=excluded.personKey,
           mode=CASE WHEN excluded.mode = 'interactive' AND listeningAt >= ?
             THEN 'listening' ELSE excluded.mode END,
           listeningAt=CASE excluded.mode WHEN 'interactive' THEN listeningAt
             ELSE excluded.listeningAt END,
           runner=excluded.runner, status=excluded.status,
           maxConcurrent=excluded.maxConcurrent, lastSeen=excluded.lastSeen`,
      )
      .run(
        input.sessionId,
        repoKey,
        normalizeRepoUrl(input.repo),
        input.agentId,
        person,
        this.oldNames ? (input.legacyId ?? null) : null,
        input.personKey ?? null,
        input.mode,
        input.runner,
        input.status,
        input.maxConcurrent ?? 1,
        now,
        now,
        input.mode === "listening" ? now : null,
        now - SESSION_LIVE_MS,
      );
    return person && input.personKey
      ? this.sharedAddressWarning(repoKey, person, input.personKey)
      : undefined;
  }

  /** `dev@a.com` and `dev@b.com` both become `dev`. Each would be handed the other's
   * tasks, and neither would be warned about the other's edits. */
  private sharedAddressWarning(
    repoKey: string,
    person: string,
    personKey: string,
  ): string | undefined {
    const other = this.db
      .prepare(
        `SELECT 1 FROM sessions WHERE repoKey = ? AND person = ? AND personKey <> ? AND lastSeen >= ? LIMIT 1`,
      )
      .get(repoKey, person, personKey, this.now() - SAME_ADDRESS_WINDOW_MS);
    if (!other) return undefined;
    return (
      `Someone with a different email is also using the name "${person}" on this repo, so you ` +
      `would get each other's tasks. If that isn't you on another computer, set TOWER_USER to ` +
      `a name of your own and restart.`
    );
  }

  /** A tool call came from this session, so its agent is doing something. */
  touch(sessionId: string): void {
    this.db
      .prepare(`UPDATE sessions SET lastSeen = ?, lastToolAt = ? WHERE sessionId = ?`)
      .run(this.now(), this.now(), sessionId);
  }

  /** Every agent that uses this session id. What it holds counts as well: a client may
   * claim or accept something without ever introducing itself. */
  usersOf(sessionId: string): string[] {
    return this.users("= ?", sessionId);
  }

  /** The same for an id cut down to its first eight characters. */
  usersOfPrefix(prefix: string): string[] {
    return this.users("IS NOT NULL AND substr(sessionId, 1, 8) = ?", prefix);
  }

  private users(matches: string, value: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT agentId FROM sessions WHERE sessionId ${matches}
         UNION SELECT agentId FROM claims WHERE status = 'active' AND sessionId ${matches}
         UNION SELECT agentId FROM (
           SELECT assigneeAgentId AS agentId, assigneeSessionId AS sessionId
           FROM tasks WHERE status = 'accepted')
         WHERE sessionId ${matches}`,
      )
      .all(value, value, value);
    return rows.map((r) => String(r.agentId));
  }

  end(sessionId: string): void {
    this.db.prepare(`DELETE FROM sessions WHERE sessionId = ?`).run(sessionId);
  }

  /** Sessions seen within `windowMs`, newest first. */
  list(windowMs: number): Session[] {
    return this.db
      .prepare(
        `SELECT sessionId, repoKey, repoLabel, agentId, person, legacyId, mode, runner, status,
                maxConcurrent, startedAt, lastSeen, lastToolAt
         FROM sessions WHERE lastSeen >= ? ORDER BY lastSeen DESC`,
      )
      .all(this.now() - windowMs) as unknown as Session[];
  }

  /** The windows and workers that are there now, for the board. No session ids: whoever has
   * one can act as that window. `quietSince` is set for one that holds a task: when it, or
   * the task, last moved. */
  present(): { agentId: string; mode: SessionMode; quietSince?: number }[] {
    return this.db
      .prepare(
        `SELECT s.agentId, s.mode, MAX(COALESCE(s.lastToolAt, 0), t.updatedAt) AS quietSince
         FROM sessions s
         LEFT JOIN tasks t ON t.status = 'accepted' AND t.assigneeSessionId = s.sessionId
         WHERE s.lastSeen >= ? GROUP BY s.sessionId, s.agentId ORDER BY s.agentId, s.mode`,
      )
      .all(this.now() - SESSION_LIVE_MS)
      .map((r) => ({
        agentId: String(r.agentId),
        mode: r.mode as SessionMode,
        ...(r.quietSince === null ? {} : { quietSince: Number(r.quietSince) }),
      }));
  }

  /** Sessions seen within `windowMs` on the repo a row is filed under: by its key, or by
   * its name when one side knows no more than that. Same rule as SAME_REPO in tasks.ts. */
  near(repoKey: string, repo: string, windowMs: number): Session[] {
    const label = normalizeRepoUrl(repo);
    return this.list(windowMs).filter(
      (s) => s.repoKey === repoKey || s.repoLabel === repoKey || s.repoKey === label,
    );
  }

  /** Has anyone by this name ever been here? For catching a typo, so it errs on yes. */
  anyoneCalled(to: string, scope: RepoScope): boolean {
    const name = to.toLowerCase();
    const key = resolveRepoKey(scope.repoId, scope.repo, scope.projectId);
    const found = this.db
      .prepare(
        `SELECT 1 FROM members WHERE lower(person) = ? AND repoKey IN (?, ?)
         UNION ALL SELECT 1 FROM sessions WHERE lower(agentId) = ? OR lower(legacyId) = ?
         UNION ALL SELECT 1 FROM workers WHERE lower(agentId) = ?
         UNION ALL SELECT 1 FROM messages WHERE lower(fromAgentId) = ? LIMIT 1`,
      )
      .get(name, key, normalizeRepoUrl(scope.repo), name, name, name, name);
    return found !== undefined;
  }

  /** Running an agent on a repo is what makes its person known there. Known by the repo's
   * id and by its name, because a message may be filed under either. */
  join(scope: RepoScope, agentId: string): void {
    const add = this.db.prepare(
      `INSERT INTO members (repoKey, person, joinedAt) VALUES (?,?,?)
       ON CONFLICT(repoKey, person) DO UPDATE SET joinedAt = excluded.joinedAt`,
    );
    const key = resolveRepoKey(scope.repoId, scope.repo, scope.projectId);
    for (const repoKey of new Set([key, normalizeRepoUrl(scope.repo)])) {
      add.run(repoKey, personOf(agentId), this.now());
    }
  }

  isMember(repoKey: string, agentId: string): boolean {
    // A 0.12 process sharing this file only ever writes to `workers`.
    const known = this.db
      .prepare(
        `SELECT 1 FROM members WHERE repoKey = ? AND person = ?
         UNION ALL SELECT 1 FROM workers WHERE repoKey = ? AND agentId = ? AND runner <> ''`,
      )
      .get(repoKey, personOf(agentId), repoKey, agentId);
    return known !== undefined;
  }

  /** Known on any repository at all. */
  isMemberSomewhere(agentId: string): boolean {
    const known = this.db
      .prepare(
        `SELECT 1 FROM members WHERE person = ?
         UNION ALL SELECT 1 FROM workers WHERE agentId = ? AND runner <> ''`,
      )
      .get(personOf(agentId), agentId);
    return known !== undefined;
  }

  /** People stay known. The names 0.12 hooks gave themselves were good for one editor
   * start each, and would otherwise pile up for ever. */
  prune(cutoff: number): void {
    this.db.prepare(`DELETE FROM sessions WHERE lastSeen < ?`).run(cutoff);
    // Eight hex digits, so a name somebody chose, like claude-frontend, is left alone.
    const hookName = `GLOB 'claude-${"[0-9a-f]".repeat(8)}'`;
    this.db.prepare(`DELETE FROM members WHERE person ${hookName} AND joinedAt < ?`).run(cutoff);
    this.db.prepare(`DELETE FROM workers WHERE agentId ${hookName} AND lastSeen < ?`).run(cutoff);
  }
}
