import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { TowerStore, DEFAULT_PRUNE_MS } from "./sqlite.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

let clock = 1_000;
const now = () => clock;

function makeStore(ttlMs = 10_000) {
  clock = 1_000;
  return new TowerStore({ now, ttlMs });
}

const baseClaim = {
  agentId: "claude-1",
  repo: "acme/app",
  branch: "main",
  files: ["src/auth.ts"],
  symbols: [{ file: "src/auth.ts", symbol: "verify" }],
  purpose: "replace JWT",
};

describe("TowerStore — claims", () => {
  let store: TowerStore;
  beforeEach(() => {
    store = makeStore();
  });

  it("creates a claim with generated id, timestamps and active status", () => {
    const c = store.createClaim(baseClaim);
    expect(c.id).toBeTruthy();
    expect(c.status).toBe("active");
    expect(c.createdAt).toBe(1_000);
    expect(c.expiresAt).toBe(11_000);
    expect(store.getClaim(c.id)).toMatchObject({ id: c.id, purpose: "replace JWT" });
  });

  it("persists symbols and files as structured data", () => {
    const c = store.createClaim(baseClaim);
    const got = store.getClaim(c.id)!;
    expect(got.symbols).toEqual([{ file: "src/auth.ts", symbol: "verify" }]);
    expect(got.files).toEqual(["src/auth.ts"]);
  });

  it("lists active claims in the repo partition, across every branch", () => {
    store.createClaim(baseClaim);
    store.createClaim({ ...baseClaim, agentId: "cursor-2" });
    // A claim on another branch is still in scope — branch is deliberately not part of
    // the key since 0.9.0, so agents on feature branches can still see each other.
    store.createClaim({ ...baseClaim, agentId: "cursor-3", branch: "feature/x" });
    expect(store.activeClaims("acme/app")).toHaveLength(3);
    expect(store.activeClaims("acme/other")).toHaveLength(0);
  });

  it("collapses repo spellings into one partition", () => {
    store.createClaim({ ...baseClaim, repo: "git@github.com:Acme/App.git" });
    store.createClaim({ ...baseClaim, agentId: "b", repo: "https://github.com/acme/app" });
    expect(store.activeClaims("github.com/acme/app")).toHaveLength(2);
  });

  it("keys on repoId when given one, so forks share a partition", () => {
    const root = "c".repeat(40);
    store.createClaim({ ...baseClaim, repo: "github.com/up/x", repoId: root });
    store.createClaim({ ...baseClaim, agentId: "b", repo: "github.com/fork/x", repoId: root });
    expect(store.activeClaims(root)).toHaveLength(2);
  });

  it("completes a claim and records commit sha", () => {
    const c = store.createClaim(baseClaim);
    expect(store.completeClaim(c.id, "abc123")).toBe(true);
    const got = store.getClaim(c.id)!;
    expect(got.status).toBe("completed");
    expect(got.commitSha).toBe("abc123");
    expect(store.activeClaims("acme/app")).toHaveLength(0);
  });

  it("does not complete an already-completed claim", () => {
    const c = store.createClaim(baseClaim);
    store.completeClaim(c.id);
    expect(store.completeClaim(c.id)).toBe(false);
  });

  it("releases a claim", () => {
    const c = store.createClaim(baseClaim);
    expect(store.releaseClaim(c.id)).toBe(true);
    expect(store.getClaim(c.id)!.status).toBe("released");
  });

  it("supports many concurrent active claims", () => {
    for (let i = 0; i < 25; i++) store.createClaim({ ...baseClaim, agentId: `a${i}` });
    expect(store.activeClaims("acme/app")).toHaveLength(25);
  });
});

