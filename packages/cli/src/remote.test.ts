import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createServer, request, type Server } from "node:http";
import { startHttp, TowerService } from "@tower/server";
import { lazyRemote, openRemote, remoteConfig, withRemote } from "./remote.js";
import { cmdGuard, cmdClaim, cmdComplete, cmdStatus, type ClaimArgs } from "./commands.js";

let server: Server;
let dirA: string;
let dirB: string;

beforeAll(async () => {
  // One hosted Tower stands in for the shared team server.
  server = await startHttp(new TowerService(), { port: 0 });
  const port = (server.address() as AddressInfo).port;
  process.env.TOWER_URL = `http://127.0.0.1:${port}/mcp`;
  // Two working dirs stand in for two teammates' machines.
  dirA = mkdtempSync(join(tmpdir(), "tower-a-"));
  dirB = mkdtempSync(join(tmpdir(), "tower-b-"));
});

afterAll(async () => {
  delete process.env.TOWER_URL;
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dirA, { recursive: true, force: true });
  rmSync(dirB, { recursive: true, force: true });
});

function args(agentId: string): ClaimArgs {
  return {
    agentId,
    repo: "github.com/team/app",
    branch: "main",
    files: [],
    symbols: ["src/auth.ts#AuthService.verify"],
    purpose: "replace JWT",
  };
}

describe("remoteConfig", () => {
  it("reads TOWER_URL/TOWER_TOKEN from the environment", () => {
    expect(remoteConfig({ TOWER_URL: "http://x/mcp" })).toEqual({ url: "http://x/mcp" });
    expect(remoteConfig({ TOWER_URL: "http://x/mcp", TOWER_TOKEN: "s" })).toEqual({
      url: "http://x/mcp",
      token: "s",
    });
    expect(remoteConfig({})).toBeNull();
  });
});

describe("cross-machine enforcement (hosted Tower)", () => {
  it("blocks teammate B when teammate A holds a claim on the shared server", async () => {
    // Teammate A (machine A) guards the file → clear, claims on the hosted Tower.
    const aOut: string[] = [];
    const aBlocked = await cmdGuard(dirA, args("alice"), (l) => aOut.push(l));
    expect(aBlocked).toBe(false);

    // Teammate B (a different machine/dir) guards the same symbol → BLOCKED by A's remote claim.
    const bOut: string[] = [];
    const bBlocked = await cmdGuard(dirB, args("bob"), (l) => bOut.push(l));
    expect(bBlocked).toBe(true);
    expect(bOut.join("\n")).toContain("⛔ COLLISION");
    expect(bOut.join("\n")).toContain("alice");
  });

  it("status reflects the shared server, and completing frees the claim for others", async () => {
    // Teammate carol claims a different symbol on the hosted Tower.
    await cmdClaim(dirA, { ...args("carol"), symbols: ["src/pay.ts#charge"] }, () => {});

    // Teammate B sees carol's claim via remote status.
    const sB: string[] = [];
    await cmdStatus(dirB, (l) => sB.push(l));
    expect(sB.join("\n")).toContain("carol");

    // Complete carol's claim (id was written to .tower/claim-id) on the shared server.
    const claimId = readFileSync(join(dirA, ".tower", "claim-id"), "utf8");
    expect(await cmdComplete(dirA, claimId, "sha1", () => {})).toBe(true);

    // Now B can claim src/pay.ts#charge with no hard conflict.
    const blocked = await cmdGuard(
      dirB,
      { ...args("bob"), symbols: ["src/pay.ts#charge"] },
      () => {},
    );
    expect(blocked).toBe(false);
  });
});

describe("a connection that breaks", () => {
  /** A server that carries a call out and then loses the answer, or never gets the call. */
  async function flaky(breaks: "after" | "before") {
    const service = new TowerService();
    const real = await startHttp(service, { port: 0 });
    const { port } = real.address() as AddressInfo;
    let left = 1;
    const front = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const hit = body.includes("tools/call") && left-- > 0;
        if (hit && breaks === "before") return void res.writeHead(503).end();
        const up = request(
          { port, path: req.url, method: req.method, headers: req.headers },
          (r) => {
            if (hit) return void r.resume().on("end", () => res.destroy());
            res.writeHead(r.statusCode!, r.headers);
            r.pipe(res);
          },
        );
        up.end(body);
      });
    });
    await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
    const remote = lazyRemote({
      url: `http://127.0.0.1:${(front.address() as AddressInfo).port}/mcp`,
    });
    const close = async () => {
      await remote.close();
      for (const s of [front, real]) {
        s.closeAllConnections();
        await new Promise<void>((r) => s.close(() => r()));
      }
    };
    return { service, remote, close };
  }
  const task = { fromAgentId: "alice", toAgentId: "bob", repo: "r", kind: "task", body: "fix it" };

  it("never sends a task twice, and says that it may have arrived", async () => {
    const { service, remote, close } = await flaky("after");
    await expect(remote.call("send_message", task)).rejects.toThrow(/may have happened/);
    expect(service.listTasks({}).tasks).toHaveLength(1);
    await remote.call("send_message", { ...task, body: "another" }); // the next one is fine
    expect(service.listTasks({}).tasks).toHaveLength(2);
    await close();
  });

  it("asks again when the call never arrived, or only asks for something", async () => {
    const before = await flaky("before");
    await before.remote.call("send_message", task);
    expect(before.service.listTasks({}).tasks).toHaveLength(1);
    await before.close();
    const after = await flaky("after");
    expect(await after.remote.call("list_tasks", {})).toEqual({ tasks: [] });
    await after.close();
    const suggestion = await flaky("after");
    const next = { agentId: "bob/claude", repo: "r", branch: "main" };
    await expect(suggestion.remote.call("next_task", next)).resolves.toBeDefined();
    await suggestion.close();
  });

  it("does nothing more once it is closed", async () => {
    const { service, remote, close } = await flaky("after");
    await remote.call("list_tasks", {});
    await remote.close();
    await expect(remote.call("send_message", task)).rejects.toThrow(/closed/);
    expect(service.listTasks({}).tasks).toHaveLength(0);
    await close();
  });
});

describe("x-tower-client", () => {
  it("both connection helpers say which version is calling, so replies arrive whole", async () => {
    // A field 0.12 never had: the server only keeps it for a client that says it is newer.
    const service = new TowerService();
    Object.assign(service, { heartbeatWorker: () => ({ ok: true, warning: "w" }) });
    const newer = await startHttp(service, { port: 0 });
    const cfg = { url: `http://127.0.0.1:${(newer.address() as AddressInfo).port}/mcp` };
    const beat = { agentId: "bob/claude", repo: "r" };
    try {
      const once = await withRemote(cfg, (call) => call("heartbeat_worker", beat));
      const proxy = await openRemote(cfg);
      const open = await proxy.call("heartbeat_worker", beat);
      await proxy.close();
      expect([once, open]).toEqual([
        { ok: true, warning: "w" },
        { ok: true, warning: "w" },
      ]);
    } finally {
      await new Promise<void>((r) => newer.close(() => r()));
    }
  });
});
