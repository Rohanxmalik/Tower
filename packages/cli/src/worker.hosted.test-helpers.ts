import { afterEach, beforeEach, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { startHttp, TowerService, TowerStore } from "@tower/server";
import type { SendMessageInput } from "@tower/shared";
import { cmdWork, defaultExec, type Exec, type WorkerOptions } from "./worker.js";
import {
  baseOpts,
  collect,
  endWorkerTest,
  initRepo,
  REPO,
  startWorkerTest,
} from "./worker.test-helpers.js";

export const SESSION_FIRST_MS = 1_500;
export let dir: string;
export let service: TowerService;
let server: Server;
const working: { stop: () => void; done: Promise<void> }[] = [];

/** A repository, a hosted Tower, and a worker that is stopped when the test is over. */
export function useHostedWorker(): void {
  beforeEach(async () => {
    dir = startWorkerTest();
    initRepo(dir);
    service = new TowerService({ store: new TowerStore({ sessionFirstMs: SESSION_FIRST_MS }) });
    service.store.sessions.join({ repo: REPO }, "alice");
    server = await startHttp(service, { port: 0 });
    process.env.TOWER_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  });
  afterEach(async () => {
    for (const { stop } of working) stop();
    await Promise.all(working.splice(0).map((w) => w.done));
    delete process.env.TOWER_URL;
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    service.store.close();
    endWorkerTest(dir);
  });
}

/** A worker that only does something when it is told: nothing here waits for a poll. */
export const quiet: WorkerOptions = {
  ...baseOpts,
  agentId: "bob/cmd",
  intervalMs: 60_000,
  idleMs: 60_000,
};
delete quiet.ticks;

export function work(opts: Partial<WorkerOptions> = {}, cwd = dir) {
  const signals = new EventEmitter();
  const { out, lines } = collect();
  const raised: string[] = [];
  const reraise = (signal: string): void => void raised.push(signal);
  const done = cmdWork(cwd, { ...quiet, signals, reraise, ...opts }, out);
  const stop = (): void => void signals.emit("SIGINT", "SIGINT");
  working.push({ stop, done });
  return { lines, done, stop, raised, said: () => lines.join("\n") };
}

/** `human`: from the board, which no limit applies to. */
export const task = (body: string, extra: Partial<SendMessageInput> = {}, human = false): string =>
  service.sendMessage(
    { fromAgentId: "alice/claude", toAgentId: "bob", repo: REPO, kind: "task", body, ...extra },
    { human },
  ).id;
export const statusOf = (id: string) =>
  service.listTasks({}).tasks.find((t) => t.id === id)?.status;
/** The limit is only for a test that hangs: git with submodules is slow on a busy computer. */
export const reaches = (id: string, status: string, timeout = 40_000) =>
  vi.waitFor(() => expect(statusOf(id)).toBe(status), { timeout, interval: 10 });
export const online = (agentId = "bob/cmd") =>
  vi.waitFor(
    () => {
      const sessions = service.store.sessions.list(60_000);
      expect(sessions.map((s) => s.agentId)).toContain(agentId);
    },
    { timeout: 10_000, interval: 10 },
  );
export const listening = (sessionId = "editor") =>
  service.heartbeatWorker({
    agentId: "bob/claude",
    sessionId,
    mode: "listening",
    repo: REPO,
    runner: "claude",
    status: "ok",
  });

/** The agent: `during` runs while it works. */
export const agent =
  (during: (cwd: string) => unknown): Exec =>
  async (cmd, args, o) => {
    if (cmd !== "git" && cmd !== "gh") await during(o.cwd);
    return defaultExec(cmd, args, o);
  };