describe("TowerStore — TTL & heartbeat", () => {
  it("expires an active claim once its TTL elapses", () => {
    const store = makeStore(10_000);
    const c = store.createClaim(baseClaim);
    clock = 5_000;
    expect(store.activeClaims("acme/app")).toHaveLength(1);
    clock = 20_000; // past expiresAt (11_000)
    expect(store.activeClaims("acme/app")).toHaveLength(0);
    expect(store.getClaim(c.id)!.status).toBe("expired");
  });

  it("heartbeat pushes out expiry and keeps the claim alive", () => {
    const store = makeStore(10_000);
    const c = store.createClaim(baseClaim);
    clock = 9_000;
    const hb = store.heartbeat(c.id);
    expect(hb.ok).toBe(true);
    expect(hb.expiresAt).toBe(19_000);
    clock = 15_000; // would have expired without heartbeat
    expect(store.activeClaims("acme/app")).toHaveLength(1);
  });

  it("heartbeat on a non-active claim returns not-ok", () => {
    const store = makeStore();
    const c = store.createClaim(baseClaim);
    store.completeClaim(c.id);
    expect(store.heartbeat(c.id).ok).toBe(false);
  });

  it("sweepExpired reports how many it swept", () => {
    const store = makeStore(1_000);
    store.createClaim(baseClaim);
    store.createClaim({ ...baseClaim, agentId: "b" });
    clock = 5_000;
    expect(store.sweepExpired()).toBe(2);
  });
});

describe("TowerStore — decisions", () => {
  let store: TowerStore;
  beforeEach(() => {
    store = makeStore();
  });

  it("logs and lists a decision", () => {
    const d = store.logDecision({
      title: "Use Supabase Auth",
      body: "Better RLS support",
      author: "claude + alice",
      tags: ["auth"],
      relatedFiles: ["src/auth.ts"],
    });
    expect(d.id).toBeTruthy();
    expect(store.getDecisions()).toHaveLength(1);
  });

  it("filters decisions by free-text query", () => {
    store.logDecision({
      title: "Use Supabase",
      body: "RLS",
      author: "a",
      tags: [],
      relatedFiles: [],
    });
    store.logDecision({
      title: "Use Redis",
      body: "cache",
      author: "a",
      tags: [],
      relatedFiles: [],
    });
    expect(store.getDecisions({ query: "redis" })).toHaveLength(1);
    expect(store.getDecisions({ query: "cache" })).toHaveLength(1);
  });

  it("filters by tag and related file", () => {
    store.logDecision({
      title: "A",
      body: "",
      author: "a",
      tags: ["db"],
      relatedFiles: ["src/db.ts"],
    });
    store.logDecision({
      title: "B",
      body: "",
      author: "a",
      tags: ["ui"],
      relatedFiles: ["src/ui.ts"],
    });
    expect(store.getDecisions({ tags: ["db"] })).toHaveLength(1);
    expect(store.getDecisions({ relatedFiles: ["src/ui.ts"] })).toHaveLength(1);
  });
});

