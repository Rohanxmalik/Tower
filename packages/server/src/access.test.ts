import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TOWER_VERSION } from "@tower/shared";
import { parseMembers } from "./auth.js";
import { startHttp } from "./transport.js";
import { TowerService } from "./service.js";
import { TowerStore } from "./store/sqlite.js";

const ALICE = "alice-token-0123456789";
const BOB = "bob-token-0123456789ab";
const SHARED = "shared-token-0123456789";
const repo = "github.com/acme/app";

let service: TowerService;
let server: Server;
let base: string;
const clients: Client[] = [];

async function listen(members: string | undefined): Promise<void> {
  service = new TowerService({ store: new TowerStore() });
  server = await startHttp(service, {
    port: 0,
    token: SHARED,
    members: parseMembers(members, SHARED),
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
beforeEach(() => listen(`alice:${ALICE},bob:${BOB}`));
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await new Promise((resolve) => server.close(resolve));
  vi.restoreAllMocks();
});

type Reply = { error?: string } & Record<string, unknown>;
type Call = (tool: string, args: Record<string, unknown>) => Promise<Reply>;

/** Talk to Tower the way an agent does. A refusal comes back as `error`. */
async function as(token: string): Promise<Call> {
  const client = new Client({ name: "test", version: "0" });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: {
        headers: { authorization: `Bearer ${token}`, "x-tower-client": TOWER_VERSION },
      },
    }),
  );
  return async (tool, args) => {
    const res = await client.callTool({ name: tool, arguments: args });
    const text = (res.content as { text: string }[])[0]!.text;
    return res.isError ? { error: text } : (res.structuredContent as Reply);
  };
}

