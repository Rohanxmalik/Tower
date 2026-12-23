import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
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

const DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/**
 * Remove the files an agent makes by writing `2>nul` in Git Bash. To Windows that is the name
 * of a device, so git can't read such a file, and then adds and stashes nothing at all.
 */
export async function dropDeviceFiles(exec: Exec, cwd: string): Promise<void> {
  if (process.platform !== "win32") return;
  const args = ["ls-files", "--others", "--exclude-standard", "--full-name", "-z", ":/"];
  const top = (await exec("git", ["rev-parse", "--show-toplevel"], { cwd })).out.trim();
  for (const name of (await exec("git", args, { cwd })).out.split("\0")) {
    // By its long form, or Windows would delete from the device.
    if (DEVICE.test(basename(name))) rmSync(`\\\\?\\${resolve(top, name)}`, { force: true });
  }
}

export interface InnerRepository {
  path: string;
  /** .gitmodules says where to get it. */
  known: boolean;
  /** What is in it exists nowhere but in this folder. */
  onlyHere: boolean;
}

/**
 * Repositories that stand inside this one, and weren't there at the start or are at another
 * commit now. Git records which commit they are at, and nothing of what is in them.
 */
export async function innerRepositories(
  exec: Exec,
  cwd: string,
  start: string,
): Promise<InnerRepository[]> {
  const git = (...args: string[]) => exec("git", args, { cwd });
  const raw = await git("diff", "--cached", "--raw", "--no-abbrev", start);
  const paths = raw.out
    .split(/\r?\n/)
    .map((line) => /^:\d{6} 160000 \S+ \S+ \S+\t(.*)$/.exec(line)?.[1])
    .filter((path): path is string => path !== undefined);
  if (paths.length === 0) return [];

  const top = (await git("rev-parse", "--show-toplevel")).out.trim();
  const file = join(top, ".gitmodules");
  const modules = await git("config", "--file", file, "--get-regexp", "\\.path$");
  const listed = modules.out.split(/\r?\n/).map((line) => line.slice(line.indexOf(" ") + 1));
  return Promise.all(
    paths.map(async (path) => {
      const inside = join(top, path);
      const pushed = await exec("git", ["branch", "-r", "--contains", "HEAD"], { cwd: inside });
      const onlyHere = pushed.out.trim() === "" || (await isDirty(exec, inside));
      return { path, known: listed.includes(path), onlyHere };
    }),
  );
}

/** Put changes where they are in nobody's way and can be had back. */
export async function putAside(
  exec: Exec,
  cwd: string,
  label: string,
): Promise<{ clean: boolean; where?: string }> {
  if (!(await isDirty(exec, cwd))) return { clean: true };
  await dropDeviceFiles(exec, cwd);
  if (!(await isDirty(exec, cwd))) return { clean: true }; // that was all
  const args = ["stash", "push", "--include-untracked", "-m", label];
  if ((await exec("git", args, { cwd })).code !== 0) return { clean: false };
  const where = `What it had changed is in git stash, as "${label}".`;
  // Git doesn't stash a repository inside this one.
  return { clean: !(await isDirty(exec, cwd)), where };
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
    // Nothing was committed here: go back to the task's branch, and what was changed comes
    // along. Or it is its own branch, or none, and then the task's can be moved here. One that
    // was there before is somebody's, and what was committed to that stays there.
    if (moved === "0" && exists) await git("checkout", branch);
    else if (follows && (moved === "0" || !before.has(at))) await git("checkout", "-B", branch);
    if ((await branchAt(exec, cwd)) === branch) return undefined;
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
  /** Returns what keeps it from going back. */
  const back = async (): Promise<string | undefined> => {
    const went = await git("checkout", orig);
    const at = await branchAt(exec, cwd);
    // As above: a failing hook doesn't mean that it hasn't switched.
    if (went.code === 0 || at === orig) return undefined;
    return `This checkout is still on ${at}, because git won't go back to ${orig}: ${tail(went.out)}`;
  };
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
        const still = `What it had changed is still in this checkout, on branch ${on}.`;
        return sentences(made, where, still);
      }
      return sentences(made, where, await back());
    },
    async close() {
      if (isShared()) return leftHere();
      // A commit hook may have changed files once more, and then git wouldn't go back.
      const { where } = await putAside(exec, cwd, `${label} (left over)`);
      return sentences(where, await back());
    },
    async abandon() {
      if (isShared()) return leftHere();
      await gather();
      const made = await commits();
      if (!(await isDirty(exec, cwd))) {
        return sentences(made, (await back()) ?? `This checkout is back on ${orig}.`)!;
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
  /** Take the copy away, unless there is something in it that is nowhere else. */
  const tidy = async (): Promise<string | undefined> => {
    if (existsSync(path)) {
      const inner = (await innerRepositories(exec, path, start)).filter((repo) => repo.onlyHere);
      if (inner.length > 0) {
        const names = inner.map((repo) => repo.path).join(", ");
        return `Its working copy is kept, because of the repository in it (${names}): ${path}`;
      }
      if (await isDirty(exec, path)) return `Its working copy still holds changes: ${path}`;
    }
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
    await remove(); // nobody has worked in it yet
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
      if (!clean) return sentences(made, where, `What it had changed is in ${path}`);
      return sentences(made, where, await tidy());
    },
    async close() {
      const { where } = await putAside(exec, path, `${label} (left over)`);
      return sentences(where, await tidy());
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
