import { beforeEach, describe, expect, it } from "vitest";
import type { ClaimIntentInput, HeartbeatWorkerInput } from "@tower/shared";
import { TowerService } from "./service.js";
import { TowerStore } from "./store/sqlite.js";

const repo = "github.com/acme/app";
const DAY = 24 * 60 * 60 * 1000;

let clock: { t: number };
let svc: TowerService;
beforeEach(() => {
  clock = { t: 1_000_000_000 };
  svc = new TowerService({ store: new TowerStore({ now: () => clock.t }) });
});

const claim = (extra: Partial<ClaimIntentInput>) =>
  svc.claimIntent({
    agentId: "bob/claude",
    repo,
    branch: "main",
    files: ["src/auth.ts"],
    symbols: [],
    purpose: "",
    ...extra,
  });

const beat = (extra: Partial<HeartbeatWorkerInput>) =>
  svc.heartbeatWorker({
    agentId: "bob/claude",
    repo,
    runner: "claude",
    status: "ok",
    sessionId: "s1",
    mode: "listening",
    ...extra,
  });

const active = () => svc.store.listClaims({ status: "active" });

describe("one address, several windows", () => {
  it("two windows of bob/claude on one file conflict; one window's hook and MCP claims don't", () => {
    claim({ sessionId: "11111111-a", label: "refactor" });
    expect(claim({ sessionId: "11111111-a" }).blocking).toBe(false);
    // What a 0.12 hook in the same window calls itself.
    expect(claim({ agentId: "claude-11111111" }).blocking).toBe(false);
    expect(claim({ sessionId: "22222222-b" }).blocking).toBe(true);
  });

  it("subagents of one window still collide with each other", () => {
    claim({ sessionId: "s1", label: "api" });
    expect(claim({ sessionId: "s1", label: "ui" }).blocking).toBe(true);
  });

  it("clients that send no session behave as before", () => {
    claim({ agentId: "alice" });
    expect(claim({ agentId: "alice" }).blocking).toBe(false);
    expect(claim({ agentId: "carol" }).blocking).toBe(true);
  });

  it("the board shows a collision between two windows", () => {
    claim({ sessionId: "s1" });
    claim({ sessionId: "s2", force: true });
    expect(svc.boardSnapshot().conflicts).toHaveLength(1);
  });

  it("a window is warned about a declaration another window of the same agent is changing", () => {
    const sym = (sig: string) => ({ file: "src/auth.ts", symbol: "verify", sig, sigText: sig });
    claim({ sessionId: "s1", files: [], symbols: [sym("c1:new")] });
    const read = (sessionId: string) =>
      svc.recordReads({ agentId: "bob/claude", sessionId, repo, reads: [sym("c1:old")] }).conflicts;
    expect(read("s2")).toHaveLength(1);
    expect(read("s1")).toHaveLength(0);
  });

  it("one window's reads don't end up on another window's claim", () => {
    const read = { file: "src/db.ts", symbol: "query", sig: "c1:x" };
    svc.recordReads({ agentId: "bob/claude", sessionId: "s1", repo, reads: [read] });
    claim({ sessionId: "s2", files: ["b.ts"] });
    claim({ sessionId: "s1", files: ["c.ts"] });
    const reads = active().map((c) => [c.sessionId, c.reads?.length ?? 0]);
    expect(reads).toContainEqual(["s1", 1]);
    expect(reads).toContainEqual(["s2", 0]);
  });

  it("propose_intent sees the same work in another window, but not a task addressed to the asker", () => {
    claim({ sessionId: "s1", purpose: "add rate limiting to the login endpoint" });
    const ask = (sessionId: string) =>
      svc.proposeIntent({
        agentId: "bob/claude",
        sessionId,
        repo,
        purpose: "add rate limiting to the login endpoint",
      }).duplicate;
    expect(ask("s2")).toBe(true);
    expect(ask("s1")).toBe(false);

    svc.sendMessage({
      fromAgentId: "alice/claude",
      toAgentId: "bob",
      repo,
      kind: "task",
      body: "write the billing export report",
    });
    const mine = svc.proposeIntent({
      agentId: "bob/claude",
      repo,
      purpose: "write the billing export report",
    });
    expect(mine.duplicate).toBe(false);
  });
});

