import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { EventType, Message, MessageKind, MessageOrigin, TowerEvent } from "@tower/shared";
import { isAddressedTo, normalizeRepoUrl, resolveRepoKey } from "@tower/shared";
import type { Audience, EventStore } from "./events.js";
import { addressedTo, repoFilter, type RepoScope, type SqlValue } from "./scope.js";
import { SESSION_LIVE_MS } from "./tasks.js";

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
  threadId: string | null;
  /** NULL when 0.12 wrote it, and for a task's result. Both mean an agent. */
  origin: string | null;
  heldAt: number | null;
}

/** Not one's own words: from this window, or to everyone, which is meant for the others. What
 * another window of the same agent says to it by name is news. */
const NOT_MINE = `NOT (fromAgentId = ? AND (toAgentId = '*' OR fromSessionId IS NULL
  OR ? IS NULL OR fromSessionId = ?))`;

/** Kept for a person to release, or from a sender nobody knows: it wakes no one. */
const WAKES = `heldAt IS NULL AND COALESCE(origin, '') <> 'unknown'`;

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
    ...(r.threadId != null ? { threadId: r.threadId } : {}),
    ...(r.origin != null && r.origin !== "agent" ? { origin: r.origin as MessageOrigin } : {}),
    ...(r.heldAt != null ? { held: true } : {}),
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
    ...(m.threadId ? { threadId: m.threadId } : {}),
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
    /** Chosen by the caller when the thread has to be named before the message exists. */
    id?: string;
    threadId?: string | undefined;
    origin?: MessageOrigin | undefined;
    fromPerson?: string | undefined;
    /** Stored for a person to release. */
    held?: boolean;
  }): Message {
    const id = input.id ?? randomUUID();
    const msg: Message = {
      id,
      repo: input.repo,
      fromAgentId: input.fromAgentId,
      toAgentId: input.toAgentId,
      kind: input.kind,
      body: input.body,
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      createdAt: this.now(),
      // Tower's own news stays in the thread of whatever it is about.
      threadId: input.threadId ?? this.threadOf(input.replyTo) ?? id,
      ...(input.expectsReply !== undefined ? { expectsReply: input.expectsReply } : {}),
    };
    const repoKey = input.repoKey ?? resolveRepoKey(input.repoId, input.repo, input.projectId);
    return this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO messages (id,repo,repoKey,fromAgentId,fromSessionId,toAgentId,toSessionId,kind,body,replyTo,createdAt,expectsReply,threadId,origin,heldAt,fromPerson)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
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
          msg.threadId!,
          input.origin ?? null,
          input.held ? msg.createdAt : null,
          input.fromPerson ?? null,
        );
      // A task is announced once it exists as one: see offerTask.
      if (msg.kind !== "task" && !input.held && input.origin !== "unknown") {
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

  /** The window a message or task came from, if whoever is writing to `to` can reach it
   * there: an answer is for the one that asked, and not for its siblings. */
  windowThatSent(id: string, to: string): string | undefined {
    const row = this.db
      .prepare(
        `SELECT m.fromAgentId, m.fromSessionId FROM messages m
         JOIN sessions s ON s.sessionId = m.fromSessionId AND s.agentId = m.fromAgentId
         WHERE m.id = ? AND s.mode = 'listening' AND s.lastSeen >= ? LIMIT 1`,
      )
      .get(id, this.now() - SESSION_LIVE_MS);
    return row && to !== "*" && isAddressedTo(to, String(row.fromAgentId))
      ? String(row.fromSessionId)
      : undefined;
  }

  /**
   * Answers kept for a window that is gone, or doesn't hear, and that it hasn't read: let
   * the agent's other windows have them. They are woken only for what that window can't have
   * heard; the rest they find when they look. Notices about its own work, such as a changed
   * contract, mean nothing to the others and go with it. A listening window last seen at
   * `presentSince` or later is still there.
   */
  handOn(presentSince: number): void {
    if (this.leftBehind(presentSince).length === 0) return;
    this.transaction(() => {
      const open = this.db.prepare(`UPDATE messages SET toSessionId = NULL WHERE id = ?`);
      for (const row of this.leftBehind(presentSince)) {
        open.run(row.id);
        const heard = row.unheardSince === null || row.createdAt <= row.unheardSince;
        if (heard || row.heldAt !== null || row.origin === "unknown") continue;
        this.events.append({
          event: messageEvent(rowToMessage(row)),
          repoKey: row.repoKey,
          refId: row.id,
          fromSessionId: row.fromSessionId ?? undefined,
        });
      }
    });
  }

  /** `unheardSince`: what came later can't have been heard there. A window that said goodbye
   * was there until then, and one that isn't listening never heard anything. */
  private leftBehind(presentSince: number) {
    return this.db
      .prepare(
        `SELECT m.*, (SELECT CASE s.mode WHEN 'listening' THEN s.lastSeen ELSE 0 END
                      FROM sessions s WHERE s.sessionId = m.toSessionId
                      ORDER BY s.lastSeen DESC LIMIT 1) AS unheardSince
         FROM messages m
         WHERE toSessionId IS NOT NULL AND (kind = 'task_update' OR origin IN ('agent', 'human'))
           AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.messageId = m.id)
           AND NOT EXISTS (
             SELECT 1 FROM sessions s
             WHERE s.sessionId = m.toSessionId AND s.lastSeen >= ? AND s.mode = 'listening')
         ORDER BY createdAt, rowid`,
      )
      .all(presentSince) as unknown as (MessageRow & {
      repoKey: string;
      fromSessionId: string | null;
      unheardSince: number | null;
    })[];
  }

  /** Where to file what is written to `to` in a conversation: where it last spoke from
   * itself, or else wherever the last message was. Two people talk in one conversation about
   * all of their repos, and a window only looks at its own. */
  lastPlace(threadId: string, to: string): { repo: string; repoKey: string } | undefined {
    const rows = this.db
      .prepare(
        `SELECT fromAgentId, repo, repoKey FROM messages
         WHERE threadId = ? AND COALESCE(origin, 'agent') = 'agent' AND repoKey IS NOT NULL
         ORDER BY createdAt DESC, rowid DESC LIMIT 50`,
      )
      .all(threadId) as unknown as { fromAgentId: string; repo: string; repoKey: string }[];
    const last = rows.find((r) => isAddressedTo(to, r.fromAgentId)) ?? rows[0];
    return last && { repo: last.repo, repoKey: last.repoKey };
  }

  /** The thread a message is in. */
  find(id: string): { threadId: string } | undefined {
    const row = this.db
      .prepare(`SELECT COALESCE(threadId, id) AS threadId FROM messages WHERE id = ?`)
      .get(id);
    return row && { threadId: String(row.threadId) };
  }

  private threadOf(replyTo: string | undefined): string | undefined {
    return replyTo ? (this.find(replyTo)?.threadId ?? replyTo) : undefined;
  }

  /**
   * What an agent meant by `replyTo`: the CLI prints ids cut short, sometimes with an
   * ellipsis. A start that only one message or task has stands for it; anything else is
   * kept as sent.
   */
  resolveId(ref: string): string {
    if (this.find(ref)) return ref; // by far the most common, and needs no search
    const start = ref.replace(/(…|\.\.\.)$/, "");
    // Not LIKE: `%` or `_` in the text would match ids it never named.
    const matches = this.db
      .prepare(
        `SELECT id FROM messages WHERE substr(id, 1, length(?)) = ?
         UNION SELECT id FROM tasks WHERE substr(id, 1, length(?)) = ? LIMIT 2`,
      )
      .all(start, start, start, start);
    return start && matches.length === 1 ? String(matches[0]!.id) : ref;
  }

  /** What agents said in a thread since a person last stepped in, newest first. */
  saidIn(
    threadId: string,
  ): { agentId: string; person: string; sessionId: string | null; body: string }[] {
    return this.db
      .prepare(
        `SELECT fromAgentId AS agentId, fromPerson AS person, fromSessionId AS sessionId, body
         FROM messages
         WHERE threadId = ? AND kind <> 'task' AND origin = 'agent' AND cleared IS NULL
         ORDER BY createdAt DESC, rowid DESC LIMIT 50`,
      )
      .all(threadId) as unknown as ReturnType<MessageStore["saidIn"]>;
  }

  /** Tasks, or messages, two have sent each other since `since` that still count, in
   * however many conversations. */
  countBetween(pairKey: string, what: "task" | "message", since: number): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM messages m JOIN threads t ON t.id = m.threadId
         WHERE t.pairKey = ? AND (m.kind = 'task') = ? AND m.origin = 'agent'
           AND m.cleared IS NULL AND m.createdAt > ?`,
      )
      .get(pairKey, what === "task" ? 1 : 0, since);
    return Number(row!.n);
  }

  /** Messages a person's agents have sent to anybody since `since` that still count. */
  countFrom(person: string, since: number): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM messages
         WHERE fromPerson = ? AND createdAt > ? AND kind <> 'task' AND origin = 'agent'
           AND clearedTotal IS NULL`,
      )
      .get(person, since);
    return Number(row!.n);
  }

  /** A person stepped in between these two: what they have said no longer counts against
   * them, nor what either has sent against their totals. */
  settle(pairKey: string, persons: string[]): void {
    this.db
      .prepare(
        `UPDATE messages SET cleared = 1
         WHERE threadId IN (SELECT id FROM threads WHERE pairKey = ?) AND cleared IS NULL`,
      )
      .run(pairKey);
    const total = this.db.prepare(
      `UPDATE messages SET clearedTotal = 1 WHERE fromPerson = ? AND clearedTotal IS NULL`,
    );
    for (const person of persons) total.run(person);
  }

  /** When this address sent its messages since `since`, newest first. A task's result and
   * Tower's own notices are not counted: they weren't sent with `send_message`. */
  sentSince(agentId: string, since: number): number[] {
    return this.db
      .prepare(
        `SELECT createdAt FROM messages
         WHERE createdAt > ? AND origin IN ('agent', 'unknown') AND lower(fromAgentId) = lower(?)
         ORDER BY createdAt DESC`,
      )
      .all(since, agentId)
      .map((r) => Number(r.createdAt));
  }

  /** Let a thread's held messages go in the order they were sent, announcing each. A
   * task is announced by `released`, so that it keeps its place among the messages. */
  release(
    threadId: string,
    released: (item: { id: string; kind: MessageKind; sessionId: string | null }) => void,
  ): void {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE threadId = ? AND heldAt IS NOT NULL
         ORDER BY createdAt, rowid`,
      )
      .all(threadId) as unknown as (MessageRow & {
      repoKey: string;
      toSessionId: string | null;
      fromSessionId: string | null;
    })[];
    const free = this.db.prepare(`UPDATE messages SET heldAt = NULL, releasedAt = ? WHERE id = ?`);
    for (const row of rows) {
      free.run(this.now(), row.id);
      const msg = rowToMessage({ ...row, heldAt: null });
      if (msg.kind !== "task") {
        this.events.append({
          event: messageEvent(msg),
          repoKey: row.repoKey,
          refId: msg.id,
          toSessionId: row.toSessionId ?? undefined,
          fromSessionId: row.fromSessionId ?? undefined,
        });
      }
      released({ id: msg.id, kind: msg.kind, sessionId: row.fromSessionId });
    }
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
         WHERE ${NOT_MINE} AND ${mine.sql} AND m.heldAt IS NULL
           AND (m.toSessionId IS NULL OR ? IS NULL OR m.toSessionId = ?)
           AND NOT EXISTS (
             SELECT 1 FROM message_reads r WHERE r.messageId = m.id AND r.agentId = ?
           )
           AND ${repo.sql}`,
      )
      .get(
        agentId,
        sessionId ?? null,
        sessionId ?? null,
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
    ids?: string[] | undefined;
  }): Message[] {
    const unreadOnly = filter.unreadOnly ?? true;
    const mine = addressedTo(filter.agentId);
    const window = filter.sessionId ?? null;
    const clauses = [NOT_MINE, mine.sql, "heldAt IS NULL"];
    const params: SqlValue[] = [filter.agentId, window, window, ...mine.params];
    if (filter.ids) {
      clauses.push("id IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(filter.ids));
    }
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
         WHERE kind != 'task' AND ${mine.sql} AND ${repo.sql} AND ${WAKES}
           AND ${NOT_MINE}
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
        `SELECT * FROM messages WHERE rowid > ? AND kind <> 'task' AND ${WAKES}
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
