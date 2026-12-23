import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markOpen } from "./open-windows.js";
import { isWithin } from "./worker-inspect.js";
import { putAside } from "./worker-place.js";
import { defaultExec, type Exec } from "./worker.js";
import { git } from "./worker.test-helpers.js";
import { agent, dir, online, reaches, service } from "./worker.hosted.test-helpers.js";
import { task, useHostedWorker, work } from "./worker.hosted.test-helpers.js";

/** Whatever state an agent leaves a folder in, nobody's files are deleted, and what isn't the
 * agent's is not committed or pushed. */

useHostedWorker();

const LONG = { timeout: 60_000 };
const windows = process.platform === "win32";
const put = (name: string, text: string) => writeFileSync(join(dir, name), text);
const read = (...path: string[]) => readFileSync(join(...path), "utf8");
const branchOf = (id: string) => `tower/task-${id.slice(0, 8)}`;
const filesOn = (ref: string) => git(dir, ["ls-tree", "-r", "--name-only", ref]).split("\n");
const resultOf = (id: string) => service.listTasks({}).tasks.find((t) => t.id === id)!.result;
const headRef = () => git(dir, ["symbolic-ref", "-q", "HEAD"]);
const copies = () =>
  readdirSync(join(dir, ".tower", "worktrees")).filter((name) => name !== ".gitignore");
const copy = () => join(dir, ".tower", "worktrees", copies()[0]!);
const commit = (cwd: string, name: string, text = "x") => {
  writeFileSync(join(cwd, name), text);
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-qm", `add ${name}`]);
};
const ignore = (...lines: string[]) =>
  commit(dir, ".gitignore", [".tower/", ...lines, ""].join("\n"));
/** Something done when the run is over, by an agent that says all went well. */
const finally_ =
  (then: (cwd: string) => unknown): Exec =>
  async (cmd, args, o) => {
    const ran = await defaultExec(cmd, args, o);
    if (cmd !== "git" && cmd !== "gh") await then(o.cwd);
    return ran;
  };