describe("ending and extending a session", () => {
  it("work in one window doesn't keep alive a claim that names no window", () => {
    claim({ files: ["lost.ts"] });
    claim({ files: ["mine.ts"], sessionId: "s1" });
    for (let i = 0; i < 30; i++) {
      clock.t += 60_000;
      beat({});
    }
    expect(active().map((c) => c.files[0])).toEqual(["mine.ts"]);
  });

  it("ending one session releases only that session's claims", () => {
    claim({ sessionId: "s1", files: ["a.ts"] });
    claim({ sessionId: "s2", files: ["b.ts"] });
    expect(svc.endSession({ agentId: "bob/claude", sessionId: "s1" })).toBe(1);
    expect(active().map((c) => c.sessionId)).toEqual(["s2"]);
  });

  it("a live session doesn't keep a dead one's claims alive", () => {
    claim({ sessionId: "s1", files: ["a.ts"] });
    claim({ sessionId: "s2", files: ["b.ts"] });
    clock.t += 14 * 60_000;
    beat({ sessionId: "s1" });
    clock.t += 2 * 60_000;
    expect(active().map((c) => c.sessionId)).toEqual(["s1"]);
  });

  it("both waiting windows are told when a claim is freed", () => {
    const held = claim({ agentId: "alice/claude", sessionId: "a1" });
    claim({ sessionId: "s1" });
    claim({ sessionId: "s2" });
    svc.releaseClaim({ claimId: held.claimId! });
    const mail = (sessionId: string) =>
      svc.fetchMessages({ agentId: "bob/claude", sessionId, unreadOnly: true }).messages.length;
    expect(svc.pending({ agentId: "bob/claude", sessionId: "s1" }).unreadMessages).toBe(1);
    expect(mail("s1")).toBe(1);
    expect(mail("s2")).toBe(1);
    expect(mail("s2")).toBe(0);
  });

  it("both windows that read a declaration are told how it landed", () => {
    const sym = (sig: string) => ({ file: "src/auth.ts", symbol: "verify", sig, sigText: sig });
    const alice = claim({ agentId: "alice/claude", files: [], symbols: [sym("c1:old")] });
    claim({ sessionId: "s1", files: ["a.ts"], reads: [sym("c1:old")] });
    claim({ sessionId: "s2", files: ["b.ts"], reads: [sym("c1:old")] });
    svc.completeClaim({ claimId: alice.claimId!, symbols: [sym("c1:new")] });
    for (const sessionId of ["s1", "s2"]) {
      const got = svc.fetchMessages({ agentId: "bob/claude", sessionId, unreadOnly: true });
      expect(got.messages).toHaveLength(1);
    }
  });

  it("a client that sends no session still sees everything sent to its agent", () => {
    const held = claim({ agentId: "alice/claude", sessionId: "a1" });
    claim({ sessionId: "s1" });
    svc.releaseClaim({ claimId: held.claimId! });
    expect(svc.fetchMessages({ agentId: "bob/claude", unreadOnly: true }).messages).toHaveLength(1);
  });
});

describe("what a window has read", () => {
  const verify = (sig: string) => ({ file: "src/auth.ts", symbol: "verify", sig, sigText: sig });
  const read = (sig: string, extra: { sessionId?: string; label?: string } = {}) =>
    svc.recordReads({ agentId: "bob/claude", repo, reads: [verify(sig)], ...extra });
  const aliceMoves = () =>
    claim({ agentId: "alice/claude", files: [], symbols: [verify("c1:new")] });
  const bobClaims = (extra: Partial<ClaimIntentInput>) => claim({ files: ["other.ts"], ...extra });

  it("the latest read wins, even over one recorded without a session", () => {
    read("c1:old"); // a 0.12 hook, or from before the upgrade
    clock.t += 1;
    read("c1:new", { sessionId: "s1" });
    aliceMoves();
    expect(bobClaims({ sessionId: "s1" }).blocking).toBe(false);
  });

  it("a closed window takes its reads with it", () => {
    read("c1:old", { sessionId: "s1" });
    svc.endSession({ agentId: "bob/claude", sessionId: "s1" });
    aliceMoves();
    expect(bobClaims({}).blocking).toBe(false);
  });

  it("one helper isn't refused over something another helper read", () => {
    read("c1:old", { sessionId: "s1", label: "api" });
    aliceMoves();
    expect(bobClaims({ sessionId: "s1", label: "ui" }).blocking).toBe(false);
    expect(bobClaims({ sessionId: "s1", label: "api", files: ["third.ts"] }).blocking).toBe(true);
  });

  it("old reads are pruned", () => {
    read("c1:old", { sessionId: "s1" });
    clock.t += 8 * DAY;
    svc.store.prune();
    expect(svc.store.takeReads("bob/claude", repo)).toEqual([]);
  });
});

