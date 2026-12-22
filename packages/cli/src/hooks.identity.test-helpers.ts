import { afterEach, beforeEach } from "vitest";
import { basename, join } from "node:path";
import type { TowerService } from "@tower/server";
import { buildService } from "./lib.js";
import { gitRepoId } from "./commands.js";
import { makeRepo, removeRepo, runHook } from "./identity.test-helpers.js";

export let dir: string;

/** A fresh repository for each test. */
export function useRepo(): void {
  beforeEach(() => {
    dir = makeRepo();
  });
  afterEach(() => removeRepo(dir));
}

export const scope = () => ({ repo: basename(dir), repoId: gitRepoId(dir)! });

/** Run `fn` against the repo's local store, the way another process would. */
export function local<T>(fn: (svc: TowerService) => T): T {
  const svc = buildService(dir);
  try {
    return fn(svc);
  } finally {
    svc.store.close();
  }
}

export function claim(svc: TowerService, sessionId: string, symbol: string): void {
  svc.claimIntent({
    agentId: "bob/claude",
    sessionId,
    ...scope(),
    branch: "main",
    files: [],
    symbols: [{ file: symbol === "verify" ? "auth.ts" : "other.ts", symbol }],
    purpose: "",
  });
}

export const held = (svc: TowerService): (string | undefined)[] =>
  svc.store.listClaims({ status: "active" }).map((c) => c.sessionId);

export const start = (sessionId: string, source: string, pid?: string, env?: NodeJS.ProcessEnv) =>
  runHook(dir, "sessionstart-tower", { session_id: sessionId, source }, pid, env);

export const editVerify = (sessionId: string, pid?: string, env?: NodeJS.ProcessEnv) =>
  runHook(
    dir,
    "pretooluse-tower",
    {
      session_id: sessionId,
      tool_name: "Edit",
      // Absolute, as Claude Code sends it: only then is the server's parser loaded.
      tool_input: { file_path: join(dir, "auth.ts"), old_string: "return !!token;" },
    },
    pid,
    env,
  );
