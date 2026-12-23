import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { TowerService } from "./service.js";
import { TowerStore } from "./store/sqlite.js";

const SHA = "a".repeat(40);
const URL_ = "git@github.com:Acme/App.git";
const LABEL = "github.com/acme/app";

let svc: TowerService;
beforeEach(() => {
  svc = new TowerService({ store: new TowerStore() });
});

const send = (extra: Record<string, unknown> = {}, kind: "task" | "message" = "task") =>
  svc.sendMessage({
    fromAgentId: "alice",
    toAgentId: "bob",
    repo: URL_,
    body: "add rate limiting",
    kind,
    ...extra,
  }).id;

const open = (scope: { repo: string; repoId?: string; projectId?: string }) =>
  svc.listTasks({ ...scope, forAgentId: "bob", status: "open" }).tasks;

const inbox = (scope: { repo: string; repoId?: string; projectId?: string }) =>
  svc.fetchMessages({ agentId: "bob", unreadOnly: false, ...scope }).messages;

describe("repo scope for tasks and messages", () => {
  it("task sent with repoId is found with repoId, and by a 0.12 worker sending only the repo name", () => {
    send({ repoId: SHA });
    expect(open({ repo: URL_, repoId: SHA })).toHaveLength(1);
    expect(open({ repo: LABEL })).toHaveLength(1);
    expect(inbox({ repo: URL_, repoId: SHA })).toHaveLength(1);
    expect(inbox({ repo: LABEL })).toHaveLength(1);
    expect(svc.store.listMessages({ repo: LABEL })).toHaveLength(1);
  });

  it("finds a task sent without repoId from a caller that has one", () => {
    send();
    expect(open({ repo: URL_, repoId: SHA })).toHaveLength(1);
    expect(inbox({ repo: URL_, repoId: SHA })).toHaveLength(1);
  });

  it("a projectId scope also sees rows filed under the bare label, not another identity's", () => {
    send({ projectId: "nimbus" });
    send(); // 0.12 `tower send`: no identity at all
    send({ projectId: "atlas" });
    send({ repoId: SHA });
    expect(open({ repo: URL_, projectId: "nimbus" })).toHaveLength(2);
    expect(inbox({ repo: URL_, projectId: "nimbus" })).toHaveLength(2);
  });

  it("a projectId worker sees a task from the board's send box", () => {
    svc.createTask({ fromAgentId: "alice", toAgentId: "bob", repo: LABEL, body: "from phone" });
    expect(open({ repo: URL_, repoId: SHA, projectId: "nimbus" })).toHaveLength(1);
  });

  it("does not match another repository", () => {
    send({ repoId: SHA });
    expect(open({ repo: "github.com/acme/other" })).toHaveLength(0);
    expect(inbox({ repo: "github.com/acme/other", repoId: "b".repeat(40) })).toHaveLength(0);
  });

  it("files the completion notice where the task lives, so a projectId delegator sees it", () => {
    const id = send({ projectId: "nimbus" });
    svc.acceptTask({ taskId: id, agentId: "bob" });
    svc.completeTask({ taskId: id, agentId: "bob", success: true, result: "ok" });
    const got = svc.fetchMessages({
      agentId: "alice",
      repo: URL_,
      projectId: "nimbus",
      unreadOnly: true,
    }).messages;
    expect(got.map((m) => m.kind)).toEqual(["task_update"]);
  });
});

describe("short task ids", () => {
  it("complete_task and request_approval accept the 8-character id accept_task accepts", () => {
    const approvals: string[] = [];
    const done: string[] = [];
    svc.onApprovalRequested = (t) => approvals.push(t.id);
    svc.onTaskCompleted = (t) => done.push(t.id);
    const id = send();
    const short = id.slice(0, 8);
    expect(svc.requestApproval({ taskId: short, agentId: "bob" }).ok).toBe(true);
    expect(svc.resolveApproval({ taskId: short, approved: true }).ok).toBe(true);
    expect(svc.acceptTask({ taskId: short, agentId: "bob" }).ok).toBe(true);
    expect(
      svc.completeTask({ taskId: short, agentId: "bob", success: true, result: "ok" }).ok,
    ).toBe(true);
    expect(approvals).toEqual([id]);
    expect(done).toEqual([id]);
  });

  it("rejects by short id and still tells the delegator", () => {
    const id = send();
    svc.requestApproval({ taskId: id, agentId: "bob" });
    expect(svc.resolveApproval({ taskId: id.slice(0, 8), approved: false }).ok).toBe(true);
    const got = svc.fetchMessages({ agentId: "alice", unreadOnly: true }).messages;
    expect(got[0]?.replyTo).toBe(id);
  });
});

describe("task id prefixes", () => {
  it("treats % and _ as ordinary characters", () => {
    const id = send();
    expect(svc.store.tasks.resolveId("%")).toBeUndefined();
    expect(svc.store.tasks.resolveId("_".repeat(8))).toBeUndefined();
    expect(svc.store.tasks.resolveId(id.slice(0, 8))).toBe(id);
  });
});

describe("unread scope", () => {
  it("unread and pending counts exclude other repos when a repo is given", () => {
    send({}, "message");
    send({ repo: "github.com/acme/other" }, "message");
    expect(svc.pending({ agentId: "bob", repo: URL_ }).unreadMessages).toBe(1);
    expect(svc.pending({ agentId: "bob" }).unreadMessages).toBe(2);
    const claim = svc.claimIntent({
      agentId: "bob",
      repo: URL_,
      branch: "main",
      files: ["a.ts"],
      symbols: [],
      purpose: "x",
    });
    expect(claim.unreadMessages).toBe(1);
  });

  it("counts open tasks by the caller's repoId", () => {
    send({ repoId: SHA, repo: "github.com/acme/renamed" });
    expect(svc.pending({ agentId: "bob", repo: URL_, repoId: SHA })).toEqual({
      unreadMessages: 1,
      openTasks: 1,
    });
  });
});

describe("two processes on one database", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tower-busy-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it("a second writer waits instead of throwing", async () => {
    const path = join(dir, "tower.db");
    const store = new TowerStore({ path });
    // The lock has to live on another thread: a synchronous wait on this one could
    // never be released by it.
    const holder = new Worker(
      `const { parentPort, workerData } = require("node:worker_threads");
       const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync(workerData);
       db.exec("PRAGMA busy_timeout = 5000"); // as every Tower process has
       db.exec("BEGIN EXCLUSIVE");
       parentPort.postMessage("locked");
       setTimeout(() => { db.exec("COMMIT"); db.close(); }, 400);`,
      { eval: true, workerData: path },
    );
    const exited = new Promise((resolve) => holder.once("exit", resolve));
    await new Promise((resolve) => holder.once("message", resolve));
    expect(() => store.setKv("k", "v")).not.toThrow();
    expect(store.getKv("k")).toBe("v");
    await exited;
    store.close();
  }, 20_000);
});

describe("worker presence", () => {
  it("moves a worker to its new partition when its identity changes", () => {
    const store = new TowerStore();
    const beat = { agentId: "bob", repo: LABEL, runner: "cmd" };
    store.heartbeatWorker(beat);
    store.heartbeatWorker({ ...beat, repoId: SHA });
    const db = (store as unknown as { db: { prepare(q: string): { get(): unknown } } }).db;
    expect(db.prepare("SELECT repoKey FROM workers").get()).toEqual({ repoKey: SHA });
  });
});
