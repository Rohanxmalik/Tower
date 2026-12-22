import { beforeEach, describe, expect, it } from "vitest";
import { parsePolicy } from "./engine/sequencer.js";
import {
  bodiesFor,
  chat,
  clock,
  eventsFor,
  fresh,
  inbox,
  remark,
  repo,
  send,
  service,
} from "./threads.test-helpers.js";

const MINUTE = 60_000;
beforeEach(() => void fresh());

const human = (to: string, body: string, replyTo?: string) =>
  service.sendMessage(
    {
      fromAgentId: "board",
      toAgentId: to,
      repo,
      kind: "message",
      body,
      ...(replyTo ? { replyTo } : {}),
    },
    { human: true },
  );

describe("turns", () => {
  it("the 7th agent-only turn is held and the thread needs a human; a human reply releases it", () => {
    const sent = chat(6);
    expect(sent.some((s) => s.held)).toBe(false);
    const [seventh] = chat(1, 6, sent[5]!.id);
    expect(seventh).toMatchObject({ held: true, heldReason: "limit", threadId: sent[0]!.id });
    expect(seventh!.warning).toMatch(/person.*board/i);
    expect(bodiesFor("bob/claude")).not.toContain(remark(6));
    expect(inbox("bob/claude")).not.toContain(remark(6));
    expect(service.pending({ agentId: "bob/claude", repo }).unreadMessages).toBe(3);
    expect(service.boardSnapshot().threads[0]).toMatchObject({
      id: sent[0]!.id,
      needsHuman: "limit",
      held: 1,
      turns: 6,
      limit: 6,
      participants: ["alice/claude", "bob/claude"],
    });

    human("bob/claude", "carry on", seventh!.id);
    expect(bodiesFor("bob/claude").slice(-2)).toEqual([remark(6), "carry on"]);
    expect(inbox("bob/claude")).toContain(remark(6));
    expect(service.boardSnapshot().threads[0]).toMatchObject({ turns: 0, held: 0 });
    expect(service.boardSnapshot().threads[0]!.needsHuman).toBeUndefined();
    expect(chat(1, 7, seventh!.id)[0]!.held).toBeUndefined();
  });

  it("leaving out replyTo doesn't avoid the limit", () => {
    for (let i = 0; i < 6; i++) {
      const [from, to] = i % 2 ? ["bob/claude", "alice"] : ["alice/claude", "bob"];
      expect(send(from!, to!, remark(i)).held).toBeUndefined();
    }
    expect(send("alice/claude", "bob", remark(6)).held).toBe(true);
    // Waiting a while doesn't either: a paused thread stays joinable for an hour.
    clock.t += 30 * MINUTE;
    expect(send("bob/claude", "alice", remark(7)).held).toBe(true);
    clock.t += 61 * MINUTE;
    expect(send("bob/claude", "alice", remark(8)).held).toBeUndefined();
  });

  it("nor do broadcasts", () => {
    const held = [0, 1, 2, 3, 4, 5, 6, 7].map((i) =>
      i % 2 ? send("bob/claude", "alice", remark(i)) : send("alice/claude", "*", remark(i)),
    );
    expect(held.map((s) => s.held ?? false)).toEqual([...Array(6).fill(false), true, true]);
  });

  it("three messages in a row by one agent are one turn", () => {
    const first = send("alice/claude", "bob", remark(0));
    send("alice", "bob", remark(1));
    send("alice/claude", "bob", remark(2));
    expect(service.boardSnapshot().threads[0]).toMatchObject({ id: first.threadId, turns: 1 });
  });

  it("replyTo to somebody else's conversation doesn't move a message into it", () => {
    const theirs = send("carol/claude", "bob", remark(0));
    const mine = send("alice/claude", "bob", remark(1), { replyTo: theirs.id });
    expect(mine.threadId).not.toBe(theirs.threadId);
    expect(service.store.listMessages({ limit: 1 })[0]!.replyTo).toBe(theirs.id);
  });

  it("jobs handed out in a row are separate threads, until the roles flip", () => {
    const a = send("alice/claude", "bob", remark(0), { kind: "task" });
    const b = send("alice/claude", "bob", remark(1), { kind: "task" });
    expect(b.threadId).not.toBe(a.threadId);
    const back = send("bob/claude", "alice", remark(2), { kind: "task" });
    expect(back.threadId).toBe(b.threadId);
  });

  it("delegating back and forth runs into the limit, and the held task is out of reach", () => {
    const ids = [0, 1, 2, 3, 4, 5, 6].map((i) => {
      const [from, to] = i % 2 ? ["bob/claude", "alice"] : ["alice/claude", "bob"];
      return send(from!, to!, remark(i), { kind: "task" });
    });
    const held = ids[6]!;
    expect(held).toMatchObject({ held: true, heldReason: "limit" });
    expect(eventsFor("bob/claude").map((e) => e.taskId)).not.toContain(held.id);
    const listed = service.listTasks({ repo, forAgentId: "bob/claude" }).tasks.map((t) => t.id);
    expect(listed).not.toContain(held.id);
    expect(listed).toContain(ids[0]!.id);
    expect(service.acceptTask({ taskId: held.id, agentId: "bob/claude" })).toMatchObject({
      ok: false,
      reason: "awaiting_approval",
    });
    expect(service.requestApproval({ taskId: held.id, agentId: "bob/claude" }).ok).toBe(false);

    service.conversations.resume(held.threadId!);
    expect(eventsFor("bob/claude").map((e) => e.taskId)).toContain(held.id);
    expect(service.acceptTask({ taskId: held.id, agentId: "bob/claude" }).ok).toBe(true);
  });

  it("a held broadcast task isn't handed to a free window either", () => {
    const beat = () =>
      service.heartbeatWorker({
        agentId: "bob/claude",
        sessionId: "b1",
        mode: "listening",
        repo,
        runner: "claude",
        status: "ok",
      });
    beat();
    const first = send("alice/claude", "*", remark(0));
    service.conversations.stop(first.threadId!);
    const held = send("alice/claude", "*", remark(1), { kind: "task", replyTo: first.id });
    const stopped = send("alice/claude", "*", remark(2));
    expect(stopped).toMatchObject({ held: true, heldReason: "stopped" });
    clock.t += 2 * MINUTE;
    beat();
    service.sweep();
    expect(eventsFor("bob/claude").map((e) => e.taskId)).not.toContain(held.id);
    const sync = service.store.waitingFor({ agentId: "bob/claude", sessionId: "b1", repo });
    expect(sync.map((e) => e.body)).toEqual([remark(0)]);
  });

  it("a task_update on a task of your own is never held; any other one is", () => {
    const task = send("alice/claude", "bob", remark(0), { kind: "task" });
    service.acceptTask({ taskId: task.id, agentId: "bob/claude" });
    service.conversations.stop(task.threadId!);
    const update = { kind: "task_update" as const, replyTo: task.id };
    expect(send("bob/claude", "alice", remark(1), update).held).toBeUndefined();
    // alice gave the task out; she was never the one doing it.
    expect(send("alice/claude", "bob", remark(2), update).held).toBe(true);
    // And the result always gets through.
    service.completeTask({ taskId: task.id, agentId: "bob/claude", success: true, result: "ok" });
    expect(bodiesFor("alice/claude")).toContain("[done] ok");
  });

  it("the task_update of somebody whose lease ran out is still theirs", () => {
    service.heartbeatWorker({
      agentId: "bob/claude",
      sessionId: "b1",
      mode: "listening",
      repo,
      runner: "claude",
      status: "ok",
    });
    const task = send("alice/claude", "bob", remark(0), { kind: "task" });
    service.acceptTask({ taskId: task.id, agentId: "bob/claude", sessionId: "b1" });
    service.sweep();
    for (let i = 0; i < 30; i++) {
      clock.t += 5000;
      service.sweep();
    }
    expect(service.store.getTask(task.id)!.status).toBe("open");
    service.conversations.stop(task.threadId!);
    const late = send("bob/claude", "alice", remark(1), { kind: "task_update", replyTo: task.id });
    expect(late.held).toBeUndefined();
  });

  it("Tower's own notices are never held and aren't turns", () => {
    const sent = chat(6);
    const claim = service.claimIntent({
      agentId: "alice/claude",
      repo,
      branch: "main",
      files: ["a.ts"],
      symbols: [{ file: "a.ts", symbol: "f", sig: "c1:one", sigText: "f()" }],
      purpose: "",
    });
    service.claimIntent({
      agentId: "bob/claude",
      repo,
      branch: "main",
      files: ["b.ts"],
      symbols: [],
      reads: [{ file: "a.ts", symbol: "f", sig: "c1:one" }],
      purpose: "",
    });
    service.conversations.stop(sent[0]!.threadId!);
    service.completeClaim({
      claimId: claim.claimId!,
      symbols: [{ file: "a.ts", symbol: "f", sig: "c1:two", sigText: "f(x)" }],
    });
    expect(bodiesFor("bob/claude").at(-1)).toContain("f(x)");
    expect(service.store.listMessages({ limit: 1 })[0]!.origin).toBe("system");
    expect(service.boardSnapshot().threads[0]!.turns).toBe(6);
  });
});