describe("TowerStore — messages (agent inbox)", () => {
  let store: TowerStore;
  beforeEach(() => {
    store = new TowerStore({ now: () => 1000 });
  });

  const send = (over = {}) =>
    store.sendMessage({
      fromAgentId: "alice",
      toAgentId: "bob",
      repo: "team/app",
      kind: "task",
      body: "add rate limiting to /login",
      ...over,
    });

  it("stores and fetches unread messages for an agent, marking them read", () => {
    send();
    expect(store.unreadCount("bob")).toBe(1);
    const msgs = store.fetchMessages({ agentId: "bob", unreadOnly: true });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.body).toContain("rate limiting");
    expect(msgs[0]!.kind).toBe("task");
    // fetched once → read; second unread fetch is empty
    expect(store.fetchMessages({ agentId: "bob", unreadOnly: true })).toHaveLength(0);
    expect(store.unreadCount("bob")).toBe(0);
  });

  it("delivers broadcasts (*) to any agent without marking read for others", () => {
    send({ toAgentId: "*", kind: "message", body: "deploy at 5pm" });
    expect(store.unreadCount("bob")).toBe(1);
    expect(store.unreadCount("carol")).toBe(1);
  });

  it("does not deliver an agent's own messages back to them", () => {
    send({ toAgentId: "*" });
    expect(store.unreadCount("alice")).toBe(0);
  });

  it("keeps a broadcast unread for other agents after one fetches it", () => {
    send({ toAgentId: "*", kind: "message", body: "deploy at 5pm" });

    // bob fetches — read for bob only
    expect(store.fetchMessages({ agentId: "bob", unreadOnly: true })).toHaveLength(1);
    expect(store.fetchMessages({ agentId: "bob", unreadOnly: true })).toHaveLength(0);

    // carol STILL sees it unread and can fetch it herself
    expect(store.unreadCount("carol")).toBe(1);
    const carolMsgs = store.fetchMessages({ agentId: "carol", unreadOnly: true });
    expect(carolMsgs).toHaveLength(1);
    expect(carolMsgs[0]!.body).toBe("deploy at 5pm");
  });

  it("counts drop to zero for every agent only after they each fetch a broadcast", () => {
    send({ toAgentId: "*", kind: "message", body: "standup notes" });
    store.fetchMessages({ agentId: "bob", unreadOnly: true });
    expect(store.unreadCount("bob")).toBe(0);
    expect(store.unreadCount("carol")).toBe(1);
    store.fetchMessages({ agentId: "carol", unreadOnly: true });
    expect(store.unreadCount("bob")).toBe(0);
    expect(store.unreadCount("carol")).toBe(0);
  });

  it("lists recent messages for the board feed regardless of read state", () => {
    send();
    send({ body: "second", kind: "message" });
    store.fetchMessages({ agentId: "bob", unreadOnly: true });
    expect(store.listMessages({ limit: 10 })).toHaveLength(2);
    expect(store.listMessages({ limit: 1 })).toHaveLength(1);
  });

  it("threads replies via replyTo", () => {
    const { id } = send();
    const reply = store.sendMessage({
      fromAgentId: "bob",
      toAgentId: "alice",
      repo: "team/app",
      kind: "task_update",
      body: "done in abc123",
      replyTo: id,
    });
    expect(reply.replyTo).toBe(id);
  });
});

describe("TowerStore — prune", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const HOUR = 60 * 60 * 1000;

  const sendOld = (store: TowerStore, body = "stale") =>
    store.sendMessage({
      fromAgentId: "alice",
      toAgentId: "bob",
      repo: "team/app",
      kind: "message",
      body,
    });

  it("exports a 7-day default retention window", () => {
    expect(DEFAULT_PRUNE_MS).toBe(7 * DAY);
  });

  it("deletes old finished claims and old messages but keeps active and recent rows", () => {
    const store = makeStore(); // clock = 1_000
    const oldDone = store.createClaim(baseClaim);
    store.completeClaim(oldDone.id);
    const oldActive = store.createClaim({ ...baseClaim, agentId: "keeper" });
    sendOld(store, "old news");
    store.fetchMessages({ agentId: "bob", unreadOnly: true }); // creates a read receipt

    clock = 1_000 + 8 * DAY;
    const recentDone = store.createClaim({ ...baseClaim, agentId: "recent" });
    store.completeClaim(recentDone.id);
    sendOld(store, "fresh");

    const res = store.prune();
    expect(res).toEqual({ claims: 1, messages: 1 });
    expect(store.getClaim(oldDone.id)).toBeUndefined();
    expect(store.getClaim(oldActive.id)).toBeDefined(); // active claims are never pruned
    expect(store.getClaim(recentDone.id)).toBeDefined();
    const remaining = store.listMessages();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.body).toBe("fresh");
  });

  it("honors a custom olderThanMs", () => {
    const store = makeStore();
    sendOld(store, "two days old");
    clock = 1_000 + 2 * DAY;
    expect(store.prune({ olderThanMs: 3 * DAY })).toEqual({ claims: 0, messages: 0 });
    expect(store.prune({ olderThanMs: 1 * DAY })).toEqual({ claims: 0, messages: 1 });
    expect(store.listMessages()).toHaveLength(0);
  });

  it("sweepExpired prunes opportunistically, at most once per hour", () => {
    const store = makeStore();
    const done = store.createClaim(baseClaim);
    store.completeClaim(done.id);
    sendOld(store);

    clock = 1_000 + 8 * DAY;
    store.sweepExpired(); // past the cutoff → opportunistic prune fires
    expect(store.getClaim(done.id)).toBeUndefined();
    expect(store.listMessages()).toHaveLength(0);

    // rewind the injectable clock to plant fresh "old" rows
    clock = 1_000;
    const done2 = store.createClaim({ ...baseClaim, agentId: "b" });
    store.completeClaim(done2.id);
    sendOld(store, "stale again");

    clock = 1_000 + 8 * DAY + 30 * 60 * 1000; // 30 min after last prune → throttled
    store.sweepExpired();
    expect(store.getClaim(done2.id)).toBeDefined();
    expect(store.listMessages()).toHaveLength(1);

    clock = 1_000 + 8 * DAY + 2 * HOUR; // over an hour later → prunes again
    store.sweepExpired();
    expect(store.getClaim(done2.id)).toBeUndefined();
    expect(store.listMessages()).toHaveLength(0);
  });
});

