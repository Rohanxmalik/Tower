import { describe, it, expect, afterEach } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { OUTPUT_SCHEMAS_0_12, TOOL_SCHEMAS, type ToolName } from "@tower/shared";
import { compatOutput } from "./compat.js";
import { buildMcpServer, buildProxyMcpServer } from "./mcp.js";
import { TowerService } from "./service.js";
import { startHttp } from "./transport.js";

const TOOLS = Object.keys(TOOL_SCHEMAS) as ToolName[];
const NEW_REASONS = ["not_addressed", "held_for_session", "at_capacity"];

const message = {
  id: "m1",
  repo: "r",
  fromAgentId: "alice/claude",
  toAgentId: "bob",
  kind: "message",
  body: "hi",
  createdAt: 1,
  threadId: "m1",
  expectsReply: true,
  held: true,
};
const task = {
  id: "t1",
  repo: "r",
  fromAgentId: "alice/claude",
  toAgentId: "bob",
  body: "b",
  status: "open",
  createdAt: 1,
  updatedAt: 1,
  files: ["a.ts"],
  leaseUntil: 2,
  attempts: 1,
};
const ref = { agentId: "bob/claude", repo: "r" };
const taskRef = { taskId: "t1", agentId: "bob/claude" };
const ok = { ok: true };

/** Per tool: valid arguments, the service method behind it, and what that method answers. */
const CASES: Record<ToolName, [Record<string, unknown>, keyof TowerService, object]> = {
  claim_intent: [{ ...ref, branch: "main" }, "claimIntent", { claimId: "c1", conflicts: [] }],
  check_collision: [{ repo: "r", branch: "main" }, "checkCollision", { conflicts: [] }],
  heartbeat: [{ claimId: "c1" }, "heartbeat", { ok: true, expiresAt: 1 }],
  complete_claim: [{ claimId: "c1" }, "completeClaim", ok],
  release_claim: [{ claimId: "c1" }, "releaseClaim", ok],
  list_claims: [{}, "listClaims", { claims: [] }],
  log_decision: [{ title: "t", author: "bob" }, "logDecision", { id: "d1" }],
  get_decisions: [{}, "getDecisions", { decisions: [] }],
  next_task: [ref, "nextTask", { task: null, reason: "none" }],
  send_message: [
    { fromAgentId: "bob/claude", toAgentId: "alice", repo: "r", body: "hi" },
    "sendMessage",
    { id: "m1", threadId: "m1", held: true, heldReason: "limit", warning: "w" },
  ],
  fetch_messages: [{ agentId: "bob/claude" }, "fetchMessages", { messages: [message] }],
  pending: [{ agentId: "bob/claude" }, "pending", { unreadMessages: 0, openTasks: 0 }],
  accept_task: [
    taskRef,
    "acceptTask",
    { ok: false, task, reason: "not_addressed", retryAfterMs: 5 },
  ],
  complete_task: [taskRef, "completeTask", ok],
  list_tasks: [{}, "listTasks", { tasks: [task] }],
  request_approval: [taskRef, "requestApproval", ok],
  resolve_approval: [{ taskId: "t1", approved: true }, "resolveApproval", ok],
  heartbeat_worker: [ref, "heartbeatWorker", { ok: true, warning: "w" }],
  propose_intent: [{ ...ref, purpose: "p" }, "proposeIntent", { matches: [] }],
  record_reads: [ref, "recordReads", { ok: true, recorded: 0 }],
};

/** A server from the future: every reply carries a field nobody has heard of. */
function newerService(replies: Partial<Record<ToolName, object>> = {}): TowerService {
  const service = new TowerService();
  for (const name of TOOLS) {
    const [, method, reply] = CASES[name];
    Object.assign(service, {
      [method]: () => ({ ...(replies[name] ?? reply), fromTheFuture: true }),
    });
  }
  return service;
}

const closers: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function serve(service: TowerService): Promise<URL> {
  const server: Server = await startHttp(service, { port: 0 });
  closers.push(() => new Promise((r) => server.close(r)));
  return new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
}

async function httpClient(url: URL, version?: string): Promise<Client> {
  const headers: Record<string, string> = version ? { "x-tower-client": version } : {};
  const client = new Client({ name: "http-test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  closers.push(() => client.close());
  return client;
}

/** An editor on a local MCP server. `listTools` is what makes the SDK validate replies. */
async function editorOn(server: McpServer): Promise<Client> {
  const [near, far] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "editor", version: "0.0.0" });
  await Promise.all([server.connect(far), client.connect(near)]);
  closers.push(() => client.close());
  await client.listTools();
  return client;
}

