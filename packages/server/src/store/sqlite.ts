import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

// Load node:sqlite via createRequire so bundlers (vite/vitest) don't try to
// resolve the newer builtin at transform time.
const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite");
import type {
  Actor,
  Claim,
  ClaimStatus,
  ConflictKind,
  Severity,
  Decision,
  DelegatedTask,
  EventType,
  TowerEvent,
  ListClaimsInput,
  GetDecisionsInput,
  Message,
  MessageKind,
  SymbolRef,
  Worker,
} from "@tower/shared";
import { normalizeRepoUrl, resolveRepoKey } from "@tower/shared";
import { releaseNotice, type ReleaseKind } from "../engine/notices.js";
import { EventStore, type Audience, type Batch } from "./events.js";
import { migrate } from "./migrations.js";
import { addressedTo, repoFilter, type RepoScope, type SqlValue } from "./scope.js";
import { SessionStore } from "./sessions.js";
import { OfferStore, type Window } from "./offers.js";
import { TaskStore, type AcceptResult, type TaskOutcome } from "./tasks.js";
import { inTransaction, snapshot, transaction } from "./tx.js";

export type { RepoScope } from "./scope.js";

/** Default time-to-live for a claim before it auto-expires (ms). Refreshed by heartbeat. */
export const DEFAULT_TTL_MS = 15 * 60 * 1000;

/** Default retention window for `prune()`: rows older than this get deleted (ms). */
export const DEFAULT_PRUNE_MS = 7 * 24 * 60 * 60 * 1000;

/** Minimum gap between opportunistic prunes triggered by `sweepExpired()` (ms). */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/** The newest rows already looked at for ones an older Tower wrote. */
interface Adopted {
  messages: number;
  tasks: number;
}

export interface StoreOptions {
  /** File path, or ":memory:" (default) for an ephemeral DB. */
  path?: string;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** Claim TTL in ms. */
  ttlMs?: number;
  /** How long a worker leaves a new task to the person's open session. */
  sessionFirstMs?: number;
}

export interface NewClaim {
  /** Declarations this work was written against, as read. */
  reads?: SymbolRef[];
  agentId: string;
  repo: string;
  /** Root commit sha, when the caller could derive one. */
  repoId?: string;
  branch: string;
  files: string[];
  symbols: SymbolRef[];
  purpose: string;
  etaMinutes?: number;
  /** Hand-set team override from `.tower/policy.yaml`; beats `repoId`. */
  projectId?: string;
  /** Registered despite a hard conflict, via `force`. */
  forced?: boolean;
  /** Which window of the agent, and which helper inside it. */
  sessionId?: string;
  label?: string;
}

interface ClaimRow {
  id: string;
  agentId: string;
  repo: string;
  repoId: string | null;
  repoKey: string | null;
  branch: string;
  files: string;
  symbols: string;
  reads: string | null;
  purpose: string;
  status: string;
  etaMinutes: number | null;
  createdAt: number;
  expiresAt: number;
  commitSha: string | null;
  forced: number | null;
  sessionId: string | null;
  label: string | null;
}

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

interface DecisionRow {
  id: string;
  title: string;
  body: string;
  author: string;
  tags: string;
  relatedFiles: string;
  createdAt: number;
}

function rowToClaim(r: ClaimRow): Claim {
  return {
    id: r.id,
    agentId: r.agentId,
    repo: r.repo,
    ...(r.repoId != null ? { repoId: r.repoId } : {}),
    ...(r.repoKey != null ? { repoKey: r.repoKey } : {}),
    branch: r.branch,
    files: JSON.parse(r.files) as string[],
    symbols: JSON.parse(r.symbols) as SymbolRef[],
    ...(r.reads ? { reads: JSON.parse(r.reads) as SymbolRef[] } : {}),
    purpose: r.purpose,
    status: r.status as ClaimStatus,
    ...(r.etaMinutes != null ? { etaMinutes: r.etaMinutes } : {}),
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    ...(r.commitSha != null ? { commitSha: r.commitSha } : {}),
    ...(r.sessionId != null ? { sessionId: r.sessionId } : {}),
    ...(r.label != null ? { label: r.label } : {}),
  };
}

function rowToDecision(r: DecisionRow): Decision {
  return {
    id: r.id,
    title: r.title,
    body: r.body,
    author: r.author,
    tags: JSON.parse(r.tags) as string[],
    relatedFiles: JSON.parse(r.relatedFiles) as string[],
    createdAt: r.createdAt,
  };
}

