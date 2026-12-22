import { type DatabaseSync } from "node:sqlite";
import {
  resolveRepoKey,
  type AcceptFailure,
  type ApprovalState,
  type DelegatedTask,
  type SessionMode,
  type TaskStatus,
  type TowerEvent,
} from "@tower/shared";
import { addressedTo, repoFilter, type RepoScope, type SqlPart, type SqlValue } from "./scope.js";

/** How long a worker leaves a new task to the person's open session. */
export const SESSION_FIRST_MS = 10_000;
/** A session heard from this recently is there. It beats every 20 s. */
export const SESSION_LIVE_MS = 45_000;
/** How long a task stays with a session that has gone quiet. */
export const LEASE_MS = 90_000;
/** After this many agents have taken a task and vanished, the task is the problem. */
export const MAX_ATTEMPTS = 3;

interface TaskRow {
  id: string;
  repo: string;
  repoKey: string | null;
  fromAgentId: string;
  toAgentId: string;
  body: string;
  status: string;
  assigneeAgentId: string | null;
  approval: string | null;
  size: string | null;
  commitSha: string | null;
  prUrl: string | null;
  result: string | null;
  filesChanged: number | null;
  createdAt: number;
  updatedAt: number;
  leaseUntil: number | null;
  offeredAt: number | null;
  attempts: number;
  files: string | null;
}

