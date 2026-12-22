import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import webpush from "web-push";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TOOL_SCHEMAS, TOWER_VERSION, TURN_LIMITS, turnWarning } from "@tower/shared";
import { parseMembers } from "./auth.js";
import { startHttp } from "./transport.js";
import {
  bodiesFor,
  chat,
  clock,
  fresh,
  remark,
  repo,
  send,
  service,
} from "./threads.test-helpers.js";

const ALICE = "alice-token-0123456789";
const SHARED = "shared-token-0123456789";

let server: Server;
let base: string;
const clients: Client[] = [];

async function listen(members?: string): Promise<void> {
  fresh();
  server = await startHttp(service, {
    port: 0,
    token: SHARED,
    members: parseMembers(members, SHARED),
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await new Promise((resolve) => server.close(resolve));
  vi.restoreAllMocks();
});

async function post(path: string, body: unknown, token = SHARED) {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function agent(token = SHARED) {
  const client = new Client({ name: "test", version: "0" });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: {
        headers: { authorization: `Bearer ${token}`, "x-tower-client": TOWER_VERSION },
      },
    }),
  );
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  return res.structuredContent as Record<string, unknown>;
}

describe("limits set by people", () => {
  it("each of the five limits holds at exactly that many turns; any other number is refused", async () => {
    await listen();
    expect(TURN_LIMITS).toEqual([6, 10, 15, 25, 50]);
    for (const turns of TURN_LIMITS) {
      fresh({ store: service.store });
      clock.t += 2 * 60 * 60_000; // so the last round's paused thread isn't joined
      const set = await post("/api/settings/turns", { repo, turns, confirmed: true });
      expect(set.status).toBe(200);
      const thread = chat(1)[0]!.threadId!;
      const rest = chat(turns, 1, thread);
      expect(rest.map((s) => s.held ?? false)).toEqual([...Array(turns - 1).fill(false), true]);
    }
    const thread = chat(1)[0]!.threadId!;
    for (const turns of [0, 1, 7, 16, 100, "10"]) {
      const repoWide = await post("/api/settings/turns", { repo, turns, confirmed: true });
      const one = await post("/api/thread/limit", { threadId: thread, turns, confirmed: true });
      expect([repoWide.status, one.status]).toEqual([400, 400]);
      expect(one.body.error).toMatch(/6, 10, 15, 25, 50/);
    }
  }, 30_000);

  it("a limit above 15 is refused without confirmation, and the reply contains the warning", async () => {
    await listen();
    const thread = chat(1)[0]!.threadId!;
    for (const turns of [25, 50]) {
      for (const [path, target] of [
        ["/api/settings/turns", { repo }],
        ["/api/thread/limit", { threadId: thread }],
      ] as const) {
        const res = await post(path, { ...target, turns });
        expect(res).toEqual({ status: 400, body: { error: turnWarning(turns), confirm: true } });
      }
    }
    expect(turnWarning(25)).toContain("Up to 25 replies with nobody checking.");
    expect(service.boardSnapshot().turnSettings).toEqual([]);
    expect((await post("/api/thread/limit", { threadId: thread, turns: 15 })).status).toBe(200);
    expect(service.boardSnapshot().threads[0]!.limit).toBe(15);
  });

  it("a thread's own limit beats the repo's", async () => {
    await listen();
    await post("/api/settings/turns", { repo, turns: 15 });
    const thread = chat(1)[0]!.threadId!;
    await post("/api/thread/limit", { threadId: thread, turns: 6 });
    expect(chat(6, 1, thread).at(-1)!.held).toBe(true);
    expect(service.boardSnapshot().turnSettings).toContainEqual({ repoKey: repo, repo, turns: 15 });
  });

  it("continue releases what was held, stop holds everything", async () => {
    await listen();
    const thread = chat(1)[0]!.threadId!;
    expect((await post("/api/thread/stop", { threadId: thread })).status).toBe(200);
    expect(send("bob/claude", "alice", remark(1)).heldReason).toBe("stopped");
    expect((await post("/api/thread/continue", { threadId: thread })).status).toBe(200);
    expect(bodiesFor("alice/claude")).toEqual([remark(1)]);
    for (const path of ["/api/thread/continue", "/api/thread/stop"]) {
      const res = await post(path, { threadId: "nothing" });
      expect(res).toEqual({ status: 404, body: { error: expect.stringMatching(/thread/) } });
      expect((await post(path, {})).status).toBe(400);
      expect((await post(path, { threadId: thread }, "wrong-token-0123456789")).status).toBe(401);
    }
  });

  it("no MCP tool can change a limit, continue a thread or stop one", async () => {
    await listen();
    const client = await agent();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(TOOL_SCHEMAS).sort());
    expect(tools).toHaveLength(20);
    for (const tool of tools) {
      const fields = Object.keys(tool.inputSchema.properties ?? {});
      for (const field of ["turns", "threadId", "confirmed", "turnLimit", "needsHuman"]) {
        expect(fields).not.toContain(field);
      }
    }
    const sent = chat(6);
    const threadId = sent[0]!.threadId;
    const extra = { threadId, turns: 50, confirmed: true, human: true, origin: "human" };
    const out = await call(client, "send_message", {
      fromAgentId: "alice/claude",
      toAgentId: "bob",
      repo,
      body: remark(6),
      replyTo: sent[5]!.id,
      ...extra,
    });
    expect(out).toMatchObject({ held: true, heldReason: "limit" });
    const task = await call(client, "send_message", {
      fromAgentId: "alice/claude",
      toAgentId: "bob",
      repo,
      body: remark(7),
      kind: "task",
    });
    expect(await call(client, "resolve_approval", { taskId: task.id, approved: true })).toEqual({
      ok: false,
    });
    expect(service.boardSnapshot().threads[0]).toMatchObject({ needsHuman: "limit", limit: 6 });
  });
});

