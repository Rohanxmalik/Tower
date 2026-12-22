import { describe, expect, it, vi } from "vitest";
import { OldTower } from "./old-tower.test-helpers.js";
import {
  connected,
  listen,
  proxy,
  repo,
  send,
  settle,
  useTower,
  who,
  type Listener,
} from "./stream-client.test-helpers.js";

useTower();

const session = "0123456789";
/** The name 0.12 knows this window by. */
const windowName = "claude-01234567";
const bobAt = (extra: object = {}) =>
  listen({ identity: { ...who("bob/claude", session), legacyId: "Bob Builder", ...extra } });

const asked = (tool: string) => proxy.requests.filter((r) => r.tool === tool);
/** Until Tower has been looked at `times` more, to the end: this window's name comes last. */
async function looks(times: number): Promise<void> {
  const whole = () => asked("list_tasks").filter((r) => r.args!.forAgentId === windowName).length;
  const enough = whole() + times;
  await vi.waitFor(() => expect(whole()).toBeGreaterThanOrEqual(enough), 8_000);
}
/** What arrived, without the one notice about mail from before. */
const news = (bob: Listener) => bob.events.filter((e) => e.from !== "tower").map((e) => e.body);

describe("a 0.12 server", () => {
  it("offers its tasks and hands on new mail, once each, and moves to the stream after an upgrade", async () => {
    const old = new OldTower();
    old.send("from last week");
    const task = old.send("fix login", { toAgentId: "bob", kind: "task" });
    const bob = bobAt({ projectId: "acme" });
    await bob.waitFor(2);
    expect(bob.events[0]).toMatchObject({
      type: "task_offered",
      key: `task:${task}`,
      taskId: task,
      from: "alice/claude",
      body: "fix login",
    });
    // Which of the old messages are unread, 0.12 only tells by marking them as read.
    expect(bob.events[1]).toMatchObject({ type: "message", from: "tower" });
    expect(bob.events[1]!.body).toMatch(/fetch_messages/);

    const hello = old.send("hello");
    await bob.waitFor(3);
    expect(bob.events[2]).toMatchObject({
      key: hello,
      type: "message",
      from: "alice/claude",
      to: "bob/claude",
      body: "hello",
      messageId: hello,
    });
    await looks(3);
    expect(bob.events).toHaveLength(3);
    // Only looked at: a crash here must not lose what nobody has read yet.
    expect(asked("fetch_messages").every((r) => r.args!.unreadOnly === false)).toBe(true);
    expect(old.fetch("bob/claude").map((m) => m.body)).toEqual(["from last week", "hello"]);

    old.upgrade();
    await connected();
    send("after the upgrade", { projectId: "acme" });
    await vi.waitFor(() => expect(bob.bodies()).toContain("after the upgrade"), 5_000);
  });

  it("mail that comes in during the first look isn't taken for old mail", async () => {
    const old = new OldTower();
    const { answer } = proxy.faults;
    let first = true;
    proxy.faults.answer = (r) => {
      const said = answer!(r);
      if (first && r.tool === "fetch_messages" && r.args!.agentId === windowName) {
        first = false;
        old.send("just now", { toAgentId: windowName });
      }
      return said;
    };
    const bob = bobAt();
    await bob.waitFor(1);
    expect(bob.events[0]!.body).toMatch(/1 unread/);
  });

  it("mail nobody reads under one name doesn't hide what comes in under another", async () => {
    const old = new OldTower();
    const bob = bobAt();
    await looks(1);
    old.send("b1", { toAgentId: "*" });
    old.send("b2", { toAgentId: "*" });
    await bob.waitFor(2);
    old.fetch("bob/claude"); // and never as "bob" or "Bob Builder"
    await looks(1);
    old.send("m1");
    old.send("m2");
    await bob.waitFor(4);
    expect(news(bob)).toEqual(["b1", "b2", "m1", "m2"]);
  });

  it("a reply that comes in right after the agent read its mail still arrives", async () => {
    const old = new OldTower();
    const bob = bobAt();
    await looks(1);
    old.send("m1");
    await bob.waitFor(1);
    // Read, and answered at once: the next look counts one unread message, as the last did.
    old.fetch("bob/claude");
    old.send("m2");
    await bob.waitFor(2);
    expect(news(bob)).toEqual(["m1", "m2"]);
  });

  it("hears what is sent to the name this window goes by there, such as the result of its task", async () => {
    const old = new OldTower();
    const bob = bobAt();
    await looks(1);
    const taskId = old.send("review it", { fromAgentId: windowName, toAgentId: "alice" });
    old.send("[done] ok", { toAgentId: windowName, kind: "task_update", replyTo: taskId });
    await bob.waitFor(1);
    expect(bob.events[0]).toMatchObject({ type: "task_update", taskId, body: "[done] ok" });
  });

  it("finds this repo's mail and tasks under its name or its id, and leaves other repos alone", async () => {
    const old = new OldTower();
    const elsewhere = { repo: "github.com/acme/site", repoId: "b".repeat(40) };
    const bob = bobAt();
    await looks(1);
    old.send("other mail", elsewhere);
    old.send("other task", { ...elsewhere, kind: "task" });
    old.send("by name", { repoId: undefined, repo: `https://${repo}.git` });
    // Models call the repo what they like; its id came along with the message.
    old.send("by id", { repo: "app" });
    old.send("task by id", { repo: "app", kind: "task" });
    await bob.waitFor(3);
    await looks(2);
    expect(news(bob).sort()).toEqual(["by id", "by name", "task by id"]);
  });

  it("doesn't bring back its own broadcasts, whatever name they went out under", async () => {
    const old = new OldTower();
    const bob = bobAt();
    await looks(1);
    old.send("mine", { fromAgentId: windowName, toAgentId: "*" });
    old.send("my task", { fromAgentId: "Bob Builder", toAgentId: "*", kind: "task" });
    old.send("hers", { toAgentId: "*" });
    await bob.waitFor(1);
    await looks(2);
    expect(news(bob)).toEqual(["hers"]);
  });

  it("reads the whole history only when something may be new in it", async () => {
    const old = new OldTower();
    for (let i = 0; i < 20; i++) old.send(`old ${i}`, { toAgentId: "*" });
    old.fetch("bob/claude");
    listen({
      identity: { ...who("bob/claude", session), legacyId: "Bob Builder" },
      timing: { rereadMs: 60_000 },
    });
    await looks(1);
    const first = asked("fetch_messages").length;
    await looks(5);
    expect(asked("fetch_messages")).toHaveLength(first);
  });
});

