import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildService } from "./lib.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tower-lib-"));
});
afterEach(() => {
  delete process.env.TOWER_SESSION_FIRST_MS;
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

/** How long a worker is told to wait while bob's session is listening. */
function workerWait(value: string): number | undefined {
  process.env.TOWER_SESSION_FIRST_MS = value;
  const svc = buildService(dir);
  const bob = { agentId: "bob/claude", repo: "r" };
  svc.heartbeatWorker({ ...bob, runner: "", status: "ok", sessionId: "b1", mode: "listening" });
  const { id } = svc.sendMessage({
    fromAgentId: "alice",
    toAgentId: "bob",
    repo: "r",
    kind: "task",
    body: "x",
  });
  const got = svc.acceptTask({ taskId: id, agentId: "bob/claude", sessionId: "w", mode: "worker" });
  svc.store.close();
  return got.retryAfterMs;
}

describe("TOWER_SESSION_FIRST_MS", () => {
  it("sets the open session's head start", () => {
    const wait = workerWait("60000");
    expect(wait).toBeGreaterThan(50_000);
    expect(wait).toBeLessThanOrEqual(60_000);
  });

  it("can turn it off, and ignores nonsense", () => {
    expect(workerWait("0")).toBeUndefined();
    expect(workerWait("soon")).toBeLessThanOrEqual(10_000);
    expect(workerWait("-5")).toBeGreaterThan(0);
  });
});
