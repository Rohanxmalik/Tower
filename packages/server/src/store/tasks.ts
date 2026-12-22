import { type DatabaseSync } from "node:sqlite";
import {
  personOf,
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
/** How long an agent gets to think about one broadcast before the next is put to it. */
const OFFER_GAP_MS = 60_000;
/** How long an approved task is left to the machine it was approved for. */
const APPROVED_FIRST_MS = 60_000;
/** With no sweep for this long, Tower itself was away and nobody could renew anything. */
const OUTAGE_MS = 30_000;
/** How often to note that Tower is running, while there are leases for it to matter to. */
const WATCH_NOTE_MS = 15_000;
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
  /** The person whose machine asked. NULL when 0.12 did, which only noted the agent. */
  approvalFor: string | null;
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

const askedFor = (r: TaskRow): string | null =>
  r.approvalFor ?? (r.assigneeAgentId === null ? null : personOf(r.assigneeAgentId));

/**
 * A yes is for one person's machine. A worker runs what it sees as approved without asking
 * again, so to an agent of anybody else the task looks as if nobody had been asked.
 */
function approvalFor(r: TaskRow, agentId: string | undefined): string | null {
  const foreign = agentId !== undefined && askedFor(r) !== personOf(agentId);
  return r.approval === "approved" && foreign ? null : r.approval;
}

/** `agentId` is who will act on it. Without one the task is shown as the board shows it. */
function rowToTask(r: TaskRow, agentId?: string): DelegatedTask {
  const approval = approvalFor(r, agentId);
  return {
    id: r.id,
    repo: r.repo,
    fromAgentId: r.fromAgentId,
    toAgentId: r.toAgentId,
    body: r.body,
    status: r.status as TaskStatus,
    ...(r.assigneeAgentId != null ? { assigneeAgentId: r.assigneeAgentId } : {}),
    ...(approval != null ? { approval: approval as ApprovalState } : {}),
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
  agentId: string;
  sessionId: string;
  /** It closed, rather than going quiet. */
  closed: boolean;
}

/** A caller, and whether its session has introduced itself. One that has not will not
 * renew a lease or come back when told to wait, so it is treated like a 0.12 client. */
interface KnownCaller extends TaskCaller {
  registered: boolean;
}

/**
 * Session `s` works on the repository this task is filed under. Rows sit under the root
 * commit or under the bare remote name, depending on what the sender knew.
 */
const SAME_REPO = `(s.repoKey = tasks.repoKey OR s.repoLabel = tasks.repoKey
  OR s.repoKey = norm_repo(tasks.repo))`;

/** Another agent's tasks that still count: a lease that ran out is as good as gone. */
const HELD = "held.status = 'accepted' AND held.leaseUntil >= ?";

/** True while an open session could take this task itself, so a worker should wait. Not
 * for one that would be refused: then both would wait, and for nothing. */
function sessionCouldTakeIt(now: number): SqlPart {
  return {
    sql: `EXISTS (
      SELECT 1 FROM sessions s
      WHERE s.mode = 'listening' AND s.status = 'ok' AND s.lastSeen >= ? AND ${SAME_REPO}
        AND ((tasks.toAgentId = '*' AND s.agentId <> tasks.fromAgentId)
             OR tasks.toAgentId = s.agentId OR tasks.toAgentId = s.legacyId
             OR (s.person IS NOT NULL AND lower(tasks.toAgentId) IN (lower(s.agentId), s.person)))
        AND NOT EXISTS (SELECT 1 FROM task_holds h
          WHERE h.taskId = tasks.id AND h.agentId = s.agentId AND h.until > ?)
        AND (SELECT COUNT(*) FROM tasks held WHERE ${HELD}
          AND (held.assigneeSessionId = s.sessionId
               OR (tasks.toAgentId = '*' AND held.assigneeAgentId = s.agentId))) < s.maxConcurrent
    )`,
    params: [now - SESSION_LIVE_MS, now, now],
  };
}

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

  get(id: string, agentId?: string): DelegatedTask | undefined {
    const row = this.row(id);
    return row ? rowToTask(row, agentId) : undefined;
  }

  /** Whose machine a task was parked for, so who may answer. */
  approvalOwner(idOrPrefix: string): string | undefined {
    const row = this.row(this.resolveId(idOrPrefix) ?? idOrPrefix);
    return row?.approval == null ? undefined : (askedFor(row) ?? undefined);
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

  private known(caller: TaskCaller): KnownCaller {
    const { sessionId } = caller;
    const row =
      sessionId && this.db.prepare(`SELECT 1 FROM sessions WHERE sessionId = ?`).get(sessionId);
    return { ...caller, registered: Boolean(row) };
  }

  /** Meant for this caller. "Everyone" is everyone on the repo, when we know where it is. */
  private meantFor({ agentId, sessionId, registered }: KnownCaller): SqlPart {
    const mine = addressedTo(agentId);
    if (!registered) return mine;
    return {
      sql: `(${mine.sql} AND (toAgentId <> '*' OR EXISTS (
        SELECT 1 FROM sessions s WHERE s.sessionId = ? AND ${SAME_REPO})))`,
      params: [...mine.params, sessionId ?? null],
    };
  }

  /** Meant for this caller, and nobody else has first call on it right now. */
  private availableTo(caller: KnownCaller): SqlPart {
    const now = this.now();
    const parts = [this.meantFor(caller), this.notHeld(caller)];
    if (caller.mode === "worker") {
      const session = sessionCouldTakeIt(now);
      parts.push({
        sql: `(COALESCE(offeredAt, createdAt) <= ? OR NOT ${session.sql})`,
        params: [now - this.sessionFirstMs, ...session.params],
      });
    }
    return { sql: parts.map((p) => p.sql).join(" AND "), params: parts.flatMap((p) => p.params) };
  }

  /** Nobody better placed has first call on it. */
  private notHeld({ agentId, registered }: KnownCaller): SqlPart {
    if (!registered) return { sql: "1", params: [] };
    return {
      sql: `NOT EXISTS (
        SELECT 1 FROM task_holds h WHERE h.taskId = tasks.id AND h.agentId = ? AND h.until > ?)`,
      params: [agentId, this.now()],
    };
  }

  /** How many broadcasts an agent may have on the go, across all its windows. */
  private withinCap(caller: KnownCaller): SqlPart {
    if (!caller.registered) return { sql: "1", params: [] };
    return {
      sql: `(toAgentId <> '*' OR (
          SELECT COUNT(*) FROM tasks held WHERE ${HELD} AND held.assigneeAgentId = ?
        ) < COALESCE(?, (SELECT MAX(maxConcurrent) FROM sessions WHERE sessionId = ?), 1))`,
      params: [this.now(), caller.agentId, caller.maxConcurrent ?? null, caller.sessionId ?? null],
    };
  }

  /**
   * Take a task. Everything that decides who gets it is in one UPDATE, so two agents
   * asking at the same moment, on any connection, can never both succeed.
   *
   * A task parked for approval can only be accepted once approved, so a human's Reject
   * (or a still-pending gate) holds even against `--auto` workers on the same inbox.
   */
  accept(idOrPrefix: string, caller: TaskCaller): AcceptResult {
    const id = this.resolveId(idOrPrefix);
    if (!id) return { ok: false, reason: "not_found" };
    const who = this.known(caller);
    if (this.tryAccept(id, who)) return { ok: true };
    const refusal = this.whyRefused(id, who);
    if (refusal) return refusal;
    // Whatever stood in the way was gone by the time we looked: a wait just ended.
    if (this.tryAccept(id, who)) return { ok: true };
    return this.whyRefused(id, who) ?? { ok: false, reason: "held_for_session", retryAfterMs: 0 };
  }

  private tryAccept(id: string, caller: KnownCaller): boolean {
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
        // Only someone who renews can hold a lease; anyone else would lose work half done.
        caller.registered ? now + LEASE_MS : null,
        now,
        id,
        ...available.params,
        ...cap.params,
      );
    return Number(res.changes) > 0;
  }

  /** Why the update matched nothing, or `undefined` when there is no longer a reason.
   * "Someone else has it" is the normal end of a broadcast and must not look like a bad
   * id, or like being told to wait. */
  private whyRefused(id: string, caller: KnownCaller): AcceptResult | undefined {
    const now = this.now();
    const mine = this.meantFor(caller);
    const session = sessionCouldTakeIt(now);
    const cap = this.withinCap(caller);
    const row = this.db
      .prepare(
        `SELECT status, approval, assigneeAgentId, assigneeSessionId,
           COALESCE(offeredAt, createdAt) AS offered,
           ${mine.sql} AS mine, ${session.sql} AS sessionFirst, ${cap.sql} AS hasRoom,
           (SELECT until FROM task_holds h WHERE h.taskId = tasks.id AND h.agentId = ?) AS heldUntil
         FROM tasks WHERE id = ?`,
      )
      .get(...mine.params, ...session.params, ...cap.params, caller.agentId, id) as unknown as
      | {
          status: string;
          approval: string | null;
          assigneeAgentId: string | null;
          assigneeSessionId: string | null;
          offered: number;
          mine: number | null;
          sessionFirst: number;
          hasRoom: number;
          heldUntil: number | null;
        }
      | undefined;
    if (!row) return { ok: false, reason: "not_found" };
    if (!row.mine) return { ok: false, reason: "not_addressed" };
    if (row.approval === "pending") return { ok: false, reason: "awaiting_approval" };
    if (row.approval === "rejected") return { ok: false, reason: "rejected" };
    if (row.status !== "open") {
      // Its own already: the reply to the first accept got lost on the way.
      const again =
        row.status === "accepted" &&
        caller.registered &&
        row.assigneeSessionId === caller.sessionId &&
        row.assigneeAgentId === caller.agentId;
      return again ? { ok: true } : { ok: false, reason: "already_accepted" };
    }
    const until = Math.max(
      caller.registered ? (row.heldUntil ?? 0) : 0,
      caller.mode === "worker" && row.sessionFirst ? row.offered + this.sessionFirstMs : 0,
    );
    if (until > now) return { ok: false, reason: "held_for_session", retryAfterMs: until - now };
    return row.hasRoom ? undefined : { ok: false, reason: "at_capacity" };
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

  /** The event that offers this task, and where it is filed. A client drops an event whose
   * key it has seen, so offering a task `again` needs a key of its own. */
  offer(id: string, again?: number): { event: TowerEvent; repoKey: string } | undefined {
    const row = this.row(id);
    if (!row) return undefined;
    const event = offerOf(row);
    return {
      event: again === undefined ? event : { ...event, key: `${event.key}:${again}` },
      repoKey: row.repoKey ?? resolveRepoKey(undefined, row.repo),
    };
  }

  /** This agent has been offered the task as it stands, and had room for it. */
  noteOffered(id: string, agentId: string): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO task_offers (taskId, agentId, offeredAt, at)
         SELECT id, ?, COALESCE(offeredAt, createdAt), ? FROM tasks WHERE id = ?`,
      )
      .run(agentId, this.now(), id);
  }

  /** It has just filled up, so whatever else it was offered it cannot take now. Ask again
   * when it has room, whether or not it gets round to saying so. */
  forgetOffersIfFull(caller: TaskCaller): void {
    if (this.room(caller) > 0) return;
    this.db
      .prepare(
        `DELETE FROM task_offers
         WHERE agentId = ? AND taskId IN (SELECT id FROM tasks WHERE status = 'open')`,
      )
      .run(caller.agentId);
  }

  /**
   * The broadcast to put to this agent next: the one that has waited longest among those
   * it could take now and has not been offered yet, on any repo it is working on.
   */
  nextFor(agentId: string): string | undefined {
    const now = this.now();
    const live = [agentId, now - SESSION_LIVE_MS];
    const here = `s.agentId = ? AND s.lastSeen >= ? AND s.status = 'ok'
      AND s.mode IN ('listening', 'worker')`;
    const row = this.db
      .prepare(
        `SELECT id FROM tasks
         WHERE status = 'open' AND toAgentId = '*' AND fromAgentId <> ?
           AND (approval IS NULL OR approval = 'approved')
           AND EXISTS (SELECT 1 FROM sessions s WHERE ${here} AND ${SAME_REPO})
           AND NOT EXISTS (SELECT 1 FROM task_holds h
             WHERE h.taskId = tasks.id AND h.agentId = ? AND h.until > ?)
           AND NOT EXISTS (SELECT 1 FROM task_offers o
             WHERE o.taskId = tasks.id AND o.agentId = ?
               AND o.offeredAt = COALESCE(tasks.offeredAt, tasks.createdAt))
           AND (SELECT COUNT(*) FROM tasks held WHERE ${HELD} AND held.assigneeAgentId = ?)
             < (SELECT MAX(s.maxConcurrent) FROM sessions s WHERE ${here})
         ORDER BY createdAt, rowid LIMIT 1`,
      )
      .get(agentId, ...live, agentId, now, agentId, now, agentId, ...live);
    return row && String(row.id);
  }

  /** Agents to look for work for: there is some, they are here, and they have had time to
   * think about the last thing they were offered. */
  waitingForWork(): string[] {
    const now = this.now();
    const rows = this.db
      .prepare(
        `SELECT DISTINCT agentId FROM sessions s
         WHERE lastSeen >= ? AND status = 'ok' AND mode IN ('listening', 'worker')
           AND EXISTS (SELECT 1 FROM tasks WHERE status = 'open' AND toAgentId = '*')
           AND NOT EXISTS (SELECT 1 FROM task_offers o WHERE o.agentId = s.agentId AND o.at > ?)`,
      )
      .all(now - SESSION_LIVE_MS, now - OFFER_GAP_MS);
    return rows.map((r) => String(r.agentId));
  }

  /** Offers for tasks that are no longer open have served their purpose. */
  pruneOffers(): void {
    this.db.exec(
      `DELETE FROM task_offers WHERE taskId NOT IN (SELECT id FROM tasks WHERE status = 'open')`,
    );
  }

  /**
   * Is this offer still worth waking the agent for? Not if the task is gone or has been
   * offered again since, and not if the agent would only be told to wait: it would give
   * up, and it is sent an offer of its own when the time comes.
   */
  stillOffered(id: string, key: string, caller: TaskCaller): boolean {
    const who = this.known(caller);
    const held = this.notHeld(who);
    const cap = this.withinCap(who);
    const row = this.db
      .prepare(
        `SELECT * FROM tasks WHERE id = ? AND status = 'open'
           AND (approval IS NULL OR approval = 'approved') AND ${held.sql} AND ${cap.sql}`,
      )
      .get(id, ...held.params, ...cap.params) as unknown as TaskRow | undefined;
    // The key of a repeated offer starts with the first one's.
    return row !== undefined && `${key}:`.startsWith(`${offerKey(row)}:`);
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
           SELECT COUNT(*) FROM tasks held WHERE ${HELD} AND held.assigneeAgentId = ?) AS room`,
      )
      .get(maxConcurrent ?? null, sessionId ?? null, this.now(), agentId);
    return Number(row!.room);
  }

  /** Park an open task for human approval (remote-approve worker mode), and keep everyone
   * else off it, so this follows the same rules as taking it. Asking again must never undo
   * a human's answer. The one exception is a yes for somebody else's machine that has gone
   * unused: it counts for nothing here, and would leave the task approved for nobody. */
  requestApproval(id: string, caller: TaskCaller): boolean {
    const available = this.availableTo(this.known(caller));
    const person = personOf(caller.agentId);
    const now = this.now();
    const res = this.db
      .prepare(
        `UPDATE tasks SET approval = 'pending', approvalFor = ?, assigneeAgentId = ?, updatedAt = ?
         WHERE id = ? AND status = 'open' AND ${available.sql}
           AND (approval IS NULL
             OR (approval = 'approved' AND approvalFor IS NOT ? AND offeredAt <= ?))`,
      )
      .run(
        person,
        caller.agentId,
        now,
        this.resolveId(id) ?? id,
        ...available.params,
        person,
        now - APPROVED_FIRST_MS,
      );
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

  /** A session has introduced itself. If it took a task before it did, that task has no
   * lease, and would stay its own for ever if it crashed. 0.12 tasks name no session. */
  startLeases(sessionId: string): void {
    this.db
      .prepare(
        `UPDATE tasks SET leaseUntil = ?
         WHERE status = 'accepted' AND assigneeSessionId = ? AND leaseUntil IS NULL`,
      )
      .run(this.now() + LEASE_MS, sessionId);
  }

  /** The session closed: its leases are over now, not in 90 seconds. Closing an editor is
   * no sign that something is wrong with the task, so this try doesn't count. */
  endLeases(sessionId: string): void {
    this.db
      .prepare(
        `UPDATE tasks SET leaseUntil = 0, attempts = MAX(attempts - 1, 0)
         WHERE status = 'accepted' AND assigneeSessionId = ? AND leaseUntil IS NOT NULL`,
      )
      .run(sessionId);
  }

  /**
   * Nobody can renew a lease while Tower itself is down or asleep, so after a gap everyone
   * gets a full lease to come back in. Without this a redeploy would take every task from
   * the people working on it. Those who really left are found out one lease later.
   */
  allowForOutage(): void {
    const leases = this.db
      .prepare(`SELECT 1 FROM tasks WHERE status = 'accepted' AND leaseUntil > 0 LIMIT 1`)
      .get();
    if (!leases) return;
    const now = this.now();
    const row = this.db.prepare(`SELECT v FROM kv WHERE k = 'sweep.at'`).get();
    const since = row ? Math.abs(now - Number(row.v)) : Infinity;
    if (since > OUTAGE_MS) {
      this.db
        .prepare(`UPDATE tasks SET leaseUntil = ? WHERE status = 'accepted' AND leaseUntil > 0`)
        .run(now + LEASE_MS);
    }
    if (since >= WATCH_NOTE_MS) {
      this.db.prepare(`INSERT OR REPLACE INTO kv (k, v) VALUES ('sweep.at', ?)`).run(String(now));
    }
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
      const closed = row.leaseUntil === 0;
      if (!closed && row.attempts >= MAX_ATTEMPTS) {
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
        agentId: row.assigneeAgentId!,
        sessionId: row.assigneeSessionId,
        closed,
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
    return rows.map((r) => rowToTask(r, filter.forAgentId));
  }
}
