import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { markOpen } from "./open-windows.js";
import { defaultExec, type Exec } from "./worker.js";
import { git } from "./worker.test-helpers.js";
import {
  agent,
  dir,
  online,
  reaches,
  service,
  statusOf,
  task,
  useHostedWorker,
  work,
} from "./worker.hosted.test-helpers.js";

/** From the end of the agent's run to what the person and the sender are left with. */

useHostedWorker();

const LONG = { timeout: 60_000 };
const put = (name: string, text: string) => writeFileSync(join(dir, name), text);
const branch = () => git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
const branchOf = (id: string) => `tower/task-${id.slice(0, 8)}`;
const filesOn = (ref: string) => git(dir, ["ls-tree", "--name-only", ref]).split("\n");
const byId = (id: string) => service.listTasks({}).tasks.find((t) => t.id === id)!;
const commit = (cwd: string, name: string) => {
  writeFileSync(join(cwd, name), "x");
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-qm", `add ${name}`]);
};
/** A remote on this disk, which has what is committed now. */
function remote(): string {
  const bare = mkdtempSync(join(tmpdir(), "tower-remote-"));
  git(bare, ["init", "-q", "--bare", "-b", "main"]);
  git(dir, ["remote", "add", "origin", bare.replace(/\\/g, "/")]);
  git(dir, ["push", "-q", "-u", "origin", "main"]);
  return bare;
}

describe("a window that came and went while a task ran", LONG, () => {
  it("counts as much as one that is still open", async () => {
    const visit = () => {
      const close = markOpen(dir);
      put("private.txt", "my notes\n");
      close();
    };
    work({ exec: agent(visit) });
    await online();
    const id = task("fix login");
    await reaches(id, "failed");
    expect(byId(id).result).toContain("somebody opened a window");
    expect(readFileSync(join(dir, "private.txt"), "utf8")).toBe("my notes\n");
    expect(filesOn(branchOf(id))).not.toContain("private.txt");
  });

  it("but not one from before", async () => {
    markOpen(dir)();
    await new Promise((resolve) => setTimeout(resolve, 5));
    work();
    await online();
    await reaches(task("fix login"), "done");
  });

  it("nothing is stashed when it came during a commit that a hook then refused", async () => {
    const hook = join(dir, ".git", "hooks", "pre-commit");
    writeFileSync(
      hook,
      "#!/bin/sh\ntouch .git/started\nwhile [ ! -f .git/go ]; do sleep 0.1; done\nexit 1\n",
      {
        mode: 0o755,
      },
    );
    work();
    await online();
    const id = task("fix login");
    await vi.waitFor(() => expect(existsSync(join(dir, ".git", "started"))).toBe(true), 15_000);
    const close = markOpen(dir);
    put("private.txt", "my notes\n");
    put(join(".git", "go"), "");
    await reaches(id, "failed");
    expect(git(dir, ["stash", "list"])).toBe("");
    expect(existsSync(join(dir, "private.txt"))).toBe(true);
    close();
  });
});

