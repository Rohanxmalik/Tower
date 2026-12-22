import { describe, it, expect } from "vitest";
import { TowerService } from "./service.js";
import { TowerStore } from "./store/sqlite.js";

const beat = {
  agentId: "bob/claude",
  repo: "team/app",
  runner: "interactive",
  status: "ok" as const,
};

describe("heartbeat_worker with ended", () => {
  it("ends that session and registers nothing", () => {
    const svc = new TowerService({ store: new TowerStore() });
    for (const sessionId of ["s1", "s2"]) {
      svc.heartbeatWorker({ ...beat, sessionId });
      svc.claimIntent({
        agentId: "bob/claude",
        sessionId,
        repo: "team/app",
        branch: "main",
        files: [`${sessionId}.ts`],
        symbols: [],
        purpose: "",
      });
    }
    expect(svc.heartbeatWorker({ ...beat, sessionId: "s1", ended: true })).toEqual({ ok: true });
    expect(svc.store.sessions.ownerOf("s1")).toBeUndefined();
    expect(svc.store.sessions.ownerOf("s2")).toBe("bob/claude");
    expect(svc.listClaims({ status: "active" }).claims.map((c) => c.sessionId)).toEqual(["s2"]);

    svc.heartbeatWorker({ ...beat, agentId: "carol/claude", sessionId: "s3", ended: true });
    expect(svc.store.sessions.ownerOf("s3")).toBeUndefined();
    expect(svc.boardSnapshot().workers.map((w) => w.agentId)).not.toContain("carol/claude");
  });

  it("is an ordinary heartbeat without a session", () => {
    const svc = new TowerService({ store: new TowerStore() });
    svc.heartbeatWorker({ ...beat, ended: true });
    expect(svc.boardSnapshot().workers.map((w) => w.agentId)).toEqual(["bob/claude"]);
  });
});