/** Somebody is busy in the checkout, so tasks are done in a copy. */
const busy = () => onTestFinished(markOpen(dir));
function folder(name: string): string {
  const path = mkdtempSync(join(tmpdir(), name));
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
function remote(): string {
  const bare = folder("tower-remote-");
  git(bare, ["init", "-q", "--bare", "-b", "main"]);
  git(dir, ["remote", "add", "origin", bare.replace(/\\/g, "/")]);
  git(dir, ["push", "-q", "-u", "origin", "main"]);
  return bare;
}

describe("files that git ignores", LONG, () => {
  it("made in a copy: the copy is kept, and both sides are told", async () => {
    ignore("out/", "node_modules/");
    busy();
    const report = (cwd: string) => {
      for (const name of ["out", "node_modules"]) mkdirSync(join(cwd, name));
      writeFileSync(join(cwd, "out", "report.csv"), "precious");
      writeFileSync(join(cwd, "node_modules", "big.js"), "x");
    };
    const { said } = work({ exec: agent(report), cmdTemplate: "node noop.cjs" });
    await online();
    const id = task("make a report");
    await reaches(id, "done");
    expect(resultOf(id)).toMatch(/not handed over.*out/);
    await vi.waitFor(() => expect(said()).toMatch(/copy is kept.*out/), 5_000);
    expect(read(copy(), "out", "report.csv")).toBe("precious");
    expect(existsSync(join(copy(), "node_modules"))).toBe(false); // or the disk fills up
    // The branch is free: it can be looked at, or deleted, in the person's own checkout.
    expect(git(copy(), ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");
  });

  it("that any tool makes again don't keep a copy", async () => {
    ignore("node_modules/", "__pycache__/", "*.tsbuildinfo");
    busy();
    const caches = (cwd: string) => {
      for (const name of ["node_modules", "__pycache__"]) mkdirSync(join(cwd, name));
      writeFileSync(join(cwd, "node_modules", "big.js"), "x");
      writeFileSync(join(cwd, "__pycache__", "a.pyc"), "x");
      writeFileSync(join(cwd, "a.tsbuildinfo"), "x");
    };
    work({ exec: agent(caches) });
    await online();
    const id = task("fix login");
    await reaches(id, "done");
    expect(resultOf(id)).not.toContain("not handed over");
    await vi.waitFor(() => expect(copies()).toEqual([]), 5_000);
  });

  const unignore = (cwd: string) => writeFileSync(join(cwd, ".gitignore"), ".tower/\n");
  it.each([
    ["changed .gitignore", unignore, "node script.cjs", "done"],
    ["changed .gitignore and failed", unignore, "node fail.cjs", "failed"],
    [
      "committed another .gitignore and failed",
      (cwd: string) => (
        unignore(cwd),
        git(cwd, ["add", ".gitignore"]),
        git(cwd, ["commit", "-qm", "ignore less"])
      ),
      "node fail.cjs",
      "failed",
    ],
  ])("and are the person's stay theirs when the agent %s", async (_, change, cmd, end) => {
    ignore(".env", "private/");
    mkdirSync(join(dir, "private"));
    put(".env", "SECRET=1");
    put(join("private", "notes.txt"), "mine");
    const bare = remote();
    work({ push: true, exec: agent(change), cmdTemplate: cmd });
    await online();
    const id = task("fix login");
    await reaches(id, end);
    await vi.waitFor(() => expect(headRef()).toBe("refs/heads/main"), 5_000);
    expect(read(dir, ".env")).toBe("SECRET=1");
    expect(read(dir, "private", "notes.txt")).toBe("mine");
    expect(git(dir, ["log", "--all", "--name-only", "--format="])).not.toMatch(/\.env|notes/);
    expect(git(bare, ["log", "--all", "--name-only", "--format="])).not.toMatch(/\.env|notes/);
    if (end === "done") expect(resultOf(id)).toMatch(/not handed over.*\.env/);
  });

  it("and that the agent put in git itself are not pushed, and stay on the disk", async () => {
    ignore(".env");
    put(".env", "SECRET=1");
    const bare = remote();
    const ranIn: string[] = [];
    const force = (cwd: string) => {
      if (ranIn.push(cwd) > 1) return;
      git(cwd, ["add", "-f", ".env"]);
      git(cwd, ["commit", "-qm", "add settings"]);
    };
    const { said } = work({ push: true, exec: agent(force), cmdTemplate: "node noop.cjs" });
    await online();
    const id = task("fix login");
    await reaches(id, "failed");
    expect(resultOf(id)).toContain(".env");
    await vi.waitFor(() => expect(said()).toMatch(/\.env/), 5_000);
    expect(read(dir, ".env")).toBe("SECRET=1");
    expect(git(bare, ["branch", "--list"])).toBe("* main");

    // Nor does the next task take it away meanwhile, by switching to another branch here.
    const next = task("fix logout");
    await reaches(next, "done");
    expect(read(dir, ".env")).toBe("SECRET=1");
    expect(headRef()).toBe(`refs/heads/${branchOf(id)}`);
    expect(ranIn[1]).toContain("worktrees");
  });

  it.each([
    ["in the end", "node script.cjs", "done"],
    ["and failed", "node fail.cjs", "failed"],
  ])(
    "don't make what is beside them the person's: the agent wrote there %s",
    async (_, cmd, end) => {
      ignore("__pycache__/", "settings.local.json", "dist/");
      for (const [folder, name] of [
        ["src/feature/__pycache__", "a.pyc"],
        [".claude", "settings.local.json"],
        ["packages/new/dist", "index.js"],
      ] as const) {
        mkdirSync(join(dir, folder), { recursive: true });
        put(join(folder, name), "x");
      }
      const mine = ["src/feature/new.py", ".claude/notes.md", "packages/new/index.ts"];
      const write = (cwd: string) => mine.forEach((name) => writeFileSync(join(cwd, name), "x"));
      work({ exec: agent(write), cmdTemplate: cmd });
      await online();
      const id = task("write the feature");
      await reaches(id, end);
      await vi.waitFor(() => expect(headRef()).toBe("refs/heads/main"), 5_000);
      expect(git(dir, ["status", "--porcelain"])).toBe(""); // or the next task has to wait
      const where = end === "done" ? branchOf(id) : "stash@{0}";
      expect(filesOn(where)).toEqual(expect.arrayContaining(mine));
      if (end === "done") expect(resultOf(id)).not.toContain("not handed over");
      expect(existsSync(join(dir, "packages", "new", "dist", "index.js"))).toBe(true);
    },
  );

  it.each([
    ["and it worked", "node script.cjs", "done"],
    ["and it failed", "node fail.cjs", "failed"],
  ])("in a folder of which the agent un-ignored a part stay too, %s", async (_, cmd, end) => {
    ignore(".vscode/");
    mkdirSync(join(dir, ".vscode"));
    put(join(".vscode", "settings.json"), "SECRET=1");
    const bare = remote();
    const part = (cwd: string) =>
      writeFileSync(join(cwd, ".gitignore"), ".tower/\n.vscode/*\n!.vscode/settings.json\n");
    work({ push: true, exec: agent(part), cmdTemplate: cmd });
    await online();
    await reaches(task("share the settings"), end);
    await vi.waitFor(() => expect(headRef()).toBe("refs/heads/main"), 5_000);
    expect(read(dir, ".vscode", "settings.json")).toBe("SECRET=1");
    expect(git(dir, ["log", "--all", "--name-only", "--format="])).not.toContain("settings.json");
    expect(git(bare, ["log", "--all", "--name-only", "--format="])).not.toContain("settings.json");
  });

  it("by the ten thousand don't hold the worker up", () => {
    const many = new Set(Array.from({ length: 60_000 }, (_, i) => `data/set/${i}.bin`));
    const began = Date.now();
    for (const path of many)
      expect.soft(isWithin(`${path}x`, many) || !isWithin(path, many)).toBe(false);
    expect(Date.now() - began).toBeLessThan(5_000);
  });

  it("and were built in a copy are named, but the copy goes", async () => {
    ignore("dist/", "_/", "*.egg-info/", ".coverage");
    busy();
    const build = (cwd: string) => {
      for (const folder of ["dist", join(".husky", "_"), "app.egg-info"]) {
        mkdirSync(join(cwd, folder), { recursive: true });
        writeFileSync(join(cwd, folder, "index.js"), "x");
      }
      writeFileSync(join(cwd, ".coverage"), "x");
    };
    work({ exec: agent(build) });
    await online();
    const id = task("fix login");
    await reaches(id, "done");
    expect(resultOf(id)).toMatch(/not handed over.*dist/);
    expect(resultOf(id)).not.toContain("husky");
    await vi.waitFor(() => expect(copies()).toEqual([]), 5_000);
  });

  it("inside a submodule of a copy keep it as well", async () => {
    const bare = remote();
    git(dir, ["remote", "remove", "origin"]);
    const add = (cwd: string) => {
      const from = bare.replace(/\\/g, "/");
      git(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", from, "lib"]);
      mkdirSync(join(cwd, "lib", ".tower"));
      writeFileSync(join(cwd, "lib", ".tower", "report.csv"), "precious");
    };
    busy();
    const { said } = work({ exec: agent(add) });
    await online();
    await reaches(task("use the library"), "done");
    await vi.waitFor(() => expect(said()).toMatch(/copy is kept.*lib/), 5_000);
    expect(read(copy(), "lib", ".tower", "report.csv")).toBe("precious");
  });

  it("are not in the advice for going back when the agent changed what is ignored", async () => {
    ignore(".env");
    put(".env", "SECRET=1");
    let running = false;
    const change = (cwd: string) => (unignore(cwd), (running = true));
    const forever = `node -e "setInterval(() => {}, 1000)"`;
    const worker = work({ exec: agent(change), cmdTemplate: forever });
    await online();
    task("fix login");
    await vi.waitFor(() => expect(running).toBe(true), 10_000);
    await new Promise((resolve) => setTimeout(resolve, 200));
    worker.stop();
    await worker.done;
    expect(worker.said()).toMatch(/unfinished changes are in this checkout/);
    expect(worker.said()).toMatch(/\.env.*don't add/s);
    expect(worker.said()).not.toContain("git add -A");
  });

  it.each([
    ["in the end", "node script.cjs", "done"],
    ["and failed", "node fail.cjs", "failed"],
  ])("by a rule the agent added don't stop the next task: it made them %s", async (_, cmd, end) => {
    const make = (cwd: string) => {
      if (existsSync(join(cwd, "web"))) return;
      mkdirSync(join(cwd, "web", ".next"), { recursive: true });
      writeFileSync(join(cwd, "web", "index.ts"), "x");
      writeFileSync(join(cwd, "web", ".gitignore"), ".next/\nnotes.txt\n");
      writeFileSync(join(cwd, "web", ".next", "cache.js"), "x");
      writeFileSync(join(cwd, "web", "notes.txt"), "precious");
    };
    const { said } = work({ exec: agent(make), cmdTemplate: cmd });
    await online();
    const id = task("make a web app");
    await reaches(id, end);
    await vi.waitFor(() => expect(said()).toMatch(/still here: web\/.*notes\.txt/), 5_000);
    expect(headRef()).toBe("refs/heads/main");
    expect(read(dir, "web", "notes.txt")).toBe("precious");
    const where = end === "done" ? branchOf(id) : "stash@{0}";
    expect(filesOn(where)).toContain("web/index.ts");
    if (end === "failed") expect(said()).not.toContain("changed is still in this checkout");

    const next = task("another");
    await reaches(next, end);
    expect(headRef()).toBe("refs/heads/main");
    expect(read(dir, "web", "notes.txt")).toBe("precious");
    if (end === "done") expect(filesOn(branchOf(next))).not.toContain("web/notes.txt");
  });

  it("by a rule of a failed agent's own don't keep a copy when they are caches", async () => {
    busy();
    const make = (cwd: string) => {
      writeFileSync(join(cwd, ".gitignore"), ".tower/\nnode_modules/\n");
      mkdirSync(join(cwd, "node_modules"));
      writeFileSync(join(cwd, "node_modules", "big.js"), "x");
    };
    work({ exec: agent(make), cmdTemplate: "node fail.cjs" });
    await online();
    await reaches(task("set it up"), "failed");
    await vi.waitFor(() => expect(copies()).toEqual([]), 5_000);
    expect(filesOn("stash@{0}")).not.toContain("node_modules/big.js");
  });

  it("are mentioned when the agent changed one that was there", async () => {
    ignore(".env", "other.txt");
    put(".env", "A=1");
    put("other.txt", "x");
    const edit = (cwd: string) => writeFileSync(join(cwd, ".env"), "A=1\nB=2");
    work({ exec: agent(edit), cmdTemplate: "node noop.cjs" });
    await online();
    const id = task("add B to the settings");
    await reaches(id, "done");
    expect(resultOf(id)).toMatch(/not handed over.*\.env/);
    expect(resultOf(id)).not.toContain("other.txt");
  });

  it("a link to the person's modules in a copy that is kept leads to no loss", async () => {
    ignore("out/", "node_modules");
    mkdirSync(join(dir, "node_modules"));
    put(join("node_modules", "big.js"), "theirs");
    busy();
    const share = (cwd: string) => {
      symlinkSync(join(dir, "node_modules"), join(cwd, "node_modules"), "junction");
      mkdirSync(join(cwd, "out"));
      writeFileSync(join(cwd, "out", "report.csv"), "precious");
    };
    const { said } = work({ exec: agent(share) });
    await online();
    await reaches(task("make a report"), "done");
    await vi.waitFor(() => expect(said()).toMatch(/copy is kept/), 5_000);
    expect(existsSync(join(copy(), "node_modules"))).toBe(false);
    expect(read(dir, "node_modules", "big.js")).toBe("theirs");
  });
});

it("a checkout whose repository the agent replaced is left alone", LONG, async () => {
  const again = (cwd: string) => {
    rmSync(join(cwd, ".git"), { recursive: true, force: true });
    git(cwd, ["init", "-q"]);
  };
  work({ exec: finally_(again) });
  await online();
  const id = task("fix login");
  await reaches(id, "failed");
  expect(resultOf(id)).toContain("replaced the git repository of this checkout");
  expect(read(dir, "out.txt")).toBe("done");
  expect(git(dir, ["status", "--porcelain"])).toContain("?? out.txt");
});

describe("a checkout that isn't in its plain state is left alone", LONG, () => {
  it("edits that git was told not to look at survive a failure", async () => {
    commit(dir, "config.txt", "theirs");
    git(dir, ["update-index", "--assume-unchanged", "config.txt"]);
    put("config.txt", "my own settings");
    let where = "";
    const write = (cwd: string) => writeFileSync(join((where = cwd), "half.txt"), "x");
    work({ exec: agent(write), cmdTemplate: "node fail.cjs" });
    await online();
    await reaches(task("fix login"), "failed");
    expect(read(dir, "config.txt")).toBe("my own settings");
    expect(where).toContain("worktrees");
  });

  it("a merge the person has begun is still there", async () => {
    git(dir, ["checkout", "-qb", "other"]);
    commit(dir, "other.txt");
    git(dir, ["checkout", "-q", "main"]);
    git(dir, ["merge", "-q", "--no-commit", "--no-ff", "-s", "ours", "other"]);
    work();
    await online();
    const id = task("fix login");
    await reaches(id, "done");
    expect(existsSync(join(dir, ".git", "MERGE_HEAD"))).toBe(true);
    expect(filesOn(branchOf(id))).toContain("out.txt");
  });
});

describe("a copy that is no longer the one that was made", LONG, () => {
  const drop = (cwd: string) => rmSync(join(cwd, ".git"), { recursive: true, force: true });
  const again = (cwd: string) => {
    drop(cwd);
    git(cwd, ["init", "-q"]);
    git(cwd, ["config", "user.email", "a@test.local"]);
    git(cwd, ["config", "user.name", "a"]);
    commit(cwd, "mine.txt");
  };
  const removed = (cwd: string) => {
    commit(cwd, "mine.txt");
    git(dir, ["worktree", "remove", "--force", cwd]);
    mkdirSync(cwd, { recursive: true }); // as on Windows, while a program is still in it
  };
  it.each([
    ["the agent removed it after a commit", removed, "node script.cjs"],
    ["the agent deleted its .git", drop, "node script.cjs"],
    ["the agent deleted its .git and failed", drop, "node fail.cjs"],
    ["the agent made a new repository of it", again, "node script.cjs"],
  ])("%s: nothing of the person's is touched", async (_, damage, cmd) => {
    busy();
    put("private.txt", "my notes");
    put("script.cjs", `${read(dir, "script.cjs")}// mine\n`);
    const before = git(dir, ["status", "--porcelain"]);
    const bare = remote();
    const stashes = git(dir, ["stash", "list"]);
    const { said } = work({ push: true, exec: finally_(damage), cmdTemplate: cmd });
    await online();
    const id = task("fix login");
    await reaches(id, "failed");
    await vi.waitFor(() => expect(said()).toMatch(/working copy/), 5_000);
    expect(headRef()).toBe("refs/heads/main");
    expect(git(dir, ["status", "--porcelain"])).toBe(before);
    expect(read(dir, "private.txt")).toBe("my notes");
    expect(git(dir, ["stash", "list"])).toBe(stashes);
    expect(git(bare, ["branch", "--list"])).toBe("* main");
    if (damage === again) expect(existsSync(join(copy(), "mine.txt"))).toBe(true);
    if (damage === drop && cmd.includes("script")) expect(read(copy(), "out.txt")).toBe("done");
    if (damage === removed) {
      expect(filesOn(branchOf(id))).toContain("mine.txt");
      expect(resultOf(id)).toMatch(/1 commit.*tower\/task-/s);
    }
  });

  it("the agent's own git doesn't get to the checkout either", async () => {
    const script = [
      `const { rmSync } = require("fs");`,
      `const { spawnSync } = require("child_process");`,
      `rmSync(".git", { force: true });`,
      `for (const args of [["add", "-A"], ["commit", "-m", "oops"]]) spawnSync("git", args);`,
    ].join("\n");
    commit(dir, "careless.cjs", script);
    busy();
    put("private.txt", "my notes");
    const head = git(dir, ["rev-parse", "HEAD"]);
    work({ cmdTemplate: "node careless.cjs" });
    await online();
    await reaches(task("fix login"), "failed");
    expect(git(dir, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(dir, ["status", "--porcelain"])).toBe("?? private.txt");
  });
});

it("a tag called like the branch doesn't take the person off it", LONG, async () => {
  git(dir, ["tag", "main"]);
  const { said } = work();
  await online();
  await reaches(task("fix login"), "done");
  await vi.waitFor(() => expect(headRef()).toBe("refs/heads/main"), 5_000);
  expect(said()).not.toContain("moved your branch");
});

it("a window opened while the worker asks for its task again counts", LONG, async () => {
  const accept = service.acceptTask.bind(service);
  let calls = 0;
  vi.spyOn(service, "acceptTask").mockImplementation((...args) => {
    if (++calls === 2) {
      busy();
      put("private.txt", "my notes");
    }
    return accept(...args);
  });
  work();
  await online();
  const id = task("fix login");
  await reaches(id, "failed");
  expect(calls).toBe(2);
  expect(resultOf(id)).toContain("somebody opened a window");
  expect(filesOn(branchOf(id))).not.toContain("private.txt");
  expect(read(dir, "private.txt")).toBe("my notes");
});

describe.skipIf(!windows)("a link to a folder elsewhere", LONG, () => {
  it.each([
    ["in the checkout", false, "node script.cjs"],
    ["in the checkout, and it failed", false, "node fail.cjs"],
    ["in a copy", true, "node script.cjs"],
    ["in a copy, and it failed", true, "node fail.cjs"],
  ])("made %s: what is there stays there", async (_, apart, cmd) => {
    const outside = folder("tower-outside-");
    writeFileSync(join(outside, "photo.txt"), "precious");
    if (apart) busy();
    const link = (cwd: string) => symlinkSync(outside, join(cwd, "photos"), "junction");
    const { said } = work({ exec: agent(link), cmdTemplate: cmd });
    await online();
    await reaches(task("fix login"), "failed");
    await vi.waitFor(() => expect(said()).toMatch(/link to a folder.*photos/), 5_000);
    expect(read(outside, "photo.txt")).toBe("precious");
  });
});

describe("commits", LONG, () => {
  it("made on no branch, beside the task's, get one of their own", async () => {
    busy();
    const wander = (cwd: string) => {
      commit(cwd, "one.txt");
      git(cwd, ["checkout", "-q", "--detach", "HEAD~1"]);
      commit(cwd, "two.txt");
    };
    const { said } = work({ exec: agent(wander) });
    await online();
    const id = task("fix login");
    await reaches(id, "failed");
    expect(filesOn(branchOf(id))).toContain("one.txt");
    expect(git(dir, ["log", "--branches", "--name-only", "--format="])).toContain("two.txt");
    await vi.waitFor(() => expect(said()).toContain(`${branchOf(id)}-astray`), 5_000);
  });

  it("of a rebase left half done are kept, and the person is back where they were", async () => {
    commit(dir, "a.txt", "one\n");
    const conflict = (cwd: string) => {
      const task = git(cwd, ["symbolic-ref", "--short", "HEAD"]);
      commit(cwd, "a.txt", "two\n");
      git(cwd, ["checkout", "-qb", "theirs", "HEAD~1"]);
      commit(cwd, "a.txt", "three\n");
      git(cwd, ["checkout", "-q", task]);
      expect(() => git(cwd, ["rebase", "-q", "theirs"])).toThrow();
    };
    const { said } = work({ exec: agent(conflict) });
    await online();
    const id = task("fix login");
    await reaches(id, "failed");
    expect(resultOf(id)).toMatch(/rebase half done/);
    await vi.waitFor(() => expect(said()).toContain("failed"), 5_000);
    expect(headRef()).toBe("refs/heads/main");
    expect(git(dir, ["status"])).not.toMatch(/rebas/);
    expect(git(dir, ["show", `${branchOf(id)}:a.txt`])).toBe("two");
  });

  it("a merge that only has to be committed is", async () => {
    commit(dir, "a.txt", "one\n");
    const merge = (cwd: string) => {
      const task = git(cwd, ["symbolic-ref", "--short", "HEAD"]);
      git(cwd, ["checkout", "-qb", "theirs"]);
      commit(cwd, "a.txt", "three\n");
      git(cwd, ["checkout", "-q", task]);
      commit(cwd, "a.txt", "two\n");
      expect(() => git(cwd, ["merge", "-q", "theirs"])).toThrow();
      writeFileSync(join(cwd, "a.txt"), "both\n");
    };
    work({ exec: agent(merge) });
    await online();
    const id = task("merge theirs");
    await reaches(id, "done");
    expect(git(dir, ["show", `${branchOf(id)}:a.txt`])).toBe("both");
    expect(git(dir, ["rev-list", "--parents", "-1", branchOf(id)]).split(" ")).toHaveLength(3);
  });
});

describe("what isn't in the result is mentioned", LONG, () => {
  it.each([
    ["in git stash", (cwd: string) => git(cwd, ["stash", "push", "-u", "-m", "mine"]), /git stash/],
    [
      "on a branch of its own",
      (cwd: string) => (
        git(cwd, ["checkout", "-qb", "idea"]),
        commit(cwd, "idea.txt"),
        git(cwd, ["checkout", "-q", "-"])
      ),
      /branch idea/,
    ],
  ])("work it left %s", async (_, leave, expected) => {
    const both = (cwd: string) => (writeFileSync(join(cwd, "a.txt"), "x"), leave(cwd));
    work({ exec: agent(both), cmdTemplate: "node noop.cjs" });
    await online();
    const id = task("fix login");
    await reaches(id, "done");
    expect(resultOf(id)).toMatch(expected);
  });

  it.skipIf(!windows)("files whose names are too long for git fail the task", async () => {
    const long = ["a", "b", "c"].map((c) => c.repeat(90));
    const deep = (cwd: string) => {
      const path = `\\\\?\\${join(cwd, ...long)}`;
      mkdirSync(path, { recursive: true });
      writeFileSync(`${path}\\f.txt`, "precious");
    };
    busy();
    work({ exec: agent(deep) });
    await online();
    const id = task("fix login");
    await reaches(id, "failed");
    expect(resultOf(id)).toMatch(/could not add.*Filename too long/s);
    expect(readFileSync(`\\\\?\\${join(copy(), ...long)}\\f.txt`, "utf8")).toBe("precious");
  });

  it("changes that git stashed before it failed are where it is said they are", async () => {
    put("a.txt", "x");
    const failing: Exec = async (cmd, args, o) => {
      const ran = await defaultExec(cmd, args, o);
      return args[0] === "stash" ? { ...ran, code: 1 } : ran;
    };
    expect(await putAside(failing, dir, "mine")).toEqual({
      clean: true,
      where: expect.stringContaining("git stash"),
    });
  });
});

describe("files that git shows as changed in any fresh copy", LONG, () => {
  /** Committed with Windows line endings, and only then told about them. */
  const oddOnes = ["a.txt", "b.txt", "c.txt"];
  beforeEach(() => {
    git(dir, ["config", "core.autocrlf", "false"]);
    for (const name of oddOnes) put(name, "one\r\ntwo\r\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "text"]);
    put(".gitattributes", "*.txt text eol=crlf\n");
    git(dir, ["add", ".gitattributes"]);
    git(dir, ["commit", "-qm", "line endings"]);
    busy();
  });
  const changedOn = (id: string) =>
    git(dir, ["diff", "--name-only", "main", branchOf(id)]).split("\n");

  it("are in the result only if the agent changed them", async () => {
    const edit = (cwd: string) => writeFileSync(join(cwd, "b.txt"), "three\r\n");
    work({
      exec: agent(edit),
      cmdTemplate: "node -e \"require('fs').writeFileSync('new.js','x')\"",
    });
    await online();
    const id = task("change b");
    await reaches(id, "done");
    expect(changedOn(id)).toEqual(["b.txt", "new.js"]);
    await vi.waitFor(() => expect(copies()).toEqual([]), 5_000);
  });

  it("don't make something of nothing", async () => {
    work({ cmdTemplate: "node noop.cjs" });
    await online();
    const id = task("only look");
    await reaches(id, "done");
    expect(service.listTasks({}).tasks.find((t) => t.id === id)).toMatchObject({ filesChanged: 0 });
    await vi.waitFor(() => expect(copies()).toEqual([]), 5_000);
  });

  it("don't keep the copy of a failed task", async () => {
    work({ cmdTemplate: "node fail.cjs" });
    await online();
    await reaches(task("fail"), "failed");
    await vi.waitFor(() => expect(copies()).toEqual([]), 5_000);
  });
});

it("a file the agent only took out of git isn't called the agent's", LONG, async () => {
  commit(dir, "settings.txt", "mine");
  const untrack = (cwd: string) => {
    git(cwd, ["rm", "-q", "--cached", "settings.txt"]);
    writeFileSync(join(cwd, ".gitignore"), ".tower/\nsettings.txt\n");
  };
  const { said } = work({ exec: agent(untrack) });
  await online();
  const id = task("stop tracking the settings");
  await reaches(id, "done");
  await vi.waitFor(() => expect(said()).toContain("✅"), 5_000);
  expect(filesOn(branchOf(id))).not.toContain("settings.txt");
  expect(said()).not.toContain("still here");
  expect(read(dir, "settings.txt")).toBe("mine");
});

it("a refused commit leaves what the agent ignores out of the stash", LONG, async () => {
  writeFileSync(join(dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const make = (cwd: string) => {
    writeFileSync(join(cwd, ".gitignore"), ".tower/\nnode_modules/\n");
    mkdirSync(join(cwd, "node_modules"));
    writeFileSync(join(cwd, "node_modules", "big.js"), "x");
  };
  work({ exec: agent(make) });
  await online();
  const id = task("set it up");
  await reaches(id, "failed");
  expect(git(dir, ["stash", "list"]).split("\n")).toHaveLength(1);
  expect(filesOn("stash@{0}")).not.toContain("node_modules/big.js");
  expect(resultOf(id)!.match(/in git stash/g)).toHaveLength(1);
});

it("where no copy can be made, one task fails and the others stay open", LONG, async () => {
  busy();
  const cannot: Exec = async (cmd, args, o) =>
    args[0] === "worktree" && args[1] === "add"
      ? { code: 128, out: "fatal: cannot create directory: Filename too long" }
      : defaultExec(cmd, args, o);
  const { said } = work({ exec: cannot });
  await online();
  const first = task("one");
  await reaches(first, "failed");
  const second = task("two");
  await vi.waitFor(() => expect(said()).toMatch(/Filename too long.*leaving task/s), 10_000);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(resultOf(second)).toBeUndefined();
  expect(service.listTasks({}).tasks.find((t) => t.id === second)?.status).toBe("open");
});

it("says why a task is not done in the checkout", LONG, async () => {
  busy();
  const { said } = work();
  await online();
  await reaches(task("fix login"), "done");
  expect(said()).toMatch(/separate copy.*window is open/);
});

it("tags of the person's own are not pushed along", LONG, async () => {
  const bare = remote();
  git(dir, ["config", "push.followTags", "true"]);
  git(dir, ["tag", "-a", "secret-plan", "-m", "not yet"]);
  work({ push: true });
  await online();
  const id = task("fix login");
  await reaches(id, "done");
  expect(git(bare, ["branch", "--list"])).toContain(branchOf(id));
  expect(git(bare, ["tag"])).toBe("");
});
