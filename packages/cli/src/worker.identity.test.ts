import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { join } from "node:path";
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
    const exec: Exec = async (cmd, args, o) => {
      if (cmd !== "git") {
        during = query(`SELECT assigneeAgentId, assigneeSessionId, leaseUntil FROM tasks`)[0];
      }
      return defaultExec(cmd, args, o);
    };
    const first = collect();
    await cmdWork(dir, { ...opts, exec }, first.out);
    expect(taskById(dir, mine)?.status).toBe("done");
    expect(during).toMatchObject({ assigneeAgentId: "bob/cmd" });
    expect(during?.leaseUntil).toEqual(expect.any(Number));
    const [session] = query(`SELECT * FROM sessions`);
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
    await cmdWork(dir, { ...opts, auto: false, remoteApprove: true }, collect().out);
    expect(query(`SELECT approval FROM tasks`)).toEqual([{ approval: "pending" }]);
    expect(query(`SELECT mode FROM sessions`)).toEqual([{ mode: "worker" }]);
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
    await cmdWork(dir, { ...opts, agentId: "carol/cmd" }, collect().out);
    expect(query(`SELECT legacyId, personKey FROM sessions`)).toEqual([
      { legacyId: null, personKey: null },
    ]);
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
