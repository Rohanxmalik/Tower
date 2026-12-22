import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localIdentity, personAt, windowId } from "./identity.js";
import { gitRepoId } from "./commands.js";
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

  it("keeps the first session id across clear and compact, and takes the new one on resume", () => {
    expect(id("a", "startup")).toBe("a");
    expect(id("b", "clear")).toBe("a");
    expect(id("c", "compact")).toBe("a");
    expect(id("d")).toBe("a");
    expect(id("e", "resume")).toBe("e");
    expect(id("f")).toBe("e");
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
