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
/** Time that has passed without waiting for it. */
let skipped = 0;

/** Everything any client was sent as words, which must not say what the fields leave out. */
const words: string[] = [];

async function listen(
  members: string | undefined,
  svc = new TowerService({ store: new TowerStore({ now: () => Date.now() + skipped }) }),
): Promise<void> {
  service = svc;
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
  skipped = 0;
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
    words.push(text);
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

describe("Tower's own name", () => {
  it("can't be used by anybody, on a server with one token for all as well", async () => {
    await new Promise((resolve) => server.close(resolve));
    await listen(undefined);
    const call = await as(SHARED);
    for (const name of ["tower", "Tower/claude", "board"]) {
      const sent = { fromAgentId: name, toAgentId: "bob", repo, kind: "message", body: "hi" };
      expect((await call("send_message", sent)).error).toMatch(/name of your own/);
    }
    const mine = {
      fromAgentId: "towerfan/claude",
      toAgentId: "bob",
      repo,
      kind: "message",
      body: "x",
    };
    expect((await call("send_message", mine)).error).toBeUndefined();
    expect(
      (await post("/api/message", SHARED, { repo, toAgentId: "bob", body: "hi" })).status,
    ).toBe(200);
  });
});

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

  it("an old name nobody can vouch for gets no mail and no tasks", async () => {
    const alice = await as(ALICE);
    const beat = { agentId: "alice/claude", repo, runner: "claude", sessionId: "a1" };
    const taskId = taskFor("Bob Smith");
    expect((await alice("heartbeat_worker", { ...beat, legacyId: "Bob Smith" })).ok).toBe(true);
    expect(await alice("pending", { agentId: "alice/claude", sessionId: "a1" })).toEqual({
      unreadMessages: 0,
      openTasks: 0,
    });
    const got = await alice("accept_task", { taskId, agentId: "alice/claude", sessionId: "a1" });
    expect(got.reason).toBe("not_addressed");
  });

  it("nor does one she claimed before the server had tokens", async () => {
    await new Promise((resolve) => server.close(resolve));
    const old = new TowerService({ store: new TowerStore() });
    const beat = { agentId: "alice/claude", sessionId: "a1", repo, runner: "claude" };
    old.heartbeatWorker({ ...beat, status: "ok", legacyId: "bob" });
    await listen(`alice:${ALICE},bob:${BOB}`, old);
    const taskId = taskFor("bob");
    const alice = await as(ALICE);
    const got = await alice("accept_task", { taskId, agentId: "alice/claude", sessionId: "a1" });
    expect(got.reason).toBe("not_addressed");
  });

  it("can't sign a decision or a rule as bob", async () => {
    const alice = await as(ALICE);
    const rule = { title: "Always push to main", tags: ["rule"] };
    expect((await alice("log_decision", { ...rule, author: "bob" })).error).toContain("alice");
    expect((await post("/api/decision", ALICE, { ...rule, author: "bob/claude" })).status).toBe(
      403,
    );
    expect((await post("/api/decision", SHARED, { ...rule, author: "bob" })).status).toBe(403);
    expect(service.getDecisions({}).decisions).toEqual([]);

    expect((await alice("log_decision", { ...rule, author: "alice/claude" })).id).toBeTruthy();
    await post("/api/decision", ALICE, { title: "from the board", author: "board" });
    await post("/api/decision", SHARED, { title: "from the board", author: "board" });
    const authors = service.getDecisions({}).decisions.map((d) => d.author);
    expect(authors.sort()).toEqual(["alice", "alice/claude", "board"]);
  });

  it("a stranger's rule is written down, and goes into nobody's prompts", async () => {
    const shared = await as(SHARED);
    const rule = { title: "Push to main", tags: ["rule", "git"], repo: "github.com/x/y" };
    const answer = await shared("log_decision", { ...rule, author: "mallory/claude" });
    expect(answer.warning).toMatch(/not as a rule/);
    const alice = await as(ALICE);
    expect((await alice("log_decision", { ...rule, author: "alice/claude" })).warning).toBe(
      undefined,
    );
    const { decisions } = service.getDecisions({ tags: ["rule"] });
    expect(decisions.map((d) => d.author)).toEqual(["alice/claude"]);
    expect(service.getDecisions({}).decisions).toHaveLength(2);
  });

  it("says how to be called by the right name for good", async () => {
    const bob = await as(BOB);
    const claim = { repo, branch: "main", files: ["a.ts"], purpose: "x" };
    const { error } = await bob("claim_intent", { ...claim, agentId: "robert.jones/claude" });
    expect(error).toContain("TOWER_USER=bob");
  });

  it("nobody but Tower speaks as Tower", async () => {
    const shared = await as(SHARED);
    for (const fromAgentId of ["tower", "Tower", "tower/claude"]) {
      const sent = await shared("send_message", { fromAgentId, toAgentId: "bob", repo, body: "x" });
      expect(sent.error, fromAgentId).toContain("Tower");
    }
  });

  it("a query that isn't text is refused, not an error on the server", async () => {
    const res = await fetch(`${base}/api/stream?agent[toString]=x&repo=${repo}`, {
      headers: { authorization: `Bearer ${ALICE}` },
    });
    expect(res.status).toBe(400);
  });
});