describe("TowerStore — delegated tasks (lifecycle)", () => {
  let store: TowerStore;
  beforeEach(() => {
    store = new TowerStore({ now: () => 1000 });
  });

  const task = (over = {}) =>
    store.createTask({
      id: "task-1",
      repo: "team/app",
      fromAgentId: "alice",
      toAgentId: "bob",
      body: "add rate limiting to /login",
      ...over,
    });

  it("creates an open task and lists it", () => {
    task();
    const open = store.listTasks({ status: "open" });
    expect(open).toHaveLength(1);
    expect(open[0]!.status).toBe("open");
    expect(open[0]!.fromAgentId).toBe("alice");
  });

  it("accept is first-accept-wins", () => {
    task();
    expect(store.acceptTask("task-1", "bob").ok).toBe(true);
    expect(store.acceptTask("task-1", "carol").ok).toBe(false); // already accepted
    const [t] = store.listTasks({ status: "accepted" });
    expect(t!.assigneeAgentId).toBe("bob");
  });

  it("complete requires the assignee and records outcome", () => {
    task();
    store.acceptTask("task-1", "bob");
    expect(store.completeTask("task-1", "carol", { success: true, result: "nope" })).toBe(false); // not the assignee
    expect(
      store.completeTask("task-1", "bob", {
        success: true,
        result: "rate limit 30/min",
        commitSha: "ab12f3",
        prUrl: "https://github.com/x/y/pull/7",
      }),
    ).toBe(true);
    const [t] = store.listTasks({ status: "done" });
    expect(t!.commitSha).toBe("ab12f3");
    expect(t!.prUrl).toContain("/pull/7");
  });

  it("failed outcomes are recorded as failed", () => {
    task();
    store.acceptTask("task-1", "bob");
    store.completeTask("task-1", "bob", { success: false, result: "tests failed" });
    expect(store.listTasks({ status: "failed" })).toHaveLength(1);
  });

  it("filters by toAgentId including broadcasts", () => {
    task({ id: "t-direct", toAgentId: "bob" });
    task({ id: "t-bcast", toAgentId: "*" });
    task({ id: "t-other", toAgentId: "carol" });
    const forBob = store.listTasks({ status: "open", forAgentId: "bob" });
    expect(forBob.map((t) => t.id).sort()).toEqual(["t-bcast", "t-direct"]);
  });

  it("prunes old finished tasks but never open/accepted ones", () => {
    const clock = { t: 1000 };
    const s = new TowerStore({ now: () => clock.t });
    s.createTask({ id: "old-done", repo: "r", fromAgentId: "a", toAgentId: "b", body: "x" });
    s.acceptTask("old-done", "b");
    s.completeTask("old-done", "b", { success: true, result: "" });
    s.createTask({ id: "old-open", repo: "r", fromAgentId: "a", toAgentId: "b", body: "y" });
    clock.t = 1000 + 8 * 24 * 60 * 60 * 1000; // +8 days
    s.prune();
    expect(s.listTasks({}).map((t) => t.id)).toEqual(["old-open"]);
  });
});

