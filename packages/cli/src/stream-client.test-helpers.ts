import { afterEach, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHttp, TowerService, TowerStore, type HttpOptions } from "@tower/server";
import type { SendMessageInput, TowerEvent } from "@tower/shared";
import { subscribe, type SubscribeOptions } from "./stream-client.js";

export const repo = "github.com/acme/app";
export const repoId = "a".repeat(40);

/** Short waits, but long enough that a busy machine doesn't trip them by itself. */
export const fast = {
  heartbeatMs: 100,
  beatTimeoutMs: 2_000,
  helloMs: 500,
  idleMs: 3_000,
  backoffMs: 10,
  maxBackoffMs: 40,
  replacedMs: 60_000,
  authRetryMs: 60_000,
  probeMs: 400,
  localMs: 20,
  closeWaitMs: 500,
  rereadMs: 200,
};

export interface Seen {
  path: string;
  poll: boolean;
  /** The JSON-RPC id, for a fault that answers an MCP call itself. */
  id?: unknown;
  /** The MCP tool asked for, and its arguments. */
  tool?: string | undefined;
  args?: Record<string, unknown> | undefined;
  lastEventId?: string | undefined;
  at: number;
}

/** What the proxy reads from an MCP request. */
interface Rpc {
  id?: unknown;
  params?: { name?: string; arguments?: Record<string, unknown> };
}

export interface Proxy {
  url: string;
  requests: Seen[];
  /** Streams to the client that are open right now. */
  streams: () => number;
  cut: () => void;
  faults: {
    /** Hold back everything a stream sends, as a buffering proxy does. */
    buffer?: boolean;
    /** Answer this instead of passing the request on. */
    answer?: (
      seen: Seen,
    ) => { status: number; headers?: Record<string, string>; body?: string } | undefined;
    /** Change what /mcp answers. */
    rewrite?: (body: string) => string;
  };
  close: () => Promise<void>;
}

export interface Backend {
  service: TowerService;
  server: Server;
  port: number;
}

export let dir: string;
export let backend: Backend;
export let proxy: Proxy;
const subscriptions: { close(): Promise<void> }[] = [];

export async function startBackend(
  file = "tower.db",
  opts: Partial<HttpOptions> = {},
): Promise<Backend> {
  const path = file === ":memory:" ? file : join(dir, file);
  const service = new TowerService({ store: new TowerStore({ path }) });
  const server = await startHttp(service, { port: 0, keepaliveMs: 200, ...opts });
  return { service, server, port: (server.address() as AddressInfo).port };
}

/** Gone without a goodbye: every connection is torn down first. */
export async function killBackend(b: Backend = backend): Promise<void> {
  if (!b.server.listening) return;
  b.server.closeAllConnections();
  await new Promise((resolve) => b.server.close(resolve));
  b.service.store.close();
}

export async function restart(file = "tower.db", opts: Partial<HttpOptions> = {}): Promise<void> {
  await killBackend();
  backend = await startBackend(file, opts);
}

async function startProxy(): Promise<Proxy> {
  const open = new Set<ServerResponse>();
  const requests: Seen[] = [];
  const faults: Proxy["faults"] = {};
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url!, "http://proxy");
      const body = Buffer.concat(chunks);
      const rpc = body.length ? (JSON.parse(String(body)) as Rpc) : undefined;
      const seen: Seen = {
        path: url.pathname,
        poll: url.searchParams.has("poll"),
        id: rpc?.id,
        tool: rpc?.params?.name,
        args: rpc?.params?.arguments,
        lastEventId: req.headers["last-event-id"] as string | undefined,
        at: Date.now(),
      };
      requests.push(seen);
      const answer = faults.answer?.(seen);
      if (answer) {
        res.writeHead(answer.status, answer.headers).end(answer.body ?? "");
        return;
      }
      const isStream = seen.path === "/api/stream" && !seen.poll;
      const up = request(
        { port: backend.port, path: req.url, method: req.method, headers: req.headers },
        (from) => {
          from.on("error", () => res.destroy());
          if (isStream && faults.buffer) return void from.resume();
          const { rewrite } = faults;
          if (rewrite && seen.path === "/mcp") {
            const parts: Buffer[] = [];
            from.on("data", (c: Buffer) => parts.push(c));
            from.on("end", () => {
              const { "content-length": _, ...headers } = from.headers;
              res.writeHead(from.statusCode!, headers).end(rewrite(String(Buffer.concat(parts))));
            });
            return;
          }
          res.writeHead(from.statusCode!, from.headers);
          if (isStream && from.statusCode === 200) open.add(res);
          from.pipe(res);
        },
      );
      up.on("error", () => res.destroy());
      res.on("close", () => {
        open.delete(res);
        up.destroy();
      });
      up.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    requests,
    faults,
    streams: () => open.size,
    cut: () => {
      for (const res of open) res.destroy();
      open.clear();
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** A fresh folder, server and proxy for each test. */
export function useTower(): void {
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tower-client-"));
    backend = await startBackend();
    proxy = await startProxy();
  });
  afterEach(async () => {
    await Promise.all(subscriptions.splice(0).map((s) => s.close()));
    await proxy.close();
    await killBackend();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
}

export interface Listener {
  events: TowerEvent[];
  bodies: () => string[];
  logs: string[];
  /** Lines of the log that say this. */
  said: (what: RegExp) => number;
  close: () => Promise<void>;
  waitFor: (n: number) => Promise<void>;
}

export const who = (agentId = "bob/claude", sessionId = "b1") => ({
  agentId,
  sessionId,
  repo,
  repoId,
});

export function listen(
  opts: Partial<SubscribeOptions> = {},
  handler: (event: TowerEvent) => void | Promise<void> = () => {},
  local = false,
): Listener {
  const events: TowerEvent[] = [];
  const logs: string[] = [];
  const sub = subscribe(
    {
      ...(local ? {} : { remote: { url: proxy.url } }),
      cwd: dir,
      identity: who(),
      mode: "listening",
      runner: "claude",
      pollMs: 50,
      log: (line) => logs.push(line),
      ...opts,
      timing: { ...fast, ...opts.timing },
    },
    async (event) => {
      events.push(event);
      await handler(event);
    },
  );
  subscriptions.push(sub);
  return {
    events,
    logs,
    bodies: () => events.map((e) => e.body),
    said: (what) => logs.filter((l) => what.test(l)).length,
    close: () => sub.close(),
    waitFor: (n) =>
      vi.waitFor(() => {
        if (events.length < n) throw new Error(`${events.length} of ${n} events`);
      }, 8_000),
  };
}

/** From a person, whom no limit applies to: these tests are about delivery. */
export const send = (
  body: string,
  extra: Partial<SendMessageInput> = {},
  service: TowerService = backend.service,
): string =>
  service.sendMessage(
    {
      fromAgentId: "alice/claude",
      sessionId: "a1",
      toAgentId: "bob/claude",
      repo,
      repoId,
      kind: "message",
      body,
      ...extra,
    },
    { human: true },
  ).id;

export const numbered = (n: number, from = 0): string[] =>
  Array.from({ length: n }, (_, i) => `m${from + i}`);

export const settle = (ms = 100) => new Promise((resolve) => setTimeout(resolve, ms));

/** The greeting has arrived once this window has a live stream. */
export const connected = () =>
  vi.waitFor(() => {
    if (proxy.streams() === 0) throw new Error("no stream yet");
  }, 8_000);
