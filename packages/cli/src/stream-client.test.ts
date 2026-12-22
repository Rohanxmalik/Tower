import { describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { TowerService, TowerStore } from "@tower/server";
import { DEFAULT_TIMING } from "./stream-client.js";
import {
  backend,
  connected,
  dir,
  killBackend,
  listen,
  numbered,
  proxy,
  restart,
  send,
  settle,
  useTower,
  who,
  type Seen,
  repo,
  repoId,
} from "./stream-client.test-helpers.js";

useTower();

/** A process of its own that writes one message into the database in the folder given. */
const SENDER = `
  import { TowerService, TowerStore } from "@tower/server";
  const path = process.argv[1] + "/tower.db";
  const service = new TowerService({ store: new TowerStore({ path }) });
  service.sendMessage({
    fromAgentId: "alice/claude", sessionId: "a1", toAgentId: "bob/claude", kind: "message",
    repo: "${repo}", repoId: "${repoId}", body: "from another process",
  }, { human: true });
  service.store.close();
  console.log("sent");
`;

const streamRequests = () => proxy.requests.filter((r) => r.path === "/api/stream" && !r.poll);
const polls = () => proxy.requests.filter((r) => r.poll);
const beats = () => proxy.requests.filter((r) => r.tool === "heartbeat_worker");

/** Start the client helper as a process of its own. */
function child(args: string[]) {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const proc = spawn(process.execPath, args, { cwd: root });
  const out = { text: "" };
  proc.stdout.on("data", (c) => (out.text += String(c)));
  proc.stderr.on("data", (c) => (out.text += String(c)));
  const exit = new Promise<number | null>((resolve) => proc.on("exit", resolve));
  return { out, exit, kill: () => proc.kill() };
}

describe("the stream", () => {
  it("reconnects with Last-Event-ID and delivers each event once", async () => {
    send("m0");
    const bob = listen();
    await bob.waitFor(1);
    await connected();
    send("m1");
    await bob.waitFor(2);
    proxy.cut();
    send("m2");
    await bob.waitFor(3);
    await settle();
    expect(bob.bodies()).toEqual(numbered(3));
    expect(streamRequests()[0]!.lastEventId).toBeUndefined();
    expect(streamRequests().at(-1)!.lastEventId).toMatch(/^[0-9a-f]{8}-\d+$/);
  });

  it("every event arrives once and in order while the connection is cut at random moments", async () => {
    await restart(":memory:"); // no disk to wait for: this is about the connection
    const bob = listen({}, async () => {
      if (Math.random() < 0.05) await settle(5);
    });
    let cuts = 0;
    let sent = 0;
    while (sent < 200 || cuts < 30) {
      if (sent < 200) for (let n = 0; n < 4; n++) send(`m${sent++}`);
      if (cuts < 30 && Math.random() < 0.7) {
        await connected();
        if (Math.random() < 0.5) await settle(Math.random() * 4);
        proxy.cut();
        cuts++;
      }
      await settle(Math.random() * 3);
    }
    await bob.waitFor(200);
    await settle();
    expect(cuts).toBe(30);
    expect(bob.bodies()).toEqual(numbered(200));
  });

  it("a server restart on the same database loses and repeats nothing; on a wiped database it starts over", async () => {
    const bob = listen();
    await connected();
    for (const body of numbered(3)) send(body);
    await bob.waitFor(3);
    await killBackend();
    // Another process writes to the file while no server runs.
    const offline = new TowerService({ store: new TowerStore({ path: join(dir, "tower.db") }) });
    for (const body of numbered(3, 3)) send(body, {}, offline);
    offline.store.close();
    await restart();
    await bob.waitFor(6);
    await settle();
    expect(bob.bodies()).toEqual(numbered(6));

    await restart("wiped.db");
    send("m6");
    await bob.waitFor(7);
    await settle();
    expect(bob.bodies()).toEqual(numbered(7));
  });

  it("an event whose handler fails is logged, and the next ones still arrive", async () => {
    const bob = listen({}, (e) => {
      if (e.body === "m0") throw new Error("no thanks");
    });
    send("m0");
    send("m1");
    await bob.waitFor(2);
    await connected();
    send("m2");
    await bob.waitFor(3);
    expect(bob.said(/no thanks/)).toBe(1);
  });

  it("an event that doesn't parse is logged and skipped, and its id still counts", async () => {
    const bob = listen();
    await connected();
    backend.service.store.events.append({
      event: {
        key: "bad",
        type: "message",
        from: "alice/claude",
        to: "bob/claude",
        repo,
        body: 7 as unknown as string,
        createdAt: 1,
      },
      repoKey: repoId,
      refId: "bad",
    });
    send("m0");
    await bob.waitFor(1);
    proxy.cut();
    send("m1");
    await bob.waitFor(2);
    expect(bob.bodies()).toEqual(["m0", "m1"]);
    expect(bob.said(/could not read/)).toBe(1);
  });

  it("a slow handler delays the next event but not the heartbeat", async () => {
    let release = () => {};
    const bob = listen({}, (e) =>
      e.body === "m0" ? new Promise<void>((resolve) => (release = resolve)) : undefined,
    );
    send("m0");
    send("m1");
    await bob.waitFor(1);
    const before = beats().length;
    await vi.waitFor(() => expect(beats().length).toBeGreaterThan(before + 2), 5_000);
    expect(bob.bodies()).toEqual(["m0"]);
    release();
    await bob.waitFor(2);
  });

  it("reconnecting beats first, so the session is listening before the stream opens", async () => {
    listen({ timing: { heartbeatMs: 60_000 } });
    await connected();
    expect(proxy.requests.findIndex((r) => r.tool === "heartbeat_worker")).toBeLessThan(
      proxy.requests.findIndex((r) => r.path === "/api/stream"),
    );
    await restart("wiped.db");
    await vi.waitFor(() => expect(streamRequests().length).toBeGreaterThan(1), 5_000);
    await connected();
    const all = proxy.requests;
    const last = all.lastIndexOf(streamRequests().at(-1)!);
    const previous = all.lastIndexOf(streamRequests().at(-2)!);
    expect(all.slice(previous, last).some((r) => r.tool === "heartbeat_worker")).toBe(true);
    expect(backend.service.store.sessions.list(60_000)).toMatchObject([
      { sessionId: "b1", mode: "listening" },
    ]);
  });

  it("sends the whole identity with the heartbeat, and a warning is logged once", async () => {
    backend.service.heartbeatWorker({
      agentId: "bob/claude",
      sessionId: "other",
      repo,
      repoId,
      runner: "claude",
      status: "ok",
      mode: "listening",
      personKey: "someone-else",
    });
    const bob = listen({
      identity: { ...who(), personKey: "me", legacyId: "Bob Builder", projectId: undefined },
      mode: "worker",
      maxConcurrent: 3,
      status: () => "low",
      timing: { heartbeatMs: 30 },
    });
    await vi.waitFor(() => expect(beats().length).toBeGreaterThan(3), 5_000);
    expect(beats()[0]!.args).toMatchObject({
      agentId: "bob/claude",
      sessionId: "b1",
      mode: "worker",
      runner: "claude",
      legacyId: "Bob Builder",
      personKey: "me",
      repo,
      repoId,
      maxConcurrent: 3,
      status: "low",
    });
    expect(bob.said(/different email/)).toBe(1);
  });

  it("a failing heartbeat is reported once until one succeeds again", async () => {
    let broken = true;
    proxy.faults.answer = (r) => (broken && r.path === "/mcp" ? { status: 500 } : undefined);
    const bob = listen({ timing: { heartbeatMs: 20 } });
    const failures = () => bob.said(/heartbeat failed/);
    await vi.waitFor(() => expect(proxy.requests.length).toBeGreaterThan(5), 5_000);
    expect(failures()).toBe(1);
    broken = false;
    await vi.waitFor(() => expect(beats().length).toBeGreaterThan(1), 5_000);
    broken = true;
    await vi.waitFor(() => expect(failures()).toBe(2), 5_000);
  });

  it("two clients with one session don't push each other out in a loop", async () => {
    const first = listen();
    await connected();
    const second = listen();
    await vi.waitFor(() => expect(first.said(/another connection/)).toBe(1), 5_000);
    await settle(300);
    expect(streamRequests()).toHaveLength(2);
    send("m0");
    await second.waitFor(1);
    expect(second.said(/another connection/)).toBe(0);
    expect(DEFAULT_TIMING.replacedMs).toBe(300_000);
  });

  it("a wrong token is reported once and tried again only after five minutes", async () => {
    await restart("tower.db", { token: "right-token-0123456789" });
    const bob = listen({
      remote: { url: proxy.url, token: "wrong" },
      timing: { authRetryMs: 500, heartbeatMs: 20 },
    });
    await vi.waitFor(() => expect(streamRequests()).toHaveLength(1), 5_000);
    await settle(250);
    expect(proxy.requests).toHaveLength(2); // the first heartbeat and the stream
    expect(bob.said(/unauthorized/)).toBe(1);
    await vi.waitFor(() => expect(streamRequests().length).toBeGreaterThan(1), 5_000);
    await settle();
    expect(proxy.requests.length).toBeLessThanOrEqual(4);
    expect(bob.said(/unauthorized/)).toBe(1);
    expect(DEFAULT_TIMING.authRetryMs).toBe(300_000);
  });

  it("honours retry-after", async () => {
    let busy = true;
    proxy.faults.answer = (r) => {
      if (!busy || r.path !== "/api/stream") return undefined;
      busy = false;
      return { status: 503, headers: { "retry-after": "1" } };
    };
    listen();
    await connected();
    const [first, second] = streamRequests();
    expect(second!.at - first!.at).toBeGreaterThanOrEqual(900);
  });

  it("drops a connection that goes silent and opens another", async () => {
    await restart("tower.db", { keepaliveMs: 60_000 });
    listen({ timing: { idleMs: 150 } });
    await vi.waitFor(() => expect(streamRequests().length).toBeGreaterThan(2), 5_000);
  });
});

describe("polling", () => {
  it("falls back to polling when a proxy buffers the stream, and returns to it later", async () => {
    proxy.faults.buffer = true;
    send("m0");
    const bob = listen({ timing: { helloMs: 150 } });
    await bob.waitFor(1);
    expect(streamRequests()).toHaveLength(3);
    send("m1");
    await bob.waitFor(2);
    proxy.faults.buffer = false;
    await connected();
    await vi.waitFor(() => expect(bob.said(/back on the stream/)).toBe(1), 5_000);
    const polled = polls().length;
    send("m2");
    await bob.waitFor(3);
    await settle(200);
    expect(bob.bodies()).toEqual(numbered(3));
    expect(polls().length).toBeLessThanOrEqual(polled + 1);
    expect(bob.said(/polling instead/)).toBe(1);
  });

  it('catching up by polling follows "more" to the end', async () => {
    await restart(":memory:");
    const bob = listen({ pollMs: 60_000, timing: { helloMs: 200 } });
    await connected();
    send("m0");
    await bob.waitFor(1);
    proxy.faults.buffer = true;
    proxy.cut();
    for (const body of numbered(210, 1)) send(body);
    await bob.waitFor(211);
    expect(bob.bodies()).toEqual(numbered(211));
    expect(polls().length).toBe(3);
  });
});

describe("when polling fails too", () => {
  it("tries the stream as soon as a poll works again, not minutes later", async () => {
    let down = true;
    proxy.faults.answer = (r) => (down && r.path === "/api/stream" ? { status: 502 } : undefined);
    const bob = listen({ timing: { probeMs: 60_000 } });
    await vi.waitFor(() => expect(polls().length).toBeGreaterThan(2), 5_000);
    expect(bob.said(/polling failed/)).toBe(1);
    down = false;
    await connected();
    expect(bob.said(/back on the stream/)).toBe(1);
  });

  it("stops polling when the token is refused, and says so once", async () => {
    proxy.faults.answer = (r) => {
      if (r.path !== "/api/stream") return undefined;
      return r.poll ? { status: 401, body: '{"error":"unauthorized"}' } : { status: 502 };
    };
    const bob = listen();
    await vi.waitFor(() => expect(bob.said(/unauthorized/)).toBe(1), 5_000);
    await settle(200);
    expect(polls()).toHaveLength(1);
  });

  it("asks the older way when polling finds no stream address either", async () => {
    proxy.faults.answer = (r) => {
      if (r.path !== "/api/stream") return undefined;
      return { status: r.poll ? 404 : 502 };
    };
    send("fix it", { toAgentId: "bob", kind: "task" });
    const bob = listen();
    await vi.waitFor(() => expect(bob.said(/older than 0.13/)).toBe(1), 5_000);
  });
});

describe("a 0.12 server", () => {
  /** 0.12.1 files a task under the repo's name alone, and finds nothing when asked with a
   * repo id or project id as well. */
  const as012 = (r: Seen) => {
    if (r.path === "/api/stream") return { status: 404 };
    if (!(r.args?.repoId ?? r.args?.projectId)) return undefined;
    const none =
      r.tool === "list_tasks"
        ? { tasks: [] }
        : r.tool === "pending"
          ? { unreadMessages: 0, openTasks: 0 }
          : undefined;
    if (!none) return undefined;
    const result = { content: [], structuredContent: none };
    return {
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: r.id, result }),
    };
  };

  it("works against a 0.12 server", async () => {
    let old = true;
    proxy.faults.answer = (r) => (old ? as012(r) : undefined);
    proxy.faults.rewrite = (body) =>
      old ? body.replace(/"version":"[\d.]+"/, '"version":"0.12.1"') : body;
    const task = send("fix login", { toAgentId: "bob", kind: "task", files: ["a.ts"] });
    const bob = listen({
      identity: { ...who("bob/claude", "0123456789"), legacyId: "Bob Builder", projectId: "acme" },
    });
    await bob.waitFor(2);
    await settle(200);
    expect(bob.events).toHaveLength(2);
    expect(bob.events[0]).toMatchObject({
      type: "task_offered",
      key: `task:${task}`,
      taskId: task,
      from: "alice/claude",
      body: "fix login",
      files: ["a.ts"],
    });
    expect(bob.events[1]).toMatchObject({
      type: "message",
      from: "tower",
      body: "You have 1 unread messages. Call fetch_messages to read them.",
    });
    send("hello", { toAgentId: "bob/claude" });
    await bob.waitFor(3);
    expect(bob.events[2]!.body).toMatch(/unread/);
    const asked = proxy.requests.filter((r) => r.tool === "list_tasks");
    expect([...new Set(asked.map((r) => r.args!.forAgentId))]).toEqual([
      "bob/claude",
      "bob",
      "Bob Builder",
    ]);
    expect(beats()[0]!.args).toMatchObject({ agentId: "bob/claude", sessionId: "0123456789" });
    expect(proxy.requests.some((r) => r.tool === "fetch_messages")).toBe(false);

    old = false; // upgraded
    await connected();
    send("after the upgrade", { projectId: "acme" });
    await vi.waitFor(() => expect(bob.bodies()).toContain("after the upgrade"), 5_000);
  });
});