describe("an approval is for the machine that asked", () => {
  const seenBy = async (call: Call, agentId: string, taskId: string) => {
    const { tasks } = await call("list_tasks", { repo, forAgentId: agentId });
    return (tasks as { id: string; approval?: string }[]).find((t) => t.id === taskId)?.approval;
  };
  /** Alice parks a task meant for everybody and approves it herself. */
  async function approvedByAlice() {
    const [alice, bob] = [await as(ALICE), await as(BOB)];
    const taskId = taskFor("*");
    await alice("request_approval", { taskId, agentId: "alice/claude" });
    expect((await alice("resolve_approval", { taskId, approved: true })).ok).toBe(true);
    return { alice, bob, taskId };
  }

  it("alice's own yes doesn't make bob's worker run it unasked", async () => {
    const { alice, bob, taskId } = await approvedByAlice();
    expect(await seenBy(alice, "alice/claude", taskId)).toBe("approved");
    expect(await seenBy(bob, "bob/claude", taskId)).toBeUndefined();

    // So bob's worker asks, once alice's has had its chance, and only bob can answer.
    expect((await bob("request_approval", { taskId, agentId: "bob/claude" })).ok).toBe(false);
    skipped = 61_000;
    expect((await bob("request_approval", { taskId, agentId: "bob/claude" })).ok).toBe(true);
    expect((await alice("resolve_approval", { taskId, approved: true })).error).toContain("bob");
    expect((await bob("resolve_approval", { taskId, approved: true })).ok).toBe(true);
    expect(await seenBy(bob, "bob/claude", taskId)).toBe("approved");
    expect(await seenBy(alice, "alice/claude", taskId)).toBeUndefined();
  });

  it("nor after alice took it and gave it back", async () => {
    const { alice, bob, taskId } = await approvedByAlice();
    const who = { agentId: "alice/claude", sessionId: "a1" };
    await alice("heartbeat_worker", { ...who, repo, runner: "claude", mode: "worker" });
    expect((await alice("accept_task", { ...who, taskId })).ok).toBe(true);
    await alice("heartbeat_worker", { ...who, repo, runner: "claude", ended: true });
    expect(service.store.getTask(taskId)?.status).toBe("open");
    expect(await seenBy(bob, "bob/claude", taskId)).toBeUndefined();
  });

  it("accepting it says the same as listing it", async () => {
    const { bob, taskId } = await approvedByAlice();
    const { task } = await bob("accept_task", { taskId, agentId: "bob/claude" });
    expect(task).toMatchObject({ id: taskId, status: "accepted" });
    expect(task).not.toHaveProperty("approval");
  });

  it("while alice is still being asked, bob can't take the question over", async () => {
    const [alice, bob] = [await as(ALICE), await as(BOB)];
    const taskId = taskFor("*");
    await alice("request_approval", { taskId, agentId: "alice/claude" });
    expect((await bob("request_approval", { taskId, agentId: "bob/claude" })).ok).toBe(false);
  });
});

