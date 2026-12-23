import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { built, runHook } from "./identity.test-helpers.js";
import {
  claim,
  dir,
  editVerify,
  local,
  scope,
  start,
  useRepo,
} from "./hooks.identity.test-helpers.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

useRepo();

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

  it("don't pass on a login that stands in the clone's address", async () => {
    const origin = "https://bob:ghp_secret@github.com/acme/app.git";
    execFileSync("git", ["remote", "add", "origin", origin], { cwd: dir });
    await start("first", "startup");
    local((svc) => {
      const [worker] = svc.boardSnapshot().workers;
      expect(worker!.repo).toBe("github.com/acme/app");
      expect(JSON.stringify(svc.store.listWorkers(60_000, 60_000))).not.toContain("ghp_secret");
    });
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
});
