import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { EventType, Message, MessageKind, TowerEvent } from "@tower/shared";
import { normalizeRepoUrl, resolveRepoKey } from "@tower/shared";
import type { Audience, EventStore } from "./events.js";
import { addressedTo, repoFilter, type RepoScope, type SqlValue } from "./scope.js";

// NOTE: the legacy `messages.readAt` column still exists in the schema for
// compatibility with old DB files, but read state now lives in `message_reads`
// (per-agent), so the column is neither read nor written anymore.
interface MessageRow {
  id: string;
  repo: string;
  fromAgentId: string;
  toAgentId: string;
  kind: string;
  body: string;
  replyTo: string | null;
  createdAt: number;
  expectsReply: number | null;
}

function rowToMessage(r: MessageRow): Message {
  return {
    id: r.id,
    repo: r.repo,
    fromAgentId: r.fromAgentId,
    toAgentId: r.toAgentId,
    kind: r.kind as MessageKind,
    body: r.body,
    ...(r.replyTo != null ? { replyTo: r.replyTo } : {}),
    createdAt: r.createdAt,
    ...(r.expectsReply != null ? { expectsReply: r.expectsReply === 1 } : {}),
  };
}

/** What a message looks like on the stream. A task is offered through its own event. */
function messageEvent(
  m: Message,
  type: EventType = m.kind === "task_update" ? "task_update" : "message",
): TowerEvent {
  return {
    key: m.id,
    type,
    from: m.fromAgentId,
    to: m.toAgentId,
    repo: m.repo,
    body: m.body,
    createdAt: m.createdAt,
    messageId: m.id,
    ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    ...(m.kind === "task_update" && m.replyTo ? { taskId: m.replyTo } : {}),
    ...(m.expectsReply !== undefined ? { expectsReply: m.expectsReply } : {}),
  };
}

