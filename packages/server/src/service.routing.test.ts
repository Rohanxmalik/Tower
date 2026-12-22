import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SendMessageInput, SessionMode } from "@tower/shared";
import { TowerService } from "./service.js";
import { TowerStore } from "./store/sqlite.js";

const repo = "github.com/acme/app";
const repoId = "a".repeat(40);
const SECOND = 1000;

let clock: { t: number };
let svc: TowerService;
beforeEach(() => {
  clock = { t: 1_000_000_000 };
  svc = new TowerService({ store: new TowerStore({ now: () => clock.t }) });
});

/** An agent that is running: its session has been heard from. */
function live(agentId: string, sessionId: string, mode: SessionMode, extra = {}): void {
  svc.heartbeatWorker({
    agentId,
    sessionId,
    mode,
    repo,
    repoId,
    runner: "claude",
    status: "ok",
    ...extra,
  });
}

const send = (toAgentId: string, extra: Partial<SendMessageInput> = {}): string =>
  svc.sendMessage({
    fromAgentId: "alice/claude",
    toAgentId,
    repo,
    repoId,
    kind: "task",
    body: "fix the login page",
    ...extra,
  }).id;

const accept = (taskId: string, agentId: string, sessionId?: string, mode?: SessionMode) =>
  svc.acceptTask({
    taskId,
    agentId,
    ...(sessionId ? { sessionId } : {}),
    ...(mode ? { mode } : {}),
  });

const task = (id: string) => svc.store.getTask(id)!;
const inbox = (agentId: string) => svc.fetchMessages({ agentId, unreadOnly: true }).messages;

describe("who may take a task", () => {
  it("carol gets not_addressed for bob's task, and can't park it either", () => {
    const id = send("bob");
    expect(accept(id, "carol/claude", "c1")).toMatchObject({
      ok: false,
      task: null,
      reason: "not_addressed",
    });
    expect(svc.requestApproval({ taskId: id, agentId: "carol/claude" }).ok).toBe(false);
    expect(accept(id, "bob/claude", "b1").ok).toBe(true);
  });

  it("matches a person, one of their agents, or everyone", () => {
    expect(accept(send("bob/claude"), "bob/codex", "x").reason).toBe("not_addressed");
    expect(accept(send("Bob/Claude"), "bob/claude", "b1").ok).toBe(true);
    expect(accept(send("bob"), "bob/codex", "x").ok).toBe(true);
    expect(accept(send("*"), "carol/claude", "c1").ok).toBe(true);
  });

  it("an old free-form id still takes its own tasks, and nobody else's", () => {
    const id = send("Bob Smith");
    expect(accept(id, "bob smith").reason).toBe("not_addressed");
    expect(accept(id, "Bob Smith").ok).toBe(true);
  });

  it("a task sent to the name bob used before 0.13 still reaches bob/claude", () => {
    live("bob/claude", "b1", "listening", { legacyId: "Bob Smith" });
    const id = send("Bob Smith");
    expect(accept(id, "carol/claude", "c1").reason).toBe("not_addressed");
    const listed = svc.listTasks({ repo, repoId, forAgentId: "bob/claude" }).tasks;
    expect(listed.map((t) => t.id)).toEqual([id]);
    expect(accept(id, "bob/claude", "b1").ok).toBe(true);
  });

  it("list_tasks, unread counts and the inbox use the same rule", () => {
    send("bob");
    send("bob/codex");
    expect(svc.listTasks({ repo, repoId, forAgentId: "bob/claude" }).tasks).toHaveLength(1);
    expect(svc.pending({ agentId: "bob/claude", repo, repoId })).toEqual({
      unreadMessages: 1,
      openTasks: 1,
    });
    expect(inbox("bob/claude")).toHaveLength(1);
  });

  it("says not_addressed before anything else, so it gives nothing away", () => {
    const id = send("bob");
    accept(id, "bob/claude", "b1");
    expect(accept(id, "carol/claude", "c1").reason).toBe("not_addressed");
    expect(accept(id, "bob/codex", "x").reason).toBe("already_accepted");
  });
});