describe("repeating", () => {
  const same = "Are you finished with the login page yet";

  it("three near-identical messages pause the thread; three different ones don't", () => {
    expect([0, 1, 2].map((i) => send("alice/claude", "carol", remark(i)).held)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    send("alice/claude", "bob", same);
    send("alice/claude", "bob", `${same}?`);
    const third = send("alice/claude", "bob", `so, ${same}`);
    expect(third).toMatchObject({ held: true, heldReason: "repeating" });
    expect(send("bob/claude", "alice", remark(5)).heldReason).toBe("repeating");
  });

  it("compares text with no words as it stands", () => {
    send("alice/claude", "bob", "??");
    send("alice/claude", "bob", " ?? ");
    expect(send("alice/claude", "bob", "??").heldReason).toBe("repeating");
    const other = fresh();
    for (const body of ["??", "!!", "..."]) send("alice/claude", "bob", body);
    expect(other.boardSnapshot().threads[0]!.needsHuman).toBeUndefined();
  });
});

describe("one notification", () => {
  it("a paused thread sends one phone notification, not one per held message", () => {
    const paused: string[] = [];
    service.onThreadPaused = (thread) => paused.push(`${thread.id} ${thread.needsHuman}`);
    const sent = chat(6);
    expect(paused).toEqual([]);
    chat(3, 6, sent[5]!.id);
    expect(paused).toEqual([`${sent[0]!.id} limit`]);
    service.conversations.stop(sent[0]!.id);
    expect(paused).toHaveLength(1);
    service.conversations.resume(sent[0]!.id);
    service.conversations.stop(sent[0]!.id);
    expect(paused.at(-1)).toBe(`${sent[0]!.id} stopped`);
  });
});

describe("rate limit", () => {
  const now = (from = "alice/claude", body = "x") =>
    service.sendMessage({ fromAgentId: from, toAgentId: "bob", repo, kind: "message", body });

  it("the 11th message in a minute is refused with a retry time", () => {
    for (let i = 0; i < 10; i++) {
      now("alice/claude", remark(i));
      clock.t += 1000;
    }
    expect(() => now()).toThrow(/10 messages a minute.*50 seconds/);
    expect(service.store.listMessages()).toHaveLength(10);
    expect(() => now("bob/claude")).not.toThrow();
    expect(() => human("bob", "people aren't limited")).not.toThrow();
    clock.t += 50_000;
    expect(() => now()).not.toThrow();
  });

  it("can be changed", () => {
    fresh({ messagesPerMin: 2 });
    now("alice/claude", remark(0));
    now("alice/claude", remark(1));
    expect(() => now("alice/claude", remark(2))).toThrow(/2 messages a minute/);
  });
});

describe("who is known", () => {
  it("an unknown sender's message is stored and flagged on the board, and creates no event", () => {
    const message = send("dana/claude", "bob", "hello");
    const task = send("dana/claude", "bob", "do this", { kind: "task" });
    const open = send("dana/claude", "*", "anyone", { kind: "task" });
    expect(message.held).toBeUndefined();
    expect(service.store.events.latest()).toBe(0);
    expect(inbox("bob/claude")).toContain("hello");
    const board = service.boardSnapshot();
    expect(board.messages.map((m) => m.origin)).toEqual(["unknown", "unknown", "unknown"]);
    expect(board.tasks.map((t) => t.id).sort()).toEqual([task.id, open.id].sort());

    service.heartbeatWorker({
      agentId: "bob/claude",
      sessionId: "b1",
      mode: "listening",
      repo,
      runner: "claude",
      status: "ok",
    });
    clock.t += 2 * MINUTE;
    service.sweep();
    expect(service.store.waitingFor({ agentId: "bob/claude", sessionId: "b1", repo })).toEqual([]);
    service.store.adoptForeign();
    // Taken, parked and approved, or left by a silent agent: still no event.
    expect(service.requestApproval({ taskId: open.id, agentId: "bob/claude" }).ok).toBe(true);
    service.resolveApproval({ taskId: open.id, approved: true });
    expect(service.acceptTask({ taskId: task.id, agentId: "bob/claude" }).ok).toBe(true);
    expect(service.store.events.latest()).toBe(0);
  });

  it("uses the policy's list of members when there is one", () => {
    fresh({ policy: parsePolicy("members: [dana]") });
    send("alice/claude", "bob", "joined but not listed");
    send("dana/codex", "bob", "listed");
    expect(bodiesFor("bob/claude")).toEqual(["listed"]);
  });

  it('an agent calling send_message as "board" or "tower" is not treated as human or system', () => {
    for (const name of ["board", "tower"]) {
      fresh();
      service.store.sessions.join({ repo }, name);
      const sent = chat(6);
      service.conversations.stop(sent[0]!.threadId!);
      const out = send(name, "bob", "carry on", { replyTo: sent[5]!.id });
      expect(out.threadId).not.toBe(sent[0]!.threadId);
      const inThread = send("alice/claude", "bob", remark(9), { replyTo: sent[5]!.id });
      expect(inThread.held).toBe(true);
      expect(service.store.listMessages({ limit: 2 })[1]!.origin).toBeUndefined();
      const now = (body: string) =>
        service.sendMessage({ fromAgentId: name, toAgentId: "bob", repo, kind: "message", body });
      for (let i = 0; i < 9; i++) now(remark(10 + i));
      expect(() => now("one more")).toThrow(/minute/);
    }
  });
});
