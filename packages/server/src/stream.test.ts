import { describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { get } from "node:http";
import type { TowerEvent } from "@tower/shared";
import {
  base,
  beat,
  clock,
  connect,
  dir,
  listen,
  newService,
  query,
  repo,
  repoId,
  send,
  server,
  service,
  settle,
  stop,
  useServer,
} from "./stream.test-helpers.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

useServer();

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

  it("403 for a non-local host without a token", async () => {
    const { port } = server.address() as AddressInfo;
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const path = `/api/stream?agent=bob/claude&repo=${repo}`;
      get({ port, path, host: "127.0.0.1", headers: { host: "evil.example" } }, (res) => {
        resolve(res.statusCode);
        res.resume();
      }).on("error", reject);
    });
    expect(status).toBe(403);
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

describe("GET /api/stream — one client can't hurt the others", () => {
  /** Straight into the store: this much alike from one agent would pause its thread. */
  const stored = (body: string): void => {
    const from = { fromAgentId: "alice/claude", sessionId: "a1", repo, repoId };
    service.store.sendMessage({ ...from, toAgentId: "bob", kind: "message", body });
  };

  it("catching up on a lot of mail doesn't freeze the server", async () => {
    const early = await connect("bob/claude", "b1");
    const lastEventId = early.lastId();
    early.close();
    const big = "x".repeat(100_000);
    service.store.transaction(() => {
      for (let i = 0; i < 150; i++) stored(big);
    });
    let longest = 0;
    let last = performance.now();
    const pulse = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 5);
    const bob = await connect("bob/claude", "b1", { lastEventId });
    await vi.waitFor(() => expect(bob.events().length).toBe(150), { timeout: 15_000 });
    clearInterval(pulse);
    expect(longest).toBeLessThan(700);
  }, 30_000);

  it("catching up doesn't stop at the end of a batch, however the socket fills", async () => {
    for (const [round, size] of [200, 1_000, 5_000].entries()) {
      const early = await connect("bob/claude", "b1");
      const lastEventId = early.lastId();
      early.close();
      service.store.transaction(() => {
        for (let i = 0; i < 250; i++) stored(`${round}-${i} ${"x".repeat(size)}`);
      });
      const bob = await connect("bob/claude", "b1", { lastEventId });
      await vi.waitFor(() => expect(bob.events().length).toBe(250), { timeout: 5_000 });
      bob.close();
    }
  }, 30_000);

  it("reading offers writes nothing, so a busy disk doesn't hold the server up", () => {
    beat("bob/claude", "b1");
    for (let i = 0; i < 20; i++) send("bob", `t${i}`, { kind: "task" });
    const to = { agentId: "bob/claude", sessionId: "b1", repo, repoId };
    const other = new DatabaseSync(join(dir, "tower.db"));
    other.exec("BEGIN IMMEDIATE");
    const started = performance.now();
    const caughtUp = service.store.eventsAfter(0, to).events;
    const synced = service.store.waitingFor(to);
    const took = performance.now() - started;
    other.exec("ROLLBACK");
    other.close();
    expect([caughtUp.length, synced.length]).toEqual([20, 20]);
    expect(took).toBeLessThan(1_000);
  });

  it("a quiet stream doesn't re-read everything that was for somebody else", () => {
    for (let i = 0; i < 5; i++) send("carol", `n${i}`);
    const { events } = service.store;
    const seen = events.after(0, { agentId: "bob/claude", sessionId: "b1", repo, repoId });
    expect(seen.events).toEqual([]);
    expect(seen.seq).toBe(events.latest());
  });

  it("a listener or a database that fails doesn't fail the sender", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const heard = vi.fn();
    const { events } = service.store;
    events.onNew(() => {
      throw new Error("broken listener");
    });
    events.onNew(heard);
    expect(send("bob", "one")).toBeTypeOf("string");
    expect(heard).toHaveBeenCalled();
    vi.spyOn(events, "latest").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    expect(send("bob", "two")).toBeTypeOf("string");
    const said = stderr.mock.calls.flat().join("");
    stderr.mockRestore();
    expect(said).toContain("broken listener");
    expect(said).toContain("database is locked");
  });

  it("one session may listen on two repos, and is told when another client replaces it", async () => {
    const other = { repo: "github.com/acme/site", repoId: "c".repeat(40) };
    const first = await connect("bob/claude", "b1");
    const second = await connect("bob/claude", "b1", { extra: other });
    await settle();
    expect([first.ended(), second.ended()]).toEqual([false, false]);
    await connect("bob/claude", "b1");
    await vi.waitFor(() => expect(first.ended()).toBe(true));
    expect(first.frames.at(-1)!.event).toBe("replaced");
    expect(second.ended()).toBe(false);
  });
});

describe("GET /api/stream — what is worth sending", () => {
  it("a sync includes what bob's other window sent while this one was away", async () => {
    beat("bob/claude", "b1");
    beat("bob/claude", "b2");
    send("bob", "note to self", { fromAgentId: "bob/claude", sessionId: "b1" });
    const b2 = await connect("bob/claude", "b2");
    await b2.waitFor(1);
    const b1 = await connect("bob/claude", "b1");
    await settle();
    expect(b1.events()).toEqual([]);
  });

  it("doesn't bring back mail that was read some other way in the meantime", async () => {
    const before = await connect("bob/claude", "b1");
    const lastEventId = before.lastId();
    before.close();
    send("bob", "read by hand");
    service.fetchMessages({ agentId: "bob/claude", unreadOnly: true });
    send("bob", "not read");
    const after = await connect("bob/claude", "b1", { lastEventId });
    await after.waitFor(1);
    await settle();
    expect(after.bodies()).toEqual(["not read"]);
  });

  it("notices a gap even if the clock went backwards when old events were pruned", () => {
    const { events } = service.store;
    send("bob", "one");
    const start = events.id(events.latest());
    clock.t -= 9 * 24 * 60 * 60_000; // the clock is put back
    send("bob", "two");
    clock.t += 9 * 24 * 60 * 60_000;
    send("bob", "three");
    service.store.prune();
    // "two" looks old, but it may only go if everything before it goes too.
    const left = events.after(0, { agentId: "bob/claude", repo, repoId }).events.length;
    expect(events.position(start) === null || left === 3).toBe(true);
  });

  it("poll=1 answers in pages, so one request can't ask for everything at once", async () => {
    const first = (await (await fetch(query("bob/claude", "b1", { poll: "1" }))).json()) as {
      id: string;
    };
    service.store.transaction(() => {
      for (let i = 0; i < 130; i++) send("bob", `n${i}`);
    });
    const got: string[] = [];
    let id = first.id;
    for (let more = true; more;) {
      const page = (await (
        await fetch(query("bob/claude", "b1", { poll: "1" }), { headers: { "last-event-id": id } })
      ).json()) as { id: string; more?: boolean; events: TowerEvent[] };
      expect(page.events.length).toBeLessThanOrEqual(100);
      got.push(...page.events.map((e) => e.body));
      id = page.id;
      more = page.more ?? false;
    }
    expect(got).toEqual(Array.from({ length: 130 }, (_, i) => `n${i}`));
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
