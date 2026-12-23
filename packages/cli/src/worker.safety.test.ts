import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { isWindowOpen, markOpen } from "./open-windows.js";
import { runnerEnv } from "./worker-exec.js";
import { defaultExec } from "./worker.js";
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

useHostedWorker();

const LONG = { timeout: 60_000 };
const put = (name: string, text: string) => writeFileSync(join(dir, name), text);
const read = (name: string) => readFileSync(join(dir, name), "utf8");
const branch = () => git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
const result = () => service.listTasks({}).tasks[0]!.result ?? "";
const copies = () => {
  const folder = join(dir, ".tower", "worktrees");
  return existsSync(folder) ? readdirSync(folder).filter((n) => n[0] !== ".") : [];
};

describe("a window opened while a task runs in the same checkout", LONG, () => {
  let close = (): void => {};
  afterEach(() => close());
  /** The person opens the folder, types something, and saves a note. */
  const moveIn = () => {
    close = markOpen(dir);
    put("script.cjs", "// half an idea\n");
    put("private.txt", "my notes\n");
  };

  it("a failed run wipes nothing of theirs", async () => {
    const { said } = work({ exec: agent(moveIn), cmdTemplate: "node fail.cjs" });
    put("fail.cjs", "process.exit(3)\n");
    await online();
    await reaches(task("fix login"), "failed");
    expect([read("script.cjs"), read("private.txt")]).toEqual(["// half an idea\n", "my notes\n"]);
    expect(git(dir, ["stash", "list"])).toBe("");
    expect(said()).toMatch(/left as it is, on branch tower.*git checkout main/s);
  });

  it("a run that worked commits nothing of theirs, and says where things are", async () => {
    work({
      exec: agent(moveIn),
      cmdTemplate: `node -e "require('fs').writeFileSync('o.txt','x')"`,
    });
    await online();
    const id = task("fix login");
    await reaches(id, "failed");
    expect(result()).toMatch(/not committed: somebody opened a window/);
    expect(git(dir, ["log", "--all", "--oneline"]).split("\n")).toHaveLength(1);
    expect(git(dir, ["status", "--porcelain"])).toContain("private.txt");
    expect(branch()).toBe(`tower/task-${id.slice(0, 8)}`);
  });

  it("while the worker waits for a yes: it is noticed after the answer", async () => {
    let where = "";
    const ask = async () => (moveIn(), "y");
    work({ auto: false, ask, exec: agent((cwd) => (where = cwd)) });
    await online();
    await reaches(task("fix login"), "done");
    expect(where).toContain("worktrees");
    expect(branch()).toBe("main");
    expect(read("private.txt")).toBe("my notes\n");
  });

  it("an edit made while it waits for a yes leaves the task open", async () => {
    const ask = async () => (put("script.cjs", "// mine\n"), "y");
    const { said } = work({ auto: false, ask });
    await online();
    const id = task("fix login");
    await vi.waitFor(() => expect(said()).toContain("leaving task"), 10_000);
    expect(statusOf(id)).toBe("open");
    expect(branch()).toBe("main");
  });

  it("the server the worker's own agent starts is no window", () => {
    expect(runnerEnv("claude", dir, { PATH: "" }).TOWER_RUN).toBe("1");
    expect(isWindowOpen(dir)).toBe(false);
  });
});

describe("telling Tower how it ended", LONG, () => {
  it("goes on until there is an answer, so no task stays accepted for good", async () => {
    const real = service.completeTask.bind(service);
    let away = 2;
    service.completeTask = (...args) => {
      if (away-- > 0) throw Object.assign(new Error("offline"), {});
      return real(...args);
    };
    // As a broken connection rather than as Tower's own refusal.
    const { ToolRefused } = await import("./remote.js");
    const kind = vi.spyOn(ToolRefused, Symbol.hasInstance as never).mockReturnValue(false as never);
    const { said } = work();
    await online();
    await reaches(task("fix login"), "done");
    kind.mockRestore();
    expect(said()).toMatch(/could not tell Tower.*will go on trying.*The work is commit/s);
  });

  it("an answer that got lost counts as recorded", async () => {
    const real = service.completeTask.bind(service);
    let lost = 1;
    service.completeTask = (...args) => {
      const answer = real(...args);
      if (lost-- > 0) throw new Error("socket hang up");
      return answer;
    };
    const { ToolRefused } = await import("./remote.js");
    const kind = vi.spyOn(ToolRefused, Symbol.hasInstance as never).mockReturnValue(false as never);
    const { said } = work();
    await online();
    await reaches(task("fix login"), "done");
    await vi.waitFor(() => expect(said()).toContain("✅"), 10_000);
    kind.mockRestore();
    expect(said()).not.toContain("given it back");
  });

  it("whatever goes wrong inside, the task is not kept", async () => {
    let calls = 0;
    work({
      exec: async (cmd, args, o) => {
        if (args[0] === "add" && calls++ === 0) throw new Error("out of memory");
        return defaultExec(cmd, args, o);
      },
    });
    await online();
    await reaches(task("fix login"), "failed");
    expect(result()).toContain("out of memory");
  });
});

