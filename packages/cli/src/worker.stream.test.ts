import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { markOpen } from "./open-windows.js";
import { subscribe } from "./stream-client.js";
import { git } from "./worker.test-helpers.js";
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
    // Usually less than a second. Nothing but the stream could make it less than a minute.
    expect(started - sent).toBeLessThan(20_000);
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
      await vi.waitFor(() => expect(most).toBe(2), 20_000); // until the other one is there
      await new Promise((r) => setTimeout(r, 500)); // time for a third to come, if it would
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
