import { describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { built, CLI } from "./identity.test-helpers.js";
import { markOpen } from "./open-windows.js";
import { subscribe } from "./stream-client.js";
import { defaultExec } from "./worker.js";
import { git, REPO } from "./worker.test-helpers.js";
import {
  agent,
  dir,
  listening,
  online,
  reaches,
  service,
  SESSION_FIRST_MS,
  statusOf,
  task,
  useHostedWorker,
  work,
} from "./worker.hosted.test-helpers.js";

useHostedWorker();

describe("the worker on the stream", { timeout: 40_000 }, () => {
  it("an offered task starts at once when no session is listening", async () => {
    let started = 0;
    work({ exec: agent(() => (started = Date.now())) });
    await online();
    await new Promise((r) => setTimeout(r, 300)); // the first look is over
    const sent = Date.now();
    const id = task("fix login");
    await reaches(id, "done");
    // Usually a tenth of a second. Nothing but the stream could make it less than a minute.
    expect(started - sent).toBeLessThan(5_000);
  });

  it("a task sent while the worker is busy starts right after", async () => {
    let second = "";
    const at: number[] = [];
    const exec = agent(() => {
      at.push(Date.now());
      if (!second) second = task("the second");
    });
    work({ exec });
    await online();
    await reaches(task("the first"), "done");
    const freed = Date.now();
    await reaches(second, "done");
    expect(at[1]! - freed).toBeLessThan(5_000);
  });

  it("on held_for_session it waits as long as it is told, then tries again", async () => {
    let started = 0;
    listening();
    work({ exec: agent(() => (started = Date.now())) });
    await online();
    const sent = Date.now();
    const id = task("fix login");
    await reaches(id, "done");
    expect(started - sent).toBeGreaterThanOrEqual(SESSION_FIRST_MS - 20);
    expect(started - sent).toBeLessThan(SESSION_FIRST_MS + 5_000);
  });

  it("two workers and a session: one task, one run", async () => {
    let runs = 0;
    const exec = agent(() => runs++);
    listening();
    work({ exec, maxConcurrent: 2 });
    work({ exec, maxConcurrent: 2 });
    await vi.waitFor(() => expect(service.store.sessions.list(60_000)).toHaveLength(3), 10_000);
    const ids = ["one", "two", "three"].map((body) => task(body));
    for (const id of ids) await reaches(id, "done", 25_000);
    expect(runs).toBe(3);
  });

  it("a stranger's task is not run, and that is said once; --allow-from lets it in", async () => {
    const id = task("free money", { fromAgentId: "mallory/claude" });
    const careful = work({ idleMs: 50 });
    await vi.waitFor(() => expect(careful.said()).toContain("mallory/claude"), 10_000);
    await new Promise((r) => setTimeout(r, 400));
    expect(careful.lines.filter((l) => l.includes("doesn't know"))).toHaveLength(1);
    expect(statusOf(id)).toBe("open");
    careful.stop();
    await careful.done;
    work({ allowFrom: ["mallory/claude"], intervalMs: 200 });
    await reaches(id, "done");
    await reaches(task("more money", { fromAgentId: "mallory/claude" }), "done"); // unannounced
  });

  it("keeps the lease while a task takes long", async () => {
    const leases: (number | undefined)[] = [];
    const lease = () => service.listTasks({}).tasks[0]!.leaseUntil;
    const exec = agent(async () => {
      leases.push(lease());
      await vi.waitFor(() => expect(lease()).toBeGreaterThan(leases[0]!), 5_000);
      leases.push(lease());
    });
    const often: typeof subscribe = (o, onEvent) =>
      subscribe({ ...o, timing: { heartbeatMs: 50 } }, onEvent);
    work({ exec, subscribe: often });
    await online();
    await reaches(task("fix login"), "done");
    expect(leases).toHaveLength(2);
  });

  it("asks again when the answer to accept got lost: the task may be its own already", async () => {
    const real = service.acceptTask.bind(service);
    let lost = 1;
    service.acceptTask = (input) => {
      const answer = real(input);
      if (lost-- > 0) throw new Error("socket hang up");
      return answer;
    };
    const { lines } = work({ intervalMs: 50 });
    await online();
    await reaches(task("fix login"), "done");
    expect(lines.join("\n")).toContain("socket hang up");
  });

  it("an approved task starts right away, and all waiting ones are parked at once", async () => {
    work({ auto: false, remoteApprove: true });
    await online();
    const ids = [task("one"), task("two")];
    const approvals = () => service.listTasks({}).tasks.map((t) => t.approval);
    await vi.waitFor(() => expect(approvals()).toEqual(["pending", "pending"]), 5_000);
    service.resolveApproval({ taskId: ids[1]!, approved: true });
    await reaches(ids[1]!, "done");
    expect(statusOf(ids[0]!)).toBe("open");
  });

  it("remembers a no, and asks about the next one", async () => {
    const asked: string[] = [];
    const ask = async (q: string) => (asked.push(q), asked.length === 1 ? "n" : "y");
    const [first, second] = [task("one"), task("two")];
    work({ auto: false, ask, idleMs: 50 });
    await reaches(second, "done");
    await new Promise((r) => setTimeout(r, 300));
    expect(asked).toHaveLength(2);
    expect(statusOf(first)).toBe("open");
  });
});

describe("the worker next to an open window", { timeout: 40_000 }, () => {
  const copies = () => readdirSync(join(dir, ".tower", "worktrees")).filter((n) => n[0] !== ".");
  const branches = () => git(dir, ["branch", "--format=%(refname:short)"]).split("\n");

  it("works in a copy, and leaves the checkout and what is unsaved in it alone", async () => {
    const close = markOpen(dir);
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "node_modules", "x.js"), "");
    writeFileSync(join(dir, "script.cjs"), "// half an idea\n");
    git(dir, ["config", "status.showUntrackedFiles", "no"]);
    let where = "";
    // The copy has what was committed, not what is being typed.
    const exec = agent((cwd) => (where = readFileSync(join(cwd, "script.cjs"), "utf8")));
    work({ exec });
    await online();
    const id = task("fix login");
    await reaches(id, "done");
    close();
    expect(where).toContain("out.txt");
    expect(readFileSync(join(dir, "script.cjs"), "utf8")).toBe("// half an idea\n");
    expect(existsSync(join(dir, "out.txt"))).toBe(false);
    expect(git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
    const branch = `tower/task-${id.slice(0, 8)}`;
    expect(git(dir, ["show", `${branch}:out.txt`])).toBe("done");
    expect(copies()).toEqual([]);
    expect(service.listTasks({}).tasks[0]!.result).toContain("without node_modules");
  });

  it("a failed run leaves neither a copy nor a branch", async () => {
    const close = markOpen(dir);
    work({ cmdTemplate: "node fail.cjs" });
    await online();
    await reaches(task("fix login"), "failed");
    await vi.waitFor(() => expect(copies()).toEqual([]), 5_000);
    expect(branches()).toEqual(["main"]);
    close();
  });

  it("--max-concurrent 2 runs two at once, each in its own copy, and no third", async () => {
    let now = 0;
    let most = 0;
    const places = new Set<string>();
    const exec = agent(async (cwd) => {
      places.add(cwd);
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 800));
      now--;
    });
    work({ exec, maxConcurrent: 2 });
    await online();
    for (const id of ["one", "two", "three"].map((body) => task(body))) await reaches(id, "done");
    expect(most).toBe(2);
    expect(places.size).toBe(3);
    expect(places.has(dir)).toBe(false);
  });
});

