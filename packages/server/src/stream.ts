import type { Request, Response } from "express";
import {
  StreamQuery,
  TOWER_VERSION,
  resolveRepoKey,
  type StreamPage,
  type TowerEvent,
} from "@tower/shared";
import type { TowerService } from "./service.js";
import type { Audience, StoredEvent } from "./store/events.js";

export interface StreamOptions {
  /** Each one holds a socket open, and a small host has only so many. */
  maxStreams?: number | undefined;
  /** Proxies cut a connection that stays silent for long. */
  keepaliveMs?: number | undefined;
}

const MAX_STREAMS = 200;
const KEEPALIVE_MS = 25_000;

export interface StreamHub {
  handle(req: Request, res: Response): void;
  /** An open stream never ends by itself, so a server that waits for them never stops. */
  closeAll(): void;
}

/**
 * What is new for one agent since `lastEventId`, or everything that waits for it when
 * that says nothing. A local client reads the database with this, as polling does.
 */
export function readPage(
  service: TowerService,
  to: Audience,
  lastEventId: string | undefined,
): StreamPage {
  const { events } = service.store;
  const from = events.position(lastEventId);
  if (from === null) {
    // The position first: something added in between is then sent twice, not never.
    const seq = events.latest();
    return { id: events.id(seq), reset: true, events: service.store.waitingFor(to) };
  }
  const batch = service.store.eventsAfter(from, to);
  return {
    id: events.id(batch.seq),
    reset: false,
    events: batch.events.map((e) => JSON.parse(e.payload) as TowerEvent),
    ...(batch.more ? { more: true } : {}),
  };
}

/**
 * `GET /api/stream`: messages, offers and news for one agent, as they happen.
 *
 * Server-sent events rather than a WebSocket, because they are a plain HTTP response:
 * the same token, the same proxies, and `Last-Event-ID` for picking up after a drop.
 * With `poll=1` the same events come back as JSON, for networks that hold a stream back.
 */
export function createStreamHub(service: TowerService, opts: StreamOptions = {}): StreamHub {
  const { events } = service.store;
  const maxStreams = opts.maxStreams ?? MAX_STREAMS;
  const open = new Map<string, (why?: "replaced") => void>();
  let anonymous = 0;

  const stream = (to: Audience, lastEventId: string | undefined, res: Response): void => {
    // One per window and repo: an agent may work on two repos in one session.
    const repoKey = resolveRepoKey(to.repoId, to.repo, to.projectId);
    const key = to.sessionId ? `${to.agentId} ${to.sessionId} ${repoKey}` : `#${anonymous++}`;
    open.get(key)?.("replaced"); // its old connection is dead or dying
    if (open.size >= maxStreams) {
      res.status(503).set("retry-after", "30").json({ error: "too many open streams" });
      return;
    }
    res.status(200).set({
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no", // nginx would otherwise hold events back
    });

    let full = false; // the client is reading slower than we write
    let closed = false;
    const write = (event: string, json: string, id?: string): void => {
      full = !res.write(`${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${json}\n\n`);
    };

    const resumed = events.position(lastEventId);
    let seq = resumed ?? events.latest();
    // No id on this one when a sync follows: a client that got only this far must come
    // back as new, or it would skip everything that was waiting.
    const hello = JSON.stringify({ version: TOWER_VERSION });
    write("hello", hello, resumed === null ? undefined : events.id(resumed));
    if (resumed === null) {
      const waiting = JSON.stringify({ events: service.store.waitingFor(to) });
      write("sync", waiting, events.id(seq));
    }

    // Read already, for when the client is ready again, and whether there was more to read.
    // Both outlive a call: the socket may fill up at any point in between.
    let unsent: StoredEvent[] = [];
    let more = false;
    const pump = (): void => {
      if (closed || full) return;
      if (unsent.length === 0) {
        const batch = service.store.eventsAfter(seq, to);
        unsent = batch.events;
        ({ seq, more } = batch);
      }
      while (unsent.length > 0 && !full) {
        const next = unsent.shift()!;
        write(next.type, next.payload, events.id(next.seq));
      }
      // Let everyone else have a turn before the next batch.
      if (more && !full) setImmediate(safely);
    };
    /** From a timer or a socket there is no caller to catch an error, and one that gets
     * away takes the whole server down. */
    const safely = (): void => {
      try {
        pump();
      } catch (err) {
        process.stderr.write(`Tower: a stream stopped — ${String(err)}\n`);
        close(); // the client comes back and carries on from its last event
      }
    };
    const stopListening = events.onNew(safely);
    res.on("drain", () => {
      full = false;
      // A turn for the others here too: with big messages every one of them drains.
      setImmediate(safely);
    });
    const keepalive = setInterval(() => {
      if (!full) res.write(": keepalive\n\n");
    }, opts.keepaliveMs ?? KEEPALIVE_MS);
    keepalive.unref();

    const close = (why?: "replaced"): void => {
      if (closed) return;
      closed = true;
      if (open.get(key) === close) open.delete(key);
      stopListening();
      clearInterval(keepalive);
      // Said out loud, so two clients with one session don't push each other out for ever.
      if (why) res.write(`event: ${why}\ndata: {}\n\n`);
      res.end();
    };
    open.set(key, close);
    res.on("close", () => close());
    safely();
  };

  return {
    handle(req, res) {
      const query = StreamQuery.safeParse(req.query);
      if (!query.success) {
        res.status(400).json({ error: "agent and repo are required" });
        return;
      }
      const { agent, session, poll, ...scope } = query.data;
      const to: Audience = { ...scope, agentId: agent, sessionId: session };
      const lastEventId = req.header("last-event-id");
      if (poll) res.json(readPage(service, to, lastEventId));
      else stream(to, lastEventId, res);
    },
    closeAll() {
      for (const close of [...open.values()]) close();
    },
  };
}
