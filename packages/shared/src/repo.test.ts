import { describe, it, expect } from "vitest";
import {
  normalizeRepoUrl,
  resolveRepoKey,
  isRepoId,
  pickRootCommit,
  looksLikeForkSplit,
} from "./repo.js";

describe("normalizeRepoUrl", () => {
  it("leaves out login details, which some clone addresses carry", () => {
    for (const url of [
      "https://alice:ghp_secret@github.com/Acme/App.git",
      "https://ghp_secret@github.com/acme/app",
      "HTTPS://alice:p@ss@github.com/acme/app",
      "ssh://alice@github.com/acme/app.git",
    ]) {
      expect(normalizeRepoUrl(url), url).toBe("github.com/acme/app");
    }
    expect(normalizeRepoUrl("me@home")).toBe("me@home"); // a folder's name
    // As our own git hooks send it, who take the https:// off themselves.
    const taken = ["bob@github.com", "alice:ghp_secret@github.com", "git@github.com"];
    for (const bare of taken.map((host) => `${host}/acme/app`)) {
      expect(normalizeRepoUrl(bare), bare).toBe("github.com/acme/app");
    }
    expect(normalizeRepoUrl("git@github.com:123/app.git")).toBe("github.com/123/app"); // no port
    expect(normalizeRepoUrl("me@host:acme/app")).toBe("me@host:acme/app"); // ssh's own way
  });

  it("collapses every spelling of one remote to a single id", () => {
    // T3 — the field failure: one team split into isolated groups by URL spelling.
    const expected = "github.com/acme/app";
    for (const url of [
      "git@github.com:Acme/App.git",
      "https://github.com/Acme/App.git",
      "https://github.com/acme/app",
      "ssh://git@github.com/Acme/App",
      "http://github.com/ACME/APP.git",
      "github.com/Acme/App/",
    ]) {
      expect(normalizeRepoUrl(url), url).toBe(expected);
    }
  });

  it("works for non-GitHub hosts", () => {
    expect(normalizeRepoUrl("git@gitlab.com:Group/Sub.git")).toBe("gitlab.com/group/sub");
    expect(normalizeRepoUrl("https://bitbucket.org/Team/Repo.git")).toBe("bitbucket.org/team/repo");
  });

  it("leaves an already-normalized id untouched", () => {
    expect(normalizeRepoUrl("github.com/acme/app")).toBe("github.com/acme/app");
  });
});

describe("resolveRepoKey", () => {
  const ROOT = "7c1e9a04b3d2f58e6a90c4d1b7e3f2a8c5d60e19";

  it("prefers repoId, so a fork and its upstream share one partition", () => {
    // T1's precondition — the two names have nothing in common, but the root
    // commit is identical because a fork inherits the whole history.
    const upstream = resolveRepoKey(ROOT, "github.com/alice/acme-api");
    const fork = resolveRepoKey(ROOT, "github.com/bob/acme-api");
    expect(upstream).toBe(fork);
    expect(upstream).toBe(ROOT);
  });

  it("falls back to the normalized URL when no repoId is supplied", () => {
    expect(resolveRepoKey(undefined, "git@github.com:Acme/App.git")).toBe("github.com/acme/app");
    expect(resolveRepoKey("", "https://github.com/Acme/App")).toBe("github.com/acme/app");
    expect(resolveRepoKey("   ", "github.com/Acme/App")).toBe("github.com/acme/app");
  });

  it("still converges two older clients that both omit repoId", () => {
    expect(resolveRepoKey(undefined, "git@github.com:Acme/App.git")).toBe(
      resolveRepoKey(undefined, "https://github.com/acme/app"),
    );
  });

  it("is case-insensitive on the repoId itself", () => {
    expect(resolveRepoKey(ROOT.toUpperCase(), "anything")).toBe(ROOT);
  });
});

describe("isRepoId", () => {
  it("accepts sha-1 and sha-256 object ids", () => {
    expect(isRepoId("7c1e9a04b3d2f58e6a90c4d1b7e3f2a8c5d60e19")).toBe(true);
    expect(isRepoId("a".repeat(64))).toBe(true);
  });

  it("rejects anything that isn't an object id", () => {
    for (const bad of ["", "github.com/acme/app", "caaa878", "z".repeat(40), "  "]) {
      expect(isRepoId(bad), bad).toBe(false);
    }
  });
});

describe("pickRootCommit", () => {
  it("reads the single root commit", () => {
    expect(pickRootCommit("7c1e9a04b3d2f58e6a90c4d1b7e3f2a8c5d60e19\n")).toBe(
      "7c1e9a04b3d2f58e6a90c4d1b7e3f2a8c5d60e19",
    );
  });

  it("takes the earliest when a repo has several root commits", () => {
    // git lists newest-first, so the last line is the earliest — and it's the one
    // every fork of this repo also has.
    const newer = "b".repeat(40);
    const earliest = "a".repeat(40);
    expect(pickRootCommit(`${newer}\n${earliest}`)).toBe(earliest);
  });

  it("returns undefined rather than keying on garbage", () => {
    // A shallow clone or a non-repo gives no usable sha; callers fall back to the URL.
    expect(pickRootCommit("")).toBeUndefined();
    expect(pickRootCommit("fatal: not a git repository")).toBeUndefined();
  });
});

describe("projectId — the escape hatch that beats everything (0.10.0)", () => {
  it("wins over repoId and repo, so clones with no shared git history still converge", () => {
    const a = resolveRepoKey("aaa".repeat(13) + "a", "github.com/alice/app", "nimbus");
    const b = resolveRepoKey("bbb".repeat(13) + "b", "github.com/bob/other", "nimbus");
    expect(a).toBe(b);
  });

  it("is case-insensitive and ignores surrounding space", () => {
    expect(resolveRepoKey(undefined, "r", " Nimbus ")).toBe(
      resolveRepoKey(undefined, "r", "nimbus"),
    );
  });

  it("falls through to repoId when blank", () => {
    const sha = "c".repeat(40);
    expect(resolveRepoKey(sha, "github.com/a/b", "   ")).toBe(sha);
  });
});

describe("looksLikeForkSplit — warn, never partition", () => {
  it("flags a fork and its upstream: same name, different owner", () => {
    expect(looksLikeForkSplit("github.com/alice/acme-web", "github.com/dana/acme-web")).toBe(true);
  });

  it("flags it across url spellings", () => {
    expect(
      looksLikeForkSplit("https://github.com/alice/acme-web.git", "git@github.com:dana/acme-web"),
    ).toBe(true);
  });

  it("does not flag the same repo spelled two ways", () => {
    expect(looksLikeForkSplit("https://github.com/a/app.git", "git@github.com:a/app")).toBe(false);
  });

  it("does not flag two different projects", () => {
    expect(looksLikeForkSplit("github.com/a/app", "github.com/b/other")).toBe(false);
  });

  it("stays quiet when a string has no owner to compare", () => {
    expect(looksLikeForkSplit("app", "github.com/b/app")).toBe(false);
  });
});