/** Messages between agents: stored, announced, read. */
export class MessageStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number,
    private readonly events: EventStore,
    private readonly transaction: <T>(fn: () => T) => T,
  ) {}

  send(input: {
    fromAgentId: string;
    toAgentId: string;
    repo: string;
    repoId?: string;
    projectId?: string;
    /** Store-internal: file the message under this partition as-is. Not reachable from
     * the wire — `SendMessageInput` has no such field and zod strips unknown keys. */
    repoKey?: string;
    /** Store-internal too: only this window of the agent should get it. */
    toSessionId?: string;
    /** The window that sent it, which doesn't need telling. */
    sessionId?: string | undefined;
    /** How the stream announces it, when that isn't simply what kind it is. */
    eventType?: EventType;
    kind: MessageKind;
    body: string;
    replyTo?: string;
    expectsReply?: boolean | undefined;
  }): Message {
    const msg: Message = {
      id: randomUUID(),
      repo: input.repo,
      fromAgentId: input.fromAgentId,
      toAgentId: input.toAgentId,
      kind: input.kind,
      body: input.body,
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      createdAt: this.now(),
      ...(input.expectsReply !== undefined ? { expectsReply: input.expectsReply } : {}),
    };
    const repoKey = input.repoKey ?? resolveRepoKey(input.repoId, input.repo, input.projectId);
    return this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO messages (id,repo,repoKey,fromAgentId,fromSessionId,toAgentId,toSessionId,kind,body,replyTo,createdAt,expectsReply)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          msg.id,
          msg.repo,
          repoKey,
          msg.fromAgentId,
          input.sessionId ?? null,
          msg.toAgentId,
          input.toSessionId ?? null,
          msg.kind,
          msg.body,
          msg.replyTo ?? null,
          msg.createdAt,
          msg.expectsReply === undefined ? null : Number(msg.expectsReply),
        );
      // A task is announced once it exists as one: see offerTask.
      if (msg.kind !== "task") {
        this.events.append({
          event: messageEvent(msg, input.eventType),
          repoKey,
          refId: msg.id,
          toSessionId: input.toSessionId,
          fromSessionId: input.sessionId,
        });
      }
      return msg;
    });
  }

  /**
   * Unread messages addressed to the agent (directly or broadcast), excluding their own.
   * Read state is per-agent (message_reads), so a broadcast stays unread for each
   * teammate until they fetch it themselves.
   */
  unreadCount(agentId: string, scope?: RepoScope, sessionId?: string): number {
    const repo = scope ? repoFilter(scope) : { sql: "1", params: [] };
    const mine = addressedTo(agentId, "m.toAgentId");
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM messages m
         WHERE m.fromAgentId != ? AND ${mine.sql}
           AND (m.toSessionId IS NULL OR ? IS NULL OR m.toSessionId = ?)
           AND NOT EXISTS (
             SELECT 1 FROM message_reads r WHERE r.messageId = m.id AND r.agentId = ?
           )
           AND ${repo.sql}`,
      )
      .get(
        agentId,
        ...mine.params,
        sessionId ?? null,
        sessionId ?? null,
        agentId,
        ...repo.params,
      ) as unknown as { n: number };
    return Number(row.n);
  }

  /**
   * The agent's inbox. `unreadOnly` (default) also marks the fetched messages read —
   * for this agent only, via a message_reads receipt — so a broadcast ("*") remains
   * unread for every other teammate until they fetch it too.
   */
  fetch(filter: {
    agentId: string;
    repo?: string;
    repoId?: string;
    projectId?: string;
    unreadOnly?: boolean;
    /** Leaves out what was meant for another window of this agent. */
    sessionId?: string | undefined;
  }): Message[] {
    const unreadOnly = filter.unreadOnly ?? true;
    const mine = addressedTo(filter.agentId);
    const clauses = ["fromAgentId != ?", mine.sql];
    const params: SqlValue[] = [filter.agentId, ...mine.params];
    if (filter.sessionId) {
      clauses.push("(toSessionId IS NULL OR toSessionId = ?)");
      params.push(filter.sessionId);
    }
    if (unreadOnly) {
      clauses.push(
        `NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.messageId = messages.id AND r.agentId = ?)`,
      );
      params.push(filter.agentId);
    }
    if (filter.repo) {
      const repo = repoFilter({ ...filter, repo: filter.repo });
      clauses.push(repo.sql);
      params.push(...repo.params);
    }
    const rows = this.db
      .prepare(`SELECT * FROM messages WHERE ${clauses.join(" AND ")} ORDER BY createdAt ASC`)
      .all(...params) as unknown as MessageRow[];
    const messages = rows.map(rowToMessage);
    if (unreadOnly && messages.length) {
      const readAt = this.now();
      const mark = this.db.prepare(
        `INSERT OR IGNORE INTO message_reads (messageId, agentId, readAt) VALUES (?,?,?)`,
      );
      for (const m of messages) mark.run(m.id, filter.agentId, readAt);
    }
    return messages;
  }

  /** Recent messages across all agents, newest first — the board's comms feed. */
  list(
    filter: { repo?: string; repoId?: string; projectId?: string; limit?: number } = {},
  ): Message[] {
    const repo = filter.repo ? repoFilter({ ...filter, repo: filter.repo }) : undefined;
    const rows = this.db
      .prepare(
        `SELECT * FROM messages ${repo ? `WHERE ${repo.sql}` : ""} ORDER BY createdAt DESC LIMIT ?`,
      )
      .all(...(repo?.params ?? []), filter.limit ?? 50) as unknown as MessageRow[];
    return rows.map(rowToMessage);
  }

  /** Unread mail for an agent that just arrived. */
  waiting(to: Audience): TowerEvent[] {
    const repo = repoFilter(to);
    const mine = addressedTo(to.agentId);
    const session = to.sessionId ?? null;
    const mail = this.db
      .prepare(
        `SELECT messages.*, (SELECT type FROM events WHERE refId = messages.id LIMIT 1) AS eventType
         FROM messages
         WHERE kind != 'task' AND ${mine.sql} AND ${repo.sql}
           AND NOT (fromAgentId = ? AND (fromSessionId IS NULL OR ? IS NULL OR fromSessionId = ?))
           AND (toSessionId IS NULL OR ? IS NULL OR toSessionId = ?)
           AND NOT EXISTS (
             SELECT 1 FROM message_reads r WHERE r.messageId = messages.id AND r.agentId = ?)
         ORDER BY createdAt, rowid`,
      )
      .all(
        ...mine.params,
        ...repo.params,
        to.agentId,
        session,
        session,
        session,
        session,
        to.agentId,
      ) as unknown as (MessageRow & { eventType: EventType | null })[];
    return mail.map((m) => messageEvent(rowToMessage(m), m.eventType ?? undefined));
  }

  /** Announce messages added after row `from` without an event: a 0.12 process wrote them. */
  adopt(from: number): void {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE rowid > ? AND kind <> 'task'
           AND NOT EXISTS (SELECT 1 FROM events WHERE refId = messages.id) ORDER BY rowid`,
      )
      .all(from) as unknown as (MessageRow & { repoKey: string | null })[];
    for (const row of rows) {
      const msg = rowToMessage(row);
      const repoKey = row.repoKey ?? normalizeRepoUrl(row.repo);
      this.events.append({ event: messageEvent(msg), repoKey, refId: msg.id });
    }
  }
}
