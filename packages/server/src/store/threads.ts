import type { DatabaseSync } from "node:sqlite";
import { personOf, type HeldReason, type MessageKind } from "@tower/shared";
import type { RecentMessage, TurnState } from "../engine/conversation.js";
import { repoFilter, type RepoScope } from "./scope.js";

export interface Thread extends TurnState {
  id: string;
  repoKey: string;
  /** This thread's own limit, which beats the repo's. */
  turnLimit: number | null;
}

/** A thread as the board shows it, still without its limit worked out. */
export interface ThreadRow extends Thread {
  repo: string;
  participants: string[];
  held: number;
  updatedAt: number;
}

const TURNS = "turns";

/** `bob` adds nothing beside `bob/claude`. */
function parties(ids: string[]): string[] {
  const all = [...new Set(ids.filter((id) => id !== "*"))];
  const full = new Set(all.filter((id) => id.includes("/")).map(personOf));
  return all.filter((id) => id.includes("/") || !full.has(id.toLowerCase())).sort();
}

/** Where each conversation stands, and the limits people have set. */
export class ThreadStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number,
  ) {}

  get(id: string): Thread | undefined {
    const row = this.db
      .prepare(
        `SELECT id, repoKey, turns, turnLimit, lastSpeaker, needsHuman FROM threads WHERE id = ?`,
      )
      .get(id) as unknown as Thread | undefined;
    return row && { ...row };
  }

  /** Every save is activity, which also keeps the thread from being pruned. */
  save(thread: Thread): void {
    this.db
      .prepare(
        `INSERT INTO threads (id,repoKey,turns,turnLimit,lastSpeaker,needsHuman,stoppedAt,updatedAt)
         VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET turns=excluded.turns, turnLimit=excluded.turnLimit,
           lastSpeaker=excluded.lastSpeaker, needsHuman=excluded.needsHuman,
           stoppedAt=CASE WHEN excluded.stoppedAt IS NULL THEN NULL
             ELSE COALESCE(stoppedAt, excluded.stoppedAt) END,
           updatedAt=excluded.updatedAt`,
      )
      .run(
        thread.id,
        thread.repoKey,
        thread.turns,
        thread.turnLimit,
        thread.lastSpeaker,
        thread.needsHuman,
        thread.needsHuman === "stopped" ? this.now() : null,
        this.now(),
      );
  }

  /** What people and agents said on this repo since `since`, newest first. */
  recent(scope: RepoScope, since: number): RecentMessage[] {
    const repo = repoFilter(scope);
    const rows = this.db
      .prepare(
        `SELECT COALESCE(m.threadId, m.id) AS threadId, m.fromAgentId, m.toAgentId, m.kind,
           m.createdAt, t.assigneeAgentId AS assignee, th.needsHuman,
           EXISTS (SELECT 1 FROM messages h
             WHERE h.threadId = m.threadId AND h.origin = 'human') AS hasHuman
         FROM (SELECT rowid AS n, * FROM messages WHERE createdAt >= ? AND ${repo.sql}) m
         LEFT JOIN tasks t ON t.id = m.id
         LEFT JOIN threads th ON th.id = COALESCE(m.threadId, m.id)
         WHERE COALESCE(m.origin, 'agent') IN ('agent', 'human')
         ORDER BY m.createdAt DESC, m.n DESC LIMIT 500`,
      )
      .all(since, ...repo.params) as unknown as (Omit<RecentMessage, "paused" | "hasHuman"> & {
      kind: MessageKind;
      needsHuman: HeldReason | null;
      hasHuman: number;
    })[];
    return rows.map(({ needsHuman, hasHuman, ...m }) => ({
      ...m,
      paused: needsHuman !== null,
      hasHuman: hasHuman === 1,
    }));
  }

  /** The newest threads, or the one asked for. */
  list(limit: number, id?: string): ThreadRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, repoKey, turns, turnLimit, lastSpeaker, needsHuman, updatedAt FROM threads
         WHERE ? IS NULL OR id = ? ORDER BY updatedAt DESC, rowid DESC LIMIT ?`,
      )
      .all(id ?? null, id ?? null, limit) as unknown as ThreadRow[];
    const messages = this.db.prepare(
      `SELECT repo, fromAgentId, toAgentId, heldAt FROM messages
       WHERE threadId = ? AND COALESCE(origin, 'agent') IN ('agent', 'human')
       ORDER BY createdAt, rowid`,
    );
    return rows.map((row) => {
      const said = messages.all(row.id) as unknown as {
        repo: string;
        fromAgentId: string;
        toAgentId: string;
        heldAt: number | null;
      }[];
      return {
        ...row,
        repo: said[0]?.repo ?? row.repoKey,
        participants: parties(said.flatMap((m) => [m.fromAgentId, m.toAgentId])),
        held: said.filter((m) => m.heldAt !== null).length,
      };
    });
  }

  /** Is this a task the agent is doing, or was doing until Tower took it back? */
  worksOn(taskId: string, agentId: string): boolean {
    const rows = this.db
      .prepare(
        `SELECT assigneeAgentId AS agentId FROM tasks WHERE id = ? AND assigneeAgentId IS NOT NULL
         UNION SELECT toAgentId FROM messages
           WHERE replyTo = ? AND origin = 'system' AND fromAgentId = 'tower'
             AND EXISTS (SELECT 1 FROM tasks WHERE id = ?)`,
      )
      .all(taskId, taskId, taskId) as unknown as { agentId: string }[];
    return rows.some((r) => r.agentId === agentId);
  }

  /** The repo's turn limit, under the first of these keys that has one. */
  repoTurns(keys: string[]): number | undefined {
    const read = this.db.prepare(`SELECT value FROM settings WHERE repoKey = ? AND key = ?`);
    for (const key of keys) {
      const row = read.get(key, TURNS);
      if (row) return Number(row.value);
    }
    return undefined;
  }

  setRepoTurns(keys: string[], turns: number): void {
    const write = this.db.prepare(
      `INSERT OR REPLACE INTO settings (repoKey, key, value) VALUES (?,?,?)`,
    );
    for (const key of keys) write.run(key, TURNS, String(turns));
  }

  allRepoTurns(): { repoKey: string; turns: number }[] {
    return this.db
      .prepare(`SELECT repoKey, value FROM settings WHERE key = ? ORDER BY repoKey`)
      .all(TURNS)
      .map((r) => ({ repoKey: String(r.repoKey), turns: Number(r.value) }));
  }
}