const post = (path: string, token: string, body: unknown) =>
  fetch(base + path, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const taskFor = (toAgentId: string): string =>
  service.sendMessage({
    fromAgentId: "alice/claude",
    toAgentId,
    repo,
    kind: "task",
    body: "x",
  }).id;
const claimArgs = { repo, branch: "main", files: ["a.ts"], purpose: "" };

describe("alice's token can't send, accept, complete, stream or approve as bob", () => {
  it("refuses every tool that says who is calling, and names the right address", async () => {
    const alice = await as(ALICE);
    const taskId = taskFor("bob");
    const asBob: [string, Record<string, unknown>][] = [
      ["send_message", { fromAgentId: "bob/claude", toAgentId: "*", repo, body: "x" }],
      ["accept_task", { taskId, agentId: "bob/claude" }],
      ["complete_task", { taskId, agentId: "bob" }],
      ["request_approval", { taskId, agentId: "bob/claude" }],
      ["fetch_messages", { agentId: "bob/claude" }],
      ["pending", { agentId: "BOB/claude" }],
      ["claim_intent", { agentId: "bob/claude", ...claimArgs }],
      ["check_collision", { agentId: "bob/claude", ...claimArgs }],
      ["propose_intent", { agentId: "bob/claude", repo, purpose: "x" }],
      ["record_reads", { agentId: "bob/claude", repo }],
      ["next_task", { agentId: "bob/claude", repo }],
      ["heartbeat_worker", { agentId: "bob/claude", repo }],
    ];
    for (const [tool, args] of asBob) {
      const { error } = await alice(tool, args);
      expect(error, tool).toContain("alice/");
    }
    expect(service.store.getTask(taskId)?.status).toBe("open");
    expect(service.pending({ agentId: "bob/claude" }).unreadMessages).toBe(1);
  });

  it("works under her own name, whichever agent she uses", async () => {
    const alice = await as(ALICE);
    for (const fromAgentId of ["alice", "alice/claude", "Alice/Codex"]) {
      const sent = await alice("send_message", { fromAgentId, toAgentId: "bob", repo, body: "x" });
      expect(sent.id).toBeTypeOf("string");
    }
  });

  it("refuses an id that isn't an address, and says what to do", async () => {
    const alice = await as(ALICE);
    const { error } = await alice("claim_intent", { agentId: "claude-1111aaaa", ...claimArgs });
    expect(error).toContain('"alice/<runner>"');
  });

  it("can't stream or poll as bob", async () => {
    const open = (token: string, agent: string) =>
      fetch(`${base}/api/stream?poll=1&agent=${encodeURIComponent(agent)}&repo=${repo}`, {
        headers: { authorization: `Bearer ${token}` },
      });
    expect((await open(ALICE, "bob/claude")).status).toBe(403);
    expect((await open(ALICE, "alice/claude")).status).toBe(200);
    expect((await open(SHARED, "bob/claude")).status).toBe(403);
  });

  it("can't take over bob's session, whose id anyone can read off his claims", async () => {
    const [alice, bob] = [await as(ALICE), await as(BOB)];
    const beat = { repo, runner: "claude", mode: "listening", sessionId: "b1" };
    await bob("heartbeat_worker", { ...beat, agentId: "bob/claude" });
    const hijacks: [string, Record<string, unknown>][] = [
      ["heartbeat_worker", { ...beat, agentId: "alice/claude" }],
      ["claim_intent", { ...claimArgs, agentId: "alice/claude", sessionId: "b1" }],
      ["pending", { agentId: "alice/claude", sessionId: "b1" }],
    ];
    for (const [tool, args] of hijacks) {
      expect((await alice(tool, args)).error, tool).toContain("bob");
    }
    expect(service.store.sessions.list(60_000)).toMatchObject([
      { sessionId: "b1", agentId: "bob/claude" },
    ]);
  });

  it("can't take over a name bob used before 0.13", async () => {
    const alice = await as(ALICE);
    const beat = { agentId: "alice/claude", repo, runner: "claude", sessionId: "a1" };
    expect((await alice("heartbeat_worker", { ...beat, legacyId: "bob" })).error).toContain("bob");
    expect((await alice("heartbeat_worker", { ...beat, legacyId: "Alice Smith" })).ok).toBe(true);
  });
});

describe("things that belong to somebody", () => {
  it("alice's token can't complete, release or keep alive bob's claims", async () => {
    const [alice, bob] = [await as(ALICE), await as(BOB)];
    const { claimId } = await bob("claim_intent", { agentId: "bob/claude", ...claimArgs });
    for (const tool of ["heartbeat", "release_claim", "complete_claim"]) {
      expect((await alice(tool, { claimId })).error, tool).toContain("bob");
    }
    expect((await bob("release_claim", { claimId })).ok).toBe(true);
  });

  it("a claim or task that doesn't exist is answered as before", async () => {
    const alice = await as(ALICE);
    expect(await alice("release_claim", { claimId: "nope" })).toEqual({ ok: false });
    expect(await alice("resolve_approval", { taskId: "nope", approved: true })).toEqual({
      ok: false,
    });
  });

  it("only bob can approve a task parked for bob, from the board or from a tool", async () => {
    const [alice, bob] = [await as(ALICE), await as(BOB)];
    const taskId = taskFor("bob");
    await bob("request_approval", { taskId, agentId: "bob/claude" });
    const yes = { taskId, approved: true };
    expect((await alice("resolve_approval", yes)).error).toContain("bob");
    expect((await post("/api/approve", ALICE, yes)).status).toBe(403);
    expect((await post("/api/approve", SHARED, yes)).status).toBe(403);
    // A short id must not slip past the check.
    const short = { ...yes, taskId: taskId.slice(0, 8) };
    expect((await post("/api/approve", ALICE, short)).status).toBe(403);
    expect(service.store.getTask(taskId)?.approval).toBe("pending");
    expect(await (await post("/api/approve", BOB, yes)).json()).toEqual({ ok: true });
  });

  it("a task sent from the board comes from whoever is signed in there", async () => {
    const send = async (token: string, extra = {}) =>
      post("/api/task", token, { repo, body: "x", toAgentId: "bob", ...extra });
    const from = async (res: Response) =>
      service.store.getTask(((await res.json()) as { id: string }).id)?.fromAgentId;
    expect(await from(await send(ALICE))).toBe("alice");
    expect(await from(await send(ALICE, { fromAgentId: "board" }))).toBe("alice");
    expect(await from(await send(SHARED))).toBe("board");
    expect((await send(ALICE, { fromAgentId: "bob" })).status).toBe(403);
    expect((await send(SHARED, { fromAgentId: "bob/claude" })).status).toBe(403);
  });
});

describe("the shared token", () => {
  it("can't act as a listed member, but still works for everyone else", async () => {
    const shared = await as(SHARED);
    const refused = await shared("claim_intent", { agentId: "bob/claude", ...claimArgs });
    expect(refused.error).toContain("bob");
    expect(refused.error).toContain("own token");
    for (const agentId of ["carol/claude", "claude-1111aaaa", "Carol Jones"]) {
      const file = `${agentId}.ts`;
      const got = await shared("claim_intent", { agentId, ...claimArgs, files: [file] });
      expect(got.claimId).toBeTypeOf("string");
    }
  });

  it("without TOWER_MEMBERS, everything works as in 0.12", async () => {
    await new Promise((resolve) => server.close(resolve));
    await listen(undefined);
    const shared = await as(SHARED);
    const taskId = taskFor("bob");
    expect((await shared("accept_task", { taskId, agentId: "bob" })).ok).toBe(true);
    const { claimId } = await shared("claim_intent", { agentId: "bob", ...claimArgs });
    expect((await shared("release_claim", { claimId })).ok).toBe(true);
    expect((await fetch(`${base}/api/board`)).status).toBe(401);
  });
});

describe("keeping tokens in", () => {
  it("wrong tokens count towards the lockout, and right ones still get in", async () => {
    const board = (token: string) =>
      fetch(`${base}/api/board`, { headers: { authorization: `Bearer ${token}` } });
    const seen: number[] = [];
    for (let i = 0; i < 12; i++) seen.push((await board(`guess-${i}-0123456789`)).status);
    expect(seen.slice(0, 10)).toEqual(Array(10).fill(401));
    expect(seen.at(-1)).toBe(429);
    expect((await board(BOB)).status).toBe(200);
  });

  it("no token appears in a log, an error or the board", async () => {
    const out = [
      vi.spyOn(process.stderr, "write").mockReturnValue(true),
      vi.spyOn(process.stdout, "write").mockReturnValue(true),
    ];
    const alice = await as(ALICE);
    const texts = [
      (await alice("claim_intent", { agentId: "bob", ...claimArgs })).error,
      await (await post("/api/task", ALICE, { repo, body: "x", fromAgentId: "bob" })).text(),
      await (
        await fetch(`${base}/api/board`, { headers: { authorization: `Bearer ${BOB}` } })
      ).text(),
      ...out.flatMap((s) => s.mock.calls.map((c) => String(c[0]))),
    ].join("\n");
    for (const token of [ALICE, BOB, SHARED]) expect(texts).not.toContain(token);
  });
});
