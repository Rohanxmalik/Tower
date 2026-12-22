import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TowerService, TowerStore, parseMembers, startHttp } from "@tower/server";
import { lazyRemote } from "./remote.js";
import { cmdServe, tokenFor } from "./serve.js";
import { makeWorld } from "./start.test-helpers.js";

let server: Server | undefined;
afterEach(() => new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined))));

const ALICE = "alice-token-0123456789";

describe("a call the server turns down", () => {
  it("is passed on in the server's words, and made only once", async () => {
    const service = new TowerService({ store: new TowerStore() });
    server = await startHttp(service, { port: 0, members: parseMembers(`alice:${ALICE}`) });
    let posts = 0;
    server.on("request", (req) => (posts += req.method === "POST" ? 1 : 0));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    const said: string[] = [];
    const remote = lazyRemote({ url, token: ALICE }, (line) => said.push(line));
    await remote.call("list_claims", {}); // connects
    posts = 0;
    const asBob = { fromAgentId: "bob", toAgentId: "alice", repo: "r", body: "x" };
    const failure = await remote.call("send_message", asBob).catch((err: Error) => err.message);
    expect(failure).toContain("This token belongs to alice");
    expect(failure).not.toContain("unreachable");
    expect(posts).toBe(1);
    expect(said).toEqual([]);
    await remote.close();
  });
});

describe("the token a window uses", () => {
  it("is the one it is given, else the one saved for that very server", () => {
    const w = makeWorld();
    const url = "https://tower.example/mcp";
    w.put("~/.tower/config.json", { tokens: { "https://tower.example": "saved" } });
    const env = { TOWER_HOME: w.home };
    expect(tokenFor(url, { token: "flag" }, { ...env, TOWER_TOKEN: "shell" })).toBe("flag");
    expect(tokenFor(url, {}, { ...env, TOWER_TOKEN: "shell" })).toBe("shell");
    expect(tokenFor(url, {}, env)).toBe("saved");
    expect(tokenFor("https://tower.example.evil/mcp", {}, env)).toBeUndefined();
    w.remove();
  });
});

describe("where a hosted Tower keeps its data", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tower-data-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const start = async (env: NodeJS.ProcessEnv) => {
    const server = await cmdServe(dir, { http: true, port: 0 }, () => {}, { env });
    server!.closeAllConnections();
    await new Promise<void>((done) => server!.close(() => done()));
  };

  it("is TOWER_DATA_DIR, made when it isn't there, and .tower without it", async () => {
    const data = join(dir, "disk", "tower");
    await start({ TOWER_DATA_DIR: data });
    expect(existsSync(join(data, "tower.db"))).toBe(true);
    expect(existsSync(join(dir, ".tower"))).toBe(false);
    await start({});
    expect(existsSync(join(dir, ".tower", "tower.db"))).toBe(true);
  });

  it("stops with words that help when it can't write there", async () => {
    writeFileSync(join(dir, "file"), "");
    const inside = join(dir, "file", "tower");
    await expect(start({ TOWER_DATA_DIR: inside })).rejects.toThrow(/TOWER_DATA_DIR/);
    // A folder where the database should be: it is there, and can't be opened.
    mkdirSync(join(dir, "disk", "tower.db"), { recursive: true });
    const taken = start({ TOWER_DATA_DIR: join(dir, "disk") });
    await expect(taken).rejects.toThrow(/can't keep its data in .*disk.*TOWER_DATA_DIR/s);
  });

  it("nor starts on a database that it can only read", async () => {
    await start({ TOWER_DATA_DIR: dir });
    chmodSync(join(dir, "tower.db"), 0o444);
    await expect(start({ TOWER_DATA_DIR: dir })).rejects.toThrow(/TOWER_DATA_DIR/);
    chmodSync(join(dir, "tower.db"), 0o644);
    await start({ TOWER_DATA_DIR: dir });
  });
});
