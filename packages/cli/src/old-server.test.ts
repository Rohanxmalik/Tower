import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

/** What the CLI says to a hosted Tower of a given version. */
const calls: { tool: string; args: Record<string, unknown> }[] = [];
let version: string | undefined;
let claims: unknown[] = [];
let inbox: unknown[] = [];
/** What bob has accepted. */
let accepted: unknown[] = [];
/** Make a call fail, as the server would. */
let fail: (args: Record<string, unknown>) => Error | undefined = () => undefined;

vi.mock("./remote.js", async (original) => ({
  ...(await original<typeof import("./remote.js")>()),
  remoteConfig: () => ({ url: "http://tower.invalid/mcp" }),
  openRemote: vi.fn(),
  withRemote: async (_cfg: unknown, fn: (call: unknown, v?: string) => Promise<unknown>) =>
    fn(async (tool: string, args: Record<string, unknown>) => {
      calls.push({ tool, args });
      const failure = fail(args);
      if (failure) throw failure;
      if (tool === "claim_intent") return { claimId: "c9", conflicts: [] };
      if (tool === "record_reads") return { ok: true, recorded: 1, conflicts: [] };
      if (tool === "pending") {
        const unreadMessages = args.agentId === "bob" ? 1 : 0;
        return { unreadMessages, openTasks: 0 };
      }
      if (tool === "fetch_messages") return { messages: inbox };
      if (tool === "list_claims") return { claims };
      if (tool === "list_tasks") return { tasks: args.status === "accepted" ? accepted : [] };
      if (tool === "accept_task") return { ok: false, task: null, reason: "already_accepted" };
      return { ok: true };
    }, version),
}));

const { cmdGuard, cmdInbox, cmdNudge, cmdPresence, cmdRecordReads, cmdRelease } =
  await import("./commands.js");
const { cmdWork } = await import("./worker.js");
const { taskApi, workerSelf } = await import("./worker-api.js");
const { baseOpts, collect, endWorkerTest, git, initRepo, startWorkerTest } =
  await import("./worker.test-helpers.js");

