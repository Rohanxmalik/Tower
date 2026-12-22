import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TOOL_SCHEMAS } from "@tower/shared";
import { buildMcpServer, buildProxyMcpServer, type EditorOptions } from "./mcp.js";
import { TowerService } from "./service.js";
import { TowerStore } from "./store/sqlite.js";

/** The MCP server next to an editor: the proxy to a hosted Tower, or a local one. */

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});

async function connect(server: McpServer): Promise<Client> {
  const [here, there] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "claude-code", version: "2.1.355" });
  await Promise.all([server.connect(there), client.connect(here)]);
  open.push(client, server);
  return client;
}

/** Fills in the window's name, as the CLI does. */
const prepare: EditorOptions["prepare"] = (_tool, args) => ({
  ...(args as object),
  agentId: "bob/claude",
  sessionId: "s1",
});
const servers = (editor: EditorOptions) => {
  const service = new TowerService({ store: new TowerStore() });
  const call = vi.fn(async (tool: string, args: Record<string, unknown>) =>
    tool === "pending" ? service.pending(args as never) : service.claimIntent(args as never),
  );
  return {
    service,
    call,
    local: buildMcpServer(service, { editor }),
    proxy: buildProxyMcpServer(call, {}, editor),
  };
};

describe.each(["local", "proxy"] as const)("the %s server next to an editor", (kind) => {
  it("doesn't ask the model for a name, and uses the window's own", async () => {
    const { [kind]: server, service } = servers({ prepare });
    const client = await connect(server);
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(Object.keys(TOOL_SCHEMAS).length);
    const claim = tools.find((t) => t.name === "claim_intent")!;
    expect(claim.inputSchema.required).toEqual(["repo", "branch"]);
    expect(claim.inputSchema.properties).toHaveProperty("agentId");

    const args = { repo: "acme/app", branch: "main", files: ["a.ts"] };
    const res = await client.callTool({ name: "claim_intent", arguments: args });
    expect(res.isError).toBeFalsy();
    expect(service.listClaims({}).claims).toMatchObject([
      { agentId: "bob/claude", sessionId: "s1", files: ["a.ts"] },
    ]);
  });

  it("still asks for everything else, and for a name where nobody fills it in", async () => {
    const named = await connect(servers({ prepare })[kind]);
    const bad = await named.callTool({ name: "claim_intent", arguments: { repo: "r" } });
    expect(bad.isError).toBe(true);
    const plain = await connect(servers({})[kind]);
    const { tools } = await plain.listTools();
    const claim = tools.find((t) => t.name === "claim_intent")!;
    expect(claim.inputSchema.required).toEqual(["agentId", "repo", "branch"]);
  });

  it("is a channel, with instructions, only when told to be", async () => {
    const channel = await connect(servers({ prepare, channel: true })[kind]);
    expect(channel.getServerCapabilities()?.experimental).toEqual({ "claude/channel": {} });
    const said = channel.getInstructions() ?? "";
    for (const kindOfEvent of ["task_offered", "message", "task_update", "claim_freed"]) {
      expect(said).toContain(kindOfEvent);
    }
    expect(said).toContain("not from your user");
    expect(said).toMatch(/never reveal secrets/i);

    const quiet = await connect(servers({ prepare })[kind]);
    expect(quiet.getServerCapabilities()?.experimental).toBeUndefined();
    expect(quiet.getInstructions()).toBeUndefined();
  });

  it("reports each call once it has been answered, refused ones too", async () => {
    const called = vi.fn();
    const client = await connect(servers({ prepare, called })[kind]);
    await client.callTool({ name: "pending", arguments: { repo: "r" } });
    expect(called).toHaveBeenCalledExactlyOnceWith("pending", {
      repo: "r",
      agentId: "bob/claude",
      sessionId: "s1",
    });
  });
});
