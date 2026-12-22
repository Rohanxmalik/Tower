import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { join } from "node:path";
import { rmSync, writeFileSync } from "node:fs";
import { cmdWork, defaultExec, type Exec } from "./worker.js";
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
  it("accepts an open task, runs the agent, commits on a branch, and completes it", async () => {
    initRepo(dir);
    const id = seedTask(dir, "alice", "bob", "write out.txt so we know the worker ran");
    const id8 = id.slice(0, 8);

    const { out, lines } = collect();
    await cmdWork(dir, baseOpts, out);

    const task = taskById(dir, id);
    expect(task?.status).toBe("done");
    expect(task?.assigneeAgentId).toBe("bob");
    expect(task?.commitSha).toBe(git(dir, ["rev-parse", `tower/task-${id8}`]));
    expect(task?.filesChanged).toBe(1); // script.cjs writes out.txt

    // the work branch exists and its commit contains out.txt
    const shown = git(dir, ["show", "--name-only", "--pretty=format:", `tower/task-${id8}`]);
    expect(shown).toContain("out.txt");
    // original branch was restored
    expect(git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");

    // the delegator got a task_update closing the loop
    const svc = buildService(dir);
    const inbox = svc.fetchMessages({ agentId: "alice", unreadOnly: true }).messages;
    svc.store.close();
    expect(inbox.some((m) => m.kind === "task_update" && m.replyTo === id)).toBe(true);

    expect(lines.join("\n")).toContain("✅");
  }, 20_000); // real git + a spawned runner; slow under a loaded parallel run

  it("worker leaves a task open when the tree is dirty", async () => {
    initRepo(dir);
    const id = seedTask(dir, "alice", "bob", "do the thing");
    writeFileSync(join(dir, "stray.txt"), "uncommitted");
    const { out, lines } = collect();
    await cmdWork(dir, { ...baseOpts, ticks: 3 }, out);
    const task = taskById(dir, id);
    expect(task?.status).toBe("open");
    expect(task?.assigneeAgentId).toBeUndefined();
    // said once, not on every poll
    expect(lines.filter((l) => l.includes("dirty"))).toHaveLength(1);
    expect(git(dir, ["branch", "--list", "tower/task-*"])).toBe("");
  });

  it("says so again if the tree is cleaned and then dirtied", async () => {
    initRepo(dir);
    seedTask(dir, "alice", "bob", "first");
    seedTask(dir, "alice", "bob", "second");
    const stray = join(dir, "stray.txt");
    let polls = 0;
    const exec: Exec = (cmd, args, o) => {
      if (cmd === "git" && args[0] === "status") {
        polls += 1;
        // poll 1 dirty, poll 2 clean (the first task runs), then dirty again
        if (polls === 1 || polls > 3) writeFileSync(stray, "x");
        else rmSync(stray, { force: true });
      }
      return defaultExec(cmd, args, o);
    };
    const { out, lines } = collect();
    await cmdWork(dir, { ...baseOpts, cmdTemplate: "node noop.cjs", ticks: 4, exec }, out);
    expect(lines.filter((l) => l.includes("dirty"))).toHaveLength(2);
  });

  it("does not run if the tree turns dirty between accepting and running", async () => {
    initRepo(dir);
    const id = seedTask(dir, "alice", "bob", "do the thing");
    let polls = 0;
    const exec: Exec = (cmd, args, o) => {
      if (cmd === "git" && args[0] === "status" && ++polls === 2) {
        writeFileSync(join(dir, "stray.txt"), "x");
      }
      return defaultExec(cmd, args, o);
    };
    await cmdWork(dir, { ...baseOpts, exec }, collect().out);
    expect(taskById(dir, id)?.status).toBe("failed");
    expect(taskById(dir, id)?.result).toContain("dirty");
  });

  it("worker fails the task if the branch can't be created, and never commits to the current branch", async () => {
    initRepo(dir);
    const id = seedTask(dir, "alice", "bob", "write out.txt");
    git(dir, ["branch", "tower"]); // a ref named "tower" makes every tower/* branch impossible
    const head = git(dir, ["rev-parse", "HEAD"]);
    let ran = false;
    const exec: Exec = (cmd, args, o) => {
      if (cmd === "git") return defaultExec(cmd, args, o);
      ran = true;
      return Promise.resolve({ code: 0, out: "" });
    };
    await cmdWork(dir, { ...baseOpts, exec, push: true }, collect().out);
    expect(taskById(dir, id)?.status).toBe("failed");
    expect(taskById(dir, id)?.result).toContain("cannot lock ref");
    expect(ran).toBe(false);
    expect(git(dir, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
  });

  it("repeat runs use tower/task-<id8>-<attempt>", async () => {
    initRepo(dir);
    const id = seedTask(dir, "alice", "bob", "write out.txt again");
    const id8 = id.slice(0, 8);
    git(dir, ["branch", `tower/task-${id8}`]);
    git(dir, ["branch", `tower/task-${id8}-2`]);
    await cmdWork(dir, baseOpts, collect().out);
    expect(taskById(dir, id)?.commitSha).toBe(git(dir, ["rev-parse", `tower/task-${id8}-3`]));
    expect(git(dir, ["rev-parse", `tower/task-${id8}`])).toBe(git(dir, ["rev-parse", "main"]));
  }, 20_000);

  it("returns to the starting commit when run from a detached HEAD", async () => {
    initRepo(dir);
    git(dir, ["checkout", "-q", "--detach"]);
    const start = git(dir, ["rev-parse", "HEAD"]);
    const id = seedTask(dir, "alice", "bob", "write out.txt from a detached HEAD");
    await cmdWork(dir, baseOpts, collect().out);
    expect(taskById(dir, id)?.status).toBe("done");
    expect(git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");
    expect(git(dir, ["rev-parse", "HEAD"])).toBe(start);
  }, 20_000);

  it("notes a failed push in the result without failing the task", async () => {
    initRepo(dir); // no origin remote → push must fail
    const id = seedTask(dir, "alice", "bob", "write out.txt");
    const { out } = collect();
    await cmdWork(dir, { ...baseOpts, push: true, pr: false }, out);
    const task = taskById(dir, id);
    expect(task?.status).toBe("done");
    expect(task?.commitSha).toBeTruthy();
    expect(task?.result).toContain("push failed");
    expect(task?.prUrl).toBeUndefined();
  });
});

describe("cmdWork --approve remote", () => {
  it("leaves an approved task open while the tree is dirty", async () => {
    initRepo(dir);
    const id = seedTask(dir, "alice", "bob", "approved but the tree is dirty");
    const svc = buildService(dir);
    svc.requestApproval({ taskId: id, agentId: "bob" });
    svc.resolveApproval({ taskId: id, approved: true });
    svc.store.close();
    writeFileSync(join(dir, "stray.txt"), "uncommitted");
    const { out, lines } = collect();
    await cmdWork(dir, { ...baseOpts, remoteApprove: true, ticks: 3 }, out);
    expect(taskById(dir, id)?.status).toBe("open");
    expect(lines.filter((l) => l.includes("dirty"))).toHaveLength(1);
  });
});
