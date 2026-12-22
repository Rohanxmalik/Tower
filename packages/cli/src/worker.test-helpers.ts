import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DelegatedTask } from "@tower/shared";
import type { WorkerOptions } from "./worker.js";
import { buildService } from "./lib.js";

export const REPO = "team/app";

let savedUrl: string | undefined;
let savedToken: string | undefined;

/** Per-test setup: a fresh temp dir, with ambient TOWER_* env cleared. Call from beforeEach. */
export function startWorkerTest(): string {
  savedUrl = process.env.TOWER_URL;
  savedToken = process.env.TOWER_TOKEN;
  delete process.env.TOWER_URL; // worker tests always run against the local store
  delete process.env.TOWER_TOKEN;
  return mkdtempSync(join(tmpdir(), "tower-work-"));
}

/** Per-test teardown: restore the env and remove the temp dir. Call from afterEach. */
export function endWorkerTest(dir: string): void {
  if (savedUrl !== undefined) process.env.TOWER_URL = savedUrl;
  if (savedToken !== undefined) process.env.TOWER_TOKEN = savedToken;
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

export function collect(): { out: (l: string) => void; lines: string[] } {
  const lines: string[] = [];
  return { out: (l) => lines.push(l), lines };
}

export function git(dir: string, args: string[]): string {
  return execFileSync("git", args, { cwd: dir }).toString().trim();
}

/** A real repo on `main` with committed helper scripts; `.tower/` is git-ignored. */
export function initRepo(dir: string): void {
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "worker@test.local"]);
  git(dir, ["config", "user.name", "worker"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  writeFileSync(join(dir, ".gitignore"), ".tower/\n");
  writeFileSync(join(dir, "script.cjs"), "require('fs').writeFileSync('out.txt','done')\n");
  writeFileSync(join(dir, "noop.cjs"), "// touches nothing\n");
  writeFileSync(join(dir, "fail.cjs"), "process.exit(3)\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
}

/** Seed a delegated task the way the MCP tool does: send_message with kind "task". Its
 * sender has run an agent here before, or nobody would act on it. */
export function seedTask(dir: string, from: string, to: string, body: string): string {
  const svc = buildService(dir);
  svc.store.sessions.join({ repo: REPO }, from);
  const { id } = svc.sendMessage({
    fromAgentId: from,
    toAgentId: to,
    repo: REPO,
    body,
    kind: "task",
  });
  svc.store.close();
  return id;
}

export function taskById(dir: string, id: string): DelegatedTask | undefined {
  const svc = buildService(dir);
  const task = svc.listTasks({}).tasks.find((t) => t.id === id);
  svc.store.close();
  return task;
}

export const baseOpts: WorkerOptions = {
  agentId: "bob",
  repo: REPO,
  runner: "cmd",
  cmdTemplate: "node script.cjs",
  intervalMs: 1,
  idleMs: 1,
  ticks: 1,
  auto: true,
  push: false,
  pr: false,
};
