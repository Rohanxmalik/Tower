import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { protectedBranches, pushDenials, writePushRules } from "./push-rules.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tower-push-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

/** As Claude Code reads a rule: `*` is any text, and everything else is itself. */
const denied = (command: string, branches = ["main", "trunk"]): boolean =>
  pushDenials(branches)
    .filter((rule) => rule.startsWith("Bash("))
    .map((rule) =>
      rule
        .slice(5, -1)
        .split("*")
        .map((part) => part.replace(/[^\w ]/g, "\\$&")),
    )
    .some((parts) => new RegExp(`^${parts.join(".*")}$`, "s").test(command));

describe("the push rules", () => {
  it.each([
    "git push",
    "git push origin",
    "git push upstream",
    "git push -q",
    "git push --no-verify",
    "git push --follow-tags",
    "git push -u origin",
    "git push origin --no-verify",
    "git push origin -q",
    "git push origin --follow-tags",
    "git push -v",
    "git push --verbose",
    "git push origin @",
    "git push --set-upstream origin",
    "git push origin main",
    "git push -u origin trunk",
    "git push origin main --tags",
    "git push https://example.com/app.git main",
    'git push origin "main"',
    "git push origin 'main' --no-verify",
    "git push origin HEAD",
    "git push origin HEAD --tags",
    "git push origin HEAD:main",
    "git push origin fix:trunk --quiet",
    "git push origin HEAD:refs/heads/main",
    "git push origin refs/heads/main",
    'git push origin "HEAD:main"',
    'git push origin "$(git branch --show-current)"',
    "git push origin `git branch --show-current`",
    "git push origin $BRANCH",
    "git push --force",
    "git push --force-with-lease origin fix",
    "git push origin fix --force",
    "git push -f origin fix",
    "git push origin +fix",
    "git push --all origin",
    "git push --mirror",
    "git -C ../app push",
    "git -C ../app push origin main",
    "git -c push.default=current push origin HEAD",
    "gh pr merge 12 --squash",
  ])("stop %s", (command) => {
    expect(denied(command)).toBe(true);
  });

  it.each([
    "git push origin fix-login",
    "git push -u origin fix-login",
    "git push origin maintenance",
    "git push origin main-menu",
    "git push origin fix/main",
    "git push origin HEAD:fix-login",
    "git push origin v1.2.0",
    "git push origin --delete old-branch",
    "git stash push",
    "git stash push -m main",
    "git commit -m 'git push origin main'",
    "gh pr create --fill",
  ])("leave %s alone", (command) => {
    expect(denied(command)).toBe(false);
  });

  it("are the same for PowerShell", () => {
    const rules = pushDenials(["main"]);
    const of = (shell: string) =>
      rules.filter((r) => r.startsWith(`${shell}(`)).map((r) => r.slice(shell.length));
    expect(of("PowerShell")).toEqual(of("Bash"));
    expect(of("Bash").length * 2).toBe(rules.length);
  });

  it("stand in one file per set of branches, written once", () => {
    const path = writePushRules(dir, ["main"]);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      permissions: { deny: pushDenials(["main"]) },
    });
    const past = new Date(Date.now() - 60_000);
    utimesSync(path, past, past);
    expect(writePushRules(dir, ["main"])).toBe(path);
    expect(statSync(path).mtimeMs).toBeLessThan(Date.now() - 30_000);
    writeFileSync(path, "{}"); // whoever did that, it has to say what we say it does
    writePushRules(dir, ["main"]);
    expect(readFileSync(path, "utf8")).toContain("git push");
    expect(writePushRules(dir, ["main", "$(calc)"])).not.toBe(path);
    expect(readdirSync(join(dir, ".tower", "claude"))).toHaveLength(2);
  });
});

describe("the protected branches", () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  const head = (branch: string) =>
    git("symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`);

  it("are main, master and the remote's default", () => {
    git("init", "-q");
    expect(protectedBranches(dir)).toEqual({ branches: ["main", "master"], guessed: false });
    git("remote", "add", "origin", "https://example.com/app.git");
    expect(protectedBranches(dir)).toEqual({ branches: ["main", "master"], guessed: true });
    head("release/next");
    const found = { branches: ["main", "master", "release/next"], guessed: false };
    expect(protectedBranches(dir)).toEqual(found);
    head("master");
    expect(protectedBranches(dir)).toEqual({ branches: ["main", "master"], guessed: false });
  });

  it("include the default even when a tag has the same name as its remote one", () => {
    git("init", "-q");
    git(
      "-c",
      "user.name=b",
      "-c",
      "user.email=b@example.com",
      "commit",
      "-qm",
      "x",
      "--allow-empty",
    );
    git("update-ref", "refs/remotes/origin/trunk", "HEAD");
    git("tag", "origin/trunk");
    head("trunk");
    expect(protectedBranches(dir).branches).toContain("trunk");
  });
});