/**
 * Synchronous SQLite-backed store for claims and decisions. Uses Node's built-in
 * `node:sqlite` so there is no native module to compile — `npx tower serve` just works.
 */
export class TowerStore {
  /** Who is running, and who belongs to each repo. */
  readonly sessions: SessionStore;
  readonly tasks: TaskStore;
  /** What the push stream sends, in order. */
  readonly events: EventStore;
  readonly offers: OfferStore;
  /** The newest rows {@link adoptForeign} has looked at. */
  private adopted: Adopted;
  private readonly db: DatabaseSyncType;
  private readonly now: () => number;
  private readonly ttlMs: number;
  /** Clock time of the last opportunistic prune run by sweepExpired(). */
  private lastPruneAt = 0;

  constructor(opts: StoreOptions = {}) {
    this.db = new DatabaseSync(opts.path ?? ":memory:");
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    // The server, the CLI and the hooks share one file. Without this a second writer
    // throws "database is locked" at once instead of waiting its turn.
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.function("norm_repo", { deterministic: true }, (repo) =>
      normalizeRepoUrl(String(repo)),
    );
    migrate(this.db);
    this.sessions = new SessionStore(this.db, this.now);
    this.tasks = new TaskStore(this.db, this.now, opts.sessionFirstMs);
    this.offers = new OfferStore(this.db, this.now);
    this.events = new EventStore(this.db, this.now);
    this.adopted = this.readAdopted() ?? this.saveAdopted(this.newestRows());
  }

  // -- claims ---------------------------------------------------------------

