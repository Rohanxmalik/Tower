import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { git } from "./programs.js";
import { writeWhole } from "./user-config.js";

/**
 * What an unattended Claude may not push, as rules Claude Code checks itself. A safety net,
 * not a lock: rules see how a command is written, not what it does.
 *
 * They are handed over in a file. On the command line a branch name out of the repository
 * would have to be quoted for whichever shell reads it, and there isn't room for them all.
 */

const ALWAYS = ["main", "master"];

/** The branches to protect. `guessed` when the remote's default branch isn't recorded here,
 * so it may be missing. */
export function protectedBranches(root: string): { branches: string[]; guessed: boolean } {
  // The whole name: the short one changes when a tag is called origin/<branch> as well.
  const head = git(root, "symbolic-ref", "refs/remotes/origin/HEAD");
  const branch = head.replace(/^refs\/remotes\/origin\//, "");
  return {
    branches: [...new Set([...ALWAYS, ...(branch ? [branch] : [])])],
    guessed: !branch && git(root, "remote").split(/\r?\n/).includes("origin"),
  };
}

/** Pushes that don't say which branch: git decides, and it may be a protected one. */
const UNNAMED = [
  "",
  ...["origin", "upstream", "-q", "--quiet", "-u", "--no-verify", "--follow-tags"].map(
    (w) => ` ${w}`,
  ),
  " * origin",
  " * upstream",
  " * HEAD",
  " * HEAD *",
  // Only the shell knows what will stand here.
  " *$*",
  " *`*",
];

const FORCED = [
  " +*",
  " * +*",
  " --force*",
  " * --force*",
  " -f*",
  " * -f*",
  " *--all*",
  " *--branches*",
  " *--mirror*",
];

/** `main` but not `maintenance`: a name ends at a space, a quote or the end. */
const naming = (branch: string): string[] => [
  ...[branch, `"${branch}"`, `'${branch}'`].flatMap((name) => [` * ${name}`, ` * ${name} *`]),
  ...[":", "heads/"].flatMap((before) =>
    ["", " *", '"*', "'*"].map((end) => ` *${before}${branch}${end}`),
  ),
];

export function pushDenials(branches: string[]): string[] {
  const endings = [...UNNAMED, ...FORCED, ...branches.flatMap(naming)];
  // `git -C <folder> push` and `git -c <setting> push` are pushes too.
  const commands = ["git push", "git -* push"].flatMap((start) =>
    endings.map((end) => start + end),
  );
  return ["Bash", "PowerShell"].flatMap((shell) =>
    [...commands, "gh pr merge*"].map((command) => `${shell}(${command})`),
  );
}

/** Returns the path of a settings file with the rules for these branches. */
export function writePushRules(home: string, branches: string[]): string {
  const text = JSON.stringify({ permissions: { deny: pushDenials(branches) } }, null, 2) + "\n";
  // Named by what it says, so windows on different repositories don't undo each other's.
  const name = createHash("sha256").update(text).digest("hex").slice(0, 12);
  const path = join(home, ".tower", "claude", `push-rules-${name}.json`);
  if (!existsSync(path)) writeWhole(path, text);
  return path;
}
