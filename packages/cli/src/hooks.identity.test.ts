import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { startHttp, TowerService, TowerStore } from "@tower/server";
import { buildService } from "./lib.js";
import { gitRepoId } from "./commands.js";
import { built, makeRepo, removeRepo, runHook } from "./identity.test-helpers.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

let dir: string;
beforeEach(() => {
  dir = makeRepo();
});
afterEach(() => removeRepo(dir));

const scope = () => ({ repo: basename(dir), repoId: gitRepoId(dir)! });

/** Run `fn` against the repo's local store, the way another process would. */
function local<T>(fn: (svc: TowerService) => T): T {
  const svc = buildService(dir);
  try {
    return fn(svc);
  } finally {
    svc.store.close();
  }
}

function claim(svc: TowerService, sessionId: string, symbol: string): void {
  svc.claimIntent({
    agentId: "bob/claude",
    sessionId,
    ...scope(),
    branch: "main",
    files: [],
    symbols: [{ file: symbol === "verify" ? "auth.ts" : "other.ts", symbol }],
    purpose: "",
  });
}

const held = (svc: TowerService): (string | undefined)[] =>
  svc.store.listClaims({ status: "active" }).map((c) => c.sessionId);

const start = (sessionId: string, source: string, pid?: string, env?: NodeJS.ProcessEnv) =>
  runHook(dir, "sessionstart-tower", { session_id: sessionId, source }, pid, env);

const editVerify = (sessionId: string, pid?: string, env?: NodeJS.ProcessEnv) =>
  runHook(
    dir,
    "pretooluse-tower",
    {
      session_id: sessionId,
      tool_name: "Edit",
      // Absolute, as Claude Code sends it: only then is the server's parser loaded.
      tool_input: { file_path: join(dir, "auth.ts"), old_string: "return !!token;" },
    },
    pid,
    env,
  );

