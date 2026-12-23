import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { TowerService, TowerStore, startHttp } from "@tower/server";
import { buildService } from "./lib.js";
import { isWindowOpen } from "./open-windows.js";
import { gitRepoId, repoIdentity } from "./repo-identity.js";
import { makeRepo, removeRepo } from "./identity.test-helpers.js";
import { openWindow, type Window } from "./editor.test-helpers.js";

const LIVE = { TOWER_CHANNEL_LIVE: "1" };
const DAY = 24 * 60 * 60_000;

let dir: string; // bob's checkout
let service: TowerService;
let server: Server;
let remote: { url: string };
const windows: Window[] = [];

beforeEach(async () => {
  dir = makeRepo();
  service = new TowerService({ store: new TowerStore({ sessionFirstMs: 0 }) });
  server = await startHttp(service, { port: 0 });
  remote = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` };
  const alice = {
    agentId: "alice/claude",
    sessionId: "a1",
    runner: "claude",
    status: "ok",
  } as const;
  service.heartbeatWorker({ ...alice, ...scope() }); // so that Tower knows her
});
afterEach(async () => {
  await Promise.all(windows.splice(0).map((w) => w.close()));
  await new Promise((resolve) => server.close(resolve));
  removeRepo(dir);
});

const scope = () => ({ repo: "github.com/acme/app", ...repoIdentity(dir) });
const fromAlice = (extra: object = {}): string =>
  service.sendMessage({
    fromAgentId: "alice/claude",
    sessionId: "a1",
    toAgentId: "bob",
    ...scope(),
    kind: "message",
    body: "hello",
    ...extra,
  }).id;

async function open(
  opts: Partial<Parameters<typeof openWindow>[2]> = {},
  args: Parameters<typeof openWindow>[1] = { remote, channel: true },
): Promise<Window> {
  const window = await openWindow(dir, args, { session: "b1", env: LIVE, ...opts });
  windows.push(window);
  return window;
}
const session = () => service.store.sessions.list(DAY).find((s) => s.agentId.startsWith("bob"));
const listening = () => vi.waitFor(() => expect(session()?.mode).toBe("listening"), 5_000);

describe("the checkout", () => {
  it("is marked as somebody's, but not by the agent that a worker runs", async () => {
    await open({ env: { ...LIVE, TOWER_RUN: "1" } });
    expect(isWindowOpen(dir)).toBe(false);
    await open({ session: "b2" });
    expect(isWindowOpen(dir)).toBe(true);
  });
});

describe("a window opened with `tower start`", () => {
  it("is woken by a message within three seconds, and answers under its own name", async () => {
    const bob = await open();
    await listening();
    expect(session()).toMatchObject({ agentId: "bob/claude", sessionId: "b1" });
    const sentAt = Date.now();
    const id = fromAlice({ expectsReply: true });
    await vi.waitFor(() => expect(bob.notes).toHaveLength(1), 3_000);
    expect(Date.now() - sentAt).toBeLessThan(3_000);
    const [note] = bob.notes;
    expect(note).toMatchObject({
      content: "hello",
      meta: { kind: "message", from: "alice/claude", reply_to: id, expects_reply: "true" },
    });

    // No name given, as the instructions leave it. The reply reaches alice as bob's.
    await bob.call("send_message", {
      toAgentId: note!.meta.from,
      replyTo: note!.meta.reply_to,
      repo: "github.com/acme/app",
      body: "hi",
    });
    const { messages } = service.fetchMessages({ agentId: "alice/claude", unreadOnly: true });
    expect(messages).toMatchObject([{ fromAgentId: "bob/claude", body: "hi", replyTo: id }]);
  });

  it("takes a task that was sent to it and reports back", async () => {
    const bob = await open();
    await listening();
    const id = fromAlice({ kind: "task", body: "fix login" });
    await vi.waitFor(() => expect(bob.notes).toHaveLength(1), 3_000);
    expect(bob.notes[0]!.meta).toMatchObject({ kind: "task_offered", task_id: id });
    expect((await bob.call("accept_task", { taskId: id, agentId: "some-agent" })).ok).toBe(true);
    expect(service.store.getTask(id)).toMatchObject({ assigneeAgentId: "bob/claude" });
    expect(service.store.getTask(id)?.leaseUntil).toBeGreaterThan(Date.now());
    await bob.call("complete_task", { taskId: id, success: true, result: "done" });
    const news = service.fetchMessages({ agentId: "alice/claude", unreadOnly: true }).messages;
    expect(news).toMatchObject([{ kind: "task_update", replyTo: id }]);
  });

  it("keeps the name the model makes up as a label, so helpers don't share files", async () => {
    const bob = await open();
    const claim = { repo: "github.com/acme/app", branch: "main", files: ["a.ts"] };
    await bob.call("claim_intent", { agentId: "api-helper", ...claim });
    expect(service.listClaims({}).claims).toMatchObject([
      { agentId: "bob/claude", sessionId: "b1", label: "api-helper", repoId: gitRepoId(dir) },
    ]);
    const other = await bob.call("claim_intent", { agentId: "ui-helper", ...claim });
    expect(other.blocking).toBe(true);
  });

  it("marks messages read once Claude has shown that it hears them, not before", async () => {
    const bob = await open();
    await listening();
    const unread = () => service.pending({ agentId: "bob/claude" }).unreadMessages;
    const first = fromAlice();
    fromAlice({ body: "second" });
    await vi.waitFor(() => expect(bob.notes).toHaveLength(2), 3_000);
    expect(unread()).toBe(2);
    await bob.call("send_message", {
      toAgentId: "alice",
      replyTo: first,
      repo: "github.com/acme/app",
      body: "hi",
    });
    await vi.waitFor(() => expect(unread()).toBe(0));
    fromAlice({ body: "third" });
    await vi.waitFor(() => expect(bob.notes).toHaveLength(3), 3_000);
    await vi.waitFor(() => expect(unread()).toBe(0));
  });

  it("isn't woken by somebody who isn't on the project's list", async () => {
    mkdirSync(join(dir, ".tower"), { recursive: true });
    writeFileSync(join(dir, ".tower", "policy.yaml"), "members:\n  - carol\n");
    const bob = await open();
    await listening();
    fromAlice();
    fromAlice({ fromAgentId: "carol/claude", sessionId: "c1", body: "from carol" });
    const carol = {
      agentId: "carol/claude",
      sessionId: "c1",
      runner: "claude",
      status: "ok",
    } as const;
    service.heartbeatWorker({ ...carol, ...scope() });
    fromAlice({ fromAgentId: "carol/claude", sessionId: "c1", body: "again" });
    await vi.waitFor(() => expect(bob.notes.map((n) => n.content)).toEqual(["again"]), 3_000);
    expect(bob.logs.join()).toContain("alice/claude");
  });
});

describe("a window that isn't a channel", () => {
  it.each([
    ["opened without tower start", { env: {} }, { channel: true }],
    ["whose server wasn't told to be one", {}, { channel: false }],
    ["of another editor", { name: "cursor-vscode" }, { channel: true }],
  ])("%s isn't listening and is sent nothing, but holds its tasks", async (_what, opts, args) => {
    const bob = await open(opts, { remote, ...args });
    await vi.waitFor(() => expect(session()?.mode).toBe("interactive"), 5_000);
    const id = fromAlice({ kind: "task", body: "x" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(bob.notes).toEqual([]);
    expect((await bob.call("accept_task", { taskId: id })).ok).toBe(true);
    expect(service.store.getTask(id)?.leaseUntil).toBeGreaterThan(Date.now());
  });
});

describe("without a hosted Tower", () => {
  it("two windows in one repository wake each other through its file", async () => {
    const bob = await open({}, { channel: true });
    const carol = await open(
      { session: "c1", env: { ...LIVE, TOWER_USER: "carol" } },
      { channel: true },
    );
    // Both are there once each has said so in the file they share.
    const look = new TowerStore({ path: join(dir, ".tower", "tower.db") });
    await vi.waitFor(() => expect(look.sessions.list(DAY)).toHaveLength(2), 5_000);
    look.close();
    await bob.call("send_message", { toAgentId: "carol", repo: "whatever", body: "psst" });
    await vi.waitFor(() => expect(carol.notes).toHaveLength(1), 3_000);
    expect(carol.notes[0]).toMatchObject({ content: "psst", meta: { from: "bob/claude" } });
  });
});

describe("what the hooks claim and what the model claims", () => {
  it("meet in one place without a hosted Tower too, whatever the model calls the repo", async () => {
    const bob = await open({}, { channel: false });
    const carols = { agentId: "carol/claude", repo: "app", branch: "main", files: ["a.ts"] };
    const hook = buildService(dir);
    hook.claimIntent({ ...carols, ...repoIdentity(dir), symbols: [], purpose: "" });
    hook.store.close();
    const res = await bob.call("claim_intent", { ...carols, agentId: "x", repo: "My Project" });
    expect(res.blocking).toBe(true);
  });
});

describe("the server beside an editor", () => {
  it("stops when the editor closes, and leaves the session to its hook or its lease", async () => {
    const bob = await open();
    await listening();
    const started = Date.now();
    await windows.splice(0)[0]!.close();
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(session()?.sessionId).toBe("b1");
    expect(bob.logs.join()).not.toMatch(/error|failed/i);
  });

  it("never agrees to the protocol version in which channels don't work", async () => {
    const bob = await open();
    // Ask for it by name, whatever this SDK would ask for by itself.
    const { protocolVersion } = (await bob.client.request(
      {
        method: "initialize",
        params: {
          protocolVersion: "2026-07-28",
          capabilities: {},
          clientInfo: { name: "claude-code", version: "2.1.355" },
        },
      },
      (await import("@modelcontextprotocol/sdk/types.js")).InitializeResultSchema,
    )) as { protocolVersion: string };
    expect(protocolVersion).not.toBe("2026-07-28");
    expect(protocolVersion < "2026").toBe(true);
  });
});

describe("a task that a worker is asking a person about", () => {
  const worker = {
    agentId: "bob/cmd",
    sessionId: "w1",
    mode: "worker",
    runner: "cmd",
    status: "ok",
  } as const;

  it("is no sign that this window doesn't hear", { timeout: 60_000 }, async () => {
    let ahead = 0;
    const now = () => Date.now() + ahead;
    const beats = vi.spyOn(service, "heartbeatWorker");
    const window = await open({ timing: { heartbeatMs: 30 }, now });
    const offered = (count: number) =>
      vi.waitFor(() => expect(window.notes).toHaveLength(count), 5_000);
    const sixMinutesOn = async () => {
      ahead += 6 * 60_000;
      // Three more, the last of them answered, however long that takes on a busy computer.
      const enough = beats.mock.calls.length + 4;
      await vi.waitFor(
        () => expect(beats.mock.calls.length).toBeGreaterThanOrEqual(enough),
        20_000,
      );
      return window.logs.some((line) => line.includes("may not be hearing"));
    };
    const parked = fromAlice({ kind: "task", body: "one" });
    await offered(1);
    service.heartbeatWorker({ ...worker, ...scope() });
    expect(service.requestApproval({ taskId: parked, ...worker }).ok).toBe(true);
    expect(await sixMinutesOn()).toBe(false);
    fromAlice({ kind: "task", body: "two" });
    await offered(2);
    expect(await sixMinutesOn()).toBe(true); // nobody touched this one
    beats.mockRestore();
  });
});