function rowToTask(r: TaskRow): DelegatedTask {
  return {
    id: r.id,
    repo: r.repo,
    fromAgentId: r.fromAgentId,
    toAgentId: r.toAgentId,
    body: r.body,
    status: r.status as TaskStatus,
    ...(r.assigneeAgentId != null ? { assigneeAgentId: r.assigneeAgentId } : {}),
    ...(r.approval != null ? { approval: r.approval as ApprovalState } : {}),
    ...(r.size != null ? { size: r.size as DelegatedTask["size"] } : {}),
    ...(r.commitSha != null ? { commitSha: r.commitSha } : {}),
    ...(r.prUrl != null ? { prUrl: r.prUrl } : {}),
    ...(r.result != null ? { result: r.result } : {}),
    ...(r.filesChanged != null ? { filesChanged: r.filesChanged } : {}),
    ...(r.files != null ? { files: JSON.parse(r.files) as string[] } : {}),
    ...(r.leaseUntil != null ? { leaseUntil: r.leaseUntil } : {}),
    ...(r.attempts > 0 ? { attempts: r.attempts } : {}),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

/** Names one offer. Offering the task again gives it a new key, so an old one is stale. */
const offerKey = (r: TaskRow): string => `task:${r.id}:${r.offeredAt ?? r.createdAt}`;

function offerOf(r: TaskRow): TowerEvent {
  return {
    key: offerKey(r),
    type: "task_offered",
    from: r.fromAgentId,
    to: r.toAgentId,
    repo: r.repo,
    body: r.body,
    createdAt: r.createdAt,
    taskId: r.id,
    ...(r.files != null ? { files: JSON.parse(r.files) as string[] } : {}),
    ...(r.size != null ? { size: r.size as NonNullable<TowerEvent["size"]> } : {}),
  };
}

/** Who wants a task, and how it is running. A 0.12 client sends only its id. */
export interface TaskCaller {
  agentId: string;
  sessionId?: string | undefined;
  mode?: SessionMode | undefined;
  maxConcurrent?: number | undefined;
}

export interface AcceptResult {
  ok: boolean;
  reason?: AcceptFailure;
  retryAfterMs?: number;
}

export interface TaskOutcome {
  success: boolean;
  result: string;
  commitSha?: string;
  prUrl?: string;
  filesChanged?: number;
}

/** A task whose holder went quiet. `task` is how it stands now. */
export interface Lapse {
  task: DelegatedTask;
  repoKey: string | undefined;
  agentId: string;
  sessionId: string;
}

/**
 * True while an open session could take this task itself, so a worker should wait.
 * One `?`: the oldest `lastSeen` that still counts as being there.
 *
 * A repository's rows sit under its root commit or under its bare remote name, depending
 * on what the sender knew, so the two sides are compared by either.
 */
const SESSION_COULD_TAKE_IT = `EXISTS (
  SELECT 1 FROM sessions s
  WHERE s.mode = 'listening' AND s.status = 'ok' AND s.lastSeen >= ?
    AND (s.repoKey = tasks.repoKey OR s.repoLabel = tasks.repoKey
         OR s.repoKey = norm_repo(tasks.repo))
    AND ((tasks.toAgentId = '*' AND s.agentId <> tasks.fromAgentId)
         OR tasks.toAgentId = s.agentId OR tasks.toAgentId = s.legacyId
         OR (s.person IS NOT NULL AND lower(tasks.toAgentId) IN (lower(s.agentId), s.person)))
    AND (SELECT COUNT(*) FROM tasks held
         WHERE held.status = 'accepted' AND held.assigneeSessionId = s.sessionId) < s.maxConcurrent
)`;

/** Delegated tasks: open → accepted → done | failed, and back to open if the holder vanishes. */
export class TaskStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number,
    private readonly sessionFirstMs: number = SESSION_FIRST_MS,
  ) {}

  create(
    input: RepoScope & {
      id: string;
      fromAgentId: string;
      toAgentId: string;
      body: string;
      size?: DelegatedTask["size"];
      files?: string[] | undefined;
    },
  ): DelegatedTask {
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO tasks (id,repo,repoKey,fromAgentId,toAgentId,body,status,size,files,createdAt,updatedAt,offeredAt)
         VALUES (?,?,?,?,?,?,'open',?,?,?,?,?)`,
      )
      .run(
        input.id,
        input.repo,
        resolveRepoKey(input.repoId, input.repo, input.projectId),
        input.fromAgentId,
        input.toAgentId,
        input.body,
        input.size ?? null,
        input.files?.length ? JSON.stringify(input.files) : null,
        now,
        now,
        now,
      );
    return this.get(input.id)!;
  }

  private row(id: string): TaskRow | undefined {
    return this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as unknown as
      TaskRow | undefined;
  }

  get(id: string): DelegatedTask | undefined {
    const row = this.row(id);
    return row ? rowToTask(row) : undefined;
  }

  /** The partition a task was filed under, so notices about it can be filed there too. */
  repoKey(id: string): string | undefined {
    return this.row(id)?.repoKey ?? undefined;
  }

  /**
   * Resolve a task id, accepting a unique **prefix** — the CLI and board both print ids
   * truncated to 8 characters, so an agent copying what it sees should not get
   * `not_found`. Ambiguous prefixes resolve to nothing rather than guessing.
   */
  resolveId(idOrPrefix: string): string | undefined {
    if (this.row(idOrPrefix)) return idOrPrefix;
    // Not LIKE: `%` or `_` in a caller's id would match tasks it never named.
    const matches = this.db
      .prepare(`SELECT id FROM tasks WHERE substr(id, 1, length(?)) = ? LIMIT 2`)
      .all(idOrPrefix, idOrPrefix) as unknown as { id: string }[];
    return matches.length === 1 ? matches[0]!.id : undefined;
  }

  /** The task is meant for this caller, and nobody else has first call on it right now. */
  private availableTo(caller: TaskCaller): SqlPart {
    const now = this.now();
    const mine = addressedTo(caller.agentId);
    const held = this.notHeld(caller.agentId);
    const worker = caller.mode === "worker";
    return {
      sql:
        `${mine.sql} AND ${held.sql}` +
        (worker
          ? ` AND (COALESCE(offeredAt, createdAt) <= ? OR NOT ${SESSION_COULD_TAKE_IT})`
          : ""),
      params: [
        ...mine.params,
        ...held.params,
        ...(worker ? [now - this.sessionFirstMs, now - SESSION_LIVE_MS] : []),
      ],
    };
  }

  /** Nobody better placed has first call on it. */
  private notHeld(agentId: string): SqlPart {
    return {
      sql: `NOT EXISTS (
        SELECT 1 FROM task_holds h WHERE h.taskId = tasks.id AND h.agentId = ? AND h.until > ?)`,
      params: [agentId, this.now()],
    };
  }

  /** How many broadcasts an agent may have on the go. Only for clients that give tasks
   * back when they vanish: a 0.12 one that never finished a task would be shut out. */
  private withinCap(caller: TaskCaller): SqlPart {
    if (!caller.sessionId) return { sql: "1", params: [] };
    return {
      sql: `(toAgentId <> '*' OR (
          SELECT COUNT(*) FROM tasks held WHERE held.status = 'accepted'
            AND held.assigneeAgentId = ? AND held.leaseUntil IS NOT NULL
        ) < COALESCE(?, (SELECT MAX(maxConcurrent) FROM sessions WHERE sessionId = ?), 1))`,
      params: [caller.agentId, caller.maxConcurrent ?? null, caller.sessionId],
    };
  }

  /**
   * Take a task. Everything that decides who gets it is in the one UPDATE, so two agents
   * asking at the same moment, on any connection, can never both succeed.
   *
   * A task parked for approval can only be accepted once approved, so a human's Reject
   * (or a still-pending gate) holds even against `--auto` workers on the same inbox.
   */
  accept(idOrPrefix: string, caller: TaskCaller): AcceptResult {
    const id = this.resolveId(idOrPrefix);
    if (!id) return { ok: false, reason: "not_found" };
    const now = this.now();
    const available = this.availableTo(caller);
    const cap = this.withinCap(caller);
    const res = this.db
      .prepare(
        `UPDATE tasks SET status = 'accepted', assigneeAgentId = ?, assigneeSessionId = ?,
           leaseUntil = ?, attempts = attempts + 1, updatedAt = ?
         WHERE id = ? AND status = 'open' AND (approval IS NULL OR approval = 'approved')
           AND ${available.sql} AND ${cap.sql}`,
      )
      .run(
        caller.agentId,
        caller.sessionId ?? null,
        // Only a client that renews can hold a lease; 0.12 would lose its work mid-task.
        caller.sessionId ? now + LEASE_MS : null,
        now,
        id,
        ...available.params,
        ...cap.params,
      );
    return Number(res.changes) > 0 ? { ok: true } : this.whyRefused(id, caller);
  }

  /** The update matched nothing. "Someone else has it" is the normal end of a broadcast
   * and must not look like a bad id, or like being told to wait. */
  private whyRefused(id: string, caller: TaskCaller): AcceptResult {
    const now = this.now();
    const mine = addressedTo(caller.agentId);
    const row = this.db
      .prepare(
        `SELECT status, approval, toAgentId, COALESCE(offeredAt, createdAt) AS offered,
           ${mine.sql} AS mine, ${SESSION_COULD_TAKE_IT} AS sessionFirst,
           (SELECT until FROM task_holds h WHERE h.taskId = tasks.id AND h.agentId = ?) AS heldUntil
         FROM tasks WHERE id = ?`,
      )
      .get(...mine.params, now - SESSION_LIVE_MS, caller.agentId, id) as unknown as
      | {
          status: string;
          approval: string | null;
          toAgentId: string;
          offered: number;
          mine: number | null;
          sessionFirst: number;
          heldUntil: number | null;
        }
      | undefined;
    if (!row) return { ok: false, reason: "not_found" };
    if (!row.mine) return { ok: false, reason: "not_addressed" };
    if (row.approval === "pending") return { ok: false, reason: "awaiting_approval" };
    if (row.approval === "rejected") return { ok: false, reason: "rejected" };
    if (row.status !== "open") return { ok: false, reason: "already_accepted" };
    const until = Math.max(
      row.heldUntil ?? 0,
      caller.mode === "worker" && row.sessionFirst ? row.offered + this.sessionFirstMs : 0,
    );
    if (until > now) {
      return { ok: false, reason: "held_for_session", retryAfterMs: until - now };
    }
    // Open, ours and not held: over the cap, or it was taken and handed back just now.
    return { ok: false, reason: row.toAgentId === "*" ? "at_capacity" : "already_accepted" };
  }

  /** Make these agents wait, because somebody else is better placed to take the task. */
  hold(taskId: string, agentIds: string[]): void {
    const insert = this.db.prepare(
      `INSERT OR REPLACE INTO task_holds (taskId, agentId, until) VALUES (?,?,?)`,
    );
    for (const agentId of agentIds) insert.run(taskId, agentId, this.now() + this.sessionFirstMs);
  }

  /** Agents whose wait is over while the task is still there. Forgets the wait. */
  releaseHolds(): { taskId: string; agentId: string }[] {
    const now = this.now();
    const over = this.db
      .prepare(
        `SELECT h.taskId, h.agentId FROM task_holds h JOIN tasks t ON t.id = h.taskId
         WHERE h.until <= ? AND t.status = 'open'`,
      )
      .all(now) as unknown as { taskId: string; agentId: string }[];
    this.db.prepare(`DELETE FROM task_holds WHERE until <= ?`).run(now);
    return over;
  }

  hasHoldsToRelease(): boolean {
    const row = this.db.prepare(`SELECT 1 FROM task_holds WHERE until <= ? LIMIT 1`);
    return row.get(this.now()) !== undefined;
  }

  // -- offers ---------------------------------------------------------------------

  /** The event that offers this task, and where it is filed. */
  offer(id: string): { event: TowerEvent; repoKey: string } | undefined {
    const row = this.row(id);
    return (
      row && { event: offerOf(row), repoKey: row.repoKey ?? resolveRepoKey(undefined, row.repo) }
    );
  }

  /**
   * Is this offer still worth waking the agent for? Not if the task is gone or has been
   * offered again since, and not if the agent would only be told to wait: it would give
   * up, and it is sent an offer of its own when the time comes.
   */
  stillOffered(id: string, key: string, caller: TaskCaller): boolean {
    const held = this.notHeld(caller.agentId);
    const cap = this.withinCap(caller);
    const row = this.db
      .prepare(
        `SELECT * FROM tasks WHERE id = ? AND status = 'open'
           AND (approval IS NULL OR approval = 'approved') AND ${held.sql} AND ${cap.sql}`,
      )
      .get(id, ...held.params, ...cap.params) as unknown as TaskRow | undefined;
    return row !== undefined && offerKey(row) === key;
  }

  /** What an agent that just arrived should be offered, oldest first. All that is sent to
   * it by name, but no more broadcasts than it has room for: each one wakes it. */
  openTo(caller: TaskCaller, scope: RepoScope): TowerEvent[] {
    const repo = repoFilter(scope);
    const mine = addressedTo(caller.agentId);
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks WHERE status = 'open' AND ${repo.sql} AND ${mine.sql}
         ORDER BY createdAt, rowid`,
      )
      .all(...repo.params, ...mine.params) as unknown as TaskRow[];
    let room = this.room(caller);
    return rows
      .filter((r) => !(r.toAgentId === "*" && r.fromAgentId === caller.agentId))
      .filter((r) => this.stillOffered(r.id, offerKey(r), caller))
      .filter((r) => r.toAgentId !== "*" || room-- > 0)
      .map(offerOf);
  }

  private room({ agentId, sessionId, maxConcurrent }: TaskCaller): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(?, (SELECT MAX(maxConcurrent) FROM sessions WHERE sessionId = ?), 1) - (
           SELECT COUNT(*) FROM tasks WHERE status = 'accepted' AND assigneeAgentId = ?
             AND leaseUntil IS NOT NULL) AS room`,
      )
      .get(maxConcurrent ?? null, sessionId ?? null, agentId);
    return Number(row!.room);
  }

  /** Park an open task for human approval (remote-approve worker mode). Only an
   * ungated task can be parked — re-parking must never reset a human's decision. Parking
   * keeps everyone else off a task, so it follows the same rules as taking it. */
  requestApproval(id: string, caller: TaskCaller): boolean {
    const available = this.availableTo(caller);
    const res = this.db
      .prepare(
        `UPDATE tasks SET approval = 'pending', assigneeAgentId = ?, updatedAt = ?
         WHERE id = ? AND status = 'open' AND approval IS NULL AND ${available.sql}`,
      )
      .run(caller.agentId, this.now(), this.resolveId(id) ?? id, ...available.params);
    return Number(res.changes) > 0;
  }

  /** A human approves or rejects a pending task (from the board / mobile).
   * Reject is terminal: the task is marked failed so no worker mode ever runs it
   * and the 7-day pruner can age it out. */
  resolveApproval(id: string, approved: boolean): boolean {
    const resolved = this.resolveId(id) ?? id;
    const now = this.now();
    const res = approved
      ? this.db
          .prepare(
            // Approval is when it is really on offer, so the open session's turn starts now.
            `UPDATE tasks SET approval = 'approved', offeredAt = ?, updatedAt = ?
             WHERE id = ? AND approval = 'pending'`,
          )
          .run(now, now, resolved)
      : this.db
          .prepare(
            `UPDATE tasks SET approval = 'rejected', status = 'failed',
               result = 'rejected by a human on the board', updatedAt = ?
             WHERE id = ? AND approval = 'pending'`,
          )
          .run(now, resolved);
    return Number(res.changes) > 0;
  }

  /** Only the holder can finish a task: the same agent, in the same session when both
   * are known. A laptop that slept through its lease must not overwrite the new result. */
  complete(id: string, agentId: string, outcome: TaskOutcome, sessionId?: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE tasks SET status = ?, result = ?, commitSha = ?, prUrl = ?, filesChanged = ?,
           updatedAt = ?, leaseUntil = NULL
         WHERE id = ? AND status = 'accepted' AND assigneeAgentId = ?
           AND (assigneeSessionId IS NULL OR ? IS NULL OR assigneeSessionId = ?)`,
      )
      .run(
        outcome.success ? "done" : "failed",
        outcome.result,
        outcome.commitSha ?? null,
        outcome.prUrl ?? null,
        outcome.filesChanged ?? null,
        this.now(),
        this.resolveId(id) ?? id,
        agentId,
        sessionId ?? null,
        sessionId ?? null,
      );
    return Number(res.changes) > 0;
  }

  /** The session is alive, so what it holds stays with it. */
  renewLeases(sessionId: string): void {
    this.db
      .prepare(
        `UPDATE tasks SET leaseUntil = ?
         WHERE status = 'accepted' AND assigneeSessionId = ? AND leaseUntil IS NOT NULL`,
      )
      .run(this.now() + LEASE_MS, sessionId);
  }

  /** The session closed: its leases are over now, not in 90 seconds. */
  expireLeases(sessionId: string): void {
    this.db
      .prepare(
        `UPDATE tasks SET leaseUntil = 0
         WHERE status = 'accepted' AND assigneeSessionId = ? AND leaseUntil IS NOT NULL`,
      )
      .run(sessionId);
  }

  private lapsedRows(): (TaskRow & { assigneeSessionId: string })[] {
    return this.db
      .prepare(`SELECT * FROM tasks WHERE status = 'accepted' AND leaseUntil < ?`)
      .all(this.now()) as unknown as (TaskRow & { assigneeSessionId: string })[];
  }

  /** Cheap enough to ask every few seconds, and takes no write lock. */
  hasLapsed(): boolean {
    return this.lapsedRows().length > 0;
  }

  /** Take back every task whose holder went quiet. Call inside a transaction, so that
   * telling people about it cannot come apart from doing it. */
  reclaimLapsed(): Lapse[] {
    const now = this.now();
    return this.lapsedRows().map((row) => {
      if (row.attempts >= MAX_ATTEMPTS) {
        this.db
          .prepare(
            `UPDATE tasks SET status = 'failed', leaseUntil = NULL, updatedAt = ?, result = ?
             WHERE id = ?`,
          )
          .run(now, `${MAX_ATTEMPTS} agents took this and stopped responding`, row.id);
      } else {
        this.db
          .prepare(
            `UPDATE tasks SET status = 'open', assigneeAgentId = NULL, assigneeSessionId = NULL,
               leaseUntil = NULL, offeredAt = ?, updatedAt = ? WHERE id = ?`,
          )
          .run(now, now, row.id);
      }
      return {
        task: this.get(row.id)!,
        repoKey: row.repoKey ?? undefined,
        agentId: row.assigneeAgentId!,
        sessionId: row.assigneeSessionId,
      };
    });
  }

  list(
    filter: Partial<RepoScope> & {
      status?: TaskStatus | undefined;
      /** Tasks this agent may take, including "*" broadcasts. */
      forAgentId?: string | undefined;
      assigneeAgentId?: string | undefined;
      /** Cap the result set (newest first) — the board uses this. */
      limit?: number;
    } = {},
  ): DelegatedTask[] {
    const parts: SqlPart[] = [];
    const equals = (column: string, value: SqlValue): void => {
      parts.push({ sql: `${column} = ?`, params: [value] });
    };
    if (filter.repo) parts.push(repoFilter({ ...filter, repo: filter.repo }));
    if (filter.status) equals("status", filter.status);
    if (filter.forAgentId) parts.push(addressedTo(filter.forAgentId));
    if (filter.assigneeAgentId) equals("assigneeAgentId", filter.assigneeAgentId);
    const where = parts.length ? `WHERE ${parts.map((p) => p.sql).join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks ${where} ORDER BY createdAt DESC${filter.limit != null ? " LIMIT ?" : ""}`,
      )
      .all(
        ...parts.flatMap((p) => p.params),
        ...(filter.limit != null ? [filter.limit] : []),
      ) as unknown as TaskRow[];
    return rows.map(rowToTask);
  }
}