  createClaim(input: NewClaim): Claim {
    const createdAt = this.now();
    const claim: Claim = {
      id: randomUUID(),
      agentId: input.agentId,
      repo: input.repo,
      ...(input.repoId ? { repoId: input.repoId } : {}),
      repoKey: resolveRepoKey(input.repoId, input.repo, input.projectId),
      branch: input.branch,
      files: input.files,
      symbols: input.symbols,
      ...(input.reads?.length ? { reads: input.reads } : {}),
      purpose: input.purpose,
      status: "active",
      ...(input.etaMinutes != null ? { etaMinutes: input.etaMinutes } : {}),
      createdAt,
      expiresAt: createdAt + this.ttlMs,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.label ? { label: input.label } : {}),
    };
    this.db
      .prepare(
        `INSERT INTO claims (id,agentId,repo,repoId,repoKey,branch,files,symbols,reads,purpose,status,etaMinutes,createdAt,expiresAt,commitSha,forced,sessionId,label)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        claim.id,
        claim.agentId,
        claim.repo,
        claim.repoId ?? null,
        claim.repoKey ?? null,
        claim.branch,
        JSON.stringify(claim.files),
        JSON.stringify(claim.symbols),
        claim.reads ? JSON.stringify(claim.reads) : null,
        claim.purpose,
        claim.status,
        claim.etaMinutes ?? null,
        claim.createdAt,
        claim.expiresAt,
        null,
        input.forced ? 1 : null,
        input.sessionId ?? null,
        input.label ?? null,
      );
    return claim;
  }

  getClaim(id: string): Claim | undefined {
    const row = this.db.prepare(`SELECT * FROM claims WHERE id = ?`).get(id) as unknown as
      ClaimRow | undefined;
    return row ? rowToClaim(row) : undefined;
  }

  /**
   * Marks any active claim whose TTL has elapsed as expired. Returns count swept.
   * Also prunes stale rows opportunistically, at most once per hour (see {@link prune}).
   */
  sweepExpired(): number {
    const now = this.now();
    const expired = this.expiredClaims(now).length > 0 ? this.expireClaims(now) : 0;
    if (now - this.lastPruneAt >= PRUNE_INTERVAL_MS) {
      this.lastPruneAt = now;
      this.prune();
    }
    return expired;
  }

  private expiredClaims(now: number): { id: string }[] {
    return this.db
      .prepare(`SELECT id FROM claims WHERE status = 'active' AND expiresAt < ?`)
      .all(now) as unknown as { id: string }[];
  }

  /** Expiry is the release nobody calls anything for, which is exactly why it has to
   * notify from here. Looks again inside the lock: another process may have done it. */
  private expireClaims(now: number): number {
    return this.transaction(() => {
      const expiring = this.expiredClaims(now);
      for (const { id } of expiring) this.endClaim(id, "expired");
      return expiring.length;
    });
  }

  /** End a claim and tell whoever was waiting for it: both, or neither. */
  private endClaim(id: string, how: ReleaseKind, commitSha?: string): boolean {
    return this.transaction(() => {
      const res = this.db
        .prepare(`UPDATE claims SET status = ?, commitSha = ? WHERE id = ? AND status = 'active'`)
        .run(how, commitSha ?? null, id);
      const changed = Number(res.changes) > 0;
      if (changed) this.notifyWaiters(id, how, commitSha);
      return changed;
    });
  }

  /**
   * Deletes stale rows so long-running servers don't accumulate history forever:
   * - claims: finished ones (status != 'active') created before the cutoff — an
   *   old but still-active claim is never pruned;
   * - messages: ALL messages created before the cutoff, regardless of read state.
   *   Deliberate simplification: after the retention window a message has no
   *   inbox or board value, so age alone decides;
   * - message_reads: receipts whose message no longer exists.
   *
   * Cutoff is `now - olderThanMs` (default {@link DEFAULT_PRUNE_MS}, 7 days).
   * Returns how many claims and messages were deleted.
   */
  prune(opts: { olderThanMs?: number } = {}): { claims: number; messages: number } {
    const cutoff = this.now() - (opts.olderThanMs ?? DEFAULT_PRUNE_MS);
    const claims = this.db
      .prepare(`DELETE FROM claims WHERE status != 'active' AND createdAt < ?`)
      .run(cutoff);
    const messages = this.db.prepare(`DELETE FROM messages WHERE createdAt < ?`).run(cutoff);
    this.db
      .prepare(`DELETE FROM message_reads WHERE messageId NOT IN (SELECT id FROM messages)`)
      .run();
    // A waiter is only meaningful while its claim is live; anything else is residue.
    this.db
      .prepare(
        `DELETE FROM waiters WHERE claimId NOT IN (SELECT id FROM claims WHERE status = 'active')`,
      )
      .run();
    this.sessions.prune(cutoff);
    this.db.prepare(`DELETE FROM reads WHERE createdAt < ?`).run(cutoff);
    this.events.prune(cutoff);
    this.offers.prune();
    this.db.prepare(`DELETE FROM threads WHERE updatedAt < ?`).run(cutoff);
    // Finished tasks age out; open/accepted work is never dropped.
    this.db
      .prepare(`DELETE FROM tasks WHERE status IN ('done','failed') AND createdAt < ?`)
      .run(cutoff);
    return { claims: Number(claims.changes), messages: Number(messages.changes) };
  }

  /** Active, non-expired claims in a repo/branch scope (sweeps first). */
  /**
   * Every active claim in the repository, **across all branches**.
   *
   * Branch is deliberately not part of the key: agents normally work on separate feature
   * branches, so filtering by it disabled detection in exactly the case Tower exists for.
   * Two agents rewriting one function on two branches still produce one merge conflict.
   * The engine downgrades cross-branch overlaps to `soft` rather than hiding them.
   */
  activeClaims(repoKey: string): Claim[] {
    this.sweepExpired();
    const rows = this.db
      .prepare(`SELECT * FROM claims WHERE repoKey = ? AND status = 'active'`)
      .all(repoKey) as unknown as ClaimRow[];
    return rows.map(rowToClaim);
  }

  listClaims(filter: ListClaimsInput = {}): Claim[] {
    this.sweepExpired();
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.repo) {
      clauses.push("repoKey = ?");
      params.push(resolveRepoKey(filter.repoId, filter.repo, filter.projectId));
    }
    if (filter.branch) {
      clauses.push("branch = ?");
      params.push(filter.branch);
    }
    if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM claims ${where} ORDER BY createdAt DESC`)
      .all(...params) as unknown as ClaimRow[];
    return rows.map(rowToClaim);
  }

  heartbeat(id: string): { ok: boolean; expiresAt: number } {
    const claim = this.getClaim(id);
    if (!claim || claim.status !== "active") return { ok: false, expiresAt: 0 };
    const expiresAt = this.now() + this.ttlMs;
    this.db.prepare(`UPDATE claims SET expiresAt = ? WHERE id = ?`).run(expiresAt, id);
    return { ok: true, expiresAt };
  }

  completeClaim(id: string, commitSha?: string): boolean {
    return this.endClaim(id, "completed", commitSha);
  }

  releaseClaim(id: string): boolean {
    return this.endClaim(id, "released");
  }

  // -- waiters (refused agents, told when the blocker ends) -------------------

  /** Register an agent refused by `claimId`. Idempotent per (agent, session, claim).
   * Returns false when this agent was already waiting on this claim — a retry. */
  addWaiter(input: {
    agentId: string;
    sessionId?: string;
    claimId: string;
    repo: string;
    repoKey?: string;
  }): boolean {
    const { changes } = this.db
      .prepare(
        `INSERT OR IGNORE INTO waiters (agentId, sessionId, claimId, repo, repoKey, createdAt) VALUES (?,?,?,?,?,?)`,
      )
      .run(
        input.agentId,
        input.sessionId ?? "",
        input.claimId,
        input.repo,
        input.repoKey ?? null,
        this.now(),
      );
    return Number(changes) > 0;
  }

  /** Agents still waiting on a claim — inspection and tests. */
  waitersFor(claimId: string): string[] {
    return (
      this.db.prepare(`SELECT agentId FROM waiters WHERE claimId = ?`).all(claimId) as unknown as {
        agentId: string;
      }[]
    ).map((r) => r.agentId);
  }

  /**
   * Tell everyone refused by this claim that it no longer blocks them, then forget them.
   * Sent from `tower`, in the claim's own partition — recomputing the key from the repo
   * string would file a projectId-keyed claim's notice somewhere its reader never looks.
   */
  private notifyWaiters(claimId: string, how: ReleaseKind, commitSha?: string): void {
    const waiters = this.db
      .prepare(`SELECT agentId, sessionId, repo, repoKey FROM waiters WHERE claimId = ?`)
      .all(claimId) as unknown as {
      agentId: string;
      sessionId: string;
      repo: string;
      repoKey: string | null;
    }[];
    if (waiters.length === 0) return;
    const claim = this.getClaim(claimId);
    this.db.prepare(`DELETE FROM waiters WHERE claimId = ?`).run(claimId);
    if (!claim) return;
    const body = releaseNotice(claim, how, commitSha);
    for (const w of waiters) {
      this.sendMessage({
        fromAgentId: "tower",
        toAgentId: w.agentId,
        ...(w.sessionId ? { toSessionId: w.sessionId } : {}),
        repo: w.repo,
        ...(w.repoKey ? { repoKey: w.repoKey } : {}),
        kind: "message",
        eventType: "claim_freed",
        body,
      });
    }
  }

  /**
   * Every claim in a partition created within the last `windowMs`, whatever its status.
   * The dependency map is inferred from this: finished claims still record what their
   * work read and wrote, which is the evidence. Measured on the store's own clock, not
   * the caller's, so an injected test clock and a real one cannot disagree about "recent".
   * Bounded in practice by `prune()`.
   */
  recentClaims(repoKey: string, windowMs: number): Claim[] {
    const rows = this.db
      .prepare(`SELECT * FROM claims WHERE repoKey = ? AND createdAt >= ? ORDER BY createdAt DESC`)
      .all(repoKey, this.now() - windowMs) as unknown as ClaimRow[];
    return rows.map(rowToClaim);
  }

  // -- messages (agent inbox) -------------------------------------------------

  sendMessage(input: {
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
  fetchMessages(filter: {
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
  listMessages(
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

  // -- delegated tasks: the rules are in tasks.ts --------------------------------

  createTask(input: Parameters<TaskStore["create"]>[0]): DelegatedTask {
    return this.tasks.create(input);
  }

  getTask(id: string, agentId?: string): DelegatedTask | undefined {
    return this.tasks.get(id, agentId);
  }

  acceptTask(id: string, agentId: string): AcceptResult {
    return this.tasks.accept(id, { agentId });
  }

  requestApproval(id: string, agentId: string): boolean {
    return this.tasks.requestApproval(id, { agentId });
  }

  resolveApproval(id: string, approved: boolean): boolean {
    return this.tasks.resolveApproval(id, approved);
  }

  completeTask(id: string, agentId: string, outcome: TaskOutcome): boolean {
    return this.tasks.complete(id, agentId, outcome);
  }

  listTasks(filter: Parameters<TaskStore["list"]>[0] = {}): DelegatedTask[] {
    return this.tasks.list(filter);
  }

  /** Several writes that must all happen, or none. Whoever is listening is told once they
   * have: sooner, and they would look and find nothing. */
  transaction<T>(fn: () => T): T {
    const result = transaction(this.db, fn);
    if (!inTransaction(this.db)) this.events.announce();
    return result;
  }

  // -- the push stream --------------------------------------------------------------

  /** Offer a task to whoever it is for, or to `to` one window whose turn has come.
   * `again` when it may have been offered to them before. */
  offerTask(
    id: string,
    opts: { to?: Window; fromSessionId?: string | undefined; again?: boolean } = {},
  ): void {
    const { to } = opts;
    this.transaction(() => {
      const offer = this.tasks.offer(id, opts.again || to ? this.events.latest() + 1 : undefined);
      if (!offer) return;
      if (to) {
        const offeredAt = this.tasks.stillOffered(id, offer.event.key, to);
        if (offeredAt === undefined) return; // no room, so let it come up again when there is
        // Now and not on delivery: it is waiting for them even while they are away.
        this.offers.told(id, to, offeredAt);
      }
      this.events.append({
        event: { ...offer.event, ...(to ? { to: to.agentId } : {}) },
        repoKey: offer.repoKey,
        refId: id,
        toSessionId: to?.sessionId,
        fromSessionId: opts.fromSessionId,
      });
    });
  }

  /** Events since `seq` that are still worth sending to this agent. */
  eventsAfter(seq: number, to: Audience): Batch {
    return snapshot(this.db, () => this.worthSending(this.events.after(seq, to), to));
  }

  private worthSending(batch: Batch, to: Audience): Batch {
    const { agentId, sessionId } = to;
    const window = sessionId ? { agentId, sessionId } : undefined;
    return {
      ...batch,
      events: batch.events.filter((e) => {
        if (e.type !== "task_offered") return true;
        const offeredAt = this.tasks.stillOffered(e.refId, e.key, to);
        // One made to this window by name was noted when it was made.
        if (window && offeredAt === undefined && e.byName) this.offers.notTold(e.refId, window);
        if (window && offeredAt !== undefined && !e.byName) {
          this.offers.told(e.refId, window, offeredAt);
        }
        return offeredAt !== undefined;
      }),
    };
  }

  /**
   * A 0.12 process sharing this file stores messages and tasks without events, because it
   * has never heard of them. Add those, so what it sends is pushed like the rest. Looks
   * only at rows added since last time; what was there before is found by a sync.
   */
  adoptForeign(): void {
    const top = this.newestRows();
    if (top.messages === this.adopted.messages && top.tasks === this.adopted.tasks) return;
    const orphans = (table: "messages" | "tasks", from: number, extra: string) =>
      this.db
        .prepare(
          `SELECT * FROM ${table} WHERE rowid > ? AND ${extra}
             AND NOT EXISTS (SELECT 1 FROM events WHERE refId = ${table}.id) ORDER BY rowid`,
        )
        .all(from);
    this.adopted = this.transaction(() => {
      // Read again under the lock: another server on this file may have been here already.
      const { messages, tasks } = this.readAdopted() ?? this.adopted;
      const now = this.newestRows();
      const mail = orphans("messages", Math.min(messages, now.messages), "kind <> 'task'");
      for (const row of mail as unknown as (MessageRow & { repoKey: string | null })[]) {
        const msg = rowToMessage(row);
        const repoKey = row.repoKey ?? normalizeRepoUrl(row.repo);
        this.events.append({ event: messageEvent(msg), repoKey, refId: msg.id });
      }
      const work = orphans("tasks", Math.min(tasks, now.tasks), "status = 'open'");
      for (const row of work) this.offerTask(String(row.id));
      return this.saveAdopted(now);
    });
  }

  /** Kept in the file, so that what was written while no server ran is found as well. */
  private readAdopted(): Adopted | undefined {
    const row = this.db.prepare(`SELECT v FROM kv WHERE k = 'stream.adopted'`).get();
    return row && (JSON.parse(String(row.v)) as Adopted);
  }

  private saveAdopted(rows: Adopted): Adopted {
    this.db
      .prepare(`INSERT OR REPLACE INTO kv (k, v) VALUES ('stream.adopted', ?)`)
      .run(JSON.stringify(rows));
    return rows;
  }

  private newestRows(): Adopted {
    const top = (table: string): number =>
      Number(this.db.prepare(`SELECT COALESCE(MAX(rowid), 0) AS n FROM ${table}`).get()!.n);
    return { messages: top("messages"), tasks: top("tasks") };
  }

  /** For an agent that just arrived: its unread mail, and the tasks it could take. Marks
   * nothing read, because sending is not the same as being heard. */
  waitingFor(to: Audience): TowerEvent[] {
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
    const offers = this.tasks.openTo(to, to);
    if (session !== null) {
      const window = { agentId: to.agentId, sessionId: session };
      for (const { taskId, key } of offers) {
        const offeredAt = this.tasks.stillOffered(taskId!, key, to);
        if (offeredAt !== undefined) this.offers.told(taskId!, window, offeredAt);
      }
    }
    return [
      ...mail.map((m) => messageEvent(rowToMessage(m), m.eventType ?? undefined)),
      ...offers,
    ].sort((a, b) => a.createdAt - b.createdAt);
  }

  // -- worker presence ------------------------------------------------------

  /** Record that a worker is alive (upsert on agentId+repo), with self-reported capacity. */
  /**
   * Record that an agent was active, without it having to run a worker daemon.
   *
   * Presence used to come only from `heartbeat_worker`, which the `tower work` daemon
   * calls and an ordinary agent session never does — so someone claiming and messaging
   * all day showed as "seen earlier" forever, indistinguishable from someone who left.
   * Any authenticated tool call is proof of life.
   */
  touchAgent(agentId: string, repo: string, repoId?: string, projectId?: string): void {
    if (!agentId || !repo) return;
    this.db
      .prepare(
        `INSERT INTO workers (agentId,repo,repoKey,runner,status,lastSeen) VALUES (?,?,?,'',?,?)
         ON CONFLICT(agentId,repo) DO UPDATE SET lastSeen=excluded.lastSeen,
           repoKey=excluded.repoKey`,
      )
      .run(agentId, repo, resolveRepoKey(repoId, repo, projectId), "ok", this.now());
  }

  heartbeatWorker(input: {
    agentId: string;
    repo: string;
    repoId?: string;
    projectId?: string;
    runner: string;
    status?: Worker["status"];
  }): void {
    this.db
      .prepare(
        `INSERT INTO workers (agentId,repo,repoKey,runner,status,lastSeen) VALUES (?,?,?,?,?,?)
         ON CONFLICT(agentId,repo) DO UPDATE SET runner=excluded.runner,
           status=excluded.status, lastSeen=excluded.lastSeen, repoKey=excluded.repoKey`,
      )
      .run(
        input.agentId,
        input.repo,
        resolveRepoKey(input.repoId, input.repo, input.projectId),
        input.runner,
        input.status ?? "ok",
        this.now(),
      );
  }

  /** Workers seen within `windowMs` (online), newest first. */
  /**
   * Everyone seen inside `connectedMs`, each labelled `working` or `idle` depending on
   * whether they were active inside the shorter `workingMs` window, and joined to the
   * claims they currently hold.
   *
   * Anyone past `connectedMs` is simply absent from the list — that is `offline`.
   */
  listWorkers(connectedMs: number, workingMs = connectedMs): Worker[] {
    const now = this.now();
    const rows = this.db
      .prepare(`SELECT * FROM workers WHERE lastSeen >= ? ORDER BY lastSeen DESC`)
      .all(now - connectedMs) as unknown as Worker[];

    // One query for every live claim, then grouped in memory — the roster is small and
    // this keeps it to two statements regardless of how many agents are connected.
    const claimRows = this.db
      .prepare(
        `SELECT id, agentId, purpose, files FROM claims WHERE status = 'active' AND expiresAt > ?`,
      )
      .all(now) as unknown as { id: string; agentId: string; purpose: string; files: string }[];
    const byAgent = new Map<string, Worker["claims"]>();
    for (const c of claimRows) {
      const list = byAgent.get(c.agentId) ?? [];
      list.push({ claimId: c.id, purpose: c.purpose, files: JSON.parse(c.files) as string[] });
      byAgent.set(c.agentId, list);
    }

    return rows.map((r) => {
      const claims = byAgent.get(r.agentId) ?? [];
      // Holding a live claim counts as working even if the heartbeat is a little stale —
      // an agent mid-edit is demonstrably not idle.
      const working = r.lastSeen >= now - workingMs || claims.length > 0;
      return {
        agentId: r.agentId,
        repo: r.repo,
        runner: r.runner,
        status: r.status === "low" ? "low" : "ok",
        lastSeen: r.lastSeen,
        presence: working ? ("working" as const) : ("idle" as const),
        claims,
      };
    });
  }

  /**
   * Extend every active claim held by an agent that is demonstrably alive (TWR-11).
   * Claims used to expire on wall-clock TTL alone, so a live agent on a slow task could
   * have its claim lapse underneath it while a crashed agent kept blocking a file.
   */
  touchClaimsFor(agentId: string, sessionId?: string): number {
    // Only this window's: another window of the same agent may have crashed, and its
    // claims must be allowed to lapse.
    const res = this.db
      .prepare(
        `UPDATE claims SET expiresAt = ? WHERE agentId = ? AND status = 'active'
           AND (sessionId IS NULL OR ? IS NULL OR sessionId = ?)`,
      )
      .run(this.now() + this.ttlMs, agentId, sessionId ?? null, sessionId ?? null);
    return Number(res.changes ?? 0);
  }

  // -- push subscriptions & small kv (web push) ------------------------------

  /** Save a browser push subscription (upsert by endpoint). */
  addPushSub(endpoint: string, subJson: string): void {
    this.db
      .prepare(
        `INSERT INTO push_subs (endpoint, sub, createdAt) VALUES (?,?,?)
         ON CONFLICT(endpoint) DO UPDATE SET sub=excluded.sub`,
      )
      .run(endpoint, subJson, this.now());
  }

  listPushSubs(): { endpoint: string; sub: string }[] {
    return this.db.prepare(`SELECT endpoint, sub FROM push_subs`).all() as unknown as {
      endpoint: string;
      sub: string;
    }[];
  }

  /** Drop a subscription the push service says is gone (410/404). */
  deletePushSub(endpoint: string): void {
    this.db.prepare(`DELETE FROM push_subs WHERE endpoint = ?`).run(endpoint);
  }

  getKv(key: string): string | undefined {
    const row = this.db.prepare(`SELECT v FROM kv WHERE k = ?`).get(key) as unknown as
      { v: string } | undefined;
    return row?.v;
  }

  setKv(key: string, value: string): void {
    this.db
      .prepare(`INSERT INTO kv (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`)
      .run(key, value);
  }

  // -- decisions ------------------------------------------------------------

  logDecision(input: {
    title: string;
    body: string;
    author: string;
    tags: string[];
    relatedFiles: string[];
    repo?: string;
    repoId?: string;
    projectId?: string;
  }): Decision {
    const decision: Decision = {
      id: randomUUID(),
      title: input.title,
      body: input.body,
      author: input.author,
      tags: input.tags,
      relatedFiles: input.relatedFiles,
      createdAt: this.now(),
    };
    this.db
      .prepare(
        `INSERT INTO decisions (id,title,body,author,tags,relatedFiles,createdAt,repo,repoKey)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        decision.id,
        decision.title,
        decision.body,
        decision.author,
        JSON.stringify(decision.tags),
        JSON.stringify(decision.relatedFiles),
        decision.createdAt,
        input.repo ?? null,
        input.repo ? resolveRepoKey(input.repoId, input.repo, input.projectId) : null,
      );
    return decision;
  }

  getDecisions(filter: GetDecisionsInput = {}): Decision[] {
    // Scope to the caller's project when they name one. Decisions used to be global on a
    // shared server, so one team's architecture notes surfaced in another team's recall —
    // the same silent cross-partition leak 0.10.0 fixed for claims, one table over.
    // Rows written before scoping existed have no repoKey and stay visible to everyone,
    // which is what they already were.
    const rows = (filter.repo
      ? this.db
          .prepare(
            `SELECT * FROM decisions WHERE repoKey = ? OR repoKey IS NULL ORDER BY createdAt DESC`,
          )
          .all(resolveRepoKey(filter.repoId, filter.repo, filter.projectId))
      : this.db
          .prepare(`SELECT * FROM decisions ORDER BY createdAt DESC`)
          .all()) as unknown as DecisionRow[];
    let decisions = rows.map(rowToDecision);
    if (filter.query) {
      const q = filter.query.toLowerCase();
      decisions = decisions.filter(
        (d) => d.title.toLowerCase().includes(q) || d.body.toLowerCase().includes(q),
      );
    }
    if (filter.tags && filter.tags.length) {
      decisions = decisions.filter((d) => filter.tags!.some((t) => d.tags.includes(t)));
    }
    if (filter.relatedFiles && filter.relatedFiles.length) {
      decisions = decisions.filter((d) =>
        filter.relatedFiles!.some((f) => d.relatedFiles.includes(f)),
      );
    }
    return decisions;
  }

  /**
   * Record that a collision was reported. Counts only — kind, severity, whether it was
   * forced. Never a file, a symbol or a line of code, so this table stays safe to share
   * even from a private repo.
   *
   * Tower detected collisions for four versions and forgot every one, which is why
   * "which kind actually happens, and how often" has never had an answer. It is the one
   * question only a coordination layer can answer, because it sits where it happens.
   */
  recordConflict(input: {
    repoKey?: string;
    kind: ConflictKind;
    severity: Severity;
    forced: boolean;
  }): void {
    this.db
      .prepare(
        `INSERT INTO conflicts (id, repoKey, kind, severity, forced, createdAt)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        input.repoKey ?? null,
        input.kind,
        input.severity,
        input.forced ? 1 : 0,
        Date.now(),
      );
  }

  /** Counts of every collision reported, optionally for one repo. */
  conflictStats(repoKey?: string): ConflictStats {
    const rows = (repoKey
      ? this.db
          .prepare(`SELECT kind, severity, forced FROM conflicts WHERE repoKey = ?`)
          .all(repoKey)
      : this.db.prepare(`SELECT kind, severity, forced FROM conflicts`).all()) as unknown as {
      kind: string;
      severity: string;
      forced: number;
    }[];

    const stats: ConflictStats = {
      total: rows.length,
      byKind: { write_write: 0, write_read: 0 },
      bySeverity: { hard: 0, soft: 0, info: 0 },
      forced: 0,
    };
    for (const r of rows) {
      if (r.kind === "write_read") stats.byKind.write_read++;
      else if (r.kind === "write_write") stats.byKind.write_write++;
      if (r.severity === "hard") stats.bySeverity.hard++;
      else if (r.severity === "soft") stats.bySeverity.soft++;
      else if (r.severity === "info") stats.bySeverity.info++;
      if (r.forced) stats.forced++;
    }
    return stats;
  }

  /**
   * Record declarations an agent has read. Re-reading a file replaces rather than
   * accumulates — the latest read is the version the agent is actually working from.
   */
  recordReads(actor: Actor, repoKey: string | undefined, reads: SymbolRef[]): void {
    const who = [actor.agentId, repoKey ?? null, actor.sessionId ?? null, actor.label ?? null];
    const del = this.db.prepare(
      `DELETE FROM reads WHERE agentId = ? AND repoKey IS ? AND sessionId IS ? AND label IS ?
         AND file = ? AND symbol = ?`,
    );
    const ins = this.db.prepare(
      `INSERT INTO reads (agentId, repoKey, sessionId, label, file, symbol, id, sig, sigText, createdAt)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    );
    for (const r of reads) {
      if (r.symbol === "") continue; // file granularity is too coarse to be worth a row
      del.run(...who, r.file, r.symbol);
      ins.run(...who, r.file, r.symbol, randomUUID(), r.sig ?? null, r.sigText ?? null, this.now());
    }
  }

  /**
   * The declarations this agent has read in this repo, each as it last saw it. A read
   * recorded without a session or label may be the caller's own (the hook that watches
   * reads knows no label), so it counts, but never over a more recent one.
   */
  takeReads(agentId: string, repoKey?: string, sessionId?: string, label?: string): SymbolRef[] {
    const rows = this.db
      .prepare(
        `SELECT file, symbol, sig, sigText FROM reads
         WHERE agentId = ? AND repoKey IS ?
           AND (sessionId IS NULL OR ? IS NULL OR sessionId = ?)
           AND (label IS NULL OR ? IS NULL OR label = ?)
         ORDER BY createdAt, rowid`,
      )
      .all(
        agentId,
        repoKey ?? null,
        sessionId ?? null,
        sessionId ?? null,
        label ?? null,
        label ?? null,
      ) as unknown as {
      file: string;
      symbol: string;
      sig: string | null;
      sigText: string | null;
    }[];
    // Oldest first, so the last one written to each key is the newest.
    const latest = new Map(rows.map((r) => [`${r.file}#${r.symbol}`, r]));
    return [...latest.values()].map((r) => ({
      file: r.file,
      symbol: r.symbol,
      ...(r.sig ? { sig: r.sig } : {}),
      ...(r.sigText ? { sigText: r.sigText } : {}),
    }));
  }

  /** A closed window is not coming back to build on what it read. */
  forgetReads(sessionId: string): void {
    this.db.prepare(`DELETE FROM reads WHERE sessionId = ?`).run(sessionId);
  }

  close(): void {
    this.db.close();
  }
}

export interface ConflictStats {
  total: number;
  byKind: Record<ConflictKind, number>;
  bySeverity: Record<Severity, number>;
  forced: number;
}