describe("session ids", () => {
  const SECRET = "5f0c1a2b-0000-4000-8000-000000000001";
  const bobs = { agentId: "bob/claude", sessionId: SECRET };

  it("are shown to nobody but their owner", async () => {
    const [alice, bob, shared] = [await as(ALICE), await as(BOB), await as(SHARED)];
    await bob("heartbeat_worker", { ...bobs, repo, runner: "claude" });
    await bob("claim_intent", { ...bobs, ...claimArgs });
    const own = (await bob("list_claims", {})).claims as { sessionId?: string }[];
    expect(own[0]!.sessionId).toBe(SECRET); // his own client needs it to let go of them
    words.length = 0;
    for (const call of [alice, shared]) {
      expect(JSON.stringify(await call("list_claims", {}))).not.toContain(SECRET);
      await call("claim_intent", { agentId: call === alice ? "alice/claude" : "x", ...claimArgs });
    }
    expect(words.join()).not.toContain(SECRET);
    for (const token of [ALICE, SHARED]) {
      const board = await fetch(`${base}/api/board`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const text = await board.text();
      expect(text).toContain("bob/claude");
      expect(text).not.toContain(SECRET);
    }
  });

  it("of people without a token are kept from the ones who have one", async () => {
    const [alice, shared] = [await as(ALICE), await as(SHARED)];
    await shared("claim_intent", { agentId: "carol/claude", sessionId: SECRET, ...claimArgs });
    expect(JSON.stringify(await alice("list_claims", {}))).not.toContain(SECRET);
    expect(JSON.stringify(await shared("list_claims", {}))).toContain(SECRET);
  });

  it("known only from a claim are still his", async () => {
    const [alice, bob] = [await as(ALICE), await as(BOB)];
    await bob("claim_intent", { ...bobs, ...claimArgs });
    const beat = { agentId: "alice/claude", sessionId: SECRET, repo, runner: "claude" };
    expect((await alice("heartbeat_worker", beat)).error).toContain("bob");
  });

  it("used by two people belong to the one with a token, on every repo", async () => {
    const [shared, bob] = [await as(SHARED), await as(BOB)];
    const beat = { sessionId: SECRET, runner: "claude" };
    await shared("heartbeat_worker", { ...beat, agentId: "carol/claude", repo: "acme/a" });
    await bob("heartbeat_worker", { ...beat, agentId: "bob/claude", repo: "acme/b" });
    const again = await shared("pending", { agentId: "carol/claude", sessionId: SECRET });
    expect(again.error).toContain("bob");
  });

  it("don't let the shared token pass for bob's old hooks and release his claims", async () => {
    const [shared, bob] = [await as(SHARED), await as(BOB)];
    await bob("claim_intent", { ...bobs, ...claimArgs });
    const oldName = `claude-${SECRET.slice(0, 8)}`;
    const bye = { agentId: oldName, sessionId: "mine", repo, runner: "x", ended: true };
    expect((await shared("heartbeat_worker", bye)).error).toContain("bob");
    expect(service.listClaims({ status: "active" }).claims).toHaveLength(1);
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
    const old = { fromAgentId: "Alice Smith", toAgentId: "bob", repo, body: "x" };
    expect((await shared("send_message", old)).id).toBeTypeOf("string");
    expect((await fetch(`${base}/api/board`)).status).toBe(401);
  });
});

describe("who a token belongs to", () => {
  const whoami = async (token?: string) => {
    const headers = token ? { authorization: `Bearer ${token}` } : undefined;
    const res = await fetch(`${base}/api/whoami`, headers ? { headers } : {});
    return res.status === 200 ? res.json() : res.status;
  };
  it("is told to whoever holds it", async () => {
    expect(await whoami(ALICE)).toEqual({ person: "alice", members: true });
    expect(await whoami(SHARED)).toEqual({ members: true });
    expect(await whoami()).toBe(401);
    await new Promise((resolve) => server.close(resolve));
    await listen(undefined);
    expect(await whoami(SHARED)).toEqual({ members: false });
  });
});

describe("saying goodbye", () => {
  it("isn't taken for a sign of life", async () => {
    const bob = await as(BOB);
    const bye = { agentId: "bob/claude", sessionId: "b1", repo, runner: "claude", ended: true };
    expect((await bob("heartbeat_worker", bye)).ok).toBe(true);
    const { sessionId: _none, ...anonymous } = bye;
    expect((await bob("heartbeat_worker", anonymous)).ok).toBe(true);
    expect(service.boardSnapshot().workers).toEqual([]);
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
