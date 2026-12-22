import { beforeEach, describe, expect, it } from "vitest";
import type { SessionMode, TowerEvent } from "@tower/shared";
import { clock, fresh, human, remark, repo, send, service } from "./threads.test-helpers.js";

beforeEach(() => void fresh());

const beat = (agentId: string, sessionId: string, mode: SessionMode = "listening") =>
  service.heartbeatWorker({ agentId, sessionId, mode, repo, runner: "claude", status: "ok" });
/** What one window is pushed, or would be when it connects. */
const pushed = (agentId: string, sessionId: string): string[] =>
  service.store
    .eventsAfter(0, { agentId, sessionId, repo })
    .events.map((e) => (JSON.parse(e.payload) as TowerEvent).body);
/** Time goes by, and Tower looks after things as it does. */
const pass = (ms: number, meanwhile = () => {}): void => {
  for (let gone = 0; gone < ms; gone += 5_000) {
    clock.t += 5_000;
    meanwhile();
    service.sweep();
  }
};
const inbox = (agentId: string, sessionId: string, unreadOnly = false): string[] =>
  service.fetchMessages({ agentId, sessionId, repo, unreadOnly }).messages.map((m) => m.body);

describe("an answer goes to the window that asked", () => {
  beforeEach(() => {
    beat("alice/claude", "a1");
    beat("alice/claude", "a2");
    beat("bob/claude", "b1");
  });
  const ask = (extra = {}) => send("alice/claude", "bob", "how?", { sessionId: "a1", ...extra });
  const answer = (replyTo: string, body = "like this", to = "alice") =>
    send("bob/claude", to, body, { sessionId: "b1", replyTo });

  it("and not to its sibling", () => {
    answer(ask().id);
    expect(pushed("alice/claude", "a1")).toEqual(["like this"]);
    expect(pushed("alice/claude", "a2")).toEqual([]);
    expect(inbox("alice/claude", "a2")).toEqual([]);
  });

  it("nor does the result of a task, or news about it", () => {
    const { id } = ask({ kind: "task", body: "fix login" });
    const bob = { agentId: "bob/claude", sessionId: "b1" };
    service.acceptTask({ taskId: id, ...bob });
    service.completeTask({ taskId: id, ...bob, success: true, result: "fixed" });
    expect(pushed("alice/claude", "a1")).toEqual(["[done] fixed"]);
    expect(pushed("alice/claude", "a2")).toEqual([]);
  });

  it("everybody gets it when the asker can't be woken, or it is for somebody else", () => {
    beat("carol/claude", "c1", "interactive");
    beat("carol/claude", "c2");
    const first = send("carol/claude", "bob", "why?", { sessionId: "c1" });
    answer(first.id, "because", "carol");
    expect(pushed("carol/claude", "c2")).toEqual(["because"]);
    answer(ask().id, "ask carol", "carol");
    expect(pushed("carol/claude", "c2")).toEqual(["because", "ask carol"]);
  });

  it("once that window is closed or gone quiet, its siblings get what it hasn't read", () => {
    answer(ask().id, "read already");
    expect(inbox("alice/claude", "a1", true)).toEqual(["read already"]);
    answer(ask().id, "heard, but not marked as read");
    service.endSession({ agentId: "alice/claude", sessionId: "a1" });
    // It was there to hear it, so nobody else is woken. It isn't lost either.
    expect(pushed("alice/claude", "a2")).toEqual([]);
    expect(inbox("alice/claude", "a2", true)).toEqual(["heard, but not marked as read"]);

    beat("alice/claude", "a3");
    beat("alice/claude", "a2");
    const { id } = send("alice/claude", "bob", "and now?", { sessionId: "a3" });
    clock.t += 1;
    answer(id, "after a crash"); // since its last heartbeat
    const alive = () => void beat("alice/claude", "a2");
    pass(20_000, alive);
    expect(pushed("alice/claude", "a2")).not.toContain("after a crash"); // a slow heartbeat
    pass(60_000, alive);
    const got = pushed("alice/claude", "a2").filter((body) => body === "after a crash");
    expect(got).toHaveLength(1);
    expect(inbox("alice/claude", "a2")).toContain("after a crash");
  });

  it("while Tower was away nobody could say they are there, so nobody counts as gone", () => {
    pass(60_000, () => (beat("alice/claude", "a1"), beat("alice/claude", "a2")));
    answer(ask().id, "heard before it went away");
    clock.t += 1;
    clock.t += 5 * 60_000; // a deploy, or a laptop that slept
    beat("alice/claude", "a2"); // this one is back first
    service.sweep();
    pass(20_000, () => void beat("alice/claude", "a2"));
    beat("alice/claude", "a1");
    pass(60_000, () => (beat("alice/claude", "a1"), beat("alice/claude", "a2")));
    expect(pushed("alice/claude", "a2")).toEqual([]);
  });

  it("a window that turns out not to hear hands its answers on at once", () => {
    answer(ask().id, "can you hear me?");
    clock.t += 1_000;
    beat("alice/claude", "a1", "worker"); // anything but listening
    service.sweep();
    expect(pushed("alice/claude", "a2")).toEqual(["can you hear me?"]);
  });

  it("one held back reaches a sibling too, when the window is gone by the time it is let go", () => {
    const { id, threadId } = ask();
    service.conversations.stop(threadId!);
    expect(answer(id).held).toBe(true);
    service.endSession({ agentId: "alice/claude", sessionId: "a1" });
    expect(pushed("alice/claude", "a2")).toEqual([]);
    service.conversations.resume(threadId!);
    expect(pushed("alice/claude", "a2")).toEqual(["like this"]);
  });
});

