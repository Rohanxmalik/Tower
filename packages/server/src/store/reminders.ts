import type { DatabaseSync } from "node:sqlite";
import { SESSION_LIVE_MS } from "./tasks.js";

/** How long a window may hold a task without calling a single tool of Tower's. */
const QUIET_MS = 10 * 60_000;
/** How long it then has to say something. */
const LAST_CALL_MS = 20 * 60_000;

export interface Quiet {
  taskId: string;
  agentId: string;
  sessionId: string;
}

/**
 * Windows that have forgotten the task they hold. `/clear` does that: the window stays open
 * and keeps reporting itself, so its lease would be renewed for ever.
 *
 * Only for windows that Tower can wake. Anywhere else a reminder would reach nobody, and
 * the person may simply be at lunch.
 */
export class ReminderStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number,
  ) {}

  private quiet(where: string, ...params: number[]): Quiet[] {
    const now = this.now();
    return this.db
      .prepare(
        `SELECT taskId, agentId, sessionId FROM (
           SELECT t.id AS taskId, t.assigneeAgentId AS agentId, t.assigneeSessionId AS sessionId,
                  t.remindedAt AS remindedAt, MAX(COALESCE(s.lastToolAt, t.updatedAt)) AS activeAt
           FROM tasks t JOIN sessions s ON s.sessionId = t.assigneeSessionId
           WHERE t.status = 'accepted' AND s.mode = 'listening' AND s.lastSeen >= ?
           GROUP BY t.id)
         WHERE activeAt <= ? AND ${where}`,
      )
      .all(now - SESSION_LIVE_MS, now - QUIET_MS, ...params) as unknown as Quiet[];
  }

  /** Those to remind now. Each once, until it has done something and gone quiet again. */
  due(): Quiet[] {
    return this.quiet("(remindedAt IS NULL OR remindedAt < activeAt)");
  }

  reminded(taskId: string): void {
    this.db.prepare(`UPDATE tasks SET remindedAt = ? WHERE id = ?`).run(this.now(), taskId);
  }

  /** Reminded, and still nothing: treat the lease as run out. */
  giveUp(): void {
    const overdue = this.quiet(
      "remindedAt >= activeAt AND remindedAt <= ?",
      this.now() - LAST_CALL_MS,
    );
    const lapse = this.db.prepare(`UPDATE tasks SET leaseUntil = 1 WHERE id = ?`);
    for (const { taskId } of overdue) lapse.run(taskId);
  }

  /** Tower was away, and nobody could answer it. */
  startAgain(): void {
    this.db
      .prepare(
        `UPDATE tasks SET remindedAt = ? WHERE status = 'accepted' AND remindedAt IS NOT NULL`,
      )
      .run(this.now());
  }
}
