import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { TowerService, TowerStore, parseMembers, startHttp } from "@tower/server";
import { lazyRemote } from "./remote.js";
import { tokenFor } from "./serve.js";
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
