import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { makeIgnoredFolder } from "./open-windows.js";
import { checkoutRoot } from "./programs.js";
import type { Exec } from "./worker-exec.js";

/** Where a task is worked on: on a branch in the checkout itself, or in a working copy of
 * its own when somebody may be editing in the checkout. */

export interface Place {
  /** Where the agent runs. */
  cwd: string;
  branch: string;
  /** Something the agent and the person who gets the result should know. */
  note?: string;
  /** It failed, or never started: put everything back as it was. */
  discard(): Promise<void>;
  /** It is done, and committed if there was anything to commit. */
  close(): Promise<void>;
  /** Stopped in the middle. Nothing is thrown away: returns where to find it. */
  abandon(): Promise<string>;
}

export type Opened = Place | { problem: string };

const TAIL_CHARS = 2000;
export const tail = (s: string): string => s.slice(-TAIL_CHARS).trim();

/** Also true when `git status` itself fails: a tree we cannot read is not safe to run in. */
export async function isDirty(exec: Exec, cwd: string): Promise<boolean> {
  return (await exec("git", ["status", "--porcelain"], { cwd })).out.trim() !== "";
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

/** A new branch in the checkout, which has to be clean. */
export async function openHere(exec: Exec, cwd: string, base: string): Promise<Opened> {
  const git = (...args: string[]) => exec("git", args, { cwd });
  const head = (await git("rev-parse", "--abbrev-ref", "HEAD")).out.trim() || "main";
  // Detached, "HEAD" would mean the task branch by the time we return: keep the commit.
  const orig = head === "HEAD" ? (await git("rev-parse", "HEAD")).out.trim() : head;
  const branch = await freeBranch(exec, cwd, base);
  const checkout = await git("checkout", "-b", branch);
  // Carrying on would commit the run onto whatever branch the operator has checked out.
  if (checkout.code !== 0) {
    return { problem: `could not create branch ${branch} — ${tail(checkout.out)}` };
  }
  const back = async (): Promise<void> => void (await git("checkout", orig));
  return {
    cwd,
    branch,
    async discard() {
      await git("reset", "--hard");
      await back();
    },
    close: back,
    async abandon() {
      if (!(await isDirty(exec, cwd))) {
        await back();
        return `This checkout is back on ${orig}.`;
      }
      return `Its unfinished changes are in this checkout, on branch ${branch}. To go back: git stash -u, then git checkout ${orig}`;
    },
  };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A working copy of its own, from what is committed now. The checkout isn't touched. */
export async function openApart(exec: Exec, cwd: string, base: string): Promise<Opened> {
  const root = checkoutRoot(cwd);
  const git = (...args: string[]) => exec("git", args, { cwd: root });
  const folder = join(root, ".tower", "worktrees");
  makeIgnoredFolder(folder);
  await git("worktree", "prune");
  const branch = await freeBranch(exec, root, base);
  const start = (await git("rev-parse", "HEAD")).out.trim();

  const name = branch.slice(branch.lastIndexOf("/") + 1);
  const taken = new Set(readdirSync(folder));
  let free = name;
  for (let n = 2; taken.has(free); n++) free = `${name}-${n}`;
  const path = join(folder, free);
  const added = await git("worktree", "add", "-b", branch, path, "HEAD");
  if (added.code !== 0) {
    return { problem: `could not make a separate working copy — ${tail(added.out)}` };
  }

  /** Whether it is gone. On Windows a file may stay in use for a moment. */
  const remove = async (): Promise<boolean> => {
    for (let attempt = 0; attempt < 5; attempt++) {
      if ((await git("worktree", "remove", "--force", path)).code === 0) return true;
      if (!existsSync(path)) return (await git("worktree", "prune")).code === 0;
      await pause(300);
    }
    return false;
  };
  const tidy = async (): Promise<void> => {
    if (!(await remove())) return;
    // A branch with nothing on it is of no use to anybody.
    const end = (await git("rev-parse", branch)).out.trim();
    if (end === start) await git("branch", "-D", branch);
  };
  const missing = existsSync(join(root, "node_modules")) && !existsSync(join(path, "node_modules"));
  return {
    cwd: join(path, relative(root, cwd)),
    branch,
    ...(missing
      ? { note: "worked in a separate copy without node_modules, so tests may not run there" }
      : {}),
    discard: tidy,
    close: tidy,
    async abandon() {
      if (await isDirty(exec, path)) return `Its unfinished changes are in ${path}`;
      await tidy();
      return "It had changed nothing yet.";
    },
  };
}