describe("one's own words", () => {
  it("to everyone don't come back to one's other windows, now or later", () => {
    beat("alice/claude", "a1");
    beat("alice/claude", "a2");
    send("alice/claude", "*", "heads up", { sessionId: "a1" });
    for (const window of ["a2", "a3"]) {
      expect(pushed("alice/claude", window)).toEqual([]);
      expect(
        service.store.messages.waiting({ agentId: "alice/claude", sessionId: window, repo }),
      ).toEqual([]);
      expect(inbox("alice/claude", window)).toEqual([]);
    }
    const unread = service.pending({ agentId: "alice/claude", sessionId: "a2", repo });
    expect(unread.unreadMessages).toBe(0);
    expect(pushed("bob/claude", "b1")).toEqual(["heads up"]);
  });

  it("to another window of one's own can be read there, and are read then", () => {
    beat("alice/claude", "a1");
    beat("alice/claude", "a2");
    send("alice/claude", "alice", "take over the tests", { sessionId: "a1" });
    const count = (sessionId: string) =>
      service.pending({ agentId: "alice/claude", sessionId, repo }).unreadMessages;
    expect([count("a1"), count("a2")]).toEqual([0, 1]);
    expect(inbox("alice/claude", "a1", true)).toEqual([]);
    expect(inbox("alice/claude", "a2", true)).toEqual(["take over the tests"]);
    expect(count("a2")).toBe(0);
  });
});

describe("a message somebody has let go", () => {
  it("isn't cleaned away before anybody could read it, however long it was held", () => {
    const DAY = 24 * 60 * 60_000;
    const first = send("alice/claude", "bob", remark(0));
    service.conversations.stop(first.threadId!);
    send("alice/claude", "bob", "still true?");
    clock.t += 9 * DAY;
    service.conversations.resume(first.threadId!);
    service.store.prune();
    expect(inbox("bob/claude", "b1")).toContain("still true?");
    clock.t += 8 * DAY;
    service.store.prune();
    expect(inbox("bob/claude", "b1")).toEqual([]);
  });

  it("from a person expects an answer", async () => {
    human("bob", "how is it going?", { expectsReply: true });
    const [event] = service.store.eventsAfter(0, { agentId: "bob/claude", repo }).events;
    expect((JSON.parse(event!.payload) as TowerEvent).expectsReply).toBe(true);
  });
});