/** The 0.12 stdio proxy: frozen output schemas, the remote reply forwarded untouched. */
function proxy012(remote: Client): McpServer {
  const server = new McpServer({ name: "tower", version: "0.12.1" });
  for (const name of TOOLS) {
    server.registerTool(
      name,
      { inputSchema: TOOL_SCHEMAS[name].input, outputSchema: OUTPUT_SCHEMAS_0_12[name] },
      async (args: unknown) => {
        const res = await remote.callTool({ name, arguments: args as Record<string, unknown> });
        return {
          structuredContent: res.structuredContent as Record<string, unknown>,
          content: [{ type: "text" as const, text: "ok" }],
        };
      },
    );
  }
  return server;
}

const call = (client: Client, name: ToolName) =>
  client.callTool({ name, arguments: CASES[name][0] });

describe("a 0.12 proxy accepts every reply from a 0.13 server", () => {
  it("covers all 20 tools", async () => {
    const editor = await editorOn(proxy012(await httpClient(await serve(newerService()))));
    for (const name of TOOLS) {
      const res = await call(editor, name);
      expect(res.isError, `${name}: ${JSON.stringify(res.content)}`).toBeFalsy();
    }
  });

  it("removes each failure reason 0.12 doesn't know", async () => {
    for (const reason of NEW_REASONS) {
      const service = newerService({ accept_task: { ok: false, task: null, reason } });
      const editor = await editorOn(proxy012(await httpClient(await serve(service))));
      const res = await call(editor, "accept_task");
      expect(res.structuredContent, reason).toEqual({ ok: false, task: null });
    }
  });

  it("would reject the same replies if they were not stripped", async () => {
    const remote = await httpClient(await serve(newerService()), "0.13.0");
    const editor = await editorOn(proxy012(remote));
    await expect(call(editor, "send_message")).rejects.toThrow("additional properties");
  });
});

describe("x-tower-client decides what a reply carries", () => {
  it("leaves a 0.13 client's reply untouched", async () => {
    const client = await httpClient(await serve(newerService()), "0.13.0");
    const res = await call(client, "send_message");
    expect(res.structuredContent).toMatchObject({ warning: "w", fromTheFuture: true });
  });

  it("still tells an old or direct client the reason in words", async () => {
    const client = await httpClient(await serve(newerService()));
    const res = await call(client, "accept_task");
    expect(res.structuredContent).not.toHaveProperty("reason");
    expect(JSON.stringify(res.content)).toContain("not_addressed");
  });

  it("never strips on the local stdio path", async () => {
    const service = new TowerService();
    Object.assign(service, { heartbeatWorker: () => ({ ok: true, warning: "w" }) });
    const editor = await editorOn(buildMcpServer(service));
    const res = await call(editor, "heartbeat_worker");
    expect(res.structuredContent).toEqual({ ok: true, warning: "w" });
  });

  it("advertises the failure reasons as an enum", async () => {
    const client = await httpClient(await serve(new TowerService()), "0.13.0");
    const { tools } = await client.listTools();
    const schema = tools.find((t) => t.name === "accept_task")?.outputSchema as {
      properties: { reason: { enum?: string[] } };
      required?: string[];
    };
    expect(schema.properties.reason.enum).toEqual(expect.arrayContaining(NEW_REASONS));
    expect(schema.required).not.toContain("reason");
  });
});

describe("the 0.13 proxy ignores what it doesn't know", () => {
  it("drops unknown fields and reasons, and keeps the words", async () => {
    const reply = { ok: false, task: null, reason: "from_the_future", fromTheFuture: true };
    const editor = await editorOn(buildProxyMcpServer(async () => reply, {}));
    const res = await call(editor, "accept_task");
    expect(res.structuredContent).toEqual({ ok: false, task: null });
    expect(JSON.stringify(res.content)).toContain("from_the_future");
  });

  it("passes a reply it can't parse through, so the failure is the same as before", async () => {
    const editor = await editorOn(buildProxyMcpServer(async () => ({ id: 5 }), {}));
    const res = await call(editor, "send_message");
    expect(res.isError).toBe(true);
  });
});

describe("compatOutput", () => {
  const reply = { id: "m1", warning: "w" };

  it("passes 0.13 and later through untouched", () => {
    for (const version of ["0.13.0", "0.13.2", "0.20.0", "1.0.0"]) {
      expect(compatOutput("send_message", reply, version), version).toBe(reply);
    }
  });

  it("strips for an older, missing or unreadable version", () => {
    for (const version of [undefined, "", "0.12.1", "0.9.0", "next", "13"]) {
      expect(compatOutput("send_message", reply, version), String(version)).toEqual({ id: "m1" });
    }
  });

  it("keeps a reason 0.12 knows", () => {
    const refused = { ok: false, task: null, reason: "already_accepted" };
    expect(compatOutput("accept_task", refused)).toEqual(refused);
  });

  it("returns the original when it can't parse, rather than break the call", () => {
    const odd = { id: 5 };
    expect(compatOutput("send_message", odd)).toBe(odd);
    expect(compatOutput("accept_task", null)).toBeNull();
  });
});
