import { describe, expect, it } from "vitest";
import { TOOL_SCHEMAS, type ToolName } from "@tower/shared";
import { asSelf, forOldServer } from "./self.js";

const self = { agentId: "bob/claude", sessionId: "s1", legacyId: "Bob Builder" };
const stamp = (tool: ToolName, args: unknown) =>
  asSelf(tool, args, self) as Record<string, unknown>;

describe("asSelf — a window can only speak as itself", () => {
  it("puts the window's address and session on a call, and keeps the model's name as a label", () => {
    expect(stamp("claim_intent", { agentId: "backend-agent", repo: "r" })).toEqual({
      agentId: "bob/claude",
      sessionId: "s1",
      label: "backend-agent",
      repo: "r",
    });
  });

  it("covers every field that says who is calling, in every tool", () => {
    for (const tool of Object.keys(TOOL_SCHEMAS) as ToolName[]) {
      const shape = (TOOL_SCHEMAS[tool].input as unknown as { shape: object }).shape;
      const out = stamp(tool, { agentId: "x", fromAgentId: "x", author: "x", sessionId: "other" });
      for (const field of ["agentId", "fromAgentId", "author"]) {
        if (field in shape) expect(out[field], `${tool}.${field}`).toBe("bob/claude");
      }
      if ("sessionId" in shape) expect(out.sessionId, tool).toBe("s1");
    }
  });

  it("works without a name, and doesn't label the window with its own", () => {
    for (const agentId of [undefined, "", "bob", "Bob/Claude", "Bob Builder", 7]) {
      const out = stamp("claim_intent", { agentId, repo: "r" });
      expect(out.agentId).toBe("bob/claude");
      expect(out, String(agentId)).not.toHaveProperty("label");
    }
  });

  it("keeps a label the model chose itself, and adds none where a tool has no such field", () => {
    expect(stamp("claim_intent", { agentId: "x", label: "ui" }).label).toBe("ui");
    expect(stamp("send_message", { fromAgentId: "x", toAgentId: "alice" })).toEqual({
      fromAgentId: "bob/claude",
      sessionId: "s1",
      toAgentId: "alice",
    });
  });

  it("leaves who else a call is about alone", () => {
    const args = { toAgentId: "alice", forAgentId: "carol", assigneeAgentId: "dana" };
    expect(stamp("list_tasks", args)).toEqual(args);
    expect(stamp("heartbeat", { claimId: "c1" })).toEqual({ claimId: "c1" });
    expect(asSelf("claim_intent", null, self)).toBeNull();
  });
});

describe("forOldServer", () => {
  const args = { agentId: "bob/claude", toAgentId: "bob/claude", repo: "my-app", body: "hi" };
  const here = { ...self, repo: "github.com/acme/app" };

  it("changes who is speaking, not who is spoken to, and calls the repo by its real name", () => {
    expect(forOldServer(args, here, "claude-11111111")).toEqual({
      agentId: "claude-11111111",
      toAgentId: "bob/claude",
      repo: "github.com/acme/app",
      body: "hi",
    });
  });

  it("adds no repo where the call names none", () => {
    expect(forOldServer({ taskId: "t1", agentId: "bob/claude" }, here, "bob/claude")).toEqual({
      taskId: "t1",
      agentId: "bob/claude",
    });
  });
});
