import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { EventType, TowerEvent } from "@tower/shared";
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

/** `payload` is the event as JSON. It goes out as it was stored: a client catching up on
 * a lot of mail would otherwise keep the server busy taking it apart and putting it
 * together again. */
export interface StoredEvent {
  seq: number;
  type: EventType;
  key: string;
  refId: string;
  payload: string;
  /** 1 when it was meant for this one window. */
  byName: number;
}

export interface Batch {
  events: StoredEvent[];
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
    const latest = this.latest(); // before the query, so nothing can slip in between
    const repo = repoFilter(to);
    const mine = addressedTo(to.agentId);
    const session = to.sessionId ?? null;
    const events = this.db
      .prepare(
        // The last condition: what this window did itself is no news to it, and what an
        // agent says to everyone is meant for the others, not for its own windows. When it isn't
        // known which window did it, it counts as this one, except for an offer by name:
        // that is work somebody handed to their own agent. And of several offers of one
        // task only the newest: a client can't tell that they are the same.
        `SELECT seq, type, eventKey AS key, refId, payload, toSessionId IS NOT NULL AS byName
         FROM events
         WHERE seq > ? AND ${repo.sql} AND ${mine.sql}
           AND (toSessionId IS NULL OR ? IS NULL OR toSessionId = ?)
           AND (type = 'task_offered' OR NOT EXISTS (
             SELECT 1 FROM message_reads r WHERE r.messageId = events.refId AND r.agentId = ?))
           AND NOT (fromAgentId = ? AND CASE
             WHEN type <> 'task_offered' AND toAgentId = '*' THEN 1
             WHEN fromSessionId IS NOT NULL THEN ? IS NULL OR fromSessionId = ?
             ELSE type <> 'task_offered' OR toAgentId = '*' END)
           AND NOT (type = 'task_offered' AND EXISTS (
             SELECT 1 FROM events later
             WHERE later.refId = events.refId AND later.type = 'task_offered'
               AND later.seq > events.seq AND later.toAgentId IN (events.toAgentId, ?)
               AND (later.toSessionId IS NULL OR later.toSessionId = ?)))
         ORDER BY seq LIMIT ?`,
      )
      .all(
        seq,
        ...repo.params,
        ...mine.params,
        session,
        session,
        to.agentId,
        to.agentId,
        session,
        session,
        to.agentId,
        session,
        BATCH,
      ) as unknown as StoredEvent[];
    const more = events.length === BATCH;
    // Past everything that was for others too, or it would be read again every time.
    // Another process may have added some since `latest`, and they are in here as well.
    const last = events.at(-1)?.seq ?? seq;
    return { events, more, seq: more ? last : Math.max(last, latest) };
  }

  /** Forget old events, always from the start: a hole further on could not be noticed by
   * a client that resumes before it. */
  prune(cutoff: number): void {
    this.db
      .prepare(
        `DELETE FROM events WHERE seq < COALESCE(
           (SELECT MIN(seq) FROM events WHERE createdAt >= ?), (SELECT MAX(seq) + 1 FROM events))`,
      )
      .run(cutoff);
  }

  /** Be told when there is something new. Returns how to stop. */
  onNew(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Tell listeners if anything was added since last time, by this process or another one
   * sharing the file. Only a hint to look: what they read decides what they send.
   *
   * Runs right after somebody's message was stored, so nothing here may fail them: they
   * would send it again. A listener that breaks doesn't keep it from the others.
   */
  announce(): void {
    try {
      const latest = this.latest();
      if (latest === this.announced) return;
      this.announced = latest;
    } catch (err) {
      return complain(err); // still unannounced, so the next look picks it up
    }
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (err) {
        complain(err);
      }
    }
  }
}

function complain(err: unknown): void {
  process.stderr.write(`Tower: could not push new events — ${String(err)}\n`);
}
