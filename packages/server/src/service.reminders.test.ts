import { beforeEach, describe, expect, it } from "vitest";
import type { SessionMode } from "@tower/shared";
import { TowerService } from "./service.js";
import { TowerStore } from "./store/sqlite.js";

const repo = "github.com/acme/app";
const MINUTE = 60_000;

let clock: { t: number };
let svc: TowerService;
beforeEach(() => {
  clock = { t: 1_000_000_000 };
  svc = new TowerService({ store: new TowerStore({ now: () => clock.t }) });
  beat("alice/claude", "a1", "interactive");
});

const beat = (agentId: string, sessionId: string, mode: SessionMode): void =>
  void svc.heartbeatWorker({ agentId, sessionId, mode, repo, runner: "claude", status: "ok" });
const bob = { agentId: "bob/claude", sessionId: "b1" };

/** Time passes with Tower running, and bob's window open. */
function wait(minutes: number, mode: SessionMode = "listening"): void {
  for (let i = 0; i < minutes * 4; i++) {
    clock.t += 15_000;
    beat("bob/claude", "b1", mode);
    svc.sweep();
  }
}
function holding(mode: SessionMode = "listening"): string {
  beat("bob/claude", "b1", mode);
  const alice = { fromAgentId: "alice/claude", sessionId: "a1" };
  const { id } = svc.sendMessage({
    ...alice,
    toAgentId: "bob",
    repo,
    kind: "task",
    body: "fix it",
  });
  expect(svc.acceptTask({ ...bob, taskId: id }).ok).toBe(true);
  svc.fetchMessages({ ...bob, unreadOnly: true });
  return id;
}
const status = (id: string) => svc.store.getTask(id)?.status;
/** What Tower has told bob's window that it hasn't read. Reading it is not a sign of life. */
const told = (): string[] =>
  svc.store.messages.fetch({ ...bob, unreadOnly: true }).map((m) => m.body);

describe("a window that holds a task and does nothing", () => {
  it("is reminded once after ten minutes, and loses it twenty minutes later", () => {
    const id = holding();
    wait(9);
    expect(told()).toEqual([]);
    wait(2);
    const [reminder, ...more] = told();
    expect(more).toEqual([]);
    expect(reminder).toContain("fix it");
    expect(reminder).toContain(id);
    wait(18);
    expect(told()).toEqual([]);
    expect(status(id)).toBe("accepted");
    wait(3);
    expect(status(id)).toBe("open");
    expect(told()[0]).toContain("given back");
    const news = svc.fetchMessages({ agentId: "alice/claude", unreadOnly: true }).messages;
    expect(news.map((m) => m.body)).toEqual([expect.stringContaining("[REOPENED]")]);
  });

  it("wakes the window: the reminder is pushed to it", () => {
    holding();
    const before = svc.store.events.latest();
    wait(11);
    const to = { ...bob, repo };
    const pushed = svc.store.eventsAfter(before, to).events.map((e) => JSON.parse(e.payload));
    expect(pushed).toMatchObject([{ type: "message", from: "tower" }]);
  });

  it("any call to Tower starts the clock again, and it can be reminded again later", () => {
    const id = holding();
    wait(11);
    expect(told()).toHaveLength(1);
    svc.pending(bob);
    wait(9);
    expect(told()).toEqual([]);
    wait(2);
    expect(told()).toHaveLength(1);
    svc.pending(bob);
    wait(25);
    svc.pending(bob);
    wait(25);
    expect(status(id)).toBe("accepted");
  });

  it("its client marking the reminder as read is not an answer", () => {
    const id = holding();
    wait(11);
    const [reminder] = svc.store.messages.fetch({ ...bob, unreadOnly: false }).slice(-1);
    svc.fetchMessages({ ...bob, unreadOnly: true, ids: [reminder!.id] });
    expect(told()).toEqual([]);
    wait(21);
    expect(status(id)).toBe("open");
  });

  it("a window nobody can wake is left alone: its person may be at lunch", () => {
    const id = holding("interactive");
    wait(60, "interactive");
    expect(told()).toEqual([]);
    expect(status(id)).toBe("accepted");
  });

  it("a worker is left alone too: it runs its task to the end", () => {
    const id = holding("worker");
    wait(60, "worker");
    expect(told()).toEqual([]);
    expect(status(id)).toBe("accepted");
  });

  it("doesn't count time in which Tower itself was away", () => {
    const id = holding();
    wait(11);
    told();
    clock.t += 60 * MINUTE; // the server is down
    beat("bob/claude", "b1", "listening");
    svc.sweep();
    expect(status(id)).toBe("accepted");
  });
});
