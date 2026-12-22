import { describe, expect, it, vi } from "vitest";
import type { SendMessageInput, TowerEvent } from "@tower/shared";
import {
  beat,
  clock,
  connect,
  elapse,
  repo,
  repoId,
  send,
  service,
  settle,
  useServer,
} from "./stream.test-helpers.js";

useServer();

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

describe("GET /api/stream — nobody is forgotten", () => {
  const take = (taskId: string, agentId: string, sessionId: string) =>
    service.acceptTask({ taskId, agentId, sessionId });
  const finish = (taskId: string, agentId: string, sessionId?: string) =>
    service.completeTask({
      taskId,
      agentId,
      ...(sessionId ? { sessionId } : {}),
      success: true,
      result: "",
    });
  const broadcast = (body: string, extra: Partial<SendMessageInput> = {}) =>
    send("*", body, { kind: "task", ...extra });
  const offersOf = (c: { events: () => TowerEvent[] }, taskId: string) =>
    c.events().filter((e) => e.taskId === taskId);

  it("a task refused because the agent was full comes back as a new offer, not a repeat", async () => {
    beat("bob/claude", "b1");
    const bob = await connect("bob/claude", "b1");
    const [x, y] = [broadcast("x"), broadcast("y")];
    await bob.waitFor(2); // both reached him while he was idle
    take(x, "bob/claude", "b1");
    expect(take(y, "bob/claude", "b1").reason).toBe("at_capacity");
    finish(x, "bob/claude", "b1");
    await vi.waitFor(() => expect(offersOf(bob, y)).toHaveLength(2));
    const [first, second] = offersOf(bob, y);
    expect(second!.key).not.toBe(first!.key); // or the client would drop it as seen
    expect(take(y, "bob/claude", "b1").ok).toBe(true);
  });

  it("comes back even if the busy agent never answered it", async () => {
    beat("bob/claude", "b1");
    const bob = await connect("bob/claude", "b1");
    const [x, y] = [broadcast("x"), broadcast("y")];
    await bob.waitFor(2);
    take(x, "bob/claude", "b1");
    finish(x, "bob/claude", "b1");
    await vi.waitFor(() => expect(offersOf(bob, y)).toHaveLength(2));
  });

  it("finds a broadcast sent from another fork", async () => {
    beat("bob/claude", "b1");
    const bob = await connect("bob/claude", "b1");
    const mine = send("bob", "mine", { kind: "task" });
    take(mine, "bob/claude", "b1");
    const fork = broadcast("fork", { repo: "github.com/carol/app-fork" });
    await settle();
    expect(offersOf(bob, fork)).toHaveLength(0);
    finish(mine, "bob/claude", "b1");
    await vi.waitFor(() => expect(offersOf(bob, fork)).toHaveLength(1));
  });

  it("finds one in the agent's other repo", async () => {
    const other = { repo: "github.com/acme/site", repoId: "c".repeat(40) };
    beat("bob/claude", "b1");
    beat("bob/claude", "b2", other);
    const second = await connect("bob/claude", "b2", { extra: other });
    const x = broadcast("x");
    take(x, "bob/claude", "b1");
    const y = broadcast("y", other);
    await settle();
    expect(second.events()).toEqual([]);
    finish(x, "bob/claude", "b1");
    await vi.waitFor(() => expect(offersOf(second, y)).toHaveLength(1));
  });

  it("a task nobody wants doesn't hide the ones behind it", async () => {
    beat("bob/claude", "b1");
    const bob = await connect("bob/claude", "b1");
    const unwanted = broadcast("unwanted");
    await bob.waitFor(1);
    const x = broadcast("x");
    await bob.waitFor(2);
    take(x, "bob/claude", "b1");
    clock.t += 1;
    const y = broadcast("y"); // he is busy, so he isn't told
    finish(x, "bob/claude", "b1");
    await vi.waitFor(() => expect(offersOf(bob, unwanted)).toHaveLength(2));
    for (let i = 0; i < 3 && offersOf(bob, y).length === 0; i++) {
      elapse(60_000);
      beat("bob/claude", "b1");
      await settle();
    }
    expect(offersOf(bob, y)).toHaveLength(1);
  });

  it("offers work to an agent whose own task was given up on", async () => {
    beat("bob/claude", "gone", { mode: "worker" });
    beat("bob/claude", "b1");
    const bob = await connect("bob/claude", "b1");
    const lost = broadcast("lost");
    await bob.waitFor(1);
    take(lost, "bob/claude", "gone");
    const next = broadcast("next");
    await settle();
    expect(offersOf(bob, next)).toHaveLength(0);
    // It comes back first; the one behind it follows once he has had time to answer.
    for (let i = 0; i < 40; i++) {
      elapse(5_000);
      beat("bob/claude", "b1");
    }
    await vi.waitFor(() => expect(offersOf(bob, next)).toHaveLength(1));
    expect(offersOf(bob, lost)).toHaveLength(2);
  });

  it("does the same when the result came from a client that sent no session", async () => {
    beat("bob/claude", "b1");
    const bob = await connect("bob/claude", "b1");
    const x = broadcast("x");
    await bob.waitFor(1);
    take(x, "bob/claude", "b1");
    const y = broadcast("y");
    finish(x, "bob/claude");
    await vi.waitFor(() => expect(offersOf(bob, y)).toHaveLength(1));
  });

  it("an agent that lost the race for one task is offered the next", async () => {
    beat("bob/claude", "b1");
    beat("carol/claude", "c1");
    const [w, x] = [broadcast("w"), broadcast("x")];
    const bob = await connect("bob/claude", "b1");
    const carol = await connect("carol/claude", "c1");
    await Promise.all([bob.waitFor(1), carol.waitFor(1)]);
    take(w, "bob/claude", "b1");
    expect(take(w, "carol/claude", "c1").reason).toBe("already_accepted");
    await vi.waitFor(() => expect(offersOf(carol, x)).toHaveLength(1));
  });

  it("alice's own worker hears again about work she sent it", async () => {
    beat("alice/claude", "a1");
    beat("alice/claude", "w1", { mode: "worker" });
    const worker = await connect("alice/claude", "w1");
    const editor = await connect("alice/claude", "a1");
    const id = send("alice/claude", "for my worker", { kind: "task" });
    await worker.waitFor(1);
    service.requestApproval({ taskId: id, agentId: "alice/claude", sessionId: "w1" });
    service.resolveApproval({ taskId: id, approved: true });
    await worker.waitFor(2);
    // Her own broadcast is never offered back to her.
    const all = broadcast("for the others");
    service.requestApproval({ taskId: all, agentId: "bob" });
    service.resolveApproval({ taskId: all, approved: true });
    await settle();
    expect(offersOf(editor, all)).toHaveLength(0);
  });

  it("an idle agent that ignores offers isn't woken over and over", async () => {
    beat("bob/claude", "b1");
    const bob = await connect("bob/claude", "b1");
    for (let i = 0; i < 4; i++) broadcast(`n${i}`);
    await bob.waitFor(4);
    for (let i = 0; i < 40; i++) {
      elapse(10_000);
      beat("bob/claude", "b1");
    }
    await settle();
    expect(bob.events()).toHaveLength(4);
  });

  it("pushes what a 0.12 process writes to the same file", async () => {
    const bob = await connect("bob/claude", "b1");
    const db = (service.store as unknown as { db: { exec(sql: string): void } }).db;
    // As 0.12.1 does it: a message, then the task, and no idea that events exist.
    db.exec(`INSERT INTO messages (id,repo,repoKey,fromAgentId,toAgentId,kind,body,replyTo,createdAt)
             VALUES ('m-old','${repo}','${repo}','alice','bob','message','plain',NULL,1),
                    ('t-old','${repo}','${repo}','alice','bob','task','work',NULL,1);
             INSERT INTO tasks (id,repo,repoKey,fromAgentId,toAgentId,body,status,createdAt,updatedAt)
             VALUES ('t-old','${repo}','${repo}','alice','bob','work','open',1,1);`);
    await bob.waitFor(2);
    await settle();
    expect(bob.events().map((e) => [e.type, e.body])).toEqual([
      ["message", "plain"],
      ["task_offered", "work"],
    ]);
  });
});
