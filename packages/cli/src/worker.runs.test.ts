import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { cmdWork, defaultExec, RATE_LIMIT_RE, type Exec } from "./worker.js";
import { buildService } from "./lib.js";
import {
  collect,
  git,
  initRepo,
  seedTask,
  taskById,
  baseOpts,
  startWorkerTest,
  endWorkerTest,
} from "./worker.test-helpers.js";

let dir: string;
beforeEach(() => {
  dir = startWorkerTest();
});
afterEach(() => {
  endWorkerTest(dir);
});

describe("cmdWork (worker daemon)", () => {
  it("marks the task failed when the runner exits non-zero", async () => {
    initRepo(dir);
    const id = seedTask(dir, "alice", "bob", "this one blows up");
    const { out } = collect();
    await cmdWork(dir, { ...baseOpts, cmdTemplate: "node fail.cjs" }, out);
    const task = taskById(dir, id);
    expect(task?.status).toBe("failed");
    expect(task?.result).toContain("exited");
    expect(task?.commitSha).toBeUndefined();
    expect(git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
  });

  it("succeeds with a note when the runner makes no file changes", async () => {
    initRepo(dir);
    const id = seedTask(dir, "alice", "bob", "a task that changes nothing");
    const { out } = collect();
    await cmdWork(dir, { ...baseOpts, cmdTemplate: "node noop.cjs" }, out);
    const task = taskById(dir, id);
    expect(task?.status).toBe("done");
    expect(task?.commitSha).toBeUndefined();
    expect(task?.result).toContain("no file changes");
    expect(task?.filesChanged).toBe(0); // ISSUES/001: board shows this as amber "no changes"

    // the delegator's task_update calls it out rather than reading as a plain "done"
    const svc = buildService(dir);
    const upd = svc
      .fetchMessages({ agentId: "alice", unreadOnly: true })
      .messages.find((m) => m.kind === "task_update");
    svc.store.close();
    expect(upd?.body).toContain("no changes");
  });

  it("passes filesChanged and tells the runner the worker owns git commits", async () => {
    initRepo(dir);
    const id = seedTask(dir, "alice", "bob", "edit a file");
    let promptSeen = "";
    const exec: Exec = (cmd, args, opts) => {
      if (cmd === "git") return defaultExec(cmd, args, opts);
      promptSeen = opts.input ?? ""; // the runner receives the task prompt on stdin
      writeFileSync(join(dir, "out.txt"), "changed by the agent");
      return Promise.resolve({ code: 0, out: "" });
    };
    await cmdWork(dir, { ...baseOpts, exec }, collect().out);
    expect(promptSeen).toContain("do NOT run git");
    expect(taskById(dir, id)?.filesChanged).toBe(1);
  });

  it("treats a runner timeout as failure with a clear result", async () => {
    initRepo(dir);
    const id = seedTask(dir, "alice", "bob", "a task that runs forever");
    const exec: Exec = (cmd, args, opts) =>
      cmd === "git"
        ? defaultExec(cmd, args, opts)
        : Promise.resolve({ code: 1, out: "killed", timedOut: true });
    const { out } = collect();
    await cmdWork(dir, { ...baseOpts, maxMinutes: 1, exec }, out);
    const task = taskById(dir, id);
    expect(task?.status).toBe("failed");
    expect(task?.result).toContain("timed out");
  });
});

describe("defaultExec — real child processes (the spawn path runners use)", () => {
  it("delivers the prompt on stdin and captures output", async () => {
    const r = await defaultExec(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], {
      cwd: dir,
      input: "ping-pong",
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain("ping-pong");
  });

  it("kills a hung child at timeoutMs and reports timedOut", async () => {
    const r = await defaultExec(process.execPath, ["-e", "setTimeout(function () {}, 60000)"], {
      cwd: dir,
      timeoutMs: 500,
    });
    expect(r.timedOut).toBe(true);
  }, 20_000);
});

describe("cmdWork — capacity (cooldown + budget)", () => {
  it("enters a cooldown after a rate-limit failure and accepts nothing while low", async () => {
    initRepo(dir);
    const first = seedTask(dir, "alice", "bob", "hits the rate limit");
    const second = seedTask(dir, "alice", "bob", "queued behind the cooldown");
    const exec: Exec = (cmd, args, o) =>
      cmd === "git"
        ? defaultExec(cmd, args, o)
        : Promise.resolve({ code: 1, out: "429 Too Many Requests: rate limit reached" });
    const { out, lines } = collect();
    await cmdWork(dir, { ...baseOpts, exec, ticks: 3 }, out);
    expect(taskById(dir, first)?.status).toBe("failed"); // the run that tripped the limit
    expect(taskById(dir, second)?.status).toBe("open"); // never accepted during cooldown
    expect(lines.join("\n")).toContain("capacity low");
  });

  it("does NOT enter cooldown on an ordinary failure — keeps working", async () => {
    initRepo(dir);
    const first = seedTask(dir, "alice", "bob", "just a broken task");
    const second = seedTask(dir, "alice", "bob", "should still run");
    const { out, lines } = collect();
    await cmdWork(dir, { ...baseOpts, cmdTemplate: "node fail.cjs", ticks: 2 }, out);
    expect(taskById(dir, first)?.status).toBe("failed");
    expect(taskById(dir, second)?.status).toBe("failed"); // processed, not skipped
    expect(lines.join("\n")).not.toContain("capacity low");
  });

  it("stops accepting once --budget is reached and recovers when the window frees", async () => {
    initRepo(dir);
    const first = seedTask(dir, "alice", "bob", "task one");
    const second = seedTask(dir, "alice", "bob", "task two");
    let t = 1_000_000_000;
    const { out, lines } = collect();
    await cmdWork(dir, { ...baseOpts, budget: 1, ticks: 3, now: () => t }, out);
    expect(taskById(dir, first)?.status).toBe("done");
    expect(taskById(dir, second)?.status).toBe("open"); // budget of 1 spent
    expect(lines.join("\n")).toContain("budget reached");

    // A day later the rolling window has freed — the same budget accepts again.
    t += 24 * 60 * 60_000 + 1;
    const again = collect();
    await cmdWork(dir, { ...baseOpts, budget: 1, ticks: 1, now: () => t }, again.out);
    expect(taskById(dir, second)?.status).toBe("done");
  });

  it("recognizes the usual out-of-tokens phrasings", () => {
    for (const s of [
      "Error: rate limit exceeded",
      "HTTP 429 from api",
      "you have hit your usage limit",
      "quota exhausted for today",
    ]) {
      expect(RATE_LIMIT_RE.test(s), s).toBe(true);
    }
    expect(RATE_LIMIT_RE.test("SyntaxError: unexpected token")).toBe(false);
  });
});

describe("cmdWork — team rules injection", () => {
  it("prepends pinned rules to the runner prompt (stdin)", async () => {
    initRepo(dir);
    seedTask(dir, "alice", "bob", "add the endpoint");
    const svc = buildService(dir);
    svc.logDecision({
      title: "never touch prod configs",
      body: "ask a human first",
      author: "alice",
      tags: ["rule"],
      relatedFiles: [],
    });
    svc.store.close();

    let prompt = "";
    const exec: Exec = (cmd, args, o) => {
      if (cmd === "git") return defaultExec(cmd, args, o);
      prompt = o.input ?? "";
      return Promise.resolve({ code: 0, out: "ok" });
    };
    const { out } = collect();
    await cmdWork(dir, { ...baseOpts, exec }, out);
    expect(prompt.startsWith("Team rules (follow these strictly):")).toBe(true);
    expect(prompt).toContain("never touch prod configs: ask a human first");
    expect(prompt).toContain("add the endpoint");
  });

  it("sends the plain prompt when no rules are pinned", async () => {
    initRepo(dir);
    seedTask(dir, "alice", "bob", "no rules here");
    let prompt = "";
    const exec: Exec = (cmd, args, o) => {
      if (cmd === "git") return defaultExec(cmd, args, o);
      prompt = o.input ?? "";
      return Promise.resolve({ code: 0, out: "ok" });
    };
    const { out } = collect();
    await cmdWork(dir, { ...baseOpts, exec }, out);
    expect(prompt.startsWith("no rules here")).toBe(true);
  });
});

describe("defaultExec", () => {
  it("captures output and exit code without throwing", async () => {
    const ok = await defaultExec("git", ["--version"], { cwd: dir });
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("git version");
    const missing = await defaultExec("definitely-not-a-real-command-xyz", [], { cwd: dir });
    expect(missing.code).not.toBe(0);
  });
});
