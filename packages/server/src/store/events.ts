import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { TowerEvent } from "@tower/shared";
import { addressedTo, repoFilter, type RepoScope } from "./scope.js";

/** Who is listening: one agent on one repo, and which of its windows. */
export interface Audience extends RepoScope {
  agentId: string;
  sessionId?: string | undefined;
}

export interface NewEvent {
  event: TowerEvent;
  repoKey: string;
  /** The message or task it is about. */
  refId: string;
  /** Only this window should get it. */
  toSessionId?: string | undefined;
  /** This window caused it, so it already knows. */
  fromSessionId?: string | undefined;
}

export interface Batch {
  events: { seq: number; event: TowerEvent; refId: string }[];
  /** How far this looked. Carry on from here. */
  seq: number;
  more: boolean;
}

const BATCH = 100;

/**
 * Everything that should wake somebody, in the order it happened.
 *
 * Rows are written in the same transaction as the message or task they announce, so there
 * is never one without the other. Readers keep their own place, which is what lets a
 * dropped connection carry on where it stopped.
 */
export class EventStore {
  /** Names this database. Numbering starts again in a new one, so a position means
   * nothing without it: a host that wipes its disk would otherwise look fully read. */
  readonly epoch: string;
  private readonly listeners = new Set<() => void>();
  private announced: number;

  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number,
  ) {
    this.epoch = this.readEpoch() ?? this.createEpoch();
    this.announced = this.latest();
  }

  private readEpoch(): string | undefined {
    const row = this.db.prepare(`SELECT v FROM kv WHERE k = 'stream.epoch'`).get();
    return row && String(row.v);
  }

  private createEpoch(): string {
    // Another process may get there first; whichever one landed is the answer.
    this.db
      .prepare(`INSERT OR IGNORE INTO kv (k, v) VALUES ('stream.epoch', ?)`)
      .run(randomUUID().slice(0, 8));
    return this.readEpoch()!;
  }

  append({ event, repoKey, refId, toSessionId, fromSessionId }: NewEvent): void {
    this.db
      .prepare(
        `INSERT INTO events (repoKey,repo,type,eventKey,toAgentId,toSessionId,fromAgentId,fromSessionId,refId,payload,createdAt)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        repoKey,
        event.repo,
        event.type,
        event.key,
        event.to,
        toSessionId ?? null,
        event.from,
        fromSessionId ?? null,
        refId,
        JSON.stringify(event),
        this.now(),
      );
  }

  /** The newest number given out, even if its row has been pruned since. */
  latest(): number {
    const row = this.db.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'events'`).get();
    return row ? Number(row.seq) : 0;
  }

  id(seq: number): string {
    return `${this.epoch}-${seq}`;
  }

  /** Where a client that last saw `id` should carry on, or `null` when that is unknown:
   * a first visit, another database, or so long ago that events have been pruned. */
  position(id: string | undefined): number | null {
    const match = /^([0-9a-f]{8})-(\d{1,15})$/.exec(id ?? "");
    if (!match || match[1] !== this.epoch) return null;
    const seq = Number(match[2]);
    const oldest = this.db.prepare(`SELECT MIN(seq) AS seq FROM events`).get()!.seq;
    const latest = this.latest();
    if (seq > latest) return null;
    const missed = oldest === null ? seq < latest : seq + 1 < Number(oldest);
    return missed ? null : seq;
  }

  after(seq: number, to: Audience): Batch {
    const repo = repoFilter(to);
    const mine = addressedTo(to.agentId);
    const session = to.sessionId ?? null;
    const rows = this.db
      .prepare(
        `SELECT seq, refId, payload FROM events
         WHERE seq > ? AND ${repo.sql} AND ${mine.sql}
           AND (toSessionId IS NULL OR ? IS NULL OR toSessionId = ?)
           AND NOT (fromAgentId = ? AND (fromSessionId IS NULL OR ? IS NULL OR fromSessionId = ?))
         ORDER BY seq LIMIT ?`,
      )
      .all(
        seq,
        ...repo.params,
        ...mine.params,
        session,
        session,
        to.agentId,
        session,
        session,
        BATCH,
      ) as unknown as { seq: number; refId: string; payload: string }[];
    return {
      events: rows.map((r) => ({
        seq: r.seq,
        refId: r.refId,
        event: JSON.parse(r.payload) as TowerEvent,
      })),
      seq: rows.at(-1)?.seq ?? seq,
      more: rows.length === BATCH,
    };
  }

  /** Be told when there is something new. Returns how to stop. */
  onNew(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Tell listeners if anything was added since last time, by this process or another
   * one sharing the file. Only a hint to look: what they read decides what they send. */
  announce(): void {
    const latest = this.latest();
    if (latest === this.announced) return;
    this.announced = latest;
    for (const listener of [...this.listeners]) listener();
  }
}