describe("a stray 404", () => {
  it("from in front of a 0.13 server doesn't make it an old one", async () => {
    send("m0", { kind: "task" });
    const bob = listen();
    await bob.waitFor(1);
    await connected();
    let strays = 1;
    proxy.faults.answer = (r) =>
      r.path === "/api/stream" && strays-- > 0 ? { status: 404 } : undefined;
    proxy.cut();
    send("m1");
    await bob.waitFor(2);
    await settle(200);
    expect(bob.bodies()).toEqual(["m0", "m1"]);
    expect(bob.said(/older than 0.13/)).toBe(0);
  });

  it("isn't asked about over and over when the server refuses the token", async () => {
    // A 0.12 server says 404 to the stream and 401 to everything else.
    proxy.faults.answer = (r) => ({ status: r.path === "/api/stream" ? 404 : 401 });
    const bob = listen({ timing: { heartbeatMs: 60_000 } });
    await vi.waitFor(() => expect(bob.said(/refused this client/)).toBe(1), 5_000);
    const before = proxy.requests.length;
    await settle(400);
    expect(proxy.requests).toHaveLength(before);
    expect(before).toBeLessThan(6); // the server locks an address out after ten
  });

  it("on every request keeps it polling, and says so", async () => {
    proxy.faults.answer = (r) => (r.path === "/api/stream" ? { status: 404 } : undefined);
    const bob = listen();
    await vi.waitFor(() => expect(bob.said(/polling failed/)).toBe(1), 5_000);
    expect(bob.said(/older than 0.13/)).toBe(0);
    expect(proxy.requests.some((r) => r.tool === "list_tasks")).toBe(false);
    proxy.faults.answer = undefined;
    send("m0");
    await bob.waitFor(1);
  });
});
