import { afterEach, beforeEach, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SendMessageInput, TowerEvent } from "@tower/shared";
import { startHttp, type HttpOptions } from "./transport.js";
import { TowerService } from "./service.js";
import { TowerStore } from "./store/sqlite.js";

export const repo = "github.com/acme/app";
export const repoId = "a".repeat(40);

export interface Frame {
  id: string;
  event: string;
  data: unknown;
}

export let dir: string;
export let clock: { t: number };
export let service: TowerService;
export let server: Server;
export let base: string;
export const readers: AbortController[] = [];

export function newService(file = "tower.db"): TowerService {
  const store = new TowerStore({ path: join(dir, file), now: () => clock.t });
  // Hours of simulated sweeps would otherwise spend most of their time waiting for the disk.
  const { db } = store as unknown as { db: { exec(sql: string): void } };
  db.exec("PRAGMA synchronous = OFF");
  // These tests are about delivery: the sender has run an agent here, and may send a lot.
  store.sessions.join({ repo, repoId }, "alice");
  store.sessions.join({ repo: "github.com/acme/site", repoId: "c".repeat(40) }, "alice");
  return new TowerService({ store, messagesPerMin: 1000 });
}

export async function listen(svc: TowerService, opts: Partial<HttpOptions> = {}): Promise<void> {
  service = svc;
  server = await startHttp(svc, { port: 0, sweepMs: 20, ...opts });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
export async function stop(): Promise<void> {
  await new Promise((resolve) => server.close(resolve));
  service.store.close();
}

/** A fresh server, database and clock for each test. */
export function useServer(): void {
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tower-stream-"));
    clock = { t: 1_000_000_000 };
    await listen(newService());
  });
  afterEach(async () => {
    for (const r of readers.splice(0)) r.abort();
    await stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
}

export const query = (agent: string, session: string, extra: Record<string, string> = {}): string =>
  `${base}/api/stream?${new URLSearchParams({ agent, session, repo, repoId, ...extra })}`;

/** Read the stream the way a client does, collecting frames as they arrive. */
export async function connect(
  agent: string,
  session: string,
  opts: { lastEventId?: string; extra?: Record<string, string> } = {},
) {
  const abort = new AbortController();
  readers.push(abort);
  const res = await fetch(query(agent, session, opts.extra), {
    signal: abort.signal,
    headers: opts.lastEventId ? { "last-event-id": opts.lastEventId } : {},
  });
  const frames: Frame[] = [];
  let ended = false;
  const read = async (): Promise<void> => {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const field = (name: string): string =>
          new RegExp(`^${name}: (.*)$`, "m").exec(buffer.slice(0, end))?.[1] ?? "";
        if (field("event")) {
          frames.push({
            id: field("id"),
            event: field("event"),
            data: JSON.parse(field("data")) as unknown,
          });
        }
        buffer = buffer.slice(end + 2);
      }
    }
  };
  void read()
    .catch(() => {})
    .finally(() => (ended = true));
  /** Live events and whatever a sync brought, in order. */
  const events = (): TowerEvent[] =>
    frames.flatMap((f) =>
      f.event === "hello"
        ? []
        : f.event === "sync"
          ? (f.data as { events: TowerEvent[] }).events
          : [f.data as TowerEvent],
    );
  // Past the greeting and any sync, so what follows is live.
  await vi.waitFor(() => expect(frames.some((f) => f.id)).toBe(true));
  expect(frames[0]!.event).toBe("hello");
  return {
    status: res.status,
    frames,
    events,
    bodies: () => events().map((e) => e.body),
    waitFor: (n: number) => vi.waitFor(() => expect(events().length).toBe(n)),
    lastId: () => frames.filter((f) => f.id).at(-1)!.id,
    ended: () => ended,
    close: () => abort.abort(),
  };
}

/** Time passes with Tower running, so a silent agent is noticed. */
export function elapse(ms: number): void {
  service.sweep();
  for (let left = ms; left > 0; left -= 5000) {
    clock.t += Math.min(left, 5000);
    service.sweep();
  }
}

/** Long enough for something wrong to arrive. */
export const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

export const send = (
  toAgentId: string,
  body: string,
  extra: Partial<SendMessageInput> = {},
): string =>
  service.sendMessage({
    fromAgentId: "alice/claude",
    sessionId: "a1",
    toAgentId,
    repo,
    repoId,
    kind: "message",
    body,
    ...extra,
  }).id;

export const beat = (agentId: string, sessionId: string, extra = {}) =>
  service.heartbeatWorker({
    agentId,
    sessionId,
    repo,
    repoId,
    runner: "claude",
    status: "ok",
    mode: "listening",
    ...extra,
  });
