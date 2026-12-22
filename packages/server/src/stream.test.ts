import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SendMessageInput, TowerEvent } from "@tower/shared";
import { startHttp, type HttpOptions } from "./transport.js";
import { TowerService } from "./service.js";
import { TowerStore } from "./store/sqlite.js";

const repo = "github.com/acme/app";
const repoId = "a".repeat(40);

interface Frame {
  id: string;
  event: string;
  data: unknown;
}

let dir: string;
let clock: { t: number };
let service: TowerService;
let server: Server;
let base: string;
const readers: AbortController[] = [];

const newService = (file = "tower.db"): TowerService =>
  new TowerService({ store: new TowerStore({ path: join(dir, file), now: () => clock.t }) });

async function listen(svc: TowerService, opts: Partial<HttpOptions> = {}): Promise<void> {
  service = svc;
  server = await startHttp(svc, { port: 0, sweepMs: 20, ...opts });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function stop(): Promise<void> {
  await new Promise((resolve) => server.close(resolve));
  service.store.close();
}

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

const query = (agent: string, session: string, extra: Record<string, string> = {}): string =>
  `${base}/api/stream?${new URLSearchParams({ agent, session, repo, repoId, ...extra })}`;

/** Read the stream the way a client does, collecting frames as they arrive. */
async function connect(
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
function elapse(ms: number): void {
  service.sweep();
  for (let left = ms; left > 0; left -= 5000) {
    clock.t += Math.min(left, 5000);
    service.sweep();
  }
}

/** Long enough for something wrong to arrive. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

const send = (toAgentId: string, body: string, extra: Partial<SendMessageInput> = {}): string =>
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

const beat = (agentId: string, sessionId: string, extra = {}) =>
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

describe("GET /api/stream — who may connect", () => {
  it("401 with a bad token", async () => {
    await stop();
    await listen(newService(), { token: "right" });
    const get = (token?: string) =>
      fetch(query("bob/claude", "b1"), {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
    expect((await get("wrong")).status).toBe(401);
    expect((await get()).status).toBe(401);
    const ok = await get("right");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toContain("text/event-stream");
    await ok.body!.cancel();
  });

  it("400 when it doesn't say who is asking, or about which repo", async () => {
    expect((await fetch(`${base}/api/stream?agent=bob/claude`)).status).toBe(400);
    expect((await fetch(`${base}/api/stream?repo=${repo}`)).status).toBe(400);
  });

  it("503 beyond the limit, and a reconnect replaces its own old stream", async () => {
    await stop();
    await listen(newService(), { maxStreams: 2 });
    const first = await connect("bob/claude", "b1");
    await connect("carol/claude", "c1");
    const again = await connect("bob/claude", "b1");
    expect(again.status).toBe(200);
    await vi.waitFor(() => expect(first.ended()).toBe(true));
    expect((await fetch(query("dana/claude", "d1"))).status).toBe(503);
  });
});

describe("GET /api/stream — what arrives", () => {
  it("a message, an offer, a result and a freed claim, each as its own type", async () => {
    beat("bob/claude", "b1");
    const bob = await connect("bob/claude", "b1");
    const alice = await connect("alice/claude", "a1");
    const question = send("bob/claude", "is this yours?", { expectsReply: true });
    const task = send("bob", "fix login", { kind: "task", files: ["src/auth.ts"] });
    await bob.waitFor(2);
    expect(bob.events()[0]).toMatchObject({
      type: "message",
      from: "alice/claude",
      messageId: question,
      expectsReply: true,
    });
    expect(bob.events()[1]).toMatchObject({
      type: "task_offered",
      taskId: task,
      files: ["src/auth.ts"],
    });

    service.acceptTask({ taskId: task, agentId: "bob/claude", sessionId: "b1" });
    service.completeTask({
      taskId: task,
      agentId: "bob/claude",
      sessionId: "b1",
      success: true,
      result: "done",
    });
    await alice.waitFor(1);
    expect(alice.events()[0]).toMatchObject({ type: "task_update", taskId: task });

    const claim = { repo, repoId, branch: "main", files: ["x.ts"], symbols: [], purpose: "" };
    const held = service.claimIntent({ ...claim, agentId: "alice/claude", sessionId: "a1" });
    service.claimIntent({ ...claim, agentId: "bob/claude", sessionId: "b1" });
    service.releaseClaim({ claimId: held.claimId! });
    await bob.waitFor(3);
    expect(bob.events()[2]!.type).toBe("claim_freed");
  });

  it("arrives at once, not when some timer next comes round", async () => {
    await stop();
    await listen(newService(), { sweepMs: 60_000 });
    const bob = await connect("bob/claude", "b1");
    const sent = Date.now();
    send("bob", "now");
    await bob.waitFor(1);
    expect(Date.now() - sent).toBeLessThan(500);
  });

  it("only what is addressed to that agent, person or session, and never its own", async () => {
    beat("bob/claude", "b1");
    beat("bob/claude", "b2");
    const b1 = await connect("bob/claude", "b1");
    const b2 = await connect("bob/claude", "b2");
    const carol = await connect("carol/claude", "c1");
    send("bob/claude", "to the agent");
    send("bob", "to the person");
    send("bob/codex", "to his other agent");
    send("*", "to everyone");
    send("bob", "from my other window", { fromAgentId: "bob/claude", sessionId: "b1" });
    send("bob/claude", "elsewhere", { repo: "github.com/other/app", repoId: "b".repeat(40) });
    await b2.waitFor(4);
    await settle();
    expect(b1.bodies()).toEqual(["to the agent", "to the person", "to everyone"]);
    expect(b2.bodies()).toEqual([...b1.bodies(), "from my other window"]);
    expect(carol.bodies()).toEqual(["to everyone"]);
  });

  it("reaches a repo filed under its name as well as its id", async () => {
    const bob = await connect("bob/claude", "b1");
    service.createTask({ repo, body: "from the board", fromAgentId: "board", toAgentId: "bob" });
    await bob.waitFor(1);
  });

  it("an expired claim sends claim_freed without anyone calling Tower", async () => {
    const claim = { repo, repoId, branch: "main", files: ["x.ts"], symbols: [], purpose: "" };
    service.claimIntent({ ...claim, agentId: "alice/claude", sessionId: "a1" });
    service.claimIntent({ ...claim, agentId: "bob/claude", sessionId: "b1" });
    const bob = await connect("bob/claude", "b1");
    clock.t += 16 * 60_000; // no sweep from here: the server's own timer has to do it
    await bob.waitFor(1);
    expect(bob.events()[0]!.type).toBe("claim_freed");
  });

  it("notices what another process wrote to the same file", async () => {
    const bob = await connect("bob/claude", "b1");
    const other = newService();
    other.sendMessage({
      fromAgentId: "alice/claude",
      toAgentId: "bob",
      repo,
      kind: "message",
      body: "from the CLI",
    });
    other.store.close();
    await bob.waitFor(1);
  });
});

describe("GET /api/stream — losing and finding the connection", () => {
  it("events during a disconnect arrive once each, in order, after reconnecting", async () => {
    const before = await connect("bob/claude", "b1");
    send("bob", "one");
    await before.waitFor(1);
    before.close();
    for (const body of ["two", "three", "four"]) send("bob", body);
    const after = await connect("bob/claude", "b1", { lastEventId: before.lastId() });
    await after.waitFor(3);
    send("bob", "five");
    await after.waitFor(4);
    await settle();
    expect(after.bodies()).toEqual(["two", "three", "four", "five"]);
    expect(after.frames.some((f) => f.event === "sync")).toBe(false);
  });

  it("restarting the server on the same database loses and repeats nothing", async () => {
    const before = await connect("bob/claude", "b1");
    send("bob", "one");
    await before.waitFor(1);
    const lastEventId = before.lastId();
    send("bob", "two");
    await stop();
    await listen(newService());
    send("bob", "three");
    const after = await connect("bob/claude", "b1", { lastEventId });
    await after.waitFor(2);
    await settle();
    expect(after.bodies()).toEqual(["two", "three"]);
  });

  it("a different database id triggers sync, even when its numbers look right", async () => {
    const before = await connect("bob/claude", "b1");
    send("bob", "old world");
    await before.waitFor(1);
    const lastEventId = before.lastId();
    await stop();
    await listen(newService("wiped.db"));
    send("bob", "sent while bob was away");
    const after = await connect("bob/claude", "b1", { lastEventId });
    await after.waitFor(1);
    // The greeting has no id: a client cut off right after it must come back as new, or
    // it would skip everything the sync was about to bring.
    expect(after.frames.map((f) => [f.event, f.id !== ""])).toEqual([
      ["hello", false],
      ["sync", true],
    ]);
    expect(after.bodies()).toEqual(["sent while bob was away"]);
  });

  it("a first connection gets what is waiting: unread mail and tasks open to it", async () => {
    beat("bob/claude", "b1");
    send("bob", "already read");
    service.fetchMessages({ agentId: "bob/claude", unreadOnly: true });
    send("bob", "unread");
    const mine = send("bob", "open task", { kind: "task" });
    const gone = send("bob", "taken task", { kind: "task" });
    service.acceptTask({ taskId: gone, agentId: "bob/codex", sessionId: "x" });
    send("carol", "not bob's", { kind: "task" });
    const bob = await connect("bob/claude", "b1");
    await bob.waitFor(2);
    expect(bob.bodies()).toEqual(["unread", "open task"]);
    expect(bob.events()[1]!.taskId).toBe(mine);
    send("bob", "live");
    await bob.waitFor(3);
    // Looking is not reading: that is for the client to say.
    expect(service.pending({ agentId: "bob/claude" }).unreadMessages).toBeGreaterThan(0);
  });

  it("poll=1 returns the same events as JSON, and picks up where it left off", async () => {
    send("bob", "one");
    const poll = async (after?: string) =>
      (await (
        await fetch(query("bob/claude", "b1", { poll: "1" }), {
          headers: after ? { "last-event-id": after } : {},
        })
      ).json()) as { id: string; reset: boolean; events: TowerEvent[] };
    const first = await poll();
    expect(first.reset).toBe(true);
    expect(first.events.map((e) => e.body)).toEqual(["one"]);
    send("bob", "two");
    const second = await poll(first.id);
    expect(second.reset).toBe(false);
    expect(second.events.map((e) => e.body)).toEqual(["two"]);
    expect((await poll(second.id)).events).toEqual([]);
  });

  it("closing the server doesn't wait for open streams", async () => {
    await connect("bob/claude", "b1");
    const started = Date.now();
    await stop();
    expect(Date.now() - started).toBeLessThan(1000);
    await listen(newService());
  });

  it("sends a comment now and then so proxies keep the connection open", async () => {
    await stop();
    await listen(newService(), { keepaliveMs: 20 });
    const res = await fetch(query("bob/claude", "b1"));
    const reader = res.body!.getReader();
    let text = "";
    while (!text.includes(": keepalive")) {
      text += new TextDecoder().decode((await reader.read()).value);
    }
    await reader.cancel();
  });
});

describe("GET /api/stream — offers", () => {
  const accept = (taskId: string, agentId: string, sessionId: string) =>
    service.acceptTask({ taskId, agentId, sessionId });

  it("doesn't replay an offer somebody has already taken", async () => {
    const bob = await connect("bob/claude", "b1");
    const lastEventId = bob.lastId();
    bob.close();
    const taken = send("*", "taken", { kind: "task" });
    accept(taken, "carol/claude", "c1");
    send("*", "still open", { kind: "task" });
    const back = await connect("bob/claude", "b1", { lastEventId });
    await back.waitFor(1);
    await settle();
    expect(back.bodies()).toEqual(["still open"]);
  });

  it("offers a task again when its holder vanished, and when a human approved it", async () => {
    beat("bob/claude", "b1");
    const bob = await connect("bob/claude", "b1");
    const id = send("bob", "x", { kind: "task" });
    await bob.waitFor(1);
    beat("bob/codex", "gone", { mode: "worker" });
    accept(id, "bob/codex", "gone");
    elapse(95_000);
    await bob.waitFor(2);
    service.requestApproval({ taskId: id, agentId: "bob/claude" });
    clock.t += 1;
    service.resolveApproval({ taskId: id, approved: true });
    await bob.waitFor(3);
    const keys = bob.events().map((e) => e.key);
    expect(new Set(keys).size).toBe(3);
  });

  it("an agent told to let someone else go first hears about it when the wait is over", async () => {
    beat("bob/claude", "b1");
    beat("carol/claude", "c1");
    service.claimIntent({
      agentId: "bob/claude",
      sessionId: "b1",
      repo,
      repoId,
      branch: "main",
      files: ["src/auth.ts"],
      symbols: [],
      purpose: "",
    });
    const bob = await connect("bob/claude", "b1");
    const carol = await connect("carol/claude", "c1");
    const id = send("*", "auth work", { kind: "task", files: ["src/auth.ts"] });
    await bob.waitFor(1);
    await settle();
    expect(carol.events()).toEqual([]);
    clock.t += 10_000;
    await carol.waitFor(1);
    expect(accept(id, "carol/claude", "c1").ok).toBe(true);
    await settle();
    expect(carol.events()).toHaveLength(1);
  });

  it("a full agent isn't woken for a broadcast, and is offered it once it is free", async () => {
    beat("bob/claude", "b1");
    const bob = await connect("bob/claude", "b1");
    const first = send("*", "first", { kind: "task" });
    await bob.waitFor(1);
    accept(first, "bob/claude", "b1");
    const second = send("*", "second", { kind: "task" });
    await settle();
    expect(bob.events()).toHaveLength(1);
    service.completeTask({
      taskId: first,
      agentId: "bob/claude",
      sessionId: "b1",
      success: true,
      result: "",
    });
    await bob.waitFor(2);
    expect(bob.events()[1]!.taskId).toBe(second);
    expect(accept(second, "bob/claude", "b1").ok).toBe(true);
  });

  it("a first connection is offered no more broadcasts than it may hold", async () => {
    beat("bob/claude", "b1", { maxConcurrent: 2 });
    for (const body of ["1", "2", "3"]) {
      send("*", body, { kind: "task" });
      clock.t += 1;
    }
    send("bob", "by name", { kind: "task" });
    const bob = await connect("bob/claude", "b1");
    await bob.waitFor(3);
    await settle();
    expect(bob.bodies()).toEqual(["1", "2", "by name"]);
  });
});

describe("one transaction", () => {
  const events = (): number => service.store.events.latest();

  it("if the message insert fails, no event exists, and the other way round", () => {
    const before = events();
    const db = (service.store as unknown as { db: { exec(sql: string): void } }).db;
    db.exec(
      "CREATE TRIGGER no_mail BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'no'); END",
    );
    expect(() => send("bob", "x")).toThrow();
    db.exec("DROP TRIGGER no_mail");
    expect(events()).toBe(before);

    db.exec("CREATE TRIGGER no_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'no'); END");
    expect(() => send("bob", "x", { kind: "task" })).toThrow();
    db.exec("DROP TRIGGER no_event");
    expect(service.listTasks({}).tasks).toEqual([]);
    expect(service.fetchMessages({ agentId: "bob", unreadOnly: true }).messages).toEqual([]);
  });

  it("a claim isn't released if telling the waiter fails", () => {
    const claim = { repo, repoId, branch: "main", files: ["x.ts"], symbols: [], purpose: "" };
    const held = service.claimIntent({ ...claim, agentId: "alice/claude" }).claimId!;
    service.claimIntent({ ...claim, agentId: "bob/claude" });
    const broken = vi.spyOn(service.store, "sendMessage").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    expect(() => service.releaseClaim({ claimId: held })).toThrow("disk full");
    expect(service.store.getClaim(held)?.status).toBe("active");
    broken.mockRestore();
    expect(service.releaseClaim({ claimId: held }).ok).toBe(true);
    expect(service.pending({ agentId: "bob/claude" }).unreadMessages).toBe(1);
  });
});
