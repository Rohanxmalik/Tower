import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { TowerService } from "../service.js";
import { SCHEMA_VERSION } from "./migrations.js";
import { TowerStore } from "./sqlite.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

const FIXTURE = readFileSync(
  fileURLToPath(new URL("./fixture-0.12.1.sql", import.meta.url)),
  "utf8",
);
/** Just after the fixture was written, so its claim is still alive. */
const NOW = 1_760_000_030_000;
const REPO = { repo: "github.com/acme/app", repoId: "a".repeat(40) };

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tower-upgrade-"));
  path = join(dir, "tower.db");
  const old = new DatabaseSync(path);
  old.exec(FIXTURE);
  old.close();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const open = (): TowerStore => new TowerStore({ path, now: () => NOW });

function raw(sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(path);
  const rows = db.prepare(sql).all() as Record<string, unknown>[];
  db.close();
  return rows;
}

describe("a real 0.12.1 database file upgrades in place", () => {
  it("keeps every old row, and gives an accepted task no lease", () => {
    const count = (): number[] =>
      ["claims", "messages", "tasks", "waiters", "reads", "decisions", "message_reads"].map((t) =>
        Number(raw(`SELECT COUNT(*) AS n FROM ${t}`)[0]!.n),
      );
    const before = count();
    open().close();
    expect(count()).toEqual(before);
    expect(raw("SELECT leaseUntil FROM tasks WHERE status = 'accepted'")).toEqual([
      { leaseUntil: null },
    ]);
  });

  it("fills in what new code relies on", () => {
    open().close();
    expect(raw("SELECT COUNT(*) AS n FROM tasks WHERE offeredAt IS NOT createdAt")[0]!.n).toBe(0);
    const reply = raw("SELECT threadId, replyTo FROM messages WHERE replyTo IS NOT NULL")[0]!;
    expect(reply.threadId).toBe(reply.replyTo);
    expect(
      raw("SELECT COUNT(*) AS n FROM messages WHERE replyTo IS NULL AND threadId IS NOT id")[0]!.n,
    ).toBe(0);
  });

  it("takes login details out of repository addresses", () => {
    const db = new DatabaseSync(path);
    const secret = "https://alice:ghp_secret@github.com/Acme/App.git";
    const old = "alice:ghp_secret@github.com/acme/app"; // what 0.12 made of it
    db.exec(`UPDATE messages SET repo = '${secret}', repoKey = '${old}';
             UPDATE claims SET repo = '${secret}', repoKey = '${"a".repeat(40)}';`);
    db.close();
    open().close();
    expect(raw("SELECT DISTINCT repo, repoKey FROM messages")).toEqual([
      { repo: "github.com/acme/app", repoKey: "github.com/acme/app" },
    ]);
    expect(raw("SELECT DISTINCT repo, repoKey FROM claims")).toEqual([
      { repo: "github.com/acme/app", repoKey: "a".repeat(40) },
    ]);
    expect(readFileSync(path).includes("ghp_secret")).toBe(false);
  });

  it("takes an agent that is there under several spellings of one address", () => {
    const db = new DatabaseSync(path);
    const spellings = [
      "ssh://git@github.com/acme/app.git",
      "https://bob:one@github.com/acme/app",
      "https://bob:two@github.com/acme/app",
    ];
    for (const [i, repo] of spellings.entries()) {
      db.exec(`INSERT INTO workers (agentId, repo, runner, status, lastSeen, repoKey)
               VALUES ('bob', '${repo}', 'claude', 'ok', ${NOW - i}, NULL)`);
    }
    // Two of them, and no short one to give way to.
    for (const repo of spellings.slice(1)) {
      db.exec(`INSERT INTO workers (agentId, repo, runner, status, lastSeen, repoKey)
               VALUES ('carol', '${repo}', 'claude', 'ok', ${NOW}, NULL)`);
    }
    db.close();
    open().close();
    expect(raw("SELECT agentId, repo FROM workers WHERE agentId IN ('bob', 'carol')")).toEqual([
      { agentId: "bob", repo: "github.com/acme/app" },
      { agentId: "carol", repo: "github.com/acme/app" },
    ]);
  });

  it("leaves no login in a key either, whatever table it is in", () => {
    const db = new DatabaseSync(path);
    const key = "alice:ghp_secret@github.com/acme/app";
    db.exec(`UPDATE reads SET repoKey = '${key}'; UPDATE waiters SET repoKey = 'me@host:app';
             UPDATE tasks SET repo = '${key}';`);
    const [reads] = db.prepare("SELECT COUNT(*) AS n FROM reads").all() as { n: number }[];
    expect(reads!.n).toBeGreaterThan(0);
    db.close();
    open().close();
    expect(raw("SELECT DISTINCT repoKey FROM reads")).toEqual([{ repoKey: "github.com/acme/app" }]);
    expect(raw("SELECT DISTINCT repo FROM tasks")).toEqual([{ repo: "github.com/acme/app" }]);
    // Not a login but part of the address, as it is for whoever writes there next.
    expect(raw("SELECT DISTINCT repoKey FROM waiters")).toEqual([{ repoKey: "me@host:app" }]);
    expect(readFileSync(path).includes("ghp_secret")).toBe(false);
  });

  it("adds what an earlier build of the same version didn't have", () => {
    open().close();
    const db = new DatabaseSync(path);
    for (const column of ["steppedInBy", "steppedInAt", "tooMuchBy"])
      db.exec(`ALTER TABLE threads DROP COLUMN ${column}`);
    db.exec("PRAGMA user_version = 8");
    db.close();
    const store = open();
    new TowerService({ store }).boardSnapshot();
    store.close();
    expect(raw("PRAGMA table_info(threads)").map((c) => c.name)).toContain("tooMuchBy");
  });

  it("has a new version number whenever the tables change", () => {
    const store = new TowerStore({ path: join(dir, "new.db") });
    store.close();
    const db = new DatabaseSync(join(dir, "new.db"));
    const tables = db.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name");
    const shape = createHash("sha256").update(JSON.stringify(tables.all())).digest("hex");
    db.close();
    // Different? Then raise SCHEMA_VERSION, or files that exist never get the change.
    expect({ version: SCHEMA_VERSION, shape: shape.slice(0, 12) }).toEqual({
      version: 9,
      shape: "9599ec8123b7",
    });
  });

  it("keeps people who already ran an agent here as members", () => {
    const store = open();
    expect(store.sessions.isMember("github.com/acme/app", "bob")).toBe(true);
    expect(store.sessions.isMember("github.com/acme/app", "alice")).toBe(false);
    store.close();
  });

  it("reads the person out of an old worker id that already looks like an address", () => {
    const old = new DatabaseSync(path);
    old.exec(`INSERT INTO workers (agentId, repo, runner, status, lastSeen, repoKey)
              VALUES ('dana/claude', 'r', 'claude', 'ok', 1, 'github.com/acme/app')`);
    old.close();
    const store = open();
    expect(store.sessions.isMember("github.com/acme/app", "dana/codex")).toBe(true);
    store.close();
  });

  it("puts a chain of replies in one thread", () => {
    const old = new DatabaseSync(path);
    const add = old.prepare(
      `INSERT INTO messages (id,repo,repoKey,fromAgentId,toAgentId,kind,body,replyTo,createdAt)
       VALUES (?,'r','r','a','b','message','x',?,?)`,
    );
    add.run("m1", null, 1);
    add.run("m2", "m1", 2);
    add.run("m3", "m2", 3);
    add.run("m4", "pruned-long-ago", 4);
    old.close();
    open().close();
    expect(
      raw("SELECT id, threadId FROM messages WHERE id LIKE 'm_' ORDER BY id").map(
        (m) => m.threadId,
      ),
    ).toEqual(["m1", "m1", "m1", "pruned-long-ago"]);
  });

  it("still tells an agent that was already waiting", () => {
    const store = open();
    const claim = store.listClaims({ status: "active" })[0]!;
    store.completeClaim(claim.id);
    const mail = store.fetchMessages({ agentId: "claude-1111aaaa" });
    expect(mail.filter((m) => m.fromAgentId === "tower")).toHaveLength(1);
    store.close();
  });

  it("takes new calls", () => {
    const store = open();
    const svc = new TowerService({ store });
    svc.heartbeatWorker({
      agentId: "bob/claude",
      ...REPO,
      runner: "claude",
      status: "ok",
      sessionId: "s1",
      mode: "listening",
    });
    const { id } = svc.sendMessage({
      fromAgentId: "alice/claude",
      toAgentId: "bob",
      ...REPO,
      kind: "task",
      body: "new",
    });
    expect(store.getTask(id)?.status).toBe("open");
    const claim = svc.claimIntent({
      agentId: "bob/claude",
      sessionId: "s1",
      ...REPO,
      branch: "main",
      files: ["b.ts"],
      symbols: [],
      purpose: "",
    });
    expect(claim.claimId).not.toBeNull();
    store.close();
  });

  it("is harmless to open twice", () => {
    open().close();
    const schema = raw("SELECT name, sql FROM sqlite_master ORDER BY name");
    open().close();
    expect(raw("SELECT name, sql FROM sqlite_master ORDER BY name")).toEqual(schema);
  });

  it("waits for another process that is upgrading the same file", async () => {
    // Both see the old version; the loser must look again once it has the lock, or it
    // adds a column that is already there and dies.
    const other = new Worker(
      `const { parentPort, workerData } = require("node:worker_threads");
       const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync(workerData);
       db.exec("PRAGMA busy_timeout = 5000"); // as every Tower process has
       db.exec("BEGIN IMMEDIATE; ALTER TABLE tasks ADD COLUMN leaseUntil INTEGER");
       parentPort.postMessage("altered");
       setTimeout(() => { db.exec("COMMIT"); db.close(); }, 300);`,
      { eval: true, workerData: path },
    );
    const exited = new Promise((resolve) => other.once("exit", resolve));
    await new Promise((resolve) => other.once("message", resolve));
    expect(() => open().close()).not.toThrow();
    await exited;
  }, 20_000);

  it("a 0.12 process can keep writing to the upgraded file", () => {
    open().close();
    const old = new DatabaseSync(path);
    const claimId = String(old.prepare("SELECT id FROM claims").get()!.id);
    // The statements 0.12.1 runs, word for word.
    old
      .prepare(
        `INSERT OR IGNORE INTO waiters (agentId, claimId, repo, repoKey, createdAt) VALUES (?,?,?,?,?)`,
      )
      .run("dana", claimId, REPO.repo, REPO.repoId, NOW);
    old
      .prepare(
        `INSERT INTO tasks (id,repo,repoKey,fromAgentId,toAgentId,body,status,assigneeAgentId,approval,size,commitSha,prUrl,result,createdAt,updatedAt)
         VALUES (?,?,?,?,?,?,'open',NULL,NULL,?,NULL,NULL,NULL,?,?)`,
      )
      .run("t-old", REPO.repo, REPO.repo, "alice", "bob", "from 0.12", null, NOW, NOW);
    old.close();
    const store = open();
    expect(store.getTask("t-old")?.body).toBe("from 0.12");
    store.completeClaim(claimId);
    expect(store.fetchMessages({ agentId: "dana" }).some((m) => m.fromAgentId === "tower")).toBe(
      true,
    );
    // A 0.12 worker sharing this file registers itself the only way it knows.
    store.heartbeatWorker({ agentId: "erin", repo: REPO.repo, runner: "claude" });
    expect(store.sessions.isMember(REPO.repo, "erin")).toBe(true);
    store.close();
  });
});
