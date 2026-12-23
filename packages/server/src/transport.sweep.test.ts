import { afterEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import { startHttp } from "./transport.js";
import { TowerService } from "./service.js";
import { TowerStore } from "./store/sqlite.js";

let server: Server | undefined;
afterEach(() => {
  server?.close();
  vi.restoreAllMocks();
});

const repo = "github.com/acme/app";

describe("the server reclaims lapsed work by itself", () => {
  it("reopens a task whose holder vanished, without anyone calling Tower", async () => {
    const clock = { t: 1_000_000 };
    const service = new TowerService({ store: new TowerStore({ now: () => clock.t }) });
    server = await startHttp(service, { port: 0, sweepMs: 20 });
    const { id } = service.sendMessage({
      fromAgentId: "alice/claude",
      toAgentId: "bob",
      repo,
      kind: "task",
      body: "x",
    });
    const bob = { agentId: "bob/claude", sessionId: "b1" };
    service.heartbeatWorker({ ...bob, repo, runner: "", status: "ok", mode: "listening" });
    service.acceptTask({ taskId: id, ...bob });
    // Time only moves on once the server has looked. A longer gap would count as Tower having
    // been away, when nobody loses a task.
    const looked = vi.spyOn(service, "sweep");
    let seen = 0;
    await vi.waitFor(() => {
      if (looked.mock.calls.length > seen) clock.t += 10_000;
      seen = looked.mock.calls.length;
      expect(service.store.getTask(id)?.status).toBe("open");
    }, 10_000);
  });

  it("says so and keeps going when a sweep fails", async () => {
    const service = new TowerService({ store: new TowerStore() });
    const sweep = vi.spyOn(service, "sweep").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    server = await startHttp(service, { port: 0, sweepMs: 20 });
    await vi.waitFor(() => expect(sweep.mock.calls.length).toBeGreaterThan(1));
    expect(stderr.mock.calls.flat().join("")).toContain("disk full");
  });
});