describe("one winner", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tower-race-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it("a broadcast accepted from two connections has exactly one winner", () => {
    const path = join(dir, "tower.db");
    const [a, b] = [0, 1].map(() => new TowerService({ store: new TowerStore({ path }) }));
    for (let i = 0; i < 20; i++) {
      const { id } = a!.sendMessage({
        fromAgentId: "alice/claude",
        toAgentId: "*",
        repo,
        kind: "task",
        body: `n${i}`,
      });
      const tries = [
        a!.acceptTask({ taskId: id, agentId: `bob${i}/claude`, sessionId: `b${i}` }),
        b!.acceptTask({ taskId: id, agentId: `carol${i}/claude`, sessionId: `c${i}` }),
      ];
      const ordered = i % 2 ? tries : [...tries].reverse();
      expect(ordered.filter((r) => r.ok)).toHaveLength(1);
      expect(ordered.find((r) => !r.ok)?.reason).toBe("already_accepted");
    }
    a!.store.close();
    b!.store.close();
  });

  it("caps broadcasts in flight per agent, but never a task sent to it by name", () => {
    expect(accept(send("*"), "bob/claude", "b1").ok).toBe(true);
    const second = send("*");
    expect(accept(second, "bob/claude", "b1").reason).toBe("at_capacity");
    expect(accept(send("bob"), "bob/claude", "b1").ok).toBe(true);
    expect(
      svc.acceptTask({ taskId: second, agentId: "bob/claude", sessionId: "b1", maxConcurrent: 3 })
        .ok,
    ).toBe(true);
  });

  it("doesn't cap a 0.12 client, which has no way to give a task back", () => {
    expect(accept(send("*"), "bob").ok).toBe(true);
    expect(accept(send("*"), "bob").ok).toBe(true);
  });
});

describe("the open session goes first", () => {
  it("a worker gets held_for_session, then wins after 10 s", () => {
    live("bob/claude", "b1", "listening");
    const id = send("bob");
    clock.t += 4 * SECOND;
    expect(accept(id, "bob/claude", "w1", "worker")).toMatchObject({
      ok: false,
      reason: "held_for_session",
      retryAfterMs: 6 * SECOND,
    });
    clock.t += 6 * SECOND;
    expect(accept(id, "bob/claude", "w1", "worker").ok).toBe(true);
  });

  it("the worker wins at once if the session is offline or full", () => {
    const first = send("bob");
    expect(accept(first, "bob/claude", "w1", "worker").ok).toBe(true); // nobody is listening

    live("bob/claude", "b1", "listening");
    clock.t += 46 * SECOND; // not heard from for longer than a session counts as live
    expect(accept(send("bob"), "bob/claude", "w1", "worker").ok).toBe(true);

    live("bob/claude", "b1", "listening");
    expect(accept(send("bob"), "bob/claude", "b1").ok).toBe(true); // now it is busy
    expect(accept(send("bob"), "bob/claude", "w1", "worker").ok).toBe(true);
  });

  it("an editor Tower can't wake doesn't hold the worker up", () => {
    live("bob/claude", "b1", "interactive");
    expect(accept(send("bob"), "bob/claude", "w1", "worker").ok).toBe(true);
  });

  it("holds for a task filed under the repo's name instead of its id, as the board does", () => {
    live("bob/claude", "b1", "listening");
    const { id } = svc.createTask({ repo, body: "x", fromAgentId: "board", toAgentId: "bob" });
    expect(accept(id, "bob/claude", "w1", "worker").reason).toBe("held_for_session");
  });

  it("another repo's session doesn't count", () => {
    live("bob/claude", "b1", "listening", { repo: "github.com/other/app", repoId: "b".repeat(40) });
    expect(accept(send("bob"), "bob/claude", "w1", "worker").ok).toBe(true);
  });

  it("alice's own session doesn't hold a broadcast she sent", () => {
    live("alice/claude", "a1", "listening");
    expect(accept(send("*"), "bob/claude", "w1", "worker").ok).toBe(true);
  });

  it("a worker can't park a task for approval while the session has first call on it", () => {
    live("bob/claude", "b1", "listening");
    const id = send("bob");
    const park = () =>
      svc.requestApproval({ taskId: id, agentId: "bob/claude", sessionId: "w1", mode: "worker" })
        .ok;
    expect(park()).toBe(false);
    clock.t += 10 * SECOND;
    expect(park()).toBe(true);
  });

  it("the ten seconds start again once a human approves", () => {
    live("bob/claude", "b1", "interactive");
    const id = send("bob");
    svc.requestApproval({ taskId: id, agentId: "bob/claude", sessionId: "w1", mode: "worker" });
    clock.t += 60 * SECOND;
    live("bob/claude", "b1", "listening");
    svc.resolveApproval({ taskId: id, approved: true });
    expect(accept(id, "bob/claude", "w1", "worker").reason).toBe("held_for_session");
  });
});

