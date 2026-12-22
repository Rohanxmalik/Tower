import { existsSync, readdirSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { isWindowOpen, makeIgnoredFolder } from "./open-windows.js";
import { checkoutRoot } from "./programs.js";
import type { Exec } from "./worker-exec.js";

/** Where a task is worked on: on a branch in the checkout itself, or in a working copy of
 * its own when somebody else may be busy in the checkout. */

export interface Place {
  /** Where the agent runs. */
  cwd: string;
  branch: string;
  /** The commit it started from. */
  start: string;
  /** Something the agent and the person who gets the result should know. */
  note?: string;
  /** Somebody has opened a window here since. What is theirs and what is the agent's can no
   * longer be told apart, so from then on nothing here may be touched. */
  isShared(): boolean;
  /** It failed: put everything back as it was. Returns where to find what the agent had
   * changed, if anything. */
  discard(): Promise<string | undefined>;
  /** It is done, and committed if there was anything to commit. */
  close(): Promise<void>;
  /** Stopped in the middle. Nothing is touched: returns where to find it. */
  abandon(): Promise<string>;
}

export type Opened = Place | { problem: string };

const TAIL_CHARS = 2000;
export const tail = (s: string): string => s.slice(-TAIL_CHARS).trim();

/** Also true when `git status` itself fails: a tree we cannot read is not safe to run in. */
export async function isDirty(exec: Exec, cwd: string): Promise<boolean> {
  const status = await exec("git", ["status", "--porcelain"], { cwd });
  return status.code !== 0 || status.out.trim() !== "";
}

/** Put changes where they are in nobody's way and can be had back. */
export async function putAside(
  exec: Exec,
  cwd: string,
  label: string,
): Promise<{ clean: boolean; where?: string }> {
  if (!(await isDirty(exec, cwd))) return { clean: true };
  const args = ["stash", "push", "--include-untracked", "-m", label];
  if ((await exec("git", args, { cwd })).code !== 0) return { clean: false };
  return { clean: true, where: `What it had changed is in git stash, as "${label}".` };
}

/** A retried task must not collide with the branch its earlier run left behind. */
async function freeBranch(exec: Exec, cwd: string, base: string): Promise<string> {
  // Bounded so a git that answers "exists" to everything cannot spin the worker forever;
  // the checkout that follows then reports the real problem.
  for (let attempt = 1; attempt < 100; attempt++) {
    const name = attempt === 1 ? base : `${base}-${attempt}`;
    const ref = ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`];
    if ((await exec("git", ref, { cwd })).code !== 0) return name;
  }
  return base;
}

/** Which branch is checked out, or "HEAD" when none is. */
const branchAt = async (exec: Exec, cwd: string): Promise<string> =>
  (await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd })).out.trim();

/** A new branch in the checkout, which has to be clean. */
export async function openHere(
  exec: Exec,
  cwd: string,
  base: string,
  label: string,
): Promise<Opened> {
  const root = checkoutRoot(cwd);
  const git = (...args: string[]) => exec("git", args, { cwd });
  const head = (await branchAt(exec, cwd)) || "main";
  const start = (await git("rev-parse", "HEAD")).out.trim();
  // Detached, "HEAD" would mean the task branch by the time we return: keep the commit.
  const orig = head === "HEAD" ? start : head;
  const branch = await freeBranch(exec, cwd, base);
  const checkout = await git("checkout", "-b", branch);
  // A post-checkout hook that fails, like the one of Git LFS where that isn't installed,
  // makes git say it failed, when it has switched.
  if (checkout.code !== 0 && (await branchAt(exec, cwd)) !== branch) {
    // Carrying on would commit the run onto whatever branch the operator has checked out.
    return { problem: `could not create branch ${branch} — ${tail(checkout.out)}` };
  }
  const isShared = (): boolean => isWindowOpen(root);
  const leftHere =
    `This checkout was left as it is, on branch ${branch}, because a window was opened in it ` +
    `meanwhile. The way back: git checkout ${orig}`;
  const back = async (): Promise<void> => void (await git("checkout", orig));
  return {
    cwd,
    branch,
    start,
    isShared,
    async discard() {
      if (isShared()) return leftHere;
      const { clean, where } = await putAside(exec, cwd, label);
      if (!clean) return `What it had changed is still in this checkout, on branch ${branch}.`;
      await back();
      return where;
    },
    async close() {
      if (!isShared()) await back();
    },
    async abandon() {
      if (isShared()) return leftHere;
      if (!(await isDirty(exec, cwd))) {
        await back();
        return `This checkout is back on ${orig}.`;
      }
      return `Its unfinished changes are in this checkout, on branch ${branch}. To go back: git stash -u, then git checkout ${orig}`;
    },
  };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const copiesOf = (root: string): string => join(root, ".tower", "worktrees");

/** Working copies an earlier worker left, because it was killed or couldn't remove them. */
export function leftCopies(cwd: string): string[] {
  const folder = copiesOf(checkoutRoot(cwd));
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(folder, entry.name));
  } catch {
    return [];
  }
}

/** A working copy of its own, from what is committed now. The checkout isn't touched. */
export async function openApart(
  exec: Exec,
  cwd: string,
  base: string,
  label: string,
): Promise<Opened> {
  const root = checkoutRoot(cwd);
  const git = (...args: string[]) => exec("git", args, { cwd: root });
  const folder = copiesOf(root);
  makeIgnoredFolder(folder);
  await git("worktree", "prune");
  const branch = await freeBranch(exec, root, base);
  const start = (await git("rev-parse", "HEAD")).out.trim();

  const name = branch.slice(branch.lastIndexOf("/") + 1);
  const taken = new Set(readdirSync(folder));
  let free = name;
  for (let n = 2; taken.has(free); n++) free = `${name}-${n}`;
  const path = join(folder, free);

  /** Whether it is gone. Not `git worktree remove`: that empties what a link in it, say to
   * the checkout's node_modules, points to. On Windows a file may stay in use for a moment. */
  const remove = async (): Promise<boolean> => {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        rmSync(path, { recursive: true, force: true });
        await git("worktree", "prune");
        return true;
      } catch {
        await pause(300);
      }
    }
    return false;
  };
  const tidy = async (): Promise<string | undefined> => {
    if (!(await remove())) return `Its working copy could not be removed: ${path}`;
    // A branch with nothing on it is of no use to anybody.
    const end = (await git("rev-parse", branch)).out.trim();
    if (end === start) await git("branch", "-D", branch);
    return undefined;
  };

  const added = await git("worktree", "add", "-b", branch, path, "HEAD");
  // As above, a failing hook says nothing about the copy.
  if (added.code !== 0 && !(existsSync(path) && (await branchAt(exec, path)) === branch)) {
    await tidy();
    return { problem: `could not make a separate working copy — ${tail(added.out)}` };
  }
  const inside = join(path, relative(root, cwd));
  const missing = existsSync(join(root, "node_modules")) && !existsSync(join(path, "node_modules"));
  return {
    cwd: existsSync(inside) ? inside : path, // a folder that was never committed isn't there
    branch,
    start,
    isShared: () => false,
    ...(missing
      ? { note: "worked in a separate copy without node_modules, so tests may not run there" }
      : {}),
    async discard() {
      const { clean, where } = await putAside(exec, path, label);
      if (!clean) return `What it had changed is in ${path}`;
      return (await tidy()) ?? where;
    },
    close: async () => void (await tidy()),
    async abandon() {
      if (await isDirty(exec, path)) return `Its unfinished changes are in ${path}`;
      return (await tidy()) ?? "It had changed nothing yet.";
    },
  };
}