describe("TowerStore — task approval gate", () => {
  let store: TowerStore;
  beforeEach(() => {
    store = new TowerStore({ now: () => 1000 });
  });
  const task = () =>
    store.createTask({ id: "t1", repo: "r", fromAgentId: "alice", toAgentId: "*", body: "do it" });

  it("requestApproval parks the task pending with the requesting agent", () => {
    task();
    expect(store.requestApproval("t1", "bob")).toBe(true);
    const t = store.getTask("t1")!;
    expect(t.approval).toBe("pending");
    expect(t.assigneeAgentId).toBe("bob");
    expect(t.status).toBe("open"); // not accepted yet — waiting on a human
  });

  it("resolveApproval sets approved or rejected", () => {
    task();
    store.requestApproval("t1", "bob");
    expect(store.resolveApproval("t1", true)).toBe(true);
    expect(store.getTask("t1")!.approval).toBe("approved");
    const t2 = store.createTask({
      id: "t2",
      repo: "r",
      fromAgentId: "a",
      toAgentId: "*",
      body: "x",
    });
    store.requestApproval(t2.id, "bob");
    store.resolveApproval(t2.id, false);
    expect(store.getTask("t2")!.approval).toBe("rejected");
  });

  it("carries approval through listTasks and rowToTask", () => {
    task();
    store.requestApproval("t1", "bob");
    const [t] = store.listTasks({ forAgentId: "bob" });
    expect(t!.approval).toBe("pending");
  });

  it("reject is terminal: the task fails and can never be accepted", () => {
    task();
    store.requestApproval("t1", "bob");
    expect(store.resolveApproval("t1", false)).toBe(true);
    const t = store.getTask("t1")!;
    expect(t.approval).toBe("rejected");
    expect(t.status).toBe("failed");
    // Not even an --auto worker on the same inbox can run it now.
    expect(store.acceptTask("t1", "dana").ok).toBe(false);
  });

  it("acceptTask respects the gate: pending blocks, approved allows", () => {
    task();
    store.requestApproval("t1", "bob");
    expect(store.acceptTask("t1", "dana").ok).toBe(false); // human hasn't decided yet
    store.resolveApproval("t1", true);
    expect(store.acceptTask("t1", "dana").ok).toBe(true); // approved — now it runs
  });

  it("requestApproval cannot re-park or reset an already-decided task", () => {
    task();
    store.requestApproval("t1", "bob");
    store.resolveApproval("t1", true);
    expect(store.requestApproval("t1", "dana")).toBe(false);
    const t = store.getTask("t1")!;
    expect(t.approval).toBe("approved"); // a human's decision is never overwritten
    expect(t.assigneeAgentId).toBe("bob");
  });
});

