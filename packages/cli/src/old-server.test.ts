import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/** What the CLI says to a hosted Tower of a given version. */
const calls: { tool: string; args: Record<string, unknown> }[] = [];
let version: string | undefined;
let claims: unknown[] = [];

vi.mock("./remote.js", async (original) => ({
  ...(await original<typeof import("./remote.js")>()),
  remoteConfig: () => ({ url: "http://tower.invalid/mcp" }),
  openRemote: vi.fn(),
  withRemote: async (_cfg: unknown, fn: (call: unknown, v?: string) => Promise<unknown>) =>
    fn(async (tool: string, args: Record<string, unknown>) => {
      calls.push({ tool, args });
      if (tool === "list_claims") return { claims };
      if (tool === "list_tasks") return { tasks: [] };
      return { ok: true };
    }, version),
}));

const { cmdRelease } = await import("./commands.js");
const { cmdWork } = await import("./worker.js");
const { baseOpts, collect, endWorkerTest, git, initRepo, startWorkerTest } =
  await import("./worker.test-helpers.js");

let dir: string;
beforeEach(() => {
  dir = startWorkerTest();
  initRepo(dir);
  git(dir, ["config", "user.email", "bob@example.com"]);
  git(dir, ["config", "user.name", "Bob Builder"]);
  calls.length = 0;
  claims = [{ id: "c1", agentId: "bob/claude" }];
  vi.stubGlobal("fetch", async () => ({ ok: false }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  endWorkerTest(dir);
});

const release = () => cmdRelease(dir, "bob/claude", () => {}, "s1");

describe("ending a session on a hosted Tower", () => {
  it("releases claims one by one, then says the session ended", async () => {
    version = "0.13.0";
    await release();
    expect(calls.map((c) => c.tool)).toEqual(["list_claims", "release_claim", "heartbeat_worker"]);
    expect(calls[2]!.args).toMatchObject({ agentId: "bob/claude", sessionId: "s1", ended: true });
  });

  it("sends a 0.12 server no heartbeat: it would show the closed session as online", async () => {
    for (version of ["0.12.1", undefined]) {
      calls.length = 0;
      await release();
      expect(calls.map((c) => c.tool)).toEqual(["list_claims", "release_claim"]);
    }
  });
});

describe("the worker and a 0.12 server", () => {
  it("also lists what was sent to the old git name, which that server can't match up", async () => {
    version = "0.12.1";
    await cmdWork(dir, { ...baseOpts, agentId: "bob/cmd", auto: true }, collect().out);
    const listed = calls.filter((c) => c.tool === "list_tasks").map((c) => c.args.forAgentId);
    expect(listed).toEqual(["bob/cmd", "Bob Builder"]);
  });
});
