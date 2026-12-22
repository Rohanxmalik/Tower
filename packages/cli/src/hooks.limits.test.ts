import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { built, runHook } from "./identity.test-helpers.js";
import { dir, editVerify, held, local, start, useRepo } from "./hooks.identity.test-helpers.js";

useRepo();

describe.skipIf(!built)("what a hook costs and survives", { timeout: 60_000 }, () => {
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
