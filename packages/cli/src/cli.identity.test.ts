import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { AddressInfo } from "node:net";
import { parseMembers, startHttp, TowerService, TowerStore } from "@tower/server";
import { buildService, POST_COMMIT_HOOK_SCRIPT, PRE_COMMIT_HOOK } from "./lib.js";
import { CLAUDE_HOOKS, gitRepoId } from "./commands.js";
import { built, CLI, makeRepo, removeRepo, runNode } from "./identity.test-helpers.js";

let dir: string;
beforeEach(() => {
  dir = makeRepo();
});
afterEach(() => removeRepo(dir));

const tower = (args: string[], env: NodeJS.ProcessEnv = {}) =>
  runNode([CLI, ...args], { cwd: dir, env });

function local<T>(fn: (svc: ReturnType<typeof buildService>) => T): T {
  const svc = buildService(dir);
  try {
    return fn(svc);
  } finally {
    svc.store.close();
  }
}

const claims = () => local((svc) => svc.store.listClaims({ status: "active" }));

describe.skipIf(!built)("the CLI calls itself by address", { timeout: 60_000 }, () => {
  it("tower send comes from the person; tower inbox reads the person's mail", async () => {
    expect((await tower(["send", "--to", "alice", "--body", "ping"])).status).toBe(0);
    expect(local((svc) => svc.store.listMessages({}))[0]?.fromAgentId).toBe("bob");

    local((svc) => {
      for (const [toAgentId, body] of [
        ["bob", "to the person"],
        ["Bob Builder", "to the old name"],
        ["bob/claude", "to the agent"],
      ] as const) {
        svc.sendMessage({
          fromAgentId: "alice",
          toAgentId,
          repo: basename(dir),
          repoId: gitRepoId(dir)!,
          body,
          kind: "message",
        });
      }
    });
    const res = await tower(["inbox"]);
    expect(res.stdout).toContain("to the person");
    // What a 0.12 teammate still sends to the git name is this person's mail too.
    expect(res.stdout).toContain("to the old name");
    expect(res.stdout).not.toContain("to the agent");

    const nudge = await tower(["nudge", "--session", "s1"]);
    expect(nudge.stdout).toContain("waiting for bob/claude");
  });

  it("a server with a token per person: the old name's mail is pointed to, not read", async () => {
    const token = "bob-token-0123456789";
    const service = new TowerService({ store: new TowerStore() });
    const members = parseMembers(`bob:${token}`, undefined);
    const server = await startHttp(service, { port: 0, members });
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
      const res = await tower(["inbox"], { TOWER_URL: url, TOWER_TOKEN: token });
      expect(res).toMatchObject({ status: 0, stderr: "" });
      expect(res.stdout.trim().split("\n")).toEqual([
        'Mail sent to your old name "Bob Builder" can be read on the board.',
        "Inbox empty.",
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("--from and --agent still win", async () => {
    await tower(["send", "--from", "carol", "--to", "alice", "--body", "ping"]);
    expect(local((svc) => svc.store.listMessages({}))[0]?.fromAgentId).toBe("carol");
    expect((await tower(["nudge", "--agent", "alice"])).stdout).toContain("waiting for alice");
  });

  it("claim --repo other doesn't stamp this repo's identity", async () => {
    mkdirSync(join(dir, ".tower"));
    writeFileSync(join(dir, ".tower", "policy.yaml"), "projectId: nimbus\n");
    const claim = (repo: string, file: string) =>
      tower(["claim", "--agent", "carol", "--repo", repo, "--file", file]);
    await claim("github.com/team/other", "a.ts");
    expect(claims()[0]?.repoId).toBeUndefined();
    await claim(basename(dir), "b.ts");
    expect(claims().find((c) => c.files.includes("b.ts"))?.repoId).toBe(gitRepoId(dir));
  });

  it("guard without --agent is <person>/git, and TOWER_AGENT still wins", async () => {
    const guard = (file: string, env?: NodeJS.ProcessEnv) =>
      tower(["guard", "--repo", basename(dir), "--file", file], env);
    expect((await guard("a.ts")).status).toBe(0);
    expect((await guard("b.ts", { TOWER_AGENT: "Alice Agent" })).status).toBe(0);
    expect(
      claims()
        .map((c) => c.agentId)
        .sort(),
    ).toEqual(["Alice Agent", "bob/git"]);
  });

  it("guard knows its own repository when the clone's address has a user name in it", async () => {
    // As the git hook sends it, which only takes the https:// off.
    const origin = "https://bob:ghp_secret@bitbucket.org/acme/app.git";
    execFileSync("git", ["remote", "add", "origin", origin], { cwd: dir });
    const label = "bitbucket.org/acme/app";
    local((svc) =>
      svc.claimIntent({
        agentId: "alice/claude",
        sessionId: "a1",
        repo: label,
        repoId: gitRepoId(dir)!,
        branch: "main",
        files: ["auth.ts"],
        symbols: [],
        purpose: "",
      }),
    );
    const guard = (file: string) =>
      tower(["guard", "--repo", `bob:ghp_secret@${label}`, "--branch", "main", "--file", file]);
    expect((await guard("auth.ts")).status).toBe(2);
    expect((await guard("other.ts")).status).toBe(0);
    await tower(["send", "--repo", `bob:ghp_secret@${label}`, "--to", "alice", "--body", "hi"]);
    expect(claims()).toHaveLength(2);
    const stored = local((svc) => [claims(), svc.store.listMessages({})]);
    expect(JSON.stringify(stored)).not.toContain("ghp_secret");
  });

  it("work without --agent is <person>/<runner>", async () => {
    mkdirSync(join(dir, ".tower"));
    writeFileSync(join(dir, ".tower", "STOP"), "");
    const res = await tower(["work", "--runner", "cmd", "--cmd", "node -v", "--auto"]);
    expect(res.stdout).toContain("agent bob/cmd ");
  });
});

describe("the installed Claude Code hooks", () => {
  it("give SessionEnd 10 seconds: it is cut off after 1.5 by default", () => {
    const example = readFileSync(
      new URL("../../../.claude/settings.example.json", import.meta.url),
      "utf8",
    );
    for (const hooks of [CLAUDE_HOOKS, JSON.parse(example).hooks]) {
      expect(hooks.SessionEnd[0].hooks[0].timeout).toBe(10);
    }
  });
});

describe("the installed git hooks", () => {
  const example = (name: string) =>
    readFileSync(new URL(`../../../examples/git-hooks/${name}`, import.meta.url), "utf8").replace(
      /\r\n/g,
      "\n",
    );

  it("match the examples", () => {
    expect(PRE_COMMIT_HOOK).toBe(example("pre-commit"));
    expect(POST_COMMIT_HOOK_SCRIPT).toBe(example("post-commit"));
  });

  it("name the agent only when TOWER_AGENT is set", () => {
    expect(PRE_COMMIT_HOOK).toContain('[ -n "$TOWER_AGENT" ] && set -- --agent "$TOWER_AGENT"');
    expect(PRE_COMMIT_HOOK).toContain('tower-mcp guard "$@"');
    expect(PRE_COMMIT_HOOK).not.toContain('--agent "$AGENT"');
  });
});