describe("leases", () => {
  const LEASE = 90 * SECOND;

  it("a lapsed lease reopens the task, re-offers it, and sends alice one task_update", () => {
    const id = send("bob");
    accept(id, "bob/claude", "b1");
    expect(task(id)).toMatchObject({ leaseUntil: clock.t + LEASE, attempts: 1 });
    clock.t += LEASE + 1;
    svc.sweep();
    svc.sweep();
    expect(task(id)).toMatchObject({ status: "open", attempts: 1 });
    expect(task(id).assigneeAgentId).toBeUndefined();
    const told = inbox("alice/claude");
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ kind: "task_update", fromAgentId: "tower", replyTo: id });
    expect(told[0]!.body).toContain("bob/claude");

    live("bob/claude", "b2", "listening"); // re-offered: the head start applies again
    expect(accept(id, "bob/claude", "w1", "worker").reason).toBe("held_for_session");
  });

  it("the third lapse fails the task", () => {
    const id = send("bob");
    for (let i = 0; i < 3; i++) {
      expect(accept(id, "bob/claude", `b${i}`).ok).toBe(true);
      clock.t += LEASE + 1;
      svc.sweep();
    }
    expect(task(id).status).toBe("failed");
    expect(inbox("alice/claude").map((m) => m.body.slice(0, 8))).toEqual([
      "[REOPENE",
      "[REOPENE",
      "[FAILED]",
    ]);
  });

  it("a 0.12 accept never lapses", () => {
    const id = send("bob");
    accept(id, "bob");
    expect(task(id).leaseUntil).toBeUndefined();
    clock.t += 24 * 60 * 60 * SECOND;
    svc.sweep();
    expect(task(id).status).toBe("accepted");
  });

  it("a heartbeat or a tool call from the session keeps its tasks, not another session's", () => {
    const mine = send("bob");
    const theirs = send("bob");
    accept(mine, "bob/claude", "b1");
    accept(theirs, "bob/claude", "b2");
    clock.t += 60 * SECOND;
    live("bob/claude", "b1", "listening");
    clock.t += 60 * SECOND;
    svc.touchSession("b1");
    clock.t += 60 * SECOND;
    svc.sweep();
    expect(task(mine).status).toBe("accepted");
    expect(task(theirs).status).toBe("open");
  });

  it("a session that lost its lease can't complete the task over the new holder", () => {
    const id = send("bob");
    accept(id, "bob/claude", "b1");
    clock.t += LEASE + 1;
    svc.sweep();
    accept(id, "bob/claude", "b2");
    const done = (sessionId: string, result: string) =>
      svc.completeTask({ taskId: id, agentId: "bob/claude", sessionId, success: true, result }).ok;
    expect(done("b1", "late")).toBe(false);
    expect(done("b2", "real")).toBe(true);
    expect(task(id).result).toBe("real");
  });

  it("a session that lost its lease is told, and only that session", () => {
    const id = send("bob");
    accept(id, "bob/claude", "b1");
    inbox("bob/claude"); // the task itself
    clock.t += LEASE + 1;
    svc.sweep();
    const mail = (sessionId: string) =>
      svc.fetchMessages({ agentId: "bob/claude", sessionId, unreadOnly: true }).messages;
    expect(mail("b2")).toEqual([]);
    expect(mail("b1")[0]).toMatchObject({ fromAgentId: "tower", replyTo: id });
  });

  it("if telling alice fails, the task isn't quietly reopened either", () => {
    const id = send("bob");
    accept(id, "bob/claude", "b1");
    clock.t += LEASE + 1;
    const broken = vi.spyOn(svc.store, "sendMessage").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    expect(() => svc.sweep()).toThrow("disk full");
    expect(task(id).status).toBe("accepted");
    broken.mockRestore();
    svc.sweep();
    expect(task(id).status).toBe("open");
    expect(inbox("alice/claude")).toHaveLength(1);
  });

  it("closing the session gives its tasks back at once", () => {
    const id = send("bob");
    accept(id, "bob/claude", "b1");
    svc.endSession({ agentId: "bob/claude", sessionId: "b1" });
    expect(task(id).status).toBe("open");
    expect(inbox("alice/claude")).toHaveLength(1);
  });

  it("a finished task has no lease left", () => {
    const id = send("bob");
    accept(id, "bob/claude", "b1");
    svc.completeTask({
      taskId: id,
      agentId: "bob/claude",
      sessionId: "b1",
      success: true,
      result: "ok",
    });
    clock.t += LEASE + 1;
    svc.sweep();
    expect(task(id).status).toBe("done");
    expect(task(id).leaseUntil).toBeUndefined();
  });

  it("files the news where a delegator with a projectId looks", () => {
    const id = send("bob", { projectId: "nimbus" });
    accept(id, "bob/claude", "b1");
    clock.t += LEASE + 1;
    svc.sweep();
    const got = svc.fetchMessages({
      agentId: "alice/claude",
      repo,
      projectId: "nimbus",
      unreadOnly: true,
    }).messages;
    expect(got).toHaveLength(1);
  });
});

