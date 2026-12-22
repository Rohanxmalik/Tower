import type { Request, Response } from "express";
import { StreamQuery, TOWER_VERSION, type StreamPage, type TowerEvent } from "@tower/shared";
import type { TowerService } from "./service.js";
import type { Audience } from "./store/events.js";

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
 * `GET /api/stream`: messages, offers and news for one agent, as they happen.
 *
 * Server-sent events rather than a WebSocket, because they are a plain HTTP response:
 * the same token, the same proxies, and `Last-Event-ID` for picking up after a drop.
 * With `poll=1` the same events come back as JSON, for networks that hold a stream back.
 */
export function createStreamHub(service: TowerService, opts: StreamOptions = {}): StreamHub {
  const { events } = service.store;
  const maxStreams = opts.maxStreams ?? MAX_STREAMS;
  const open = new Map<string, () => void>();
  let anonymous = 0;

  const page = (to: Audience, lastEventId: string | undefined): StreamPage => {
    const from = events.position(lastEventId);
    if (from === null) {
      // The position first: something added in between is then sent twice, not never.
      const seq = events.latest();
      return { id: events.id(seq), reset: true, events: service.store.waitingFor(to) };
    }
    const found: TowerEvent[] = [];
    let seq = from;
    for (let more = true; more;) {
      const batch = service.store.eventsAfter(seq, to);
      found.push(...batch.events.map((e) => e.event));
      ({ seq, more } = batch);
    }
    return { id: events.id(seq), reset: false, events: found };
  };

  const stream = (to: Audience, lastEventId: string | undefined, res: Response): void => {
    const key = to.sessionId ? `${to.agentId} ${to.sessionId}` : `#${anonymous++}`;
    open.get(key)?.(); // the same window again: its old connection is dead or dying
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
    const write = (event: string, data: unknown, id?: string): void => {
      const frame = `${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      full = !res.write(frame);
    };

    const resumed = events.position(lastEventId);
    let seq = resumed ?? events.latest();
    // No id on this one when a sync follows: a client that got only this far must come
    // back as new, or it would skip everything that was waiting.
    write("hello", { version: TOWER_VERSION }, resumed === null ? undefined : events.id(resumed));
    if (resumed === null) {
      write("sync", { events: service.store.waitingFor(to) }, events.id(seq));
    }

    const pump = (): void => {
      for (let more = true; more && !full;) {
        const batch = service.store.eventsAfter(seq, to);
        for (const { seq: at, event } of batch.events) {
          write(event.type, event, events.id(at));
          seq = at;
          if (full) return; // carries on from here once drained
        }
        ({ seq, more } = batch);
      }
    };
    const stopListening = events.onNew(pump);
    res.on("drain", () => {
      full = false;
      pump();
    });
    const keepalive = setInterval(() => {
      if (!full) res.write(": keepalive\n\n");
    }, opts.keepaliveMs ?? KEEPALIVE_MS);
    keepalive.unref();

    const close = (): void => {
      if (open.get(key) === close) open.delete(key);
      stopListening();
      clearInterval(keepalive);
      res.end();
    };
    open.set(key, close);
    res.on("close", close);
    pump();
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
      if (poll) res.json(page(to, lastEventId));
      else stream(to, lastEventId, res);
    },
    closeAll() {
      for (const close of [...open.values()]) close();
    },
  };
}