describe("an agent that didn't stay on its branch", LONG, () => {
  const pushes: string[][] = [];
  const watched = (during: (cwd: string) => unknown): Exec => {
    pushes.length = 0;
    const run = agent(during);
    return (cmd, args, o) => {
      if (args[0] === "push") pushes.push(args);
      return run(cmd, args, o);
    };
  };

  it("went to main and changed files there: they still end up on the task's branch", async () => {
    work({ exec: watched((cwd) => git(cwd, ["checkout", "-q", "main"])) });
    await online();
    const id = task("fix login");
    await reaches(id, "done");
    expect(filesOn(branchOf(id))).toContain("out.txt");
    expect(filesOn("main")).not.toContain("out.txt");
    expect(branch()).toBe("main");
  });

  it("committed to main: nothing is added to it or pushed, and the person is told", async () => {
    remote();
    const wander = (cwd: string) => (
      git(cwd, ["checkout", "-q", "main"]),
      commit(cwd, "wrong.txt")
    );
    const { said } = work({ push: true, exec: watched(wander) });
    await online();
    const id = task("fix login");
    await reaches(id, "failed");
    expect(byId(id).result).toMatch(/on branch main.*1 commit/s);
    expect(filesOn("main")).not.toContain("out.txt");
    expect(pushes).toEqual([]);
    await vi.waitFor(() => expect(said()).toMatch(/on branch main/), 5_000);
  });

  it.each([
    ["made one of its own", (cwd: string) => git(cwd, ["checkout", "-qb", "fix-login"])],
    ["left no branch checked out", (cwd: string) => git(cwd, ["checkout", "-q", "--detach"])],
  ])("%s: the work is handed over as always", async (_, wander) => {
    const close = markOpen(dir); // in a copy, which is deleted afterwards
    const both = (cwd: string) => (wander(cwd), commit(cwd, "mine.txt"));
    work({ exec: watched(both) });
    await online();
    const id = task("fix login");
    await reaches(id, "done");
    expect(filesOn(branchOf(id))).toEqual(expect.arrayContaining(["mine.txt", "out.txt"]));
    expect(byId(id).commitSha).toBe(git(dir, ["rev-parse", branchOf(id)]));
    close();
  });

  it("only fetched what teammates did: that isn't its work", async () => {
    const bare = remote();
    const other = mkdtempSync(join(tmpdir(), "tower-mate-"));
    git(other, ["clone", "-q", bare.replace(/\\/g, "/"), "."]);
    git(other, ["config", "user.email", "carol@test.local"]);
    git(other, ["config", "user.name", "carol"]);
    commit(other, "carols.txt");
    git(other, ["push", "-q"]);
    const pull = (cwd: string) => git(cwd, ["pull", "-q", "--ff-only", "origin", "main"]);
    work({ push: true, exec: watched(pull), cmdTemplate: "node noop.cjs" });
    await online();
    const id = task("look at it");
    await reaches(id, "done");
    expect(byId(id)).toMatchObject({ filesChanged: 0 });
    expect(byId(id).commitSha).toBeUndefined();
    expect(pushes).toEqual([]);
    for (const folder of [bare, other]) rmSync(folder, { recursive: true, force: true });
  });
});