describe("local mode", () => {
  it("two local processes see each other's events in under 1 s", async () => {
    const bob = listen({}, undefined, true);
    await settle(200);
    const sender = child(["--input-type=module", "-e", SENDER, join(dir, ".tower")]);
    await vi.waitFor(() => expect(sender.out.text).toContain("sent"), 15_000);
    await vi.waitFor(() => expect(bob.bodies()).toEqual(["from another process"]), 1_000);
    expect(await sender.exit).toBe(0);
    expect(proxy.requests).toHaveLength(0);
  });

  it("uses the service it is given, leaves it open, and logs a failing look once", async () => {
    const service = backend.service;
    const latest = vi.spyOn(service.store.events, "latest").mockImplementation(() => {
      throw new Error("database is locked");
    });
    const bob = listen({ service }, undefined, true);
    await settle(150);
    expect(bob.said(/database is locked/)).toBe(1);
    latest.mockRestore();
    for (const body of numbered(110)) send(body);
    await bob.waitFor(110);
    await bob.close();
    expect(bob.bodies()).toEqual(numbered(110));
    expect(service.store.sessions.list(60_000)).toMatchObject([{ sessionId: "b1" }]);
  });
});

describe("closing", () => {
  it("after close() nothing is called back and the process can exit", async () => {
    const bob = listen({}, () => new Promise<void>(() => {})); // never comes back
    send("m0");
    send("m1");
    await bob.waitFor(1);
    const started = Date.now();
    await Promise.all([bob.close(), bob.close()]);
    expect(Date.now() - started).toBeLessThan(2_000);
    const [logged, asked] = [bob.logs.length, proxy.requests.length];
    send("m2");
    await settle(300);
    expect(bob.bodies()).toEqual(["m0"]);
    expect(bob.logs).toHaveLength(logged);
    expect(proxy.requests).toHaveLength(asked);
    expect(backend.service.store.sessions.list(60_000)).toHaveLength(1);

    const script = fileURLToPath(new URL("./stream-client.child.test-helpers.ts", import.meta.url));
    const other = child(["--import", "tsx", script, proxy.url]);
    try {
      await vi.waitFor(() => expect(other.out.text).toContain("closed"), 15_000);
      const code = await Promise.race([other.exit, settle(5_000).then(() => "still running")]);
      expect(code).toBe(0);
    } finally {
      other.kill();
    }
  });
});
