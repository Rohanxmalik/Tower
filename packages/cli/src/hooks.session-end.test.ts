import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { startHttp, TowerService, TowerStore } from "@tower/server";
import { built, runHook } from "./identity.test-helpers.js";
import { claim, dir, held, local, scope, start, useRepo } from "./hooks.identity.test-helpers.js";

useRepo();

describe.skipIf(!built)("a session that ends", { timeout: 60_000 }, () => {
  it("session end releases only this window's claims and gives its tasks back, locally", async () => {
    await start("w1", "startup", "1111");
    await start("w2", "startup", "2222");
    const taskId = local((svc) => {
      claim(svc, "w1", "verify");
      claim(svc, "w2", "other");
      const { id } = svc.sendMessage({
        fromAgentId: "alice",
        toAgentId: "bob",
        ...scope(),
        body: "add a test",
        kind: "task",
      });
      expect(svc.acceptTask({ taskId: id, agentId: "bob/claude", sessionId: "w1" }).ok).toBe(true);
      return id;
    });

    const res = await runHook(
      dir,
      "sessionend-tower",
      { session_id: "w1", reason: "prompt_input_exit" },
      "1111",
    );
    expect(res).toMatchObject({ status: 0, stderr: "" });
    local((svc) => {
      expect(held(svc)).toEqual(["w2"]);
      expect(svc.listTasks({}).tasks.find((t) => t.id === taskId)?.status).toBe("open");
    });
    expect(existsSync(join(dir, ".tower", "windows", "1111"))).toBe(false);
    expect(existsSync(join(dir, ".tower", "windows", "2222"))).toBe(true);
  });

  it("session end on /clear releases too, but keeps the window's id", async () => {
    await start("w1", "startup", "1111");
    local((svc) => claim(svc, "w1", "verify"));
    await runHook(dir, "sessionend-tower", { session_id: "w1", reason: "clear" }, "1111");
    local((svc) => expect(held(svc)).toEqual([]));
    expect(existsSync(join(dir, ".tower", "windows", "1111"))).toBe(true);
  });

  it("session end leaves a claim that names no window to run out by itself", async () => {
    await start("w1", "startup", "1111");
    local((svc) => {
      claim(svc, "w1", "verify");
      svc.claimIntent({
        agentId: "bob/claude",
        ...scope(),
        branch: "main",
        files: ["notes.md"],
        symbols: [],
        purpose: "",
      });
    });
    await runHook(dir, "sessionend-tower", { session_id: "w1", reason: "logout" }, "1111");
    local((svc) => expect(held(svc)).toEqual([undefined]));
  });
});

describe.skipIf(!built)("the hooks against a real HTTP server", { timeout: 60_000 }, () => {
  let server: Server;
  let service: TowerService;
  let env: NodeJS.ProcessEnv;
  beforeEach(async () => {
    service = new TowerService({ store: new TowerStore() });
    server = await startHttp(service, { port: 0 });
    env = { TOWER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` };
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("session end releases only this window's claims and gives its tasks back", async () => {
    await start("w1", "startup", "1111", env);
    await start("w2", "startup", "2222", env);
    claim(service, "w1", "verify");
    claim(service, "w2", "other");
    const { id } = service.sendMessage({
      fromAgentId: "alice",
      toAgentId: "bob",
      ...scope(),
      body: "add a test",
      kind: "task",
    });
    expect(service.acceptTask({ taskId: id, agentId: "bob/claude", sessionId: "w1" }).ok).toBe(
      true,
    );

    const res = await runHook(
      dir,
      "sessionend-tower",
      { session_id: "w1", reason: "logout" },
      "1111",
      env,
    );
    expect(res).toMatchObject({ status: 0, stderr: "" });
    expect(held(service)).toEqual(["w2"]);
    expect(service.listTasks({}).tasks.find((t) => t.id === id)?.status).toBe("open");
    expect(service.store.sessions.usersOf("w1")).toEqual([]);
    expect(service.store.sessions.usersOf("w2")).toEqual(["bob/claude"]);
  });
});