describe("who is here", () => {
  it("records a session once and keeps when it started", () => {
    beat({});
    const started = clock.t;
    clock.t += 5_000;
    beat({ maxConcurrent: 3 });
    const [s, ...rest] = svc.store.sessions.list(DAY);
    expect(rest).toEqual([]);
    expect(s).toMatchObject({
      agentId: "bob/claude",
      person: "bob",
      mode: "listening",
      maxConcurrent: 3,
      startedAt: started,
      lastSeen: clock.t,
    });
  });

  it("two email hashes on one address produce a warning naming TOWER_USER", () => {
    expect(beat({ agentId: "dev/claude", personKey: "aaa" }).warning).toBeUndefined();
    expect(
      beat({ agentId: "dev/claude", personKey: "aaa", sessionId: "s2" }).warning,
    ).toBeUndefined();
    const other = beat({ agentId: "dev/codex", personKey: "bbb", sessionId: "s3" });
    expect(other.warning).toContain("TOWER_USER");
    expect(other.warning).toContain("dev");
    // Another repo is another team: nobody there gets this person's tasks.
    const elsewhere = beat({
      agentId: "dev/claude",
      personKey: "ccc",
      sessionId: "s4",
      repo: "github.com/other/app",
    });
    expect(elsewhere.warning).toBeUndefined();
  });

  it("joining makes a member; sending a message doesn't", () => {
    beat({});
    svc.sendMessage({
      fromAgentId: "mallory/claude",
      toAgentId: "bob",
      repo,
      kind: "message",
      body: "hi",
    });
    expect(svc.store.sessions.isMember(repo, "bob/claude")).toBe(true);
    expect(svc.store.sessions.isMember(repo, "bob/codex")).toBe(true);
    expect(svc.store.sessions.isMember(repo, "mallory/claude")).toBe(false);
  });

  it("a 0.12 worker that sends no session still joins", () => {
    svc.heartbeatWorker({ agentId: "Bob Smith", repo, runner: "claude", status: "ok" });
    expect(svc.store.sessions.isMember(repo, "Bob Smith")).toBe(true);
    expect(svc.store.sessions.list(DAY)).toEqual([]);
  });

  it("knows a member by the repo's name as well as its id", () => {
    const repoId = "a".repeat(40);
    beat({ repoId });
    expect(svc.store.sessions.isMember(repoId, "bob/claude")).toBe(true);
    expect(svc.store.sessions.isMember(repo, "bob/claude")).toBe(true);
  });

  it("forgets sessions after the retention window, and keeps members", () => {
    beat({});
    beat({ agentId: "claude-1111aaaa", sessionId: "old-hook" }); // one per editor start
    beat({ agentId: "claude-frontend", sessionId: "named" }); // chosen by a person
    clock.t += 8 * DAY;
    svc.store.prune();
    expect(svc.store.sessions.list(30 * DAY)).toEqual([]);
    expect(svc.store.sessions.isMember(repo, "bob/claude")).toBe(true);
    expect(svc.store.sessions.isMember(repo, "claude-1111aaaa")).toBe(false);
    expect(svc.store.sessions.isMember(repo, "claude-frontend")).toBe(true);
  });
});

describe("a window that listens and has hooks", () => {
  const mode = () => svc.store.sessions.list(DAY).find((s) => s.sessionId === "s1")?.mode;

  it("still listens after its hooks have reported in", () => {
    beat({ mode: "listening" });
    clock.t += 10_000;
    beat({ mode: "interactive" }); // after every tool call
    expect(mode()).toBe("listening");
  });

  it("no longer does once the listening part has gone quiet", () => {
    beat({ mode: "listening" });
    for (let i = 0; i < 5; i++) {
      clock.t += 10_000;
      beat({ mode: "interactive" });
    }
    expect(mode()).toBe("interactive");
  });

  it("a worker is a worker, whatever that session did before", () => {
    beat({ mode: "listening" });
    beat({ mode: "worker" });
    expect(mode()).toBe("worker");
  });
});
