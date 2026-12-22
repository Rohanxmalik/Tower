import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { findProgram, git, safeEnv } from "./programs.js";

const windows = process.platform === "win32";
let dir: string;
let repo: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tower-programs-"));
  repo = join(dir, "repo");
  mkdirSync(repo);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const program = (folder: string, name = "claude") => {
  mkdirSync(folder, { recursive: true });
  const path = join(folder, windows ? `${name}.cmd` : name);
  writeFileSync(path, "");
  chmodSync(path, 0o755);
  return path;
};
const bin = (at: string) => join(at, "node_modules", ".bin");

describe("finding a program", () => {
  const find = (...folders: string[]) =>
    findProgram("claude", { PATH: folders.join(delimiter) }, repo);

  it("never takes one the repository brought along", () => {
    program(repo);
    program(bin(repo));
    program(bin(dir));
    const real = program(join(dir, "real"));
    const found = find(".", "", repo, bin(repo), bin(dir), join(dir, "real"));
    expect(found?.toLowerCase()).toBe(real.toLowerCase());
    expect(find(repo)).toBeUndefined();
  });

  it("gives a program that looks up others the same safe folders", () => {
    const env = { Path: [bin(repo), repo, ".", join(dir, "real")].join(delimiter), HOME: "h" };
    expect(safeEnv(env, repo)).toEqual({
      Path: join(dir, "real"),
      HOME: "h",
      ...(windows ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}),
    });
    expect(env.Path).toContain(repo);
  });
});

describe("git", () => {
  const path = () => process.env[Object.keys(process.env).find((k) => /^path$/i.test(k))!]!;

  it("answers, and says nothing when it can't", () => {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    expect(git(repo, "rev-parse", "--is-inside-work-tree")).toBe("true");
    expect(git(repo, "rev-parse", "--verify", "nope")).toBe("");
    vi.stubEnv("PATH", dir);
    expect(git(repo, "--version")).toBe("");
  });

  // Claude Code sets the variable that hides this, so a test run by it has to clear it.
  it("is never the repository's own, from the current folder or from npx", () => {
    vi.stubEnv("NoDefaultCurrentDirectoryInExePath", undefined);
    mkdirSync(bin(repo), { recursive: true });
    for (const folder of [repo, bin(repo)]) {
      // `node --version` starts with a v; git says "git version".
      copyFileSync(process.execPath, join(folder, windows ? "git.exe" : "git"));
    }
    vi.stubEnv("PATH", [bin(repo), path()].join(delimiter));
    if (windows) expect(String(execFileSync("git", ["--version"], { cwd: repo }))).toMatch(/^v/);
    expect(git(repo, "--version")).toMatch(/^git version/);
  });
});