describe.skipIf(!built)("the hooks use one address and one window id", { timeout: 60_000 }, () => {
  it("SessionStart registers the address, the old name and a hash of the email", async () => {
    const res = await start("first", "startup");
    expect(res).toMatchObject({ status: 0, stdout: "", stderr: "" });
    local(() => {}); // creates the database
    const db = new DatabaseSync(join(dir, ".tower", "tower.db"));
    const row = db.prepare(`SELECT * FROM sessions`).get()!;
    db.close();
    expect(row).toMatchObject({
      sessionId: "first",
      agentId: "bob/claude",
      legacyId: "Bob Builder",
      mode: "interactive",
      runner: "interactive",
    });
    expect(row.personKey).toMatch(/^[0-9a-f]{16}$/);
  });

  it("SessionStart passes on the server's warning about a shared name", async () => {
    local((svc) =>
      svc.heartbeatWorker({
        agentId: "bob/codex",
        ...scope(),
        runner: "cmd",
        status: "ok",
        sessionId: "elsewhere",
        personKey: "another-person",
      }),
    );
    const res = await start("first", "startup");
    expect(res.status).toBe(0);
    expect(res.stderr).toContain("different email");
  });

  it("after /clear, the hook and the MCP server still count as the same window", async () => {
    await start("first", "startup");
    await start("second", "clear");
    // The MCP server in that window still has the id it started with.
    local((svc) => claim(svc, "first", "verify"));

    const mine = await editVerify("second");
    expect(mine.stderr).toBe("");
    expect(mine.status).toBe(0);

    await start("third", "startup", "4343");
    const other = await editVerify("third", "4343");
    expect(other.stderr).toContain("Do not edit");
    expect(other.status).toBe(2);
  });

  it("the record-reads hook and the presence beat keep the window's session", async () => {
    await start("first", "startup");
    await start("second", "clear");
    for (const tool_name of ["Read", "Edit"]) {
      const res = await runHook(dir, "posttooluse-tower", {
        session_id: "second",
        tool_name,
        tool_input: { file_path: "auth.ts" },
      });
      expect(res).toMatchObject({ status: 0, stderr: "" });
    }
    local(() => {}); // creates the database
    const db = new DatabaseSync(join(dir, ".tower", "tower.db"));
    const sessions = db.prepare(`SELECT sessionId, legacyId FROM sessions`).all();
    const reads = db.prepare(`SELECT DISTINCT sessionId FROM reads`).all();
    db.close();
    expect(sessions).toEqual([{ sessionId: "first", legacyId: "Bob Builder" }]);
    expect(reads).toEqual([{ sessionId: "first" }]);
  });

  it("the nudge hook finds mail sent to bob and to bob/claude", async () => {
    local((svc) => {
      for (const toAgentId of ["bob", "bob/claude"]) {
        svc.sendMessage({
          fromAgentId: "alice",
          toAgentId,
          ...scope(),
          body: "hi",
          kind: "message",
        });
      }
    });
    const res = await runHook(dir, "userpromptsubmit-nudge", { session_id: "first" });
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toContain("2 unread");
    expect(res.stdout).toContain("bob/claude");
  });

  it("session end releases only this window's claims and gives its tasks back, locally", async () => {
    await start("w1", "startup", "1111");
    await start("w2", "startup", "2222");
    const taskId = local((svc) => {
      claim(svc, "w1", "verify");
      claim(svc, "w2", "other");
      const { id } = svc.sendMessage({
        fromAgentId: "alice",
        toAgentId: "bob",
        ...scope(),
        body: "add a test",
        kind: "task",
      });
      expect(svc.acceptTask({ taskId: id, agentId: "bob/claude", sessionId: "w1" }).ok).toBe(true);
      return id;
    });

    const res = await runHook(
      dir,
      "sessionend-tower",
      { session_id: "w1", reason: "prompt_input_exit" },
      "1111",
    );
    expect(res).toMatchObject({ status: 0, stderr: "" });
    local((svc) => {
      expect(held(svc)).toEqual(["w2"]);
      expect(svc.listTasks({}).tasks.find((t) => t.id === taskId)?.status).toBe("open");
    });
    expect(existsSync(join(dir, ".tower", "windows", "1111"))).toBe(false);
    expect(existsSync(join(dir, ".tower", "windows", "2222"))).toBe(true);
  });

  it("session end on /clear releases too, but keeps the window's id", async () => {
    await start("w1", "startup", "1111");
    local((svc) => claim(svc, "w1", "verify"));
    await runHook(dir, "sessionend-tower", { session_id: "w1", reason: "clear" }, "1111");
    local((svc) => expect(held(svc)).toEqual([]));
    expect(existsSync(join(dir, ".tower", "windows", "1111"))).toBe(true);
  });

  it("PreToolUse says nothing when the edit is clear", async () => {
    expect(await editVerify("first")).toMatchObject({ status: 0, stdout: "", stderr: "" });
  });

  it("after /resume in a window, its claims are still its own", async () => {
    await start("first", "startup");
    await runHook(dir, "sessionend-tower", { session_id: "first", reason: "resume" });
    await start("second", "resume");
    local((svc) => claim(svc, "first", "verify"));
    expect(await editVerify("second")).toMatchObject({ status: 0, stderr: "" });
  });

  it("session end leaves a claim that names no window to run out by itself", async () => {
    await start("w1", "startup", "1111");
    local((svc) => {
      claim(svc, "w1", "verify");
      svc.claimIntent({
        agentId: "bob/claude",
        ...scope(),
        branch: "main",
        files: ["notes.md"],
        symbols: [],
        purpose: "",
      });
    });
    await runHook(dir, "sessionend-tower", { session_id: "w1", reason: "logout" }, "1111");
    local((svc) => expect(held(svc)).toEqual([undefined]));
  });

  // Claude Code cuts SessionEnd off after 1.5 s, and a process on Windows is slow to start.
  it.each([
    ["without an origin", false],
    ["with an origin", true],
  ])("each hook starts at most 5 git processes, %s", async (_name, origin) => {
    if (origin) {
      execFileSync("git", ["remote", "add", "origin", "git@github.com:team/app.git"], { cwd: dir });
    }
    const file_path = join(dir, "auth.ts");
    const runs: [string, object][] = [
      ["sessionstart-tower", { source: "startup" }],
      ["userpromptsubmit-nudge", {}],
      ["pretooluse-tower", { tool_name: "Write", tool_input: { file_path } }],
      ["posttooluse-tower", { tool_name: "Write", tool_input: { file_path } }],
      ["posttooluse-tower", { tool_name: "Read", tool_input: { file_path } }],
      ["sessionend-tower", { reason: "logout" }],
    ];
    const trace = join(dir, ".tower", "git-trace");
    mkdirSync(join(dir, ".tower"), { recursive: true });
    for (const [hook, payload] of runs) {
      rmSync(trace, { force: true });
      const env = { GIT_TRACE2_EVENT: trace };
      const res = await runHook(dir, hook, { session_id: "w1", ...payload }, "1111", env);
      expect(res, hook).toMatchObject({ status: 0, stderr: "" });
      const started = readFileSync(trace, "utf8").split('"event":"start"').length - 1;
      expect(started, hook).toBeGreaterThan(0);
      expect(started, hook).toBeLessThanOrEqual(5);
    }
  });

  it("a hook with a broken or read-only .tower/windows still works", async () => {
    mkdirSync(join(dir, ".tower"));
    writeFileSync(join(dir, ".tower", "windows"), "not a directory");
    expect(await start("first", "startup")).toMatchObject({ status: 0, stdout: "", stderr: "" });
    expect(await editVerify("first")).toMatchObject({ status: 0, stderr: "" });
    const end = await runHook(dir, "sessionend-tower", { session_id: "first", reason: "other" });
    expect(end).toMatchObject({ status: 0, stderr: "" });
    local((svc) => expect(held(svc)).toEqual([]));
  });
});

describe.skipIf(!built)("the hooks against a real HTTP server", { timeout: 60_000 }, () => {
  let server: Server;
  let service: TowerService;
  let env: NodeJS.ProcessEnv;
  beforeEach(async () => {
    service = new TowerService({ store: new TowerStore() });
    server = await startHttp(service, { port: 0 });
    env = { TOWER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` };
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("session end releases only this window's claims and gives its tasks back", async () => {
    await start("w1", "startup", "1111", env);
    await start("w2", "startup", "2222", env);
    claim(service, "w1", "verify");
    claim(service, "w2", "other");
    const { id } = service.sendMessage({
      fromAgentId: "alice",
      toAgentId: "bob",
      ...scope(),
      body: "add a test",
      kind: "task",
    });
    expect(service.acceptTask({ taskId: id, agentId: "bob/claude", sessionId: "w1" }).ok).toBe(
      true,
    );

    const res = await runHook(
      dir,
      "sessionend-tower",
      { session_id: "w1", reason: "logout" },
      "1111",
      env,
    );
    expect(res).toMatchObject({ status: 0, stderr: "" });
    expect(held(service)).toEqual(["w2"]);
    expect(service.listTasks({}).tasks.find((t) => t.id === id)?.status).toBe("open");
    expect(service.store.sessions.usersOf("w1")).toEqual([]);
    expect(service.store.sessions.usersOf("w2")).toEqual(["bob/claude"]);
  });
});
