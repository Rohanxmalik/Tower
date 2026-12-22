import type { DatabaseSync } from "node:sqlite";
import { HELD, SAME_REPO, SESSION_LIVE_MS } from "./tasks.js";
import { transaction } from "./tx.js";

/** One running agent. Two windows of bob/claude each see and ignore things for themselves. */
export interface Window {
  agentId: string;
  sessionId: string;
}

/** How long a window gets to think about one broadcast before the next is put to it. */
const OFFER_GAP_MS = 60_000;
/** How long an offer may still get an answer: the agent may be busy with its user. */
const ANSWER_MS = 10 * 60_000;
/** The stream has just told everyone about a new broadcast, or is about to. */
const FRESH_MS = 10_000;
/** Each time an offer has to be repeated, wait this much longer before the next time. */
const REPEAT_MS = 5 * 60_000;

/** A window that can be woken for work. Takes `sinceMs`. */
const AWAKE = `s.lastSeen >= ? AND s.status = 'ok' AND s.mode IN ('listening', 'worker')`;

/**
 * Who has been told about which broadcast.
 *
 * An agent is not woken for work it has no room for, so somebody has to come back to it
 * later, and must know what it has already seen and ignored. It counts as told once the
 * offer went out to that window while it had room, and not before.
 *
 * Offers are noted while a stream is being read, up to hundreds of times for one new task,
 * and that must not wait for the disk. So notes collect here and are written together,
 * before the next question that depends on them. Losing a few in a crash costs a repeat.
 */
export class OfferStore {
  private unwritten: (() => void)[] = [];

  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number,
  ) {}

  /** This window is being told about the task, as it was offered at `offeredAt`. */
  told(taskId: string, { agentId, sessionId }: Window, offeredAt: number): void {
    const at = this.now();
    this.unwritten.push(() =>
      this.db
        .prepare(
          `INSERT INTO window_offers (taskId, agentId, sessionId, offeredAt, at) VALUES (?,?,?,?,?)
           ON CONFLICT(taskId, agentId, sessionId) DO UPDATE SET
             times = CASE WHEN offeredAt = excluded.offeredAt THEN times + 1 ELSE 1 END,
             offeredAt = excluded.offeredAt, at = excluded.at, again = 0`,
        )
        .run(taskId, agentId, sessionId, offeredAt, at),
    );
  }

  /** An offer to this window by name was dropped on the way, because it had filled up. */
  notTold(taskId: string, { agentId, sessionId }: Window): void {
    this.unwritten.push(() =>
      this.db
        .prepare(`DELETE FROM window_offers WHERE taskId = ? AND agentId = ? AND sessionId = ?`)
        .run(taskId, agentId, sessionId),
    );
  }

  private write(): void {
    if (this.unwritten.length === 0) return;
    const notes = this.unwritten;
    transaction(this.db, () => notes.forEach((note) => note()));
    this.unwritten = []; // only now: if that failed they are still to be written
  }

  /**
   * The agent has just filled up. What it was offered lately it had no time to answer, so
   * that will be asked again, and so will a task it `asked` for in vain, however old. What
   * it left alone for longer, it doesn't want.
   */
  filledUp(agentId: string, asked?: string): void {
    this.write();
    this.db
      .prepare(
        `UPDATE window_offers SET again = 1
         WHERE agentId = ? AND (at > ? OR taskId = ?)
           AND taskId IN (SELECT id FROM tasks WHERE status = 'open')`,
      )
      .run(agentId, this.now() - ANSWER_MS, asked ?? null);
  }

  /** This agent's windows that could be woken now, `first` before the others. */
  windowsOf(agentId: string, first?: string): Window[] {
    return this.db
      .prepare(
        `SELECT DISTINCT agentId, sessionId FROM sessions s WHERE agentId = ? AND ${AWAKE}
         ORDER BY sessionId = ? DESC, sessionId`,
      )
      .all(agentId, this.now() - SESSION_LIVE_MS, first ?? "") as unknown as Window[];
  }

  /** Windows to look for work for: there is some, they are here, and they have had time to
   * think about the last thing they were offered. */
  idle(): Window[] {
    this.write();
    const now = this.now();
    return this.db
      .prepare(
        `SELECT DISTINCT agentId, sessionId FROM sessions s
         WHERE ${AWAKE} AND EXISTS (SELECT 1 FROM tasks WHERE status = 'open' AND toAgentId = '*')
           AND NOT EXISTS (SELECT 1 FROM window_offers o
             WHERE o.agentId = s.agentId AND o.sessionId = s.sessionId AND o.at > ?)`,
      )
      .all(now - SESSION_LIVE_MS, now - OFFER_GAP_MS) as unknown as Window[];
  }

  /**
   * The broadcast to put to this window next: the one that has waited longest among those
   * it could take now and hasn't been told about, on any repo it is working on. `settled`
   * leaves out new ones, which the stream may be delivering at this very moment.
   */
  nextFor({ agentId, sessionId }: Window, opts: { settled?: boolean } = {}): string | undefined {
    this.write();
    const now = this.now();
    const here = [sessionId, agentId, now - SESSION_LIVE_MS];
    const row = this.db
      .prepare(
        `SELECT id FROM tasks
         WHERE status = 'open' AND toAgentId = '*' AND fromAgentId <> ? AND quiet IS NULL
           AND (approval IS NULL OR approval = 'approved')
           AND COALESCE(offeredAt, createdAt) <= ?
           AND EXISTS (SELECT 1 FROM sessions s
             WHERE s.sessionId = ? AND s.agentId = ? AND ${AWAKE} AND ${SAME_REPO})
           AND NOT EXISTS (SELECT 1 FROM task_holds h
             WHERE h.taskId = tasks.id AND h.agentId = ? AND h.until > ?)
           AND NOT EXISTS (SELECT 1 FROM window_offers o
             WHERE o.taskId = tasks.id AND o.agentId = ? AND o.sessionId = ?
               AND o.offeredAt = COALESCE(tasks.offeredAt, tasks.createdAt)
               AND (o.again = 0 OR o.at + (o.times - 1) * ${REPEAT_MS} > ?))
           AND (SELECT COUNT(*) FROM tasks held WHERE ${HELD} AND held.assigneeAgentId = ?)
             < (SELECT MAX(s.maxConcurrent) FROM sessions s WHERE s.sessionId = ? AND s.agentId = ?)
         ORDER BY createdAt, rowid LIMIT 1`,
      )
      .get(
        agentId,
        opts.settled ? now - FRESH_MS : now,
        ...here,
        agentId,
        now,
        agentId,
        sessionId,
        now,
        now,
        agentId,
        sessionId,
        agentId,
      );
    return row && String(row.id);
  }

  prune(): void {
    this.write();
    this.db.exec(
      `DELETE FROM window_offers WHERE taskId NOT IN (SELECT id FROM tasks WHERE status = 'open')
         OR sessionId NOT IN (SELECT sessionId FROM sessions)`,
    );
  }
}