describe("a broadcast that names files", () => {
  const files = ["src/auth.ts"];
  const holdAuth = (agentId: string, sessionId: string): void => {
    svc.claimIntent({
      agentId,
      sessionId,
      repo,
      repoId,
      branch: "main",
      files,
      symbols: [],
      purpose: "",
    });
  };

  it("prefers bob, who holds auth.ts, for ten seconds", () => {
    live("bob/claude", "b1", "listening");
    live("carol/claude", "c1", "listening");
    holdAuth("bob/claude", "b1");
    const id = send("*", { files });
    expect(accept(id, "carol/claude", "c1")).toMatchObject({
      reason: "held_for_session",
      retryAfterMs: 10 * SECOND,
    });
    expect(accept(id, "bob/claude", "b1").ok).toBe(true);
  });

  it("lets the others have it after that", () => {
    live("bob/claude", "b1", "listening");
    live("carol/claude", "c1", "listening");
    holdAuth("bob/claude", "b1");
    const id = send("*", { files });
    clock.t += 10 * SECOND;
    expect(accept(id, "carol/claude", "c1").ok).toBe(true);
  });

  it("doesn't make anyone wait when nobody better placed is around", () => {
    live("carol/claude", "c1", "listening");
    holdAuth("alice/claude", "a1"); // alice sent it, so she won't take it
    expect(accept(send("*", { files }), "carol/claude", "c1").ok).toBe(true);
  });

  it("remembers the files on the task", () => {
    expect(task(send("*", { files })).files).toEqual(files);
  });
});
