import { describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { built, CLI } from "./identity.test-helpers.js";
import { defaultExec } from "./worker.js";
import { git, REPO } from "./worker.test-helpers.js";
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

/** However it is stopped, no agent goes on, no task is kept and no work is lost. */

useHostedWorker();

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
