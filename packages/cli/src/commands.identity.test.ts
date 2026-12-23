import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { cmdInbox, cmdNudge, cmdPresence, cmdRelease, cmdSend, gitRepoId } from "./commands.js";
import { cmdWork } from "./worker.js";
import { buildService } from "./lib.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

const REPO = "github.com/team/app";
const OTHER = "github.com/team/other";
const OTHER_SHA = "b".repeat(40);

let dir: string;
let sha: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tower-identity-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "git@github.com:team/app.git");
  writeFileSync(join(dir, ".gitignore"), ".tower/\n");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "root");
  sha = gitRepoId(dir)!;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

/** The stored partition is not on the wire, so read it from the database itself. */
function repoKeys(table: "workers" | "tasks" | "messages"): unknown[] {
  buildService(dir).store.close();
  const db = new DatabaseSync(join(dir, ".tower", "tower.db"));
  const rows = db.prepare(`SELECT repoKey FROM ${table}`).all() as { repoKey: string }[];
  db.close();
  return rows.map((r) => r.repoKey);
}

/** A sender on a checkout whose remote is spelled differently: only the sha matches. */
function sendFromOtherSpelling(kind: "task" | "message"): string {
  const svc = buildService(dir);
  const { id } = svc.sendMessage({
    fromAgentId: "alice",
    toAgentId: "bob",
    repo: "github.com/carol/app-fork",
    repoId: sha,
    body: "add rate limiting",
    kind,
  });
  svc.store.close();
  return id;
}

const quiet = (): void => {};

describe("CLI repo identity", () => {
  it("cmdPresence sends repoId", async () => {
    await cmdPresence(dir, { agentId: "bob", repo: REPO }, quiet);
    expect(repoKeys("workers")).toEqual([sha]);
  });

  it("cmdSend files the task and message under repoId", async () => {
    await cmdSend(dir, { from: "alice", to: "bob", repo: REPO, body: "x", task: true }, quiet);
    expect(repoKeys("messages")).toEqual([sha]);
    expect(repoKeys("tasks")).toEqual([sha]);
  });

  it("cmdSend honours a projectId", async () => {
    buildService(dir).store.close();
    writeFileSync(join(dir, ".tower", "policy.yaml"), "projectId: nimbus\n");
    await cmdSend(dir, { from: "alice", to: "bob", repo: REPO, body: "x", task: true }, quiet);
    expect(repoKeys("tasks")).toEqual(["project:nimbus"]);
  });

  it("cmdInbox and cmdNudge find mail by repoId", async () => {
    sendFromOtherSpelling("task");
    const lines: string[] = [];
    await cmdNudge(dir, { agentId: "bob", repo: REPO, json: true }, (l) => lines.push(l));
    expect(JSON.parse(lines.join(""))).toEqual({ unreadMessages: 1, openTasks: 1 });
    lines.length = 0;
    await cmdInbox(dir, { agentId: "bob", repo: REPO }, (l) => lines.push(l));
    expect(lines.join("\n")).toContain("add rate limiting");
  });

  it("a task sent with --repo naming another repo is found by a worker there", async () => {
    await cmdSend(dir, { from: "alice", to: "bob", repo: OTHER, body: "x", task: true }, quiet);
    expect(repoKeys("tasks")).toEqual([OTHER]);
    const svc = buildService(dir);
    const found = svc.listTasks({ repo: OTHER, repoId: OTHER_SHA, forAgentId: "bob" }).tasks;
    svc.store.close();
    expect(found).toHaveLength(1);
  });

  it("cmdInbox and cmdNudge for another repo leave this repo's mail out", async () => {
    sendFromOtherSpelling("message");
    const lines: string[] = [];
    await cmdNudge(dir, { agentId: "bob", repo: OTHER, json: true }, (l) => lines.push(l));
    expect(JSON.parse(lines.join(""))).toEqual({ unreadMessages: 0, openTasks: 0 });
    lines.length = 0;
    await cmdInbox(dir, { agentId: "bob", repo: OTHER }, (l) => lines.push(l));
    expect(lines.join("\n")).not.toContain("add rate limiting");
  });

  it("a worker or presence for another repo is not filed under this one", async () => {
    await cmdPresence(dir, { agentId: "bob", repo: OTHER }, quiet);
    await cmdWork(
      dir,
      {
        agentId: "carol",
        repo: OTHER,
        runner: "cmd",
        cmdTemplate: "node --version",
        ticks: 1,
        auto: true,
      },
      quiet,
    );
    expect(repoKeys("workers")).toEqual([OTHER, OTHER]);
  });

  it("an explicitly passed repoId wins for another repo", async () => {
    await cmdPresence(dir, { agentId: "bob", repo: OTHER, repoId: OTHER_SHA }, quiet);
    expect(repoKeys("workers")).toEqual([OTHER_SHA]);
  });

  it("without an origin the folder name is this repo", async () => {
    execFileSync("git", ["remote", "remove", "origin"], { cwd: dir });
    await cmdPresence(dir, { agentId: "bob", repo: basename(dir) }, quiet);
    expect(repoKeys("workers")).toEqual([sha]);
  });

  it("the worker finds tasks by repoId and heartbeats under it", async () => {
    const known = buildService(dir); // or the worker would leave the task alone
    known.store.sessions.join({ repo: REPO, repoId: sha }, "alice");
    known.store.close();
    const id = sendFromOtherSpelling("task");
    await cmdWork(
      dir,
      {
        agentId: "bob",
        repo: REPO,
        runner: "cmd",
        cmdTemplate: "node --version",
        ticks: 1,
        auto: true,
        push: false,
        pr: false,
      },
      quiet,
    );
    expect(repoKeys("workers")).toEqual([sha]);
    const svc = buildService(dir);
    expect(svc.listTasks({}).tasks.find((t) => t.id === id)?.status).toBe("done");
    svc.store.close();
  }, 20_000);
});

describe("closing one of two windows", () => {
  const claim = (sessionId: string, file: string): void => {
    const svc = buildService(dir);
    svc.claimIntent({
      agentId: "bob/claude",
      sessionId,
      repo: REPO,
      branch: "main",
      files: [file],
      symbols: [],
      purpose: "",
    });
    svc.store.close();
  };
  const held = (): (string | undefined)[] => {
    const svc = buildService(dir);
    const claims = svc.store.listClaims({ status: "active" });
    svc.store.close();
    return claims.map((c) => c.sessionId);
  };

  it("releases only that window's claims", async () => {
    claim("s1", "a.ts");
    claim("s2", "b.ts");
    expect(await cmdRelease(dir, "bob/claude", quiet, "s1")).toBe(1);
    expect(held()).toEqual(["s2"]);
  });

  it("releases everything the agent holds when no session is known, as before", async () => {
    claim("s1", "a.ts");
    claim("s2", "b.ts");
    expect(await cmdRelease(dir, "bob/claude", quiet)).toBe(2);
    expect(held()).toEqual([]);
  });
});
