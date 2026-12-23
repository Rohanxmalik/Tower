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
/** Long enough for a lease to run out and be noticed. */
const LEASE_PLUS = 95 * SECOND;

let clock: { t: number };
let svc: TowerService;
let known: Set<string>;
beforeEach(() => {
  clock = { t: 1_000_000_000 };
  known = new Set();
  svc = new TowerService({ store: new TowerStore({ now: () => clock.t }) });
  // These tests are about tasks, so the one handing them out has run an agent here.
  svc.store.sessions.join({ repo, repoId }, "alice");
});

/** An agent that is running: its session has been heard from. */
function live(agentId: string, sessionId: string, mode: SessionMode, extra = {}): void {
  known.add(sessionId);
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

/** Take a task. A session that hasn't been heard from introduces itself first, as every
 * 0.13 client does; one without a session is a 0.12 client. */
const accept = (taskId: string, agentId: string, sessionId?: string, mode?: SessionMode) => {
  if (sessionId && !known.has(sessionId)) live(agentId, sessionId, mode ?? "interactive");
  return svc.acceptTask({
    taskId,
    agentId,
    ...(sessionId ? { sessionId } : {}),
    ...(mode ? { mode } : {}),
  });
};

/** Time passes with Tower running: it looks for silent agents every five seconds. */
function elapse(ms: number): void {
  svc.sweep();
  for (let left = ms; left > 0; left -= 5 * SECOND) {
    clock.t += Math.min(left, 5 * SECOND);
    svc.sweep();
  }
}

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
    const [a, b] = [0, 1].map(
      () => new TowerService({ store: new TowerStore({ path }), messagesPerMin: 20 }),
    );
    a!.store.sessions.join({ repo }, "alice");
    for (let i = 0; i < 20; i++) {
      const { id } = a!.sendMessage({
        fromAgentId: "alice/claude",
        toAgentId: "*",
        repo,
        kind: "task",
        body: `n${i}`,
      });
      const asks = [
        () => a!.acceptTask({ taskId: id, agentId: `bob${i}/claude` }),
        () => b!.acceptTask({ taskId: id, agentId: `carol${i}/claude` }),
      ];
      const [first, second] = i % 2 ? asks : [...asks].reverse();
      expect(first!().ok).toBe(true);
      expect(second!()).toMatchObject({ ok: false, reason: "already_accepted" });
    }
    a!.store.close();
    b!.store.close();
  });

  it("caps broadcasts in flight per agent, but never a task sent to it by name", () => {
    expect(accept(send("*"), "bob/claude", "b1").ok).toBe(true);
    const second = send("*");
    expect(accept(second, "bob/claude", "b1").reason).toBe("at_capacity");
    // One agent, one cap: another window of it is no way round.
    expect(accept(second, "bob/claude", "b2").reason).toBe("at_capacity");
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
    elapse(LEASE + 5 * SECOND);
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
      elapse(LEASE + 5 * SECOND);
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
    elapse(10 * 60 * SECOND);
    expect(task(id).status).toBe("accepted");
  });

  it("a heartbeat or a tool call from the session keeps its tasks, not another session's", () => {
    const mine = send("bob");
    const theirs = send("bob");
    accept(mine, "bob/claude", "b1");
    accept(theirs, "bob/claude", "b2");
    elapse(60 * SECOND);
    live("bob/claude", "b1", "listening");
    elapse(60 * SECOND);
    svc.pending({ agentId: "bob/claude", sessionId: "b1" });
    elapse(60 * SECOND);
    expect(task(mine).status).toBe("accepted");
    expect(task(theirs).status).toBe("open");
  });

  it("a session that lost its lease can't complete the task over the new holder", () => {
    const id = send("bob");
    accept(id, "bob/claude", "b1");
    elapse(LEASE + 5 * SECOND);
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
    elapse(LEASE + 5 * SECOND);
    const mail = (sessionId: string) =>
      svc.fetchMessages({ agentId: "bob/claude", sessionId, unreadOnly: true }).messages;
    expect(mail("b2")).toEqual([]);
    expect(mail("b1")[0]).toMatchObject({ fromAgentId: "tower", replyTo: id });
  });

  it("if telling alice fails, the task isn't quietly reopened either", () => {
    const id = send("bob");
    accept(id, "bob/claude", "b1");
    elapse(LEASE);
    clock.t += SECOND;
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
    elapse(LEASE + 5 * SECOND);
    expect(task(id).status).toBe("done");
    expect(task(id).leaseUntil).toBeUndefined();
  });

  it("files the news where a delegator with a projectId looks", () => {
    const id = send("bob", { projectId: "nimbus" });
    accept(id, "bob/claude", "b1");
    elapse(LEASE + 5 * SECOND);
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

describe("when Tower itself was away", () => {
  const LEASE = 90 * SECOND;

  it("someone still working keeps the task across a server outage", () => {
    const id = send("bob");
    accept(id, "bob/claude", "b1");
    elapse(10 * SECOND);
    clock.t += 5 * 60 * SECOND; // redeployed, or the laptop running it slept
    svc.sweep();
    expect(task(id).status).toBe("accepted");
    elapse(20 * SECOND);
    live("bob/claude", "b1", "listening"); // bob reconnects
    elapse(LEASE);
    expect(task(id).status).toBe("accepted");
    expect(
      svc.completeTask({
        taskId: id,
        agentId: "bob/claude",
        sessionId: "b1",
        success: true,
        result: "",
      }).ok,
    ).toBe(true);
  });

  it("a window closing just after an outage doesn't take everybody else's tasks", () => {
    const carols = send("carol");
    accept(carols, "carol/claude", "c1");
    accept(send("bob"), "bob/claude", "b1");
    elapse(10 * SECOND);
    clock.t += 10 * 60 * SECOND;
    svc.endSession({ agentId: "bob/claude", sessionId: "b1" }); // before the first sweep
    expect(task(carols).status).toBe("accepted");
    expect(
      svc.completeTask({
        taskId: carols,
        agentId: "carol/claude",
        sessionId: "c1",
        success: true,
        result: "",
      }).ok,
    ).toBe(true);
  });

  it("someone who vanished during the outage is still found out afterwards", () => {
    const id = send("bob");
    accept(id, "bob/claude", "b1");
    elapse(10 * SECOND);
    clock.t += 5 * 60 * SECOND;
    elapse(LEASE + 5 * SECOND);
    expect(task(id).status).toBe("open");
    expect(task(id).attempts).toBe(1);
  });
});

describe("closing an editor", () => {
  const close = (sessionId: string) => svc.endSession({ agentId: "bob/claude", sessionId });

  it("doesn't silence the news for somebody else whose lease ran out", () => {
    const carols = send("carol");
    accept(carols, "carol/claude", "c1");
    inbox("carol/claude");
    live("bob/claude", "b1", "listening");
    elapse(LEASE_PLUS);
    const mail = svc.fetchMessages({ agentId: "carol/claude", sessionId: "c1", unreadOnly: true });
    expect(mail.messages[0]?.fromAgentId).toBe("tower");
  });

  it("tells the others even when the close is what finds them", () => {
    const carols = send("carol");
    accept(carols, "carol/claude", "c1");
    inbox("carol/claude");
    accept(send("bob"), "bob/claude", "b1");
    elapse(85 * SECOND);
    live("bob/claude", "b1", "listening");
    clock.t += 6 * SECOND; // carol's lease is over, and nothing has looked yet
    close("b1");
    const mail = svc.fetchMessages({ agentId: "carol/claude", sessionId: "c1", unreadOnly: true });
    expect(mail.messages).toHaveLength(1);
  });

  it("isn't a strike against the task, and says what happened", () => {
    const id = send("bob");
    for (let i = 0; i < 4; i++) {
      expect(accept(id, "bob/claude", `b${i}`).ok).toBe(true);
      close(`b${i}`);
    }
    expect(task(id).status).toBe("open");
    const told = inbox("alice/claude");
    expect(told).toHaveLength(4);
    expect(told[0]!.body).toContain("closed");
  });
});

describe("who counts as able to take a task", () => {
  const files = ["src/auth.ts"];
  const hold = (agentId: string, sessionId: string, where = { repo, repoId }): void => {
    svc.claimIntent({
      agentId,
      sessionId,
      ...where,
      branch: "main",
      files,
      symbols: [],
      purpose: "",
    });
  };

  it("a worker doesn't wait for a session that is itself told to wait", () => {
    live("bob/claude", "w1", "worker");
    live("carol/claude", "c1", "listening");
    hold("bob/claude", "w1");
    const id = send("*", { files });
    expect(accept(id, "carol/claude", "c1").reason).toBe("held_for_session");
    expect(accept(id, "bob/claude", "w1", "worker").ok).toBe(true);
  });

  it("a worker doesn't wait for an idle window of an agent that is already full", () => {
    live("carol/claude", "c1", "listening");
    live("carol/claude", "c2", "listening");
    expect(accept(send("*"), "carol/claude", "c1").ok).toBe(true);
    expect(accept(send("*"), "bob/claude", "w1", "worker").ok).toBe(true);
  });

  it("sees claims filed under the repo's id when the board names only the repo", () => {
    live("bob/claude", "b1", "listening");
    live("carol/claude", "c1", "listening");
    hold("bob/claude", "b1");
    const { id } = svc.createTask({ repo, body: "x", fromAgentId: "board", toAgentId: "*", files });
    expect(accept(id, "carol/claude", "c1").reason).toBe("held_for_session");
  });

  it("prefers well-placed agents again when a task comes back or is approved", () => {
    live("bob/claude", "b1", "listening");
    live("carol/claude", "c1", "listening");
    const id = send("*", { files });
    accept(id, "carol/claude", "c1");
    hold("bob/claude", "b1");
    svc.endSession({ agentId: "carol/claude", sessionId: "c1" });
    known.delete("c1");
    live("dana/claude", "d1", "listening");
    svc.requestApproval({ taskId: id, agentId: "bob/claude", sessionId: "b1" });
    svc.resolveApproval({ taskId: id, approved: true });
    expect(accept(id, "dana/claude", "d1").reason).toBe("held_for_session");
    expect(accept(id, "bob/claude", "b1").ok).toBe(true);
  });

  it("a 0.12 client is never told to wait", () => {
    live("carol/claude", "c1", "listening");
    live("bob/claude", "b1", "listening");
    hold("bob/claude", "b1");
    expect(accept(send("*", { files }), "carol/claude").ok).toBe(true);
  });

  it("everyone means everyone on this repo", () => {
    live("mallory/claude", "m1", "listening", {
      repo: "github.com/other/app",
      repoId: "b".repeat(40),
    });
    expect(accept(send("*"), "mallory/claude", "m1").reason).toBe("not_addressed");
  });
});

describe("leases need someone who renews them", () => {
  it("a worker that said goodbye just before its accept arrived doesn't keep the task for ever", () => {
    live("bob/claude", "w1", "worker");
    const id = send("bob");
    svc.endSession({ agentId: "bob/claude", sessionId: "w1" });
    expect(svc.acceptTask({ taskId: id, agentId: "bob/claude", sessionId: "w1" }).ok).toBe(true);
    elapse(LEASE_PLUS);
    expect(task(id).status).toBe("open");
  });

  it("a session that introduces itself after accepting keeps the task", () => {
    const id = send("bob");
    svc.acceptTask({ taskId: id, agentId: "bob/claude", sessionId: "b1" });
    for (let i = 0; i < 6; i++) {
      elapse(30 * SECOND);
      live("bob/claude", "b1", "listening");
    }
    expect(task(id).status).toBe("accepted");
  });

  it("a heartbeat keeps the lease but isn't mistaken for the agent doing something", () => {
    live("bob/claude", "b1", "listening");
    const activity = () => svc.store.sessions.list(60 * SECOND)[0]!.lastToolAt;
    expect(activity()).toBeNull();
    svc.pending({ agentId: "bob/claude", sessionId: "b1" });
    const acted = clock.t;
    clock.t += 10 * SECOND;
    live("bob/claude", "b1", "listening");
    expect(activity()).toBe(acted);
  });

  it("the ordinary claim heartbeat is a sign of life", () => {
    live("bob/claude", "b1", "interactive");
    const id = send("bob");
    accept(id, "bob/claude", "b1");
    const { claimId } = svc.claimIntent({
      agentId: "bob/claude",
      sessionId: "b1",
      repo,
      repoId,
      branch: "main",
      files: ["a.ts"],
      symbols: [],
      purpose: "",
    });
    for (let i = 0; i < 5; i++) {
      elapse(60 * SECOND);
      svc.heartbeat({ claimId: claimId! });
    }
    expect(task(id).status).toBe("accepted");
  });

  it("a lease that ran out doesn't use up the agent's room", () => {
    accept(send("*"), "bob/claude", "b1");
    clock.t += 95 * SECOND; // nothing has swept yet
    expect(accept(send("*"), "bob/claude", "b2").ok).toBe(true);
  });
});

describe("answers that must not mislead", () => {
  it("accepting twice from the same session is fine: the first reply may have been lost", () => {
    const id = send("bob");
    expect(accept(id, "bob/claude", "b1").ok).toBe(true);
    expect(accept(id, "bob/claude", "b1")).toMatchObject({ ok: true, task: { id } });
    expect(task(id).attempts).toBe(1);
    expect(accept(id, "bob/claude", "b2").reason).toBe("already_accepted");
  });

  it("the last holder is told the task failed, not that somebody else has it", () => {
    const id = send("bob");
    for (let i = 0; i < 3; i++) {
      accept(id, "bob/claude", `b${i}`);
      elapse(LEASE_PLUS);
    }
    const mail = svc.fetchMessages({ agentId: "bob/claude", sessionId: "b2", unreadOnly: true });
    const news = mail.messages.filter((m) => m.fromAgentId === "tower");
    expect(news).toHaveLength(1);
    expect(news[0]!.body).toContain("failed");
    expect(news[0]!.body).not.toContain("someone else");
  });

  it("warns when nobody by that name has been here", () => {
    live("bob/claude", "b1", "listening");
    const warn = (toAgentId: string): string | undefined =>
      svc.sendMessage({ fromAgentId: "alice", toAgentId, repo, repoId, kind: "task", body: "x" })
        .warning;
    expect(warn("bbo")).toContain('"bbo"');
    expect(warn("bob/claud")).toContain("bob/claud");
    for (const ok of ["bob", "Bob/Claude", "*", "board"]) expect(warn(ok)).toBeUndefined();
  });

  it("but not about somebody who only writes, from a terminal", () => {
    live("bob/claude", "b1", "listening");
    const say = (fromAgentId: string, toAgentId: string) =>
      svc.sendMessage({ fromAgentId, toAgentId, repo, repoId, kind: "message", body: "x" });
    expect(say("bob/claude", "dana").warning).toContain('"dana"');
    say("dana", "bob");
    expect(say("bob/claude", "dana").warning).toBeUndefined();
  });
});