describe("TowerStore — in-place upgrade of 0.5.0 database files", () => {
  it("adds the approval column to a tasks table created without it", () => {
    const dir = mkdtempSync(join(tmpdir(), "tower-upgrade-"));
    const path = join(dir, "old.db");
    // Exactly the 0.5.0 tasks DDL — no approval column.
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE tasks (
      id TEXT PRIMARY KEY, repo TEXT NOT NULL, fromAgentId TEXT NOT NULL, toAgentId TEXT NOT NULL,
      body TEXT NOT NULL, status TEXT NOT NULL, assigneeAgentId TEXT, commitSha TEXT, prUrl TEXT,
      result TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
    );`);
    old.close();
    try {
      const store = new TowerStore({ path });
      // Every delegation path INSERTs the approval column — dead on 0.5.0 DBs pre-fix.
      const t = store.createTask({
        id: "up1",
        repo: "r",
        fromAgentId: "alice",
        toAgentId: "*",
        body: "created on an upgraded database",
      });
      expect(t.status).toBe("open");
      expect(store.requestApproval("up1", "bob")).toBe(true);
      expect(store.getTask("up1")!.approval).toBe("pending");
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});

describe("TowerStore — worker presence", () => {
  it("upserts a worker heartbeat and lists online workers within the window", () => {
    const clock = { t: 10_000 };
    const store = new TowerStore({ now: () => clock.t });
    store.heartbeatWorker({ agentId: "bob", repo: "team/app", runner: "claude" });
    clock.t = 15_000;
    store.heartbeatWorker({ agentId: "bob", repo: "team/app", runner: "claude" }); // refresh
    store.heartbeatWorker({ agentId: "dana", repo: "team/app", runner: "codex" });
    const online = store.listWorkers(30_000);
    expect(online.map((w) => w.agentId).sort()).toEqual(["bob", "dana"]);
    expect(online.find((w) => w.agentId === "bob")!.runner).toBe("claude");
    expect(online.find((w) => w.agentId === "bob")!.lastSeen).toBe(15_000);
  });

  it("drops workers not seen within the window", () => {
    const clock = { t: 0 };
    const store = new TowerStore({ now: () => clock.t });
    store.heartbeatWorker({ agentId: "stale", repo: "r", runner: "claude" });
    clock.t = 40_000; // > 30s window later
    store.heartbeatWorker({ agentId: "fresh", repo: "r", runner: "codex" });
    const online = store.listWorkers(30_000);
    expect(online.map((w) => w.agentId)).toEqual(["fresh"]);
  });
});

describe("conflict stats — counts only, never content", () => {
  it("records a conflict and counts it by kind", () => {
    const s = new TowerStore();
    s.recordConflict({ repoKey: "k", kind: "write_write", severity: "hard", forced: false });
    s.recordConflict({ repoKey: "k", kind: "write_read", severity: "hard", forced: true });
    s.recordConflict({ repoKey: "k", kind: "write_read", severity: "soft", forced: false });
    const stats = s.conflictStats("k");
    expect(stats.total).toBe(3);
    expect(stats.byKind.write_read).toBe(2);
    expect(stats.byKind.write_write).toBe(1);
    expect(stats.bySeverity.hard).toBe(2);
    expect(stats.forced).toBe(1);
    s.close();
  });

  it("scopes stats to one repo", () => {
    const s = new TowerStore();
    s.recordConflict({ repoKey: "a", kind: "write_read", severity: "hard", forced: false });
    s.recordConflict({ repoKey: "b", kind: "write_read", severity: "hard", forced: false });
    expect(s.conflictStats("a").total).toBe(1);
    expect(s.conflictStats().total).toBe(2);
    s.close();
  });

  it("stores nothing that could identify code", () => {
    const s = new TowerStore();
    s.recordConflict({ repoKey: "k", kind: "write_read", severity: "hard", forced: false });
    const cols = (s as unknown as { db: { prepare(q: string): { all(): unknown[] } } }).db
      .prepare("PRAGMA table_info(conflicts)")
      .all() as { name: string }[];
    const names = cols.map((c) => c.name);
    expect(names).not.toContain("file");
    expect(names).not.toContain("symbol");
    expect(names).not.toContain("sigText");
    s.close();
  });
});

describe("recorded reads — what the hook saw", () => {
  it("records reads and hands them to the next claim", () => {
    const s = new TowerStore();
    s.recordReads({ agentId: "bob" }, "k", [
      { file: "src/auth.ts", symbol: "AuthService.verify", sig: "c1:old", sigText: "verify(t)" },
    ]);
    const reads = s.takeReads("bob", "k");
    expect(reads).toHaveLength(1);
    expect(reads[0]?.sig).toBe("c1:old");
    s.close();
  });

  it("keeps one row per symbol — re-reading a file does not pile up duplicates", () => {
    const s = new TowerStore();
    const r = { file: "a.ts", symbol: "f", sig: "c1:one" };
    s.recordReads({ agentId: "bob" }, "k", [r]);
    s.recordReads({ agentId: "bob" }, "k", [{ ...r, sig: "c1:two" }]);
    const reads = s.takeReads("bob", "k");
    expect(reads).toHaveLength(1);
    // Latest read wins: it is the version the agent is actually working from.
    expect(reads[0]?.sig).toBe("c1:two");
    s.close();
  });

  it("does not leak one agent's reads to another", () => {
    const s = new TowerStore();
    s.recordReads({ agentId: "bob" }, "k", [{ file: "a.ts", symbol: "f", sig: "c1:x" }]);
    expect(s.takeReads("alice", "k")).toHaveLength(0);
    s.close();
  });

  it("scopes reads to the repo", () => {
    const s = new TowerStore();
    s.recordReads({ agentId: "bob" }, "a", [{ file: "x.ts", symbol: "f", sig: "c1:x" }]);
    expect(s.takeReads("bob", "b")).toHaveLength(0);
    s.close();
  });
});

describe("waiters — refused agents are told when the blocker ends (0.12.0)", () => {
  let store: TowerStore;
  beforeEach(() => {
    store = makeStore();
  });
  const inbox = (agentId: string) => store.fetchMessages({ agentId, unreadOnly: true });

  it("messages every waiter once when the blocking claim completes, then forgets them", () => {
    const c = store.createClaim({ ...baseClaim, agentId: "bob" });
    store.addWaiter({ agentId: "alice", claimId: c.id, repo: "acme/app", repoKey: c.repoKey });
    store.addWaiter({ agentId: "alice", claimId: c.id, repo: "acme/app", repoKey: c.repoKey }); // idempotent
    store.addWaiter({ agentId: "carol", claimId: c.id, repo: "acme/app", repoKey: c.repoKey });

    expect(store.completeClaim(c.id, "abc1234def")).toBe(true);

    // fetchMessages marks what it returns as read, so each inbox is read exactly once.
    const alice = inbox("alice");
    expect(alice).toHaveLength(1);
    expect(inbox("carol")).toHaveLength(1);
    expect(alice[0]?.fromAgentId).toBe("tower");
    expect(alice[0]?.body).toContain("verify");
    expect(alice[0]?.body).toContain("completed");
    expect(alice[0]?.body).toContain("abc1234");
    expect(store.waitersFor(c.id)).toEqual([]);

    // Completing twice changes nothing and must not message anyone again — counted over
    // the whole inbox, read or not, so a duplicate cannot hide behind the read marker.
    expect(store.completeClaim(c.id)).toBe(false);
    expect(store.fetchMessages({ agentId: "alice", unreadOnly: false })).toHaveLength(1);
  });

  it("messages waiters when the claim is released instead", () => {
    const c = store.createClaim({ ...baseClaim, agentId: "bob" });
    store.addWaiter({ agentId: "alice", claimId: c.id, repo: "acme/app", repoKey: c.repoKey });
    store.releaseClaim(c.id);
    expect(inbox("alice")[0]?.body).toContain("released");
  });

  it("messages waiters when the claim simply expires — the case nobody calls anything for", () => {
    const c = store.createClaim({ ...baseClaim, agentId: "bob" });
    store.addWaiter({ agentId: "alice", claimId: c.id, repo: "acme/app", repoKey: c.repoKey });
    clock += 20_000; // past the 10s ttl
    expect(store.sweepExpired()).toBe(1);
    expect(inbox("alice")[0]?.body).toContain("expired");
    expect(store.waitersFor(c.id)).toEqual([]);
  });

  it("sends nothing for a claim nobody was waiting on", () => {
    const c = store.createClaim({ ...baseClaim, agentId: "bob" });
    store.completeClaim(c.id);
    expect(store.listMessages({ limit: 10 })).toHaveLength(0);
  });

  it("files the notice in the claim's own partition, even when it was keyed by projectId", () => {
    const c = store.createClaim({ ...baseClaim, agentId: "bob", projectId: "team-x" });
    store.addWaiter({ agentId: "alice", claimId: c.id, repo: "acme/app", repoKey: c.repoKey });
    store.completeClaim(c.id);
    const [msg] = store.fetchMessages({ agentId: "alice", repo: "acme/app", projectId: "team-x" });
    expect(msg?.fromAgentId).toBe("tower");
  });
});

describe("recentClaims — the history dependency inference reads", () => {
  it("returns claims of every status inside the window, in one partition only", () => {
    const store = makeStore();
    const done = store.createClaim({ ...baseClaim });
    store.completeClaim(done.id);
    clock += 5_000;
    const live = store.createClaim({ ...baseClaim, agentId: "bob" });
    store.createClaim({ ...baseClaim, repo: "other/repo" });

    // clock is now 6_000: done was created at 1_000, live at 6_000.
    const ids = store.recentClaims(done.repoKey!, 10_000).map((c) => c.id);
    expect(ids).toEqual(expect.arrayContaining([done.id, live.id]));
    expect(ids).toHaveLength(2);
    expect(store.recentClaims(done.repoKey!, 500).map((c) => c.id)).toEqual([live.id]);
  });
});
