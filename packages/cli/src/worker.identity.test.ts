import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { startHttp, TowerService, TowerStore } from "@tower/server";
import { cmdWork, defaultExec, type Exec } from "./worker.js";
import { buildService } from "./lib.js";
import {
  baseOpts,
  collect,
  endWorkerTest,
  git,
  initRepo,
  REPO,
  seedTask,
  startWorkerTest,
  taskById,
} from "./worker.test-helpers.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

let dir: string;
beforeEach(() => {
  dir = startWorkerTest();
  initRepo(dir);
  git(dir, ["config", "user.email", "bob@example.com"]);
  git(dir, ["config", "user.name", "Bob Builder"]);
});
afterEach(() => endWorkerTest(dir));

function query(sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(join(dir, ".tower", "tower.db"));
  const rows = db.prepare(sql).all();
  db.close();
  return rows;
}

const opts = { ...baseOpts, agentId: "bob/cmd", auto: true, push: false, pr: false };

describe("the worker by address", { timeout: 30_000 }, () => {
  it("the worker takes a task sent to its old git name, holds a lease, and leaves a held task open without an error", async () => {
    const mine = seedTask(dir, "alice", "Bob Builder", "do it");
    let during: Record<string, unknown> | undefined;
    let session: Record<string, unknown> | undefined;
    const exec: Exec = async (cmd, args, o) => {
      if (cmd !== "git") {
        during = query(`SELECT assigneeAgentId, assigneeSessionId, leaseUntil FROM tasks`)[0];
        session = query(`SELECT * FROM sessions`)[0];
      }
      return defaultExec(cmd, args, o);
    };
    const first = collect();
    await cmdWork(dir, { ...opts, exec }, first.out);
    expect(taskById(dir, mine)?.status).toBe("done");
    expect(during).toMatchObject({ assigneeAgentId: "bob/cmd" });
    expect(during?.leaseUntil).toEqual(expect.any(Number));
    expect(session).toMatchObject({
      sessionId: during?.assigneeSessionId,
      agentId: "bob/cmd",
      mode: "worker",
      legacyId: "Bob Builder",
    });
    expect(session?.personKey).toMatch(/^[0-9a-f]{16}$/);

    // An editor session that Tower can wake gets first call on what comes next.
    const svc = buildService(dir);
    svc.heartbeatWorker({
      agentId: "bob/claude",
      sessionId: "editor",
      mode: "listening",
      repo: REPO,
      runner: "interactive",
      status: "ok",
    });
    svc.store.close();
    const held = seedTask(dir, "alice", "bob", "for the editor");
    const second = collect();
    await cmdWork(dir, opts, second.out);
    expect(taskById(dir, held)?.status).toBe("open");
    expect(second.lines.join("\n")).not.toMatch(/error|fail|❌/i);
  });

  it("parks a task for approval with its session", async () => {
    seedTask(dir, "alice", "bob/cmd", "do it");
    let modes: unknown;
    await cmdWork(dir, { ...opts, auto: false, remoteApprove: true }, (line) => {
      if (line.includes("awaiting approval")) modes = query(`SELECT mode FROM sessions`);
    });
    expect(query(`SELECT approval FROM tasks`)).toEqual([{ approval: "pending" }]);
    expect(modes).toEqual([{ mode: "worker" }]);
  });

  it("prints the server's warning once", async () => {
    const svc = buildService(dir);
    svc.heartbeatWorker({
      agentId: "bob/claude",
      sessionId: "elsewhere",
      personKey: "another-person",
      repo: REPO,
      runner: "interactive",
      status: "ok",
    });
    svc.store.close();
    const { out, lines } = collect();
    await cmdWork(dir, { ...opts, ticks: 3 }, out);
    expect(lines.filter((l) => l.includes("different email"))).toHaveLength(1);
  });

  it("an --agent of someone else's choosing doesn't claim this machine's old name", async () => {
    seedTask(dir, "alice", "carol/cmd", "do it");
    let during: unknown;
    const exec: Exec = async (cmd, args, o) => {
      if (cmd !== "git") during = query(`SELECT legacyId, personKey FROM sessions`);
      return defaultExec(cmd, args, o);
    };
    await cmdWork(dir, { ...opts, agentId: "carol/cmd", exec }, collect().out);
    expect(during).toEqual([{ legacyId: null, personKey: null }]);
  });

  /** The runner, doing `meanwhile` while it works. */
  const running =
    (meanwhile: () => void): Exec =>
    async (cmd, args, o) => {
      if (cmd !== "git") meanwhile();
      return defaultExec(cmd, args, o);
    };

  const giveBack = (): void => {
    const db = new DatabaseSync(join(dir, ".tower", "tower.db"));
    db.exec(`UPDATE tasks SET status = 'open', assigneeAgentId = NULL, assigneeSessionId = NULL`);
    db.close();
  };

  it("takes a task again that Tower had given back while the agent was at it", async () => {
    const id = seedTask(dir, "alice", "bob", "do it");
    const { out, lines } = collect();
    await cmdWork(dir, { ...opts, exec: running(giveBack) }, out);
    expect(lines.join("\n")).toContain("✅");
    expect(taskById(dir, id)).toMatchObject({ status: "done", attempts: 2 });
  });

  it("says so plainly when that happened after the agent had finished", async () => {
    const id = seedTask(dir, "alice", "bob", "do it");
    const exec: typeof defaultExec = (cmd, args, o) => {
      if (args[0] === "commit") giveBack();
      return defaultExec(cmd, args, o);
    };
    const { out, lines } = collect();
    await cmdWork(dir, { ...opts, exec }, out);
    const said = lines.join("\n");
    expect(said).not.toContain("✅");
    expect(said).toContain("Tower had given it back");
    expect(said).toContain("was not recorded");
    expect(said).toContain(`tower/task-${id.slice(0, 8)}`);
    expect(said).toContain(git(dir, ["rev-parse", "--short=7", `tower/task-${id.slice(0, 8)}`]));
  });

  it("ends its session when it stops", async () => {
    await cmdWork(dir, opts, collect().out);
    expect(query(`SELECT * FROM sessions`)).toEqual([]);
  });

  it("ends its session on Ctrl+C, then lets the signal stop it", async () => {
    seedTask(dir, "alice", "bob/cmd", "do it");
    const signals = new EventEmitter();
    const raised: string[] = [];
    let left: unknown;
    const reraise = (signal: NodeJS.Signals): void => {
      raised.push(signal);
      left = query(`SELECT * FROM sessions`);
    };
    const exec = running(() => signals.emit("SIGINT", "SIGINT"));
    await cmdWork(dir, { ...opts, exec, signals, reraise }, collect().out);
    expect(raised).toEqual(["SIGINT"]);
    expect(left).toEqual([]);
    expect(signals.listenerCount("SIGINT") + signals.listenerCount("SIGTERM")).toBe(0);
  });

  it("runs what was approved for it, which its old git name was not", async () => {
    const id = seedTask(dir, "alice", "*", "do it");
    const svc = buildService(dir);
    svc.requestApproval({ taskId: id, agentId: "bob/cmd" });
    svc.resolveApproval({ taskId: id, approved: true });
    svc.store.close();
    await cmdWork(dir, { ...opts, auto: false, remoteApprove: true }, collect().out);
    expect(taskById(dir, id)?.status).toBe("done");
  });

  it("asks its own human about a task approved for somebody else", async () => {
    const id = seedTask(dir, "alice", "*", "do it");
    const svc = buildService(dir);
    svc.requestApproval({ taskId: id, agentId: "carol/claude" });
    svc.resolveApproval({ taskId: id, approved: true });
    svc.store.close();
    await cmdWork(dir, { ...opts, auto: false, remoteApprove: true }, collect().out);
    expect(taskById(dir, id)?.status).toBe("open");
  });
});

