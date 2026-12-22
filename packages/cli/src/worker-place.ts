import { existsSync, readdirSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { makeIgnoredFolder, wasWindowOpened } from "./open-windows.js";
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
  /** Somebody has opened a window here since, whether or not it is still open. What is theirs
   * and what is the agent's can no longer be told apart, so from then on nothing here may be
   * touched. */
  isShared(): boolean;
  /** The agent may have left its branch, whatever it was told: put its work back on it.
   * Returns what is wrong when that can't be done. */
  gather(): Promise<string | undefined>;
  /** It failed: put everything back as it was. Returns where to find what the agent had
   * changed, if anything. */
  discard(): Promise<string | undefined>;
  /** It is done, and committed if there was anything to commit. Returns where the checkout was
   * left, when that isn't where it was. */
  close(): Promise<string | undefined>;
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

/** Beside a task's branch, the commit it was started from. Goes away with the branch. */
const startNote = (branch: string): string => `branch.${branch}.towerstart`;

/**
 * Where a new task starts from: what is checked out, unless that is the branch of another
 * task. One may be running here, or was left here because somebody came in, and its work is
 * nothing the next one should build on.
 */
async function baseCommit(exec: Exec, cwd: string): Promise<string> {
  const git = (...args: string[]) => exec("git", args, { cwd });
  const noted = await git("config", "--get", startNote(await branchAt(exec, cwd)));
  const commit = noted.code === 0 ? noted.out.trim() : "HEAD";
  return (await git("rev-parse", commit)).out.trim();
}

const count = (n: number): string => `${n} commit${n === 1 ? "" : "s"}`;

/** What is to be known about the branches when a run starts, and what the agent did to them. */
async function watchBranches(exec: Exec, cwd: string, branch: string, start: string) {
  const git = (...args: string[]) => exec("git", args, { cwd });
  const list = await git("for-each-ref", "--format=%(refname:strip=2)", "refs/heads");
  const before = new Set(list.out.split(/\r?\n/).filter((name) => name && name !== branch));

  /** Commits it made itself. */
  const commits = async (): Promise<string | undefined> => {
    const made = Number((await git("rev-list", "--count", `${start}..HEAD`)).out.trim());
    if (!made) return undefined;
    const on = await branchAt(exec, cwd);
    return `It had made ${count(made)} itself, on ${on === "HEAD" ? "no branch" : `branch ${on}`}.`;
  };
  const gather = async (): Promise<string | undefined> => {
    const at = await branchAt(exec, cwd);
    if (at === branch) return undefined;
    const exists =
      (await git("rev-parse", "--verify", "--quiet", `refs/heads/${branch}`)).code === 0;
    const from = exists ? branch : start;
    const moved = (await git("rev-list", "--count", `${from}..HEAD`)).out.trim();
    const follows = (await git("merge-base", "--is-ancestor", from, "HEAD")).code === 0;
    // Its own branch, or none: the task's can simply be moved here. One that was there before
    // is somebody's, but if nothing was committed to it, what was changed can come along.
    if (follows && (!before.has(at) || moved === "0")) {
      await (exists && moved === "0" ? git("checkout", branch) : git("checkout", "-B", branch));
      if ((await branchAt(exec, cwd)) === branch) return undefined;
    }
    return (
      `the agent finished on ${at === "HEAD" ? "no branch" : `branch ${at}`} instead of ${branch}` +
      `${moved === "0" ? "" : `, and made ${count(Number(moved))} there`}. Nothing was added to ` +
      `that or pushed. Look at it before you push it yourself.`
    );
  };
  return { commits, gather };
}

const sentences = (...parts: (string | undefined)[]): string | undefined =>
  parts.filter(Boolean).join(" ") || undefined;

/** A new branch in the checkout, which has to be clean. */
export async function openHere(
  exec: Exec,
  cwd: string,
  base: string,
  label: string,
): Promise<Opened> {
  const root = checkoutRoot(cwd);
  const git = (...args: string[]) => exec("git", args, { cwd });
  const began = Date.now();
  const head = (await branchAt(exec, cwd)) || "main";
  const start = await baseCommit(exec, cwd);
  // Detached, "HEAD" would mean the task branch by the time we return: keep the commit.
  const orig = head === "HEAD" ? (await git("rev-parse", "HEAD")).out.trim() : head;
  const branch = await freeBranch(exec, cwd, base);
  const checkout = await git("checkout", "-b", branch, start);
  // A post-checkout hook that fails, like the one of Git LFS where that isn't installed,
  // makes git say it failed, when it has switched.
  if (checkout.code !== 0 && (await branchAt(exec, cwd)) !== branch) {
    // Carrying on would commit the run onto whatever branch the operator has checked out.
    return { problem: `could not create branch ${branch} — ${tail(checkout.out)}` };
  }
  await git("config", startNote(branch), start);
  const { commits, gather } = await watchBranches(exec, cwd, branch, start);
  const isShared = (): boolean => wasWindowOpened(root, began);
  const leftHere = async (): Promise<string> =>
    `This checkout was left as it is, on branch ${await branchAt(exec, cwd)}, because a window ` +
    `was opened in it meanwhile. The way back: git checkout ${orig}`;
  const back = async (): Promise<void> => void (await git("checkout", orig));
  return {
    cwd,
    branch,
    start,
    isShared,
    gather,
    async discard() {
      if (isShared()) return leftHere();
      await gather();
      const { clean, where } = await putAside(exec, cwd, label);
      const made = await commits();
      if (!clean) {
        const on = await branchAt(exec, cwd);
        return sentences(made, `What it had changed is still in this checkout, on branch ${on}.`);
      }
      await back();
      return sentences(made, where);
    },
    async close() {
      if (isShared()) return leftHere();
      await back();
      return undefined;
    },
    async abandon() {
      if (isShared()) return leftHere();
      await gather();
      const made = await commits();
      if (!(await isDirty(exec, cwd))) {
        await back();
        return sentences(made, `This checkout is back on ${orig}.`)!;
      }
      return sentences(
        made,
        `Its unfinished changes are in this checkout, on branch ${branch}. ` +
          `To go back: git stash -u, then git checkout ${orig}`,
      )!;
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

/** A working copy of its own, from what is committed now. The checkout isn't touched.
 *
 * `git worktree prune` is left alone: it would forget the person's own worktrees too, when
 * they are on a drive that isn't there right now. */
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
  const branch = await freeBranch(exec, root, base);
  const start = await baseCommit(exec, root);

  const name = branch.slice(branch.lastIndexOf("/") + 1);
  const taken = new Set(readdirSync(folder));
  let free = name;
  for (let n = 2; taken.has(free); n++) free = `${name}-${n}`;
  const path = join(folder, free);

  /** Whether it is gone. First the folder: while that is there, `git worktree remove` empties
   * what a link in it, say to the checkout's node_modules, points to. On Windows a file may
   * stay in use for a moment. */
  const remove = async (): Promise<boolean> => {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        rmSync(path, { recursive: true, force: true });
        await git("worktree", "remove", "--force", path);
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

  // Forced: git may still remember a copy of this name whose folder somebody deleted.
  const added = await git("worktree", "add", "--force", "-b", branch, path, start);
  // As above, a failing hook says nothing about the copy.
  if (added.code !== 0 && !(existsSync(path) && (await branchAt(exec, path)) === branch)) {
    await tidy();
    return { problem: `could not make a separate working copy — ${tail(added.out)}` };
  }
  await git("config", startNote(branch), start);
  const { commits, gather } = await watchBranches(exec, path, branch, start);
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
    gather,
    async discard() {
      await gather();
      const { clean, where } = await putAside(exec, path, label);
      const made = await commits();
      if (!clean) return sentences(made, `What it had changed is in ${path}`);
      return sentences(made, (await tidy()) ?? where);
    },
    async close() {
      await tidy();
      return undefined;
    },
    async abandon() {
      await gather();
      const made = await commits();
      if (await isDirty(exec, path)) {
        return sentences(made, `Its unfinished changes are in ${path}`)!;
      }
      return sentences(made, await tidy()) ?? "It had changed nothing yet.";
    },
  };
}
