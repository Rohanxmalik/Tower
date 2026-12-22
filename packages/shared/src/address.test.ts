import { describe, it, expect } from "vitest";
import {
  isAddressedTo,
  parseAddress,
  personFromEmail,
  resolveIdentity,
  runnerFromClient,
  sameActor,
} from "./address.js";

describe("parseAddress", () => {
  it("splits <person>/<runner> and lowercases it", () => {
    expect(parseAddress("Bob/Claude")).toEqual({ person: "bob", runner: "claude" });
    expect(parseAddress("alice.b_c-d/codex")).toEqual({ person: "alice.b_c-d", runner: "codex" });
  });

  it("anything else is an old free-form id", () => {
    for (const id of [
      "bob",
      "claude-1a2b3c4d",
      "a/b/c",
      "/claude",
      "bob/",
      "Bob Smith/claude",
      "",
    ]) {
      expect(parseAddress(id), id).toBeNull();
    }
  });
});

describe("personFromEmail", () => {
  it("12345+bob@users.noreply.github.com becomes bob", () => {
    expect(personFromEmail("12345+bob@users.noreply.github.com")).toBe("bob");
  });

  it("drops a +tag, lowercases and replaces other characters", () => {
    expect(personFromEmail("Alice+work@example.com")).toBe("alice");
    expect(personFromEmail("12345+Carol+x@users.noreply.github.com")).toBe("carol");
    expect(personFromEmail("bob o'neil@example.com")).toBe("bob-o-neil");
  });

  it("returns null when nothing usable is left", () => {
    expect(personFromEmail("")).toBeNull();
    expect(personFromEmail("@example.com")).toBeNull();
    expect(personFromEmail("+tag@example.com")).toBeNull();
  });
});

describe("runnerFromClient", () => {
  it("recognizes claude, codex and cursor inside a client name", () => {
    expect(runnerFromClient("claude-code")).toBe("claude");
    expect(runnerFromClient("Codex CLI")).toBe("codex");
    expect(runnerFromClient("cursor-vscode")).toBe("cursor");
  });

  it("slugs any other name, and has a fallback for none", () => {
    expect(runnerFromClient("My Editor")).toBe("my-editor");
    expect(runnerFromClient()).toBe("agent");
    expect(runnerFromClient("")).toBe("agent");
  });
});

describe("resolveIdentity", () => {
  it("TOWER_AGENT wins and is used exactly as written", () => {
    expect(
      resolveIdentity({
        towerAgent: "Build Bot 7",
        towerUser: "alice",
        gitName: "Alice A",
        runner: "claude",
      }),
    ).toEqual({ agentId: "Build Bot 7" });
  });

  it("takes the person from TOWER_USER, then the email, then the git name, then dev", () => {
    const all = { towerUser: "Alice", email: "bob@example.com", gitName: "Carol C" };
    const id = (i: Partial<typeof all>) => resolveIdentity({ ...i, runner: "claude" }).agentId;
    expect(id(all)).toBe("alice/claude");
    expect(id({ email: all.email, gitName: all.gitName })).toBe("bob/claude");
    expect(id({ gitName: all.gitName })).toBe("carol-c/claude");
    expect(id({})).toBe("dev/claude");
  });

  it("keeps the git name as legacyId, which is what 0.12 used", () => {
    expect(
      resolveIdentity({ email: "bob@example.com", gitName: "Bob B", runner: "codex" }),
    ).toEqual({ agentId: "bob/codex", legacyId: "Bob B" });
    expect(resolveIdentity({ towerUser: "bob", runner: "codex" })).toEqual({
      agentId: "bob/codex",
    });
  });

  it("skips a source that cleans to nothing and always builds a parseable address", () => {
    const { agentId } = resolveIdentity({
      towerUser: "  ",
      email: "@example.com",
      gitName: "李",
      runner: "My Runner",
    });
    expect(agentId).toBe("dev/my-runner");
    expect(parseAddress(agentId)).not.toBeNull();
  });
});

describe("isAddressedTo", () => {
  it("bob reaches bob/claude and bob/codex; bob/claude doesn't reach bob/codex; Bob/Claude reaches bob/claude", () => {
    expect(isAddressedTo("bob", "bob/claude")).toBe(true);
    expect(isAddressedTo("bob", "bob/codex")).toBe(true);
    expect(isAddressedTo("bob/claude", "bob/codex")).toBe(false);
    expect(isAddressedTo("Bob/Claude", "bob/claude")).toBe(true);
    expect(isAddressedTo("alice", "bob/claude")).toBe(false);
  });

  it("* reaches everyone", () => {
    expect(isAddressedTo("*", "bob/claude")).toBe(true);
    expect(isAddressedTo("*", "Build Bot")).toBe(true);
  });

  it("a free-form id only matches itself, case and all", () => {
    expect(isAddressedTo("Bob", "Bob")).toBe(true);
    expect(isAddressedTo("bob", "Bob")).toBe(false);
    expect(isAddressedTo("bob/claude", "bob")).toBe(false);
  });

  it("still reaches the name 0.12 used, exactly", () => {
    expect(isAddressedTo("Bob B", "bob/claude", "Bob B")).toBe(true);
    expect(isAddressedTo("bob b", "bob/claude", "Bob B")).toBe(false);
  });
});

describe("sameActor", () => {
  const session = "1a2b3c4d-0000-4000-8000-000000000000";

  it("sameActor: a missing session or label matches; different sessions don't; claude-<first 8 of session> matches that session", () => {
    const bob = { agentId: "bob/claude" };
    expect(sameActor({ ...bob, sessionId: "s1", label: "api" }, bob)).toBe(true);
    expect(sameActor(bob, { ...bob, sessionId: "s1", label: "api" })).toBe(true);
    expect(sameActor({ ...bob, sessionId: "s1" }, { ...bob, sessionId: "s2" })).toBe(false);
    expect(sameActor({ ...bob, label: "api" }, { ...bob, label: "web" })).toBe(false);

    const hook = { agentId: "claude-1a2b3c4d" };
    expect(sameActor(hook, { ...bob, sessionId: session })).toBe(true);
    expect(sameActor({ ...bob, sessionId: session }, hook)).toBe(true);
    expect(sameActor(hook, { ...bob, sessionId: "ffffffff-0000" })).toBe(false);
    expect(sameActor(hook, bob)).toBe(false);
  });

  it("ignores case between addresses but not between free-form ids", () => {
    expect(sameActor({ agentId: "Bob/Claude" }, { agentId: "bob/claude" })).toBe(true);
    expect(sameActor({ agentId: "Bob" }, { agentId: "bob" })).toBe(false);
    expect(sameActor({ agentId: "bob/claude" }, { agentId: "bob/codex" })).toBe(false);
  });
});

describe("a commit", () => {
  const git = { agentId: "bob/git" };
  it("is the work of whichever of that person's agents made the edit", () => {
    expect(sameActor(git, { agentId: "bob/claude", sessionId: "s1" })).toBe(true);
    expect(sameActor({ agentId: "Bob/codex", sessionId: "s2" }, git)).toBe(true);
  });
  it("is nobody else's, and doesn't make two agents one", () => {
    expect(sameActor(git, { agentId: "carol/claude" })).toBe(false);
    expect(sameActor({ agentId: "git" }, { agentId: "bob/claude" })).toBe(false);
    expect(sameActor({ agentId: "bob/claude" }, { agentId: "bob/codex" })).toBe(false);
  });
});