describe("a task the server refuses", { timeout: 30_000 }, () => {
  /** An editor session with first call on whatever is sent to plain "bob", a task it
   * therefore holds, and a newer one only the worker is offered. */
  function oneHeldOneFree(): { held: string; free: string } {
    const svc = buildService(dir);
    svc.heartbeatWorker({
      agentId: "bob/claude",
      sessionId: "editor",
      mode: "listening",
      repo: REPO,
      runner: "interactive",
      status: "ok",
    });
    svc.store.close();
    const held = seedTask(dir, "alice", "bob", "for the editor");
    const free = seedTask(dir, "alice", "bob/cmd", "for the worker");
    return { held, free };
  }
  function approve(id: string): void {
    const svc = buildService(dir);
    svc.requestApproval({ taskId: id, agentId: "bob/cmd" });
    svc.resolveApproval({ taskId: id, approved: true });
    svc.store.close();
  }

  it("does not stand in the way of the next one with --auto", async () => {
    const { held, free } = oneHeldOneFree();
    await cmdWork(dir, opts, collect().out);
    expect(taskById(dir, free)?.status).toBe("done");
    expect(taskById(dir, held)?.status).toBe("open");
  });

  it("does not stand in the way of the next approved one", async () => {
    const { held, free } = oneHeldOneFree();
    approve(held);
    approve(free);
    await cmdWork(dir, { ...opts, auto: false, remoteApprove: true }, collect().out);
    expect(taskById(dir, free)?.status).toBe("done");
    expect(taskById(dir, held)?.status).toBe("open");
  });

  it("does not stand in the way of parking the next one", async () => {
    const { free } = oneHeldOneFree();
    const { out, lines } = collect();
    await cmdWork(dir, { ...opts, auto: false, remoteApprove: true }, out);
    expect(lines.join("\n")).toContain(`task ${free.slice(0, 8)} from alice — awaiting approval`);
  });

  it("is asked about once, and the next one is asked about in the same round", async () => {
    const { held, free } = oneHeldOneFree();
    const asked: string[] = [];
    const ask = async (question: string): Promise<string> => {
      asked.push(question.split(" ")[2]!);
      return "y";
    };
    await cmdWork(dir, { ...opts, auto: false, ask, ticks: 3 }, collect().out);
    expect(asked).toEqual([held.slice(0, 8), free.slice(0, 8)]);
    expect(taskById(dir, free)?.status).toBe("done");
  });
});

describe("the worker against a newer hosted Tower", { timeout: 30_000 }, () => {
  it("is still given what was sent to its old git name", async () => {
    const service = new TowerService({ store: new TowerStore() });
    service.store.sessions.join({ repo: REPO }, "alice");
    const server = await startHttp(service, { port: 0 });
    process.env.TOWER_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    try {
      const { id } = service.sendMessage({
        fromAgentId: "alice",
        toAgentId: "Bob Builder",
        repo: REPO,
        body: "do it",
        kind: "task",
      });
      await cmdWork(dir, opts, collect().out);
      expect(service.listTasks({}).tasks.find((t) => t.id === id)?.status).toBe("done");
    } finally {
      delete process.env.TOWER_URL;
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