describe("what the routes accept", () => {
  it("takes the start of a thread id", async () => {
    await listen();
    const thread = chat(1)[0]!.threadId!;
    const short = thread.slice(0, 8);
    expect((await post("/api/thread/limit", { threadId: short, turns: 10 })).status).toBe(200);
    expect((await post("/api/thread/stop", { threadId: `${short}…` })).status).toBe(200);
    const body = { repo, toAgentId: "bob", body: "go", threadId: short };
    expect((await post("/api/message", body)).body.threadId).toBe(thread);
  });

  it("says which field is wrong when confirmed isn't true or false", async () => {
    await listen();
    const res = await post("/api/settings/turns", { repo, turns: 25, confirmed: "true" });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/confirmed/);
  });
});

describe("people's messages", () => {
  it("a message from a person wakes the agent and is theirs, not the body's", async () => {
    await listen(`alice:${ALICE}`);
    const body = { repo, toAgentId: "bob", body: "hello", from: "carol" };
    const mine = await post("/api/message", body, ALICE);
    expect(mine.status).toBe(200);
    await post("/api/message", { ...body, body: "from the board" });
    const messages = service.store.listMessages().map((m) => [m.fromAgentId, m.origin, m.body]);
    expect(messages).toContainEqual(["alice", "human", "hello"]);
    expect(messages).toContainEqual(["board", "human", "from the board"]);
    expect(bodiesFor("bob/claude")).toEqual(["hello", "from the board"]);
  });

  it("with their own token, board is that person and nobody else can be named", async () => {
    await listen(`alice:${ALICE},bob:bob-token-0123456789ab`);
    const body = { repo, toAgentId: "bob", body: "hello" };
    const post1 = await post("/api/message", { ...body, fromAgentId: "board" }, ALICE);
    const post2 = await post("/api/message", { ...body, fromAgentId: "alice/claude" }, ALICE);
    expect([post1.status, post2.status]).toEqual([200, 200]);
    const other = await post("/api/message", { ...body, fromAgentId: "bob/claude" }, ALICE);
    expect(other.status).toBe(403);
    const senders = service.store.listMessages().map((m) => m.fromAgentId);
    expect(senders.sort()).toEqual(["alice", "alice/claude"]);
  });

  it("with the shared token, a sender keeps their name unless someone has a token for it", async () => {
    await listen(`alice:${ALICE}`);
    const body = { repo, toAgentId: "bob", body: "hello" };
    expect((await post("/api/message", { ...body, fromAgentId: "carol/claude" })).status).toBe(200);
    expect((await post("/api/message", { ...body, fromAgentId: "alice/claude" })).status).toBe(403);
    const messages = service.store.listMessages().map((m) => [m.fromAgentId, m.origin]);
    expect(messages).toEqual([["carol/claude", "human"]]);
  });

  it("can be put into a thread by name", async () => {
    await listen();
    const thread = chat(7).at(-1)!.threadId!;
    const res = await post("/api/message", {
      repo,
      toAgentId: "bob",
      body: "go",
      threadId: thread,
    });
    expect(res.body.threadId).toBe(thread);
    expect(service.boardSnapshot().threads[0]).toMatchObject({ held: 0, turns: 0 });
    const gone = { repo, toAgentId: "bob", body: "go", threadId: "nothing" };
    expect((await post("/api/message", gone)).status).toBe(404);
    expect((await post("/api/message", { repo, body: "" })).status).toBe(400);
  });

  it("a task from the board is a person's: offered, and no limit on it", async () => {
    await listen();
    const res = await post("/api/task", { repo, body: "ship it", toAgentId: "bob" });
    expect(res.status).toBe(200);
    expect(bodiesFor("bob/claude")).toEqual(["ship it"]);
    expect(service.store.listMessages()[0]!.origin).toBe("human");
  });
});

describe("who the sender is", () => {
  it("a message from a person asks for an answer", async () => {
    await listen();
    const body = { repo, toAgentId: "bob/claude", body: "how is it going?" };
    expect((await post("/api/message", body)).status).toBe(200);
    expect((await post("/api/message", { ...body, toAgentId: "*" })).status).toBe(200);
    const { events } = service.store.eventsAfter(0, { agentId: "bob/claude", repo });
    const asks = (i: number) =>
      (JSON.parse(events[i]!.payload) as { expectsReply: boolean }).expectsReply;
    expect(asks(0)).toBe(true);
    expect(asks(1)).toBe(false); // or every window there is would answer
  });

  it("with person tokens, a sender is known only if the token proves it", async () => {
    await listen(`alice:${ALICE}`);
    const message = (fromAgentId: string, body: string) => ({
      fromAgentId,
      toAgentId: "bob",
      repo,
      body,
    });
    await call(await agent(), "send_message", message("carol/claude", "shared token"));
    await call(await agent(ALICE), "send_message", message("alice/claude", "her own"));
    expect(bodiesFor("bob/claude")).toEqual(["her own"]);
    const origins = service.store.listMessages().map((m) => [m.body, m.origin]);
    expect(origins).toContainEqual(["shared token", "unknown"]);
  });

  it("sends one phone notification when a thread needs a human", async () => {
    const push = vi.spyOn(webpush, "sendNotification").mockResolvedValue({} as never);
    await listen();
    service.store.addPushSub("https://push.example/e1", JSON.stringify({ endpoint: "e1" }));
    const sent = chat(6);
    chat(3, 6, sent[5]!.id);
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    const payload = JSON.parse(String(push.mock.calls[0]![1])) as { title: string; tag: string };
    expect(payload.title).toMatch(/needs you/i);
    expect(payload.tag).toBe(sent[0]!.threadId);
  });
});
