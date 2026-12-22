import type { DatabaseSync } from "node:sqlite";
import {
  normalizeRepoUrl,
  parseAddress,
  resolveRepoKey,
  type SessionMode,
  type WorkerStatus,
} from "@tower/shared";
import type { RepoScope } from "./scope.js";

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
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number,
  ) {}

  /** Record that a session is alive. Returns a warning when its address isn't its own. */
  beat(input: SessionBeat): string | undefined {
    const now = this.now();
    const repoKey = resolveRepoKey(input.repoId, input.repo, input.projectId);
    const person = parseAddress(input.agentId)?.person ?? null;
    this.db
      .prepare(
        `INSERT INTO sessions (sessionId,repoKey,repoLabel,agentId,person,legacyId,personKey,mode,runner,status,maxConcurrent,startedAt,lastSeen)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(sessionId,repoKey) DO UPDATE SET repoLabel=excluded.repoLabel, agentId=excluded.agentId,
           person=excluded.person, legacyId=excluded.legacyId, personKey=excluded.personKey,
           mode=excluded.mode, runner=excluded.runner, status=excluded.status,
           maxConcurrent=excluded.maxConcurrent, lastSeen=excluded.lastSeen`,
      )
      .run(
        input.sessionId,
        repoKey,
        normalizeRepoUrl(input.repo),
        input.agentId,
        person,
        input.legacyId ?? null,
        input.personKey ?? null,
        input.mode,
        input.runner,
        input.status,
        input.maxConcurrent ?? 1,
        now,
        now,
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

  /** The agent a session introduced itself as. */
  ownerOf(sessionId: string): string | undefined {
    const row = this.db.prepare(`SELECT agentId FROM sessions WHERE sessionId = ?`).get(sessionId);
    return row && String(row.agentId);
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
         UNION ALL SELECT 1 FROM workers WHERE lower(agentId) = ? LIMIT 1`,
      )
      .get(name, key, normalizeRepoUrl(scope.repo), name, name, name);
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
