import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { closeWindow, localIdentity, personAt, windowId } from "./identity.js";
import { gitRepoId, repoIdentityFor } from "./commands.js";
import { makeRepo, removeRepo } from "./identity.test-helpers.js";

let dir: string;
beforeEach(() => {
  dir = makeRepo();
});
afterEach(() => removeRepo(dir));

const hashOf = (email: string): string =>
  createHash("sha256").update(email).digest("hex").slice(0, 16);

describe("localIdentity", () => {
  it("address, legacy name, hashed email; TOWER_AGENT and TOWER_USER win; the email appears nowhere in it", () => {
    const me = localIdentity(dir, { runner: "claude", sessionId: "s1", env: {} });
    expect(me).toMatchObject({
      agentId: "bob/claude",
      legacyId: "Bob Builder",
      personKey: hashOf("bob@example.com"),
      sessionId: "s1",
      repoId: gitRepoId(dir),
    });
    expect(me.repo).not.toBe("");
    expect(JSON.stringify(me)).not.toContain("bob@example.com");

    const user = localIdentity(dir, { runner: "codex", env: { TOWER_USER: "carol" } });
    expect(user.agentId).toBe("carol/codex");

    const agent = localIdentity(dir, { runner: "claude", env: { TOWER_AGENT: "Alice Agent" } });
    expect(agent.agentId).toBe("Alice Agent");
    expect(agent.legacyId).toBeUndefined();
  });

  it("takes the session from Claude Code, else makes one up", () => {
    const env = { CLAUDE_CODE_SESSION_ID: "from-claude" };
    expect(localIdentity(dir, { runner: "claude", env }).sessionId).toBe("from-claude");
    const first = localIdentity(dir, { runner: "claude", env: {} }).sessionId;
    expect(first).not.toBe(localIdentity(dir, { runner: "claude", env: {} }).sessionId);
  });

  it("a person at a terminal is just their name, or TOWER_AGENT as written", () => {
    expect(personAt(dir, {})).toBe("bob");
    expect(personAt(dir, { TOWER_USER: "Carol" })).toBe("carol");
    expect(personAt(dir, { TOWER_AGENT: "Alice Agent" })).toBe("Alice Agent");
  });
});

describe("windowId", () => {
  const env = { CLAUDE_PID: "4242" };
  const id = (sessionId: string, source?: string) =>
    windowId(dir, { sessionId, ...(source ? { source } : {}) }, env);

  it("keeps the first session id across clear and compact", () => {
    expect(id("a", "startup")).toBe("a");
    expect(id("b", "clear")).toBe("a");
    expect(id("c", "compact")).toBe("a");
    expect(id("d")).toBe("a");
  });

  it("keeps it across /resume in the same window, whose MCP server stays running", () => {
    id("a", "startup");
    closeWindow(dir, "resume", env);
    expect(id("b", "resume")).toBe("a");
    expect(id("c")).toBe("a");
  });

  it("does not hand a cold `claude --resume` the id of an earlier process with its pid", () => {
    id("a", "startup");
    expect(id("b", "resume")).toBe("b");
    expect(id("c")).toBe("b");
  });

  it("a mark left by /resume is used once", () => {
    id("a", "startup");
    closeWindow(dir, "resume", env);
    id("b", "resume");
    expect(id("c", "resume")).toBe("c");
  });

  it("takes the new id of a fork", () => {
    id("a", "startup");
    expect(id("b", "fork")).toBe("b");
    expect(id("c")).toBe("b");
  });

  it("closing a window forgets it, except across /clear", () => {
    id("a", "startup");
    closeWindow(dir, "clear", env);
    expect(id("b")).toBe("a");
    closeWindow(dir, "logout", env);
    expect(id("c")).toBe("c");
  });

  it("is not something git sees, even where .gitignore says nothing about .tower", () => {
    writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
    execFileSync("git", ["commit", "-qam", "ignore"], { cwd: dir });
    id("a", "startup");
    closeWindow(dir, "resume", env);
    const status = execFileSync("git", ["status", "--porcelain", "-uall"], { cwd: dir });
    expect(status.toString()).toBe("");
  });

  it("clears out the files of editors that crashed more than 7 days ago", () => {
    const windows = join(dir, ".tower", "windows");
    const age = (name: string, days: number): void => {
      const when = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
      utimesSync(join(windows, name), when, when);
    };
    mkdirSync(windows, { recursive: true });
    for (const name of ["1", "2", "3", "1.resume"]) writeFileSync(join(windows, name), "x");
    age("1", 8);
    age("1.resume", 8);
    age("2", 6);
    age("3", 8);
    windowId(dir, { sessionId: "y" }, { CLAUDE_PID: "3" }); // still in use
    id("a", "startup");
    expect(readdirSync(windows).sort()).toEqual([".gitignore", "2", "3", "4242"]);
  });

  it("uses the session id as it is without CLAUDE_PID or a remembered one", () => {
    expect(windowId(dir, { sessionId: "a", source: "startup" }, {})).toBe("a");
    expect(id("b")).toBe("b");
    expect(id("c", "clear")).toBe("c");
    expect(existsSync(join(dir, ".tower", "windows"))).toBe(false);
  });

  it("a pid that isn't a number never becomes a path", () => {
    for (const pid of ["../../evil", "12/34", "1.5", "-1", " 12 ", "abc"]) {
      expect(windowId(dir, { sessionId: "s", source: "startup" }, { CLAUDE_PID: pid })).toBe("s");
    }
    expect(existsSync(join(dir, ".tower"))).toBe(false);
    expect(existsSync(join(dir, "evil"))).toBe(false);
  });

  it("is remembered at the top of the repo, wherever the session has cd'd to", () => {
    mkdirSync(join(dir, "src"));
    id("a", "startup");
    expect(windowId(join(dir, "src"), { sessionId: "b" }, env)).toBe("a");
    expect(readFileSync(join(dir, ".tower", "windows", "4242"), "utf8")).toBe("a");
  });

  it("never throws over an unusable windows directory", () => {
    mkdirSync(join(dir, ".tower"));
    writeFileSync(join(dir, ".tower", "windows"), "not a directory");
    expect(id("a", "startup")).toBe("a");
    expect(id("b")).toBe("b");
  });
});

describe("repoIdentityFor", () => {
  const stamped = (repo: string) => repoIdentityFor(dir, repo).repoId !== undefined;

  it("knows this checkout by owner/name or name, and no other host or owner", () => {
    execFileSync("git", ["remote", "add", "origin", "git@github.com:team/app.git"], { cwd: dir });
    for (const repo of ["github.com/team/app", "team/app", "app", "Team/App"]) {
      expect(stamped(repo), repo).toBe(true);
    }
    for (const repo of ["github.com/carol/app", "gitlab.com/team/app", "carol/app", "eam/app"]) {
      expect(stamped(repo), repo).toBe(false);
    }
  });
});
