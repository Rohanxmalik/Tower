import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { TOOL_SCHEMAS } from "@tower/shared";
import { claudeArgs, findClaude, protectedBranches, quoteArg } from "./start-claude.js";

/** The values that follow a flag, up to the next one. */
const after = (args: string[], flag: string): string[] => {
  const from = args.indexOf(flag);
  if (from < 0) return [];
  const rest = args.slice(from + 1);
  const to = rest.findIndex((a) => a.startsWith("--"));
  return to < 0 ? rest : rest.slice(0, to);
};

describe("the arguments for claude", () => {
  it.each([
    ["manual", "default"],
    ["accept-edits", "acceptEdits"],
    ["auto", "auto"],
    ["bypass", "bypassPermissions"],
  ] as const)("%s is --permission-mode %s", (mode, theirs) => {
    const args = claudeArgs(mode, ["main"], []);
    expect(after(args, "--dangerously-load-development-channels")).toEqual(["server:tower"]);
    expect(after(args, "--permission-mode")).toEqual([theirs]);
  });

  it("approves every Tower tool but the one for people", () => {
    const allowed = after(claudeArgs("manual", ["main"], []), "--allowedTools");
    const tools = Object.keys(TOOL_SCHEMAS).filter((t) => t !== "resolve_approval");
    expect(allowed).toEqual(tools.map((t) => `mcp__tower__${t}`));
  });

  it("auto and bypass carry the push deny rules for every protected branch", () => {
    const patterns = [
      "git push",
      "git push origin",
      "git push * HEAD",
      "git push * +*",
      "git push --force*",
      "git push * --force*",
      "git push -f*",
      "git push * -f*",
      "git push *--all*",
      "git push *--mirror*",
      "git push * main*",
      "git push *:main*",
      "git push * trunk*",
      "git push *:trunk*",
    ];
    const rules = patterns.flatMap((p) => [`Bash(${p})`, `PowerShell(${p})`]);
    for (const mode of ["auto", "bypass"] as const) {
      const denied = after(claudeArgs(mode, ["main", "trunk"], []), "--disallowedTools");
      expect([...denied].sort()).toEqual([...rules].sort());
    }
    for (const mode of ["manual", "accept-edits"] as const) {
      expect(claudeArgs(mode, ["main"], [])).not.toContain("--disallowedTools");
    }
  });

  // --allowedTools takes any number of values, so a prompt right after it would be one.
  it("puts what came after -- last, behind an option that takes one value", () => {
    const args = claudeArgs("auto", ["main"], ["fix the bug"]);
    expect(args.slice(-3)).toEqual(["--permission-mode", "auto", "fix the bug"]);
  });
});

describe("quoting", () => {
  it("leaves plain words alone", () => {
    for (const shell of ["cmd", "posix"] as const) {
      expect(quoteArg("--permission-mode", shell)).toBe("--permission-mode");
      expect(quoteArg("server:tower", shell)).toBe("server:tower");
      expect(quoteArg("mcp__tower__pending", shell)).toBe("mcp__tower__pending");
    }
  });

  it.each([
    ["Bash(git push *:main*)", "'Bash(git push *:main*)'"],
    ["", "''"],
    ["it's $HOME", "'it'\\''s $HOME'"],
  ])("for a POSIX shell: %s", (arg, quoted) => {
    expect(quoteArg(arg, "posix")).toBe(quoted);
  });

  it.each([
    ["Bash(git push *:main*)", '"Bash(git push *:main*)"'],
    ["", '""'],
    ['say "hi" & exit', '"say ""hi"" & exit"'],
    ["C:\\a b\\", '"C:\\a b\\\\"'],
    ["%PATH%", '"%%cd:~,%PATH%%cd:~,%"'],
  ])("for cmd.exe: %s", (arg, quoted) => {
    expect(quoteArg(arg, "cmd")).toBe(quoted);
  });

  const hasSh = spawnSync("sh", ["-c", "exit 0"]).status === 0;

  // A real shell reads it back: what --print shows can be pasted.
  it.skipIf(!hasSh)("survives a round trip through sh", () => {
    const args = ["Bash(git push * +*)", "it's $HOME", 'say "hi"; `id` | & < >', "a b\\", ""];
    const line = `printf '%s\\0' ${args.map((a) => quoteArg(a, "posix")).join(" ")}`;
    const out = spawnSync("sh", ["-c", line]).stdout.toString();
    expect(out.split("\0").slice(0, -1)).toEqual(args);
  });

  it("refuses a line break, which cmd.exe cannot pass on", () => {
    expect(() => quoteArg("a\nb", "cmd")).toThrow(/line break/);
  });
});

describe("protected branches and finding claude", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tower-claude-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });

  it("are main, master and the remote's default", () => {
    git("init", "-q");
    expect(protectedBranches(dir)).toEqual(["main", "master"]);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/release/next");
    expect(protectedBranches(dir)).toEqual(["main", "master", "release/next"]);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master");
    expect(protectedBranches(dir)).toEqual(["main", "master"]);
  });

  const program = (folder: string) => {
    mkdirSync(folder, { recursive: true });
    const name = process.platform === "win32" ? "claude.cmd" : "claude";
    writeFileSync(join(folder, name), "");
    chmodSync(join(folder, name), 0o755);
    return join(folder, name);
  };
  const find = (...folders: string[]) =>
    findClaude({ PATH: folders.join(delimiter) }, join(dir, "repo"), process.platform);

  it("never takes a program the repository brought along", () => {
    const repo = join(dir, "repo");
    program(repo);
    program(join(repo, "node_modules", ".bin"));
    program(join(dir, "node_modules", ".bin"));
    const real = program(join(dir, "real"));
    const found = find(
      ".",
      "",
      repo,
      join(repo, "node_modules", ".bin"),
      join(dir, "node_modules", ".bin"),
      join(dir, "real"),
    );
    expect(found?.toLowerCase()).toBe(real.toLowerCase());
    expect(find(repo)).toBeUndefined();
  });
});