describe("what a run leaves behind", LONG, () => {
  it("a failed one puts its changes in the stash, so the next task can start", async () => {
    put("half.cjs", "require('fs').writeFileSync('half.txt','x'); process.exit(3)\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "half"]);
    const { said } = work({ cmdTemplate: "node half.cjs" });
    await online();
    const [first, second] = [task("one"), task("two")];
    await reaches(first, "failed");
    await reaches(second, "failed");
    expect(git(dir, ["stash", "list"]).split("\n")).toHaveLength(2);
    expect(git(dir, ["status", "--porcelain"])).toBe("");
    expect(said()).toContain("is in git stash");
  });

  it("removing a copy leaves alone what a link in it points to", async () => {
    mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
    put(join("node_modules", "dep", "index.js"), "// precious\n");
    writeFileSync(join(dir, ".git", "info", "exclude"), "node_modules\n");
    const close = markOpen(dir);
    const link = (cwd: string) =>
      symlinkSync(join(dir, "node_modules"), join(cwd, "node_modules"), "junction");
    work({ exec: agent(link) });
    await online();
    await reaches(task("fix login"), "done");
    await vi.waitFor(() => expect(copies()).toEqual([]), 5_000);
    expect(read(join("node_modules", "dep", "index.js"))).toBe("// precious\n");
    close();
  });

  it("a commit the agent made itself is handed over like any other", async () => {
    const commit = (cwd: string) => {
      writeFileSync(join(cwd, "mine.txt"), "x");
      git(cwd, ["add", "-A"]);
      git(cwd, ["commit", "-qm", "did it myself"]);
    };
    work({ exec: agent(commit), cmdTemplate: "node noop.cjs" });
    await online();
    const id = task("fix login");
    await reaches(id, "done");
    const done = service.listTasks({}).tasks[0]!;
    expect(done.filesChanged).toBe(1);
    expect(done.commitSha).toBe(git(dir, ["rev-parse", `tower/task-${id.slice(0, 8)}`]));
  });

  it("is named when an earlier worker was killed", async () => {
    mkdirSync(join(dir, ".tower", "worktrees", "task-1234"), { recursive: true });
    const { said } = work();
    await online();
    expect(said()).toMatch(/didn't get to tidy up: .*task-1234/);
  });
});

describe("around a run", LONG, () => {
  it("a failing post-checkout hook, like that of a missing Git LFS, stops nothing", async () => {
    const hook = join(dir, ".git", "hooks", "post-checkout");
    writeFileSync(hook, "#!/bin/sh\nexit 2\n");
    chmodSync(hook, 0o755);
    work();
    await online();
    await reaches(task("in the checkout"), "done");
    expect(branch()).toBe("main");
    const close = markOpen(dir);
    await reaches(task("in a copy"), "done");
    await vi.waitFor(() => expect(copies()).toEqual([]), 5_000);
    close();
  });

  it("two workers in one checkout don't mix their work", async () => {
    const places: string[] = [];
    const exec = agent(async (cwd) => {
      places.push(cwd);
      writeFileSync(join(cwd, `by-${places.length}.txt`), "x");
      await new Promise((r) => setTimeout(r, 1_200));
    });
    work({ exec, cmdTemplate: "node noop.cjs" });
    work({ exec, cmdTemplate: "node noop.cjs", agentId: "bob/other" });
    await online();
    await online("bob/other");
    const ids = [task("one", { toAgentId: "bob/cmd" }), task("two", { toAgentId: "bob/other" })];
    for (const id of ids) await reaches(id, "done");
    expect(service.listTasks({}).tasks.map((t) => t.filesChanged)).toEqual([1, 1]);
    expect(new Set(places).size).toBe(2);
    expect(branch()).toBe("main");
  });

  it("a remote that never answers doesn't keep the worker from stopping", async () => {
    put("hang.cjs", "setInterval(() => {}, 1000)\n");
    const helper = `ext::${process.execPath.replace(/\\/g, "/").replace(/ /g, "% ")} hang.cjs`;
    git(dir, ["config", "protocol.ext.allow", "always"]);
    git(dir, ["remote", "add", "origin", helper]);
    writeFileSync(join(dir, ".git", "info", "exclude"), "hang.cjs\n");
    let pushing = false;
    const worker = work({
      push: true,
      exec: (cmd, args, o) => {
        if (args[0] === "push") pushing = true;
        return defaultExec(cmd, args, o);
      },
    });
    await online();
    const id = task("fix login");
    await vi.waitFor(() => expect(pushing).toBe(true), 15_000);
    await new Promise((r) => setTimeout(r, 500));
    const pressed = Date.now();
    worker.stop();
    await worker.done;
    expect(Date.now() - pressed).toBeLessThan(3_000);
    expect(worker.said()).toContain("It was not pushed");
    expect(statusOf(id)).toBe("open");
  });

  it("a stop in the middle of a commit leaves no lock", async () => {
    const hook = join(dir, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\ntouch .git/started\nsleep 20\n");
    chmodSync(hook, 0o755);
    const worker = work();
    await online();
    const id = task("fix login");
    const started = join(dir, ".git", "started");
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), 15_000);
    worker.stop();
    await worker.done;
    expect(existsSync(join(dir, ".git", "index.lock"))).toBe(false);
    expect(statusOf(id)).toBe("open");
    expect(worker.said()).toMatch(/unfinished changes are in this checkout/);
  });

  it("a program that isn't installed is not looked for in the repository", async () => {
    const name = process.platform === "win32" ? "gh-not-installed.exe" : "gh-not-installed";
    writeFileSync(join(dir, name), "");
    const run = await defaultExec("gh-not-installed", ["pr"], { cwd: dir });
    expect(run).toMatchObject({ code: 127, out: "gh-not-installed was not found" });
  });

  it("--allow-from takes a person for all of their agents", async () => {
    work({ allowFrom: ["alice"] });
    await online();
    await reaches(task("fix login"), "done");
  });

  it("a closed terminal stops the agent too", async () => {
    const { EventEmitter } = await import("node:events");
    const signals = new EventEmitter();
    const raised: string[] = [];
    let running = false;
    const hang = `node -e "setInterval(() => {}, 1000)"`;
    const worker = work({
      signals,
      reraise: (s) => void raised.push(s),
      cmdTemplate: hang,
      exec: agent(() => (running = true)),
    });
    await online();
    const id = task("fix login");
    await vi.waitFor(() => expect(running).toBe(true), 10_000);
    signals.emit("SIGHUP", "SIGHUP");
    await worker.done;
    expect([raised, statusOf(id)]).toEqual([["SIGHUP"], "open"]);
  });
});

describe("a database that came with the repository", LONG, () => {
  beforeEach(() => delete process.env.TOWER_URL);
  const work1 = async () => {
    const { said, done } = work({ ticks: 1 });
    await done;
    return said();
  };

  it("is refused when .tower came as a repository of its own", async () => {
    const store = join(dir, ".tower");
    mkdirSync(store, { recursive: true });
    git(store, ["init", "-q"]); // what a submodule looks like once it is cloned
    put(join(".tower", "tower.db"), "");
    git(store, ["add", "-f", "tower.db"]);
    expect(await work1()).toMatch(/could have put messages and tasks into it/);
  });

  it("is refused, however its folder is spelled and wherever the worker was started", async () => {
    mkdirSync(join(dir, ".tower"), { recursive: true });
    put(join(".tower", "tower.db"), "");
    git(dir, ["add", "-f", ".tower/tower.db"]);
    expect(await work1()).toContain("git rm --cached");
    git(dir, ["rm", "-q", "--cached", ".tower/tower.db"]);
    rmSync(join(dir, ".tower"), { recursive: true });
    expect(await work1()).not.toContain("git rm --cached");
    if (process.platform !== "win32") return;
    mkdirSync(join(dir, "x"));
    rmSync(join(dir, ".tower"), { recursive: true, force: true });
    mkdirSync(join(dir, ".Tower"));
    put(join(".Tower", "tower.db"), "");
    git(dir, ["add", "-f", ".Tower/tower.db"]);
    expect(await work1()).toContain("git rm --cached");
  });
});