describe("stopping the worker", { timeout: 60_000 }, () => {
  const left = () => service.store.sessions.list(60_000).map((s) => s.agentId);

  it("Ctrl+C while an accept is on its way: the task isn't kept", async () => {
    const real = service.acceptTask.bind(service);
    let press = (): void => {};
    service.acceptTask = (input) => {
      const answer = real(input);
      press(); // before the worker has heard it
      return answer;
    };
    let runs = 0;
    const worker = work({ exec: agent(() => runs++) });
    press = worker.stop;
    await online();
    const id = task("fix login");
    await worker.done;
    expect(statusOf(id)).toBe("open");
    expect([runs, left(), worker.raised]).toEqual([0, [], ["SIGINT"]]);
  });

  // A run is a row of programs. Press it at the first, then at the second, and so on; in four
  // parts, as there are many.
  it.each([0, 1, 2, 3])(
    "Ctrl+C at step %i and every fourth from there leaves no agent, no lease, no loss",
    { timeout: 180_000 }, // a dozen runs, on a computer that may be busy
    async (first) => {
      for (let step = first, over = false; !over; step += 4) {
        let count = 0;
        let running = 0;
        const id = task(`try ${step}`, {}, true);
        const worker = work({
          exec: async (cmd, args, o) => {
            running++;
            const program = defaultExec(cmd, args, o);
            if (count++ === step) worker.stop();
            return program.finally(() => running--);
          },
        });
        await Promise.race([worker.done, reaches(id, "done").catch(() => {})]);
        over = count <= step; // it was done before the button was pressed
        worker.stop();
        await worker.done;
        expect(running, `step ${step}`).toBe(0);
        expect(left(), `step ${step}`).toEqual([]);
        expect(["open", "done"], `step ${step}`).toContain(statusOf(id));
        expect(existsSync(join(dir, ".git", "index.lock"))).toBe(false);
        if (statusOf(id) === "done") {
          expect(git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
        } else {
          // Out of the way of the next try, as a person would do it.
          service.requestApproval({ taskId: id, agentId: "bob/cmd" });
          service.resolveApproval({ taskId: id, approved: false });
          const unfinished = git(dir, ["status", "--porcelain"]);
          if (unfinished) expect(worker.said()).toMatch(/unfinished changes are in/);
          git(dir, ["stash", "-u", "-q"]);
          git(dir, ["checkout", "-q", "main"]);
        }
        if (step > 100) throw new Error("this run never ends");
      }
    },
  );

  it("stops the agent itself, and everything it started", async () => {
    const beat = join(dir, ".tower", "beat");
    mkdirSync(join(dir, ".tower"), { recursive: true });
    writeFileSync(
      join(dir, ".tower", "slow.cjs"),
      `const { spawn } = require("node:child_process");
       if (process.argv[2]) setInterval(() => require("fs").writeFileSync(${JSON.stringify(beat)}, String(Date.now())), 50);
       else spawn(process.execPath, [__filename, "child"], { stdio: "inherit" });`,
    );
    const worker = work({ cmdTemplate: "node .tower/slow.cjs" });
    await online();
    const id = task("fix login");
    await vi.waitFor(() => expect(existsSync(beat)).toBe(true), 15_000);
    const pressed = Date.now();
    worker.stop();
    await worker.done;
    expect(Date.now() - pressed).toBeLessThan(3_500);
    expect(statusOf(id)).toBe("open");
    await new Promise((r) => setTimeout(r, 300));
    const last = readFileSync(beat, "utf8");
    await new Promise((r) => setTimeout(r, 400));
    expect(readFileSync(beat, "utf8")).toBe(last);
  });

  it(".tower/STOP lets the running task finish, and starts no other", async () => {
    let second = "";
    const exec = agent(async () => {
      second = task("the second");
      mkdirSync(join(dir, ".tower"), { recursive: true });
      writeFileSync(join(dir, ".tower", "STOP"), "");
      await new Promise((r) => setTimeout(r, 1_500));
    });
    const worker = work({ exec });
    await online();
    const first = task("the first");
    await worker.done;
    expect([statusOf(first), statusOf(second), worker.raised]).toEqual(["done", "open", []]);
    expect(worker.said()).toContain("STOP exists");
  });

  it("the file counts at the top of the checkout too when the worker is in a folder of it", async () => {
    mkdirSync(join(dir, "app"));
    mkdirSync(join(dir, ".tower"), { recursive: true });
    writeFileSync(join(dir, ".tower", "STOP"), "");
    const worker = work({}, join(dir, "app"));
    await worker.done;
    expect(worker.said()).toContain("STOP exists");
  });

  it("Ctrl+C at the question is not an answer", async () => {
    const id = task("fix login");
    const worker = work({ auto: false, ask: async () => undefined });
    await worker.done;
    expect(worker.raised).toEqual(["SIGINT"]);
    expect(worker.said()).not.toContain("answered no");
    expect(statusOf(id)).toBe("open");
  });

  it("a stop doesn't wait for the answer to a question", async () => {
    let asked = false;
    const ask = () => ((asked = true), new Promise<string>(() => {}));
    task("fix login");
    const worker = work({ auto: false, ask });
    await vi.waitFor(() => expect(asked).toBe(true), 10_000);
    worker.stop();
    await worker.done;
    expect(left()).toEqual([]);
  });

  it.skipIf(!built)("as a process it stays while nothing happens, and ends when told", async () => {
    const command = ["--runner", "cmd", "--cmd", "node script.cjs", "--no-push", "--repo", REPO];
    const proc = spawn(process.execPath, [CLI, "work", "--auto", ...command], { cwd: dir });
    let text = "";
    proc.stdout.on("data", (d) => (text += String(d)));
    proc.stderr.on("data", (d) => (text += String(d)));
    const exit = new Promise<number | null>((r) => proc.on("exit", r));
    try {
      await online("worker/cmd");
      await new Promise((r) => setTimeout(r, 1_500));
      expect(proc.exitCode, text).toBeNull();
      await reaches(task("fix login", { toAgentId: "worker" }), "done");
      mkdirSync(join(dir, ".tower"), { recursive: true });
      writeFileSync(join(dir, ".tower", "STOP"), "");
      expect(await exit, text).toBe(0);
      expect(left()).toEqual([]);
    } finally {
      proc.kill();
      await exit;
    }
  });
});

describe("a commit that is refused", { timeout: 30_000 }, () => {
  it("fails the task, says why, keeps the work in the stash and the checkout clean", async () => {
    writeFileSync(
      join(dir, ".git", "hooks", "pre-commit"),
      "#!/bin/sh\necho lint says no >&2\nexit 1\n",
      {
        mode: 0o755,
      },
    );
    work();
    await online();
    const id = task("fix login");
    await reaches(id, "failed");
    expect(service.listTasks({}).tasks[0]!.result).toMatch(/lint says no.*git stash/s);
    expect(git(dir, ["stash", "list"])).toContain(id.slice(0, 8));
    expect(git(dir, ["status", "--porcelain"])).toBe("");
    expect(git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
  });
});