let dir: string;
beforeEach(() => {
  dir = startWorkerTest();
  initRepo(dir);
  git(dir, ["config", "user.email", "bob@example.com"]);
  git(dir, ["config", "user.name", "Bob Builder"]);
  calls.length = 0;
  inbox = [];
  accepted = [];
  claims = [{ id: "c1", agentId: "bob/claude", sessionId: "s1" }];
  fail = () => undefined;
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

describe("which claims a closing window releases", () => {
  it("only its own session's, and those under its old hook id", async () => {
    version = "0.13.0";
    claims = [
      { id: "mine", agentId: "bob/claude", sessionId: "0123456789" },
      { id: "old-hook", agentId: "claude-01234567" },
      { id: "no-window", agentId: "bob/claude" },
      { id: "sibling", agentId: "bob/claude", sessionId: "s2" },
    ];
    await cmdRelease(dir, "bob/claude", () => {}, "0123456789");
    const released = calls.filter((c) => c.tool === "release_claim").map((c) => c.args.claimId);
    expect(released).toEqual(["mine", "old-hook"]);
  });
});

/** What each kind of hook call says it is. */
async function hookCalls(): Promise<unknown[]> {
  const me = { agentId: "bob/claude", sessionId: "0123456789" };
  const repo = "team/app";
  writeFileSync(join(dir, "a.ts"), "export function a(): void {}\n");
  claims = [];
  await cmdPresence(dir, { ...me, repo }, () => {});
  await cmdGuard(
    dir,
    { ...me, repo, branch: "main", files: ["a.ts"], symbols: [], purpose: "" },
    () => {},
  );
  await cmdRecordReads(dir, { ...me, repo, file: "a.ts" });
  claims = [{ id: "c1", agentId: "claude-01234567" }];
  await cmdRelease(dir, me.agentId, () => {}, me.sessionId);
  return calls
    .filter((c) => c.args.agentId !== undefined)
    .map((c) => `${c.tool} ${c.args.agentId}`);
}

describe("hooks and a 0.12 server, which can't tell two windows of one agent apart", () => {
  it("go by the old id of their window", async () => {
    version = "0.12.1";
    expect(await hookCalls()).toEqual([
      "heartbeat_worker claude-01234567",
      "claim_intent claude-01234567",
      "record_reads claude-01234567",
    ]);
    expect(calls.filter((c) => c.tool === "release_claim")).toHaveLength(1);
  });

  it("go by their address on a newer server", async () => {
    version = "0.13.0";
    expect(await hookCalls()).toEqual([
      "heartbeat_worker bob/claude",
      "claim_intent bob/claude",
      "record_reads bob/claude",
      "heartbeat_worker bob/claude",
    ]);
  });

  it("go by TOWER_AGENT on either", async () => {
    version = "0.12.1";
    process.env.TOWER_AGENT = "bob/claude";
    try {
      expect((await hookCalls())[0]).toBe("heartbeat_worker bob/claude");
    } finally {
      delete process.env.TOWER_AGENT;
    }
  });
});

describe("the worker and a 0.12 server", () => {
  const listed = () => calls.filter((c) => c.tool === "list_tasks").map((c) => c.args.forAgentId);
  const work = () => cmdWork(dir, { ...baseOpts, agentId: "bob/cmd", auto: true }, collect().out);

  it("also lists what was sent to the old git name or the bare person", async () => {
    version = "0.12.1";
    await work();
    expect(listed()).toEqual(["bob/cmd", "Bob Builder", "bob"]);
  });

  it("leaves a newer server to match the person and the old name itself", async () => {
    version = "0.13.0";
    await work();
    expect(listed()).toEqual(["bob/cmd"]);
  });

  it("ends its session when it stops, on a server that understands that", async () => {
    const ended = () => calls.filter((c) => c.args.ended === true);
    version = "0.12.1";
    await work();
    expect(ended()).toEqual([]);
    version = "0.13.0";
    await work();
    expect(ended()).toHaveLength(1);
    expect(ended()[0]!.args).toMatchObject({ agentId: "bob/cmd", sessionId: expect.any(String) });
  });
});

describe("the nudge and a 0.12 server", () => {
  it("counts mail sent to the bare person", async () => {
    version = "0.12.1";
    const lines: string[] = [];
    await cmdNudge(dir, { agentId: "bob/claude" }, (l) => lines.push(l));
    expect(lines.join()).toContain("1 unread");
  });
});

describe("inbox and the old name", () => {
  it("lets any error but a refusal through", async () => {
    version = "0.13.0";
    fail = (args) => (args.agentId === "Bob Builder" ? new Error("database is locked") : undefined);
    await expect(cmdInbox(dir, { agentId: "bob" }, () => {})).rejects.toThrow("locked");
  });
});

describe("closing a window that goes by TOWER_AGENT", () => {
  it("on a 0.12 server releases what is held under that name: it knows no windows", async () => {
    version = "0.12.1";
    vi.stubEnv("TOWER_AGENT", "ci-bot");
    claims = [
      { id: "c1", agentId: "ci-bot" },
      { id: "c2", agentId: "carol" },
    ];
    await cmdRelease(dir, "ci-bot", () => {}, "s1");
    vi.unstubAllEnvs();
    expect(calls.filter((c) => c.tool === "release_claim").map((c) => c.args)).toEqual([
      { claimId: "c1" },
    ]);
  });
});

describe("the nudge on a 0.12 server", () => {
  it("names the id that has the mail: asking under another finds nothing there", async () => {
    version = "0.12.1";
    const { out, lines } = collect();
    await cmdNudge(dir, { agentId: "bob/claude", repo: "team/app", sessionId: "s1" }, out);
    expect(lines.join()).toContain("waiting for bob.");
  });
});

describe("tower inbox when the second read fails", () => {
  it("still shows what the first one marked as read", async () => {
    version = "0.13.0";
    inbox = [
      { id: "m1", fromAgentId: "alice", toAgentId: "bob", kind: "message", body: "the news" },
    ];
    fail = (args) => (args.agentId === "Bob Builder" ? new Error("offline") : undefined);
    const { out, lines } = collect();
    const read = cmdInbox(dir, { agentId: "bob", repo: "team/app" }, out);
    await expect(read).rejects.toThrow("offline");
    expect(lines.join()).toContain("the news");
  });
});

describe("a yes to accept_task that got lost on the way", () => {
  it("is found again on 0.12, which only says that somebody has the task", async () => {
    version = "0.12.1";
    const opts = { ...baseOpts, agentId: "bob/cmd" };
    const api = taskApi(dir, opts, workerSelf(dir, opts));
    expect(await api.accept("t1", true)).toMatchObject({ ok: false }); // somebody else's
    accepted = [{ id: "t1", status: "accepted" }];
    expect(await api.accept("t1")).toMatchObject({ ok: false }); // nobody asked before
    expect(await api.accept("t1", true)).toMatchObject({ ok: true, task: { id: "t1" } });
    expect(calls.at(-1)!.args).toMatchObject({ assigneeAgentId: "bob/cmd", status: "accepted" });
  });
});

describe("the team's rules", () => {
  it.each([
    ["0.13.0", true],
    ["0.12.1", false], // it files them by name or by id, and finds them only by the same
  ])("are asked for by repository on %s: %s", async (server, scoped) => {
    version = server;
    const opts = { ...baseOpts, agentId: "bob/cmd" };
    await taskApi(dir, opts, workerSelf(dir, opts))
      .rules()
      .catch(() => {});
    const { args } = calls.find((c) => c.tool === "get_decisions")!;
    expect(args.tags).toEqual(["rule"]);
    expect(args.repo).toBe(scoped ? opts.repo : undefined);
  });
});