describe("what git won't take", LONG, () => {
  const copies = () =>
    readdirSync(join(dir, ".tower", "worktrees")).filter((name) => name !== ".gitignore");
  /** Work in a copy, which is deleted when all is well. */
  const apart = (during: (cwd: string) => unknown, opts = {}) => {
    const close = markOpen(dir);
    onTestFinished(close);
    return work({ exec: agent(during), ...opts });
  };

  it("fails the task, and the work stays where it is", async () => {
    const { said } = apart((cwd) => {
      const path = git(cwd, ["rev-parse", "--git-path", "index.lock"]);
      writeFileSync(isAbsolute(path) ? path : join(cwd, path), "");
    });
    await online();
    const id = task("fix login");
    await reaches(id, "failed");
    expect(byId(id).result).toMatch(/could not add what it changed.*index\.lock/s);
    const [copy] = copies();
    expect(readFileSync(join(dir, ".tower", "worktrees", copy!, "out.txt"), "utf8")).toBe("done");
    await vi.waitFor(() => expect(said()).toContain(copy), 5_000);
  });

  it.skipIf(process.platform !== "win32")(
    "a file called nul, which Git Bash makes of 2>nul, doesn't count",
    async () => {
      const litter = (cwd: string) => {
        mkdirSync(join(cwd, "sub"));
        for (const name of ["nul", join("sub", "NUL")]) {
          writeFileSync(`\\\\?\\${join(cwd, name)}`, "x");
        }
      };
      apart(litter);
      await online();
      const id = task("fix login");
      await reaches(id, "done");
      expect(filesOn(branchOf(id))).toContain("out.txt");
      expect(byId(id).filesChanged).toBe(1);
      await vi.waitFor(() => expect(copies()).toEqual([]), 5_000);
    },
  );

  it.skipIf(process.platform !== "win32").each(["aux.ts", "con.md", "com1.log"])(
    "%s is a real file, so it is never deleted",
    async (name) => {
      apart((cwd) => writeFileSync(`\\\\?\\${join(cwd, name)}`, "precious"));
      await online();
      const id = task("write it");
      await vi.waitFor(() => expect(["done", "failed"]).toContain(statusOf(id)), 40_000);
      if (statusOf(id) === "done") return expect(filesOn(branchOf(id))).toContain(name);
      const copy = join(dir, ".tower", "worktrees", copies()[0]!);
      expect(readFileSync(`\\\\?\\${join(copy, name)}`, "utf8")).toBe("precious");
    },
  );

  it.each([
    ["without a commit", false],
    ["with one", true],
  ])("a repository the agent made inside this one, %s, isn't thrown away", async (_, commits) => {
    const nest = (cwd: string) => {
      const inner = join(cwd, "app");
      mkdirSync(inner);
      git(inner, ["init", "-q"]);
      git(inner, ["config", "user.email", "a@test.local"]);
      git(inner, ["config", "user.name", "a"]);
      writeFileSync(join(inner, "page.txt"), "precious");
      if (!commits) return;
      git(inner, ["add", "-A"]);
      git(inner, ["commit", "-qm", "scaffold"]);
    };
    apart(nest);
    await online();
    const id = task("make an app");
    await reaches(id, "failed");
    if (commits) expect(byId(id).result).toMatch(/repository of its own.*app/s);
    const [copy] = copies();
    expect(readFileSync(join(dir, ".tower", "worktrees", copy!, "app", "page.txt"), "utf8")).toBe(
      "precious",
    );
  });

  it.each([
    ["is handed over like any change", false],
    ["with commits nobody else has is kept, and the sender is told", true],
  ])("a submodule that the agent added %s", async (_, commits) => {
    const bare = remote();
    git(dir, ["remote", "remove", "origin"]);
    const add = (cwd: string) => {
      const from = bare.replace(/\\/g, "/");
      git(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", from, "lib"]);
      const lib = join(cwd, "lib");
      git(lib, ["config", "user.email", "a@test.local"]);
      git(lib, ["config", "user.name", "a"]);
      if (commits) commit(lib, "local.txt");
    };
    apart(add);
    await online();
    const id = task("use the library");
    await reaches(id, "done");
    expect(filesOn(branchOf(id))).toEqual(expect.arrayContaining([".gitmodules", "lib"]));
    if (commits) {
      expect(byId(id).result).toMatch(/what it did in lib was not pushed/);
      expect(existsSync(join(dir, ".tower", "worktrees", copies()[0]!, "lib", "local.txt"))).toBe(
        true,
      );
    } else {
      expect(byId(id).result).not.toContain("not pushed");
      await vi.waitFor(() => expect(copies()).toEqual([]), 5_000);
    }
    rmSync(bare, { recursive: true, force: true });
  });

  describe("a submodule that was there before", () => {
    let bare = "";
    const lib = (cwd: string) => join(cwd, "lib");
    beforeEach(() => {
      bare = remote();
      git(dir, ["remote", "remove", "origin"]);
      const from = bare.replace(/\\/g, "/");
      git(dir, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", from, "lib"]);
      git(dir, ["commit", "-qm", "use lib"]);
      git(dir, ["config", "protocol.file.allow", "always"]);
    });
    afterEach(() => rmSync(bare, { recursive: true, force: true }));

    it("may be moved", async () => {
      const { said } = work({ exec: agent((cwd) => git(cwd, ["mv", "lib", "vendor"])) });
      await online();
      const id = task("move the library");
      await vi.waitFor(() => expect(statusOf(id)).not.toBe("open"), 10_000);
      await vi.waitFor(() => expect(["done", "failed"]).toContain(statusOf(id)), 40_000);
      expect(byId(id).result, said()).not.toContain("repository of its own");
      expect(filesOn(branchOf(id))).toContain("vendor");
    });

    it("is kept when it has commits on a branch of its own", async () => {
      apart((cwd) => {
        git(cwd, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q"]);
        git(lib(cwd), ["config", "user.email", "a@test.local"]);
        git(lib(cwd), ["config", "user.name", "a"]);
        git(lib(cwd), ["checkout", "-qb", "idea"]);
        commit(lib(cwd), "idea.txt");
        git(lib(cwd), ["checkout", "-q", "--detach", "HEAD~1"]); // as if nothing had happened
      });
      await online();
      const id = task("try something");
      await reaches(id, "done");
      const copy = join(dir, ".tower", "worktrees", copies()[0]!);
      expect(git(lib(copy), ["log", "-1", "--format=%s", "idea"])).toBe("add idea.txt");
    });

    it("isn't missed when it only points to another commit, and was never fetched", async () => {
      const other = git(dir, ["rev-parse", "HEAD~1"]);
      const bump = (cwd: string) =>
        git(cwd, ["update-index", "--cacheinfo", `160000,${other},lib`]);
      apart(bump, { cmdTemplate: "node noop.cjs" });
      await online();
      const id = task("use the next version");
      await vi.waitFor(() => expect(["done", "failed"]).toContain(statusOf(id)), 40_000);
      expect(byId(id).result).not.toContain("not pushed");
      await vi.waitFor(() => expect(copies()).toEqual([]), 5_000);
    });
  });

  it("what the person types elsewhere during the push stays where it is", async () => {
    remote();
    const { said } = work({
      push: true,
      exec: (cmd, args, o) => {
        if (args[0] === "push") put("mine.txt", "typed in another editor");
        return defaultExec(cmd, args, o);
      },
    });
    await online();
    await reaches(task("fix login"), "done");
    await vi.waitFor(() => expect(said()).toContain("✅"), 5_000);
    expect(readFileSync(join(dir, "mine.txt"), "utf8")).toBe("typed in another editor");
    expect(git(dir, ["stash", "list"])).toBe("");
  });

  it("an agent that moved the person's own branch is mentioned", async () => {
    const merge = (cwd: string) => {
      const task = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
      commit(cwd, "mine.txt");
      git(cwd, ["checkout", "-q", "main"]);
      git(cwd, ["merge", "-q", "--ff-only", task]);
      git(cwd, ["checkout", "-q", task]);
    };
    const { said } = work({ exec: agent(merge) });
    await online();
    await reaches(task("fix login"), "done");
    await vi.waitFor(() => expect(said()).toMatch(/moved your branch main/), 5_000);
  });

  it("new files are seen, also where git is told to keep quiet about them", async () => {
    git(dir, ["config", "status.showUntrackedFiles", "no"]);
    apart((cwd) => {
      const path = git(cwd, ["rev-parse", "--git-path", "index.lock"]);
      writeFileSync(isAbsolute(path) ? path : join(cwd, path), "");
    });
    await online();
    await reaches(task("fix login"), "failed");
    expect(existsSync(join(dir, ".tower", "worktrees", copies()[0]!, "out.txt"))).toBe(true);
  });

  it("changes that a commit hook leaves behind don't keep the checkout on the task's branch", async () => {
    writeFileSync(
      join(dir, ".git", "hooks", "post-commit"),
      "#!/bin/sh\necho '// formatted' >> script.cjs\n",
      { mode: 0o755 },
    );
    const { said } = work();
    await online();
    await reaches(task("one"), "done");
    await vi.waitFor(() => expect(branch()).toBe("main"), 5_000);
    await vi.waitFor(() => expect(said()).toContain("git stash"), 5_000);
    await reaches(task("two"), "done"); // and the next one isn't kept waiting
  });

  it("work committed to the task's branch counts, wherever the agent went afterwards", async () => {
    const back = (cwd: string) => (commit(cwd, "mine.txt"), git(cwd, ["checkout", "-q", "main"]));
    work({ exec: agent(back) });
    await online();
    const id = task("fix login");
    await reaches(id, "done");
    expect(filesOn(branchOf(id))).toEqual(expect.arrayContaining(["mine.txt", "out.txt"]));
    expect(filesOn("main")).not.toContain("mine.txt");
  });
});

describe("a computer that slept while a task ran", LONG, () => {
  const asleep = (then: () => void): Exec =>
    agent(() => {
      const [session] = service.store.sessions.list(60_000).filter((s) => s.mode === "worker");
      service.store.tasks.endLeases(session!.sessionId);
      service.store.tasks.reclaimLapsed();
      then();
    });

  it("takes its task back before it hands anything over, and doesn't do it again", async () => {
    let runs = 0;
    const { said } = work({ exec: asleep(() => runs++) });
    await online();
    const id = task("fix login");
    await reaches(id, "done");
    expect(runs).toBe(1);
    expect(said()).not.toContain("given it back");
  });

  it("publishes nothing when somebody else has it by then", async () => {
    remote();
    const pushed: string[] = [];
    let id = "";
    const taken = () =>
      void service.acceptTask({ taskId: id, agentId: "bob/codex", sessionId: "elsewhere" });
    const exec = asleep(taken);
    const { said } = work({
      push: true,
      exec: (cmd, args, o) => {
        if (args[0] === "push") pushed.push(args.join(" "));
        return exec(cmd, args, o);
      },
    });
    await online();
    id = task("fix login");
    await vi.waitFor(() => expect(said()).toMatch(/somebody else/), 15_000);
    expect(pushed).toEqual([]);
    expect(byId(id)).toMatchObject({ status: "accepted", assigneeAgentId: "bob/codex" });
    expect(said()).toContain(`on branch ${branchOf(id)}`);
    expect(branch()).toBe("main");
  });
});

describe("what a task starts from", LONG, () => {
  it("isn't another task's branch, left there because somebody came in", async () => {
    let close = () => {};
    const first = work({ exec: agent(() => (close = markOpen(dir))) });
    await online();
    const one = task("one");
    await reaches(one, "failed");
    first.stop();
    await first.done;
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "what the first one did"]);
    expect(branch()).toBe(branchOf(one));

    const write = `node -e "require('fs').writeFileSync('second.txt','x')"`;
    work({ cmdTemplate: write });
    await vi.waitFor(() => expect(service.store.sessions.list(60_000)).not.toEqual([]), 5_000);
    const two = task("two"); // apart, as the window is still open
    await reaches(two, "done");
    close();
    const three = task("three"); // and in the checkout itself
    await reaches(three, "done");
    for (const id of [two, three]) {
      expect(filesOn(branchOf(id))).toContain("second.txt");
      expect(filesOn(branchOf(id))).not.toContain("out.txt");
    }
    expect(branch()).toBe(branchOf(one)); // where the person left it
  });

  it("a worktree of the person's whose folder is away survives", async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "tower-usb-"));
    const mine = join(elsewhere, "mine");
    git(dir, ["worktree", "add", "-q", "-b", "mine", mine]);
    renameSync(mine, `${mine}-away`); // the drive is unplugged
    const close = markOpen(dir);
    work();
    await online();
    await reaches(task("fix login"), "done");
    const copies = join(dir, ".tower", "worktrees");
    await vi.waitFor(
      () => expect(readdirSync(copies).filter((n) => n !== ".gitignore")).toEqual([]),
      5_000,
    );
    close();
    renameSync(`${mine}-away`, mine);
    expect(git(mine, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("mine");
    expect(git(dir, ["worktree", "list"]).split("\n")).toHaveLength(2); // and none of ours
    rmSync(elsewhere, { recursive: true, force: true });
  });

  it("runs at the top of the copy when the folder it was started in was never committed", async () => {
    const inside = join(dir, "new-package");
    mkdirSync(inside);
    put(join("new-package", "a.txt"), "x");
    const close = markOpen(dir);
    let where = "";
    const { done } = work({ ticks: 1, exec: agent((cwd) => (where = cwd)) }, inside);
    const id = task("fix login");
    await reaches(id, "done");
    await done;
    expect(where).toMatch(/task-[0-9a-f]{8}$/);
    close();
  });
});

