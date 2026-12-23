import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { TowerService, TowerStore, parseMembers, startHttp } from "@tower/server";
import { cmdSend } from "./send.js";
import { makeRepo, removeRepo } from "./identity.test-helpers.js";

const ALICE = "alice-token-0123456789";
const REPO = "github.com/acme/app";

let dir: string;
let service: TowerService;
let server: Server;
let lines: string[];
const out = (line: string): void => void lines.push(line);
const url = (s: Server): string => `http://127.0.0.1:${(s.address() as AddressInfo).port}/mcp`;

beforeEach(async () => {
  dir = makeRepo();
  lines = [];
  service = new TowerService({ store: new TowerStore() });
  server = await startHttp(service, { port: 0, members: parseMembers(`alice:${ALICE}`) });
  vi.stubEnv("TOWER_URL", url(server));
  vi.stubEnv("TOWER_TOKEN", ALICE);
  const bob = { agentId: "bob/claude", sessionId: "b1", runner: "claude", status: "ok" } as const;
  service.heartbeatWorker({ ...bob, repo: REPO }); // or every message to him brings a warning
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise((resolve) => server.close(resolve));
  removeRepo(dir);
});

const args = { from: "alice", to: "bob", repo: REPO, body: "go on" };
const messages = () => service.store.messages.list({});

describe("tower send at a real terminal", () => {
  it("counts as a person, for messages and for tasks", async () => {
    await cmdSend(dir, args, out, undefined, { human: true });
    await cmdSend(dir, { ...args, body: "do it", task: true }, out, undefined, { human: true });
    expect(
      messages()
        .map((m) => m.body)
        .sort(),
    ).toEqual(["do it", "go on"]);
    const origins = service.boardSnapshot().messages.map((m) => m.origin);
    expect(origins).toEqual(["human", "human"]);
    expect(messages().every((m) => m.fromAgentId === "alice")).toBe(true);
    expect(service.listTasks({}).tasks).toMatchObject([{ body: "do it", toAgentId: "bob" }]);
    expect(lines).toEqual([
      expect.stringMatching(/^📨 Sent message [0-9a-f]{8} → bob$/),
      expect.stringMatching(/^📨 Sent task [0-9a-f]{8} → bob$/),
    ]);
  });

  it("from a script or an agent's shell it doesn't", async () => {
    await cmdSend(dir, args, out);
    expect(service.boardSnapshot().messages[0]?.origin).not.toBe("human");
  });

  it("passes on what the server has against it", async () => {
    const asBob = cmdSend(dir, { ...args, from: "bob" }, out, undefined, { human: true });
    // Her token says who she is, whatever she types.
    await asBob.catch((err: Error) => expect(err.message).toContain("alice"));
    expect(messages().every((m) => m.fromAgentId !== "bob")).toBe(true);
  });

  it("goes the old way to a server that has no such route", async () => {
    const old = createServer((req, res) => {
      if (req.url === "/mcp") return void server.emit("request", req, res);
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => old.listen(0, "127.0.0.1", resolve));
    vi.stubEnv("TOWER_URL", url(old));
    await cmdSend(dir, args, out, undefined, { human: true });
    await new Promise((resolve) => old.close(resolve));
    expect(messages()).toMatchObject([{ body: "go on", fromAgentId: "alice" }]);
  });

  it("counts as a person without a hosted Tower too", async () => {
    vi.stubEnv("TOWER_URL", "");
    const send = vi.spyOn(TowerService.prototype, "sendMessage");
    await cmdSend(dir, args, out, undefined, { human: true });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ body: "go on" }), { human: true });
    send.mockRestore();
  });

  it.each([
    ["a person's message asks for an answer, as from the board", { to: "bob" }, true, true],
    ["not when it is for everyone", { to: "*" }, true, false],
    ["nor from a script", { to: "bob" }, false, undefined],
  ])("%s", async (_, to, human, expected) => {
    vi.stubEnv("TOWER_URL", "");
    const send = vi.spyOn(TowerService.prototype, "sendMessage");
    await cmdSend(dir, { ...args, ...to }, out, undefined, { human });
    expect(send.mock.calls[0]![0].expectsReply).toBe(expected);
    send.mockRestore();
  });
});

describe("what tower send says", () => {
  it("doesn't call a held message sent, and says what to do", async () => {
    vi.stubEnv("TOWER_URL", "");
    const warning = "Held: a person has to continue it on the board.";
    const send = vi
      .spyOn(TowerService.prototype, "sendMessage")
      .mockReturnValue({ id: "0123456789", held: true, heldReason: "limit", warning });
    await cmdSend(dir, args, out);
    send.mockRestore();
    expect(lines.join("\n")).not.toContain("Sent");
    expect(lines.join("\n")).toContain(warning);
  });

  it("passes on a warning about the name", async () => {
    await cmdSend(dir, { ...args, to: "bbo" }, out);
    expect(lines[0]).toContain("Sent");
    expect(lines[1]).toContain("bbo");
  });
});