describe("what is said about commits an agent made itself", LONG, () => {
  it("after a failure and after a stop", async () => {
    const failed = work({
      exec: agent((cwd) => commit(cwd, "mine.txt")),
      cmdTemplate: "node fail.cjs",
    });
    await online();
    const id = task("fix login");
    await reaches(id, "failed");
    await vi.waitFor(() => expect(failed.said()).toMatch(/1 commit/), 5_000);
    expect(failed.said()).toContain(branchOf(id));
    failed.stop();
    await failed.done;

    let running = false;
    const stopped = work({
      exec: agent((cwd) => (commit(cwd, "other.txt"), (running = true))),
      cmdTemplate: `node -e "setInterval(() => {}, 1000)"`,
    });
    await online();
    const next = task("fix logout");
    await vi.waitFor(() => expect(running).toBe(true), 10_000);
    await new Promise((resolve) => setTimeout(resolve, 200));
    stopped.stop();
    await stopped.done;
    expect(stopped.said()).toMatch(/1 commit/);
    expect(stopped.said()).toContain(branchOf(next));
    expect(statusOf(next)).toBe("open");
  });
});

it("a push may ask for a passphrase at the terminal", async () => {
  // Out of its terminal's reach is out of ssh's as well. Everything else is, to be stoppable.
  const run = await defaultExec(process.execPath, ["-e", "console.log(process.ppid)"], {
    cwd: dir,
    timeoutMs: 5_000,
    terminal: true,
  });
  expect(run.code).toBe(0);
});
