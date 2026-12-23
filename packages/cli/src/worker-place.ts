import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { makeIgnoredFolder, wasWindowOpened } from "./open-windows.js";
import { checkoutRoot } from "./programs.js";
import type { Exec } from "./worker-exec.js";
import {
  branchAt,
  exposed,
  forgetHalfDone,
  ignoredIn,
  isBuilt,
  isCache,
  isWithin,
  shownAsNew,
  some,
  startNote,
  watch,
} from "./worker-inspect.js";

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
  /** Where git must not go looking for a repository from here: a copy that lost its own is
   * inside the person's. */
  ceiling?: string;
  /** What git ignored here before the run: the person's, so never to be added. */
  theirs: ReadonlySet<string>;
  /** Files that are not in the result, as git ignores them or did so before. */
  leftOut(): Promise<string[]>;
  /** What was put somewhere else in the repository meanwhile, if anything. */
  elsewhere(): Promise<string | undefined>;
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

const NOBODYS: ReadonlySet<string> = new Set();

/** Also true when `git status` itself fails: a tree we cannot read is not safe to run in.
 * `theirs` doesn't count. */
export async function isDirty(
  exec: Exec,
  cwd: string,
  theirs: ReadonlySet<string> = NOBODYS,
): Promise<boolean> {
  // Said out loud: git can be set to keep quiet about new files.
  const args = ["status", "--porcelain", "--untracked-files=normal"];
  const status = await exec("git", args, { cwd });
  if (status.code !== 0) return true;
  if (status.out.trim() === "" || theirs.size === 0) return status.out.trim() !== "";
  const each = ["status", "--porcelain", "--untracked-files=all", "--no-renames", "-z"];
  const all = await exec("git", each, { cwd, quiet: true });
  const left = all.out.split("\0").filter((entry) => entry && !isTheirs(entry, theirs));
  return all.code !== 0 || left.length > 0;
}

/** An entry of `git status`: a file of theirs that git doesn't have. */
const isTheirs = (entry: string, theirs: ReadonlySet<string>): boolean =>
  entry.startsWith("?? ") && isWithin(entry.slice(3), theirs);

/**
 * Remove files called `nul`, which an agent makes by writing `2>nul` in Git Bash. To Windows
 * that is no file but a device, so git can't read it, and then adds and stashes nothing at all.
 * Only this name: `aux.ts` and `con.md` give git the same trouble, and are real work.
 */
async function dropNulFiles(exec: Exec, cwd: string): Promise<void> {
  if (process.platform !== "win32") return;
  const args = ["ls-files", "--others", "--exclude-standard", "--full-name", "-z", ":/"];
  const top = (await exec("git", ["rev-parse", "--show-toplevel"], { cwd })).out.trim();
  for (const name of (await exec("git", args, { cwd })).out.split("\0")) {
    // By its long form, or Windows would delete from the device.
    if (/^nul$/i.test(basename(name))) rmSync(`\\\\?\\${resolve(top, name)}`, { force: true });
  }
}

/** Git compares each file with each of them, so with very many it would take forever. */
const MAX_LEFT_OUT = 2_000;

/** Stage everything but `theirs`. When this fails git has staged nothing at all, which isn't
 * the same as having had nothing to stage. */
export async function addAll(
  exec: Exec,
  cwd: string,
  theirs: ReadonlySet<string> = NOBODYS,
): ReturnType<Exec> {
  // Git won't hear of the ones that it ignores anyway.
  const shown = await exposed(exec, cwd, theirs);
  if (shown.length > MAX_LEFT_OUT) {
    const out = `it changed what git ignores, and ${shown.length} files that are not its own would go along.`;
    return { code: 1, out };
  }
  const not = shown.map((path) => `:(exclude,top,literal)${path}`);
  const add = async (): ReturnType<Exec> => {
    if (not.length === 0) return exec("git", ["add", "-A"], { cwd });
    // On stdin, as there may be more of them than fit on a command line.
    const input = [":/", ...not].join("\0");
    const args = ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"];
    return exec("git", args, { cwd, input });
  };
  let added = await add();
  if (added.code !== 0) {
    await dropNulFiles(exec, cwd);
    added = await add();
  }
  // It says all went well when there are folders that it can't read, as those with long names
  // on Windows, and has left them out.
  return /^warning: could not open directory/m.test(added.out) ? { ...added, code: 1 } : added;
}

/** Of what git ignores in a copy. */
const isWorthKeeping = (path: string): boolean => !isCache(path) && !isBuilt(path);

/** Repositories inside this one, of which git records no more than the commit they are at. */
interface InnerRepositories {
  /** Made by the agent: .gitmodules doesn't say where to get them. */
  unknown: string[];
  /** Submodules at another commit than at the start. */
  moved: string[];
  /** Those with something in them that exists nowhere but in this folder. */
  onlyHere: string[];
}

export async function innerRepositories(
  exec: Exec,
  cwd: string,
  start: string,
  isCopy = false,
): Promise<InnerRepositories> {
  const git = (...args: string[]) => exec("git", args, { cwd });
  const lines = (out: string): string[] => out.split(/\r?\n/).filter(Boolean);
  // Whatever git has been told to leave out.
  const all = ["--no-renames", "--ignore-submodules=none", "--no-abbrev"];
  const changed = lines((await git("diff", "--cached", "--raw", ...all, start)).out)
    .map((line) => /^:\d{6} 160000 \S+ \S+ \S+\t(.*)$/.exec(line)?.[1])
    .filter((path): path is string => path !== undefined);
  const top = (await git("rev-parse", "--show-toplevel")).out.trim();
  const file = join(top, ".gitmodules");
  const listed = existsSync(file)
    ? lines((await git("config", "--file", file, "--get-regexp", "\\.path$")).out).map((line) =>
        line.slice(line.indexOf(" ") + 1),
      )
    : [];

  const isOnlyHere = async (path: string): Promise<boolean> => {
    const inside = join(top, path);
    if (!existsSync(join(inside, ".git"))) return false; // never fetched
    const own = await exec("git", ["rev-list", "--count", "--all", "--not", "--remotes"], {
      cwd: inside,
    });
    if (own.out.trim() !== "0" || (await isDirty(exec, inside))) return true;
    // In a copy these are the agent's too.
    return isCopy && [...(await ignoredIn(exec, inside))].some(isWorthKeeping);
  };
  const paths = [...new Set([...changed, ...listed])];
  const kept = await Promise.all(paths.map(isOnlyHere));
  return {
    unknown: changed.filter((path) => !listed.includes(path)),
    moved: changed.filter((path) => listed.includes(path)),
    onlyHere: paths.filter((_, i) => kept[i]),
  };
}

const newestStash = async (exec: Exec, cwd: string): Promise<string> =>
  (await exec("git", ["rev-parse", "--verify", "--quiet", "refs/stash"], { cwd })).out.trim();

/** Put changes where they are in nobody's way and can be had back. */
export async function putAside(
  exec: Exec,
  cwd: string,
  label: string,
  theirs: ReadonlySet<string> = NOBODYS,
): Promise<{ clean: boolean; where?: string }> {
  if (!(await isDirty(exec, cwd, theirs))) return { clean: true };
  // First, because `git stash` skips a file that it can't read, and then deletes it.
  if ((await addAll(exec, cwd, theirs)).code !== 0) return { clean: false };
  const before = await newestStash(exec, cwd);
  // Whatever it says: it may fail when all is saved already, and it says it went well when there
  // was nothing it could take, such as changes that are inside another repository in this one.
  await exec("git", ["stash", "push", "-m", label], { cwd });
  const stashed = (await newestStash(exec, cwd)) !== before;
  return {
    clean: !(await isDirty(exec, cwd, theirs)),
    ...(stashed
      ? { where: `What it had changed is in git stash on the worker's computer, as "${label}".` }
      : {}),
  };
}

/** A retried task must not collide with the branch its earlier run left behind. */
async function freeBranch(exec: Exec, cwd: string, base: string): Promise<string> {
  // Bounded so a git that answers "exists" to everything cannot spin the worker forever;
  // the checkout that follows then reports the real problem.
  for (let attempt = 1; attempt < 100; attempt++) {
    const name = attempt === 1 ? base : `${base}-${attempt}`;
    // Nor with a tag: git push wouldn't know which of the two is meant.
    const refs = await exec("git", ["show-ref", `refs/heads/${name}`, `refs/tags/${name}`], {
      cwd,
    });
    if (refs.code !== 0) return name;
  }
  return base;
}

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
  const branches = async (): Promise<string[]> => {
    const list = await git("for-each-ref", "--format=%(refname:strip=2)", "refs/heads");
    return list.out.split(/\r?\n/).filter((name) => name && name !== branch);
  };
  const before = new Set(await branches());
  const stashBefore = await newestStash(exec, cwd);

  /** A branch made for commits that would otherwise be on none. */
  let astray: string | undefined;

  /** Commits it made itself. */
  const commits = async (): Promise<string | undefined> => {
    const made = Number((await git("rev-list", "--count", `${start}..HEAD`)).out.trim());
    if (!made) return undefined;
    const at = await branchAt(exec, cwd);
    const on = at === "HEAD" ? astray : at;
    return `It had made ${count(made)} itself, on ${on ? `branch ${on}` : "no branch"}.`;
  };
  const gather = async (): Promise<string | undefined> => {
    const halfDone = await forgetHalfDone(exec, cwd);
    const wrong = await toItsBranch();
    if (!halfDone) return wrong;
    const left = `the agent left a ${halfDone} half done, so nothing was pushed`;
    return wrong ? `${left}. Also, ${wrong}` : `${left}. Its commits are on branch ${branch}.`;
  };
  const toItsBranch = async (): Promise<string | undefined> => {
    const at = await branchAt(exec, cwd);
    if (at === branch) return undefined;
    const ref = `refs/heads/${branch}`;
    const exists = (await git("rev-parse", "--verify", "--quiet", ref)).code === 0;
    const from = exists ? ref : start;
    const moved = (await git("rev-list", "--count", `${from}..HEAD`)).out.trim();
    const follows = (await git("merge-base", "--is-ancestor", from, "HEAD")).code === 0;
    // Nothing was committed here: go back to the task's branch, and what was changed comes
    // along. Or it is its own branch, or none, and then the task's can be moved here. One that
    // was there before is somebody's, and what was committed to that stays there.
    if (moved === "0" && exists) await git("checkout", branch);
    else if (follows && (moved === "0" || !before.has(at))) await git("checkout", "-B", branch);
    if ((await branchAt(exec, cwd)) === branch) return undefined;
    const nowhere = ["rev-list", "--count", "HEAD", "--not", "--branches", "--tags", "--remotes"];
    if (at === "HEAD" && (await git(...nowhere)).out.trim() !== "0") {
      const free = await freeBranch(exec, cwd, `${branch}-astray`);
      if ((await git("branch", free, "HEAD")).code === 0) astray = free;
    }
    const on = at === "HEAD" ? `no branch${astray ? ` (now ${astray})` : ""}` : `branch ${at}`;
    return (
      `the agent finished on ${on} instead of ${branch}` +
      `${moved === "0" ? "" : `, and made ${count(Number(moved))} there`}. Nothing was added to ` +
      `that or pushed. Look at it before you push it yourself.`
    );
  };
  const elsewhere = async (): Promise<string | undefined> => {
    const tasks = (await git("config", "--get-regexp", "^branch\\..*\\.towerstart$")).out;
    const made = (await branches()).filter(
      (name) => !before.has(name) && !tasks.includes(`${startNote(name)} `),
    );
    const stashed = (await newestStash(exec, cwd)) !== stashBefore;
    const found = [
      ...(made.length > 0 ? [`branch ${some(made)}`] : []),
      ...(stashed ? ["something in git stash"] : []),
    ];
    return found.length > 0 ? `new on the worker's computer: ${found.join(", and ")}` : undefined;
  };
  return { commits, gather, elsewhere };
}

const sentences = (...parts: (string | undefined)[]): string | undefined =>
  parts.filter(Boolean).join(" ") || undefined;

/** A new branch in the checkout, which has to be clean and plain: see `whyNotHere`. */
export async function openHere(
  exec: Exec,
  cwd: string,
  base: string,
  label: string,
): Promise<Opened> {
  const root = checkoutRoot(cwd);
  const git = (...args: string[]) => exec("git", args, { cwd });
  const began = Date.now();
  const head = await branchAt(exec, cwd);
  const start = (await git("rev-parse", "HEAD")).out.trim();
  // Detached, "HEAD" would mean the task branch by the time we return: keep the commit.
  const orig = head === "HEAD" ? start : head;
  const branch = await freeBranch(exec, cwd, base);
  // Before switching: in a clean checkout, what git doesn't have now is what it ignores.
  const { theirs, trouble, mine, leftOut } = await watch(exec, cwd, start, false);
  const checkout = await git("checkout", "-b", branch, start);
  // A post-checkout hook that fails, like the one of Git LFS where that isn't installed,
  // makes git say it failed, when it has switched.
  if (checkout.code !== 0 && (await branchAt(exec, cwd)) !== branch) {
    // Carrying on would commit the run onto whatever branch the operator has checked out.
    return { problem: `could not create branch ${branch} — ${tail(checkout.out)}` };
  }
  await git("config", startNote(branch), start);
  const { commits, elsewhere, ...branches } = await watchBranches(exec, cwd, branch, start);
  /** Also looks what it made, as a commit that is refused takes its .gitignore away. */
  const gather = async (): Promise<string | undefined> => {
    const wrong = await branches.gather();
    await mine();
    return wrong;
  };
  const isShared = (): boolean => wasWindowOpened(root, began);
  const leftHere = async (): Promise<string> =>
    `This checkout was left as it is, on branch ${await branchAt(exec, cwd)}, because a window ` +
    `was opened in it meanwhile. The way back: git checkout ${orig}`;
  /** Returns what the person should know about where that leaves them. */
  const back = async (): Promise<string | undefined> => {
    const went = await git("checkout", orig);
    const at = await branchAt(exec, cwd);
    // As above: a failing hook doesn't mean that it hasn't switched.
    if (went.code === 0 || at === orig) {
      const moved = (await git("rev-parse", "HEAD")).out.trim() !== start;
      return moved ? `The agent moved your branch ${orig}. Look at it before you push.` : undefined;
    }
    return `This checkout is still on ${at}, because git won't go back to ${orig}: ${tail(went.out)}`;
  };
  const ignored = async (): Promise<ReadonlySet<string>> => new Set([...theirs, ...(await mine())]);
  /** What git shows here once the agent's changes are gone. */
  const strays = async (): Promise<string | undefined> => {
    const shown = await shownAsNew(exec, cwd, await mine());
    if (shown.length === 0) return undefined;
    return (
      `Files it made are still here: ${some(shown)}. The rule by which git ignores them is with ` +
      `its other changes, so here they show up as new.`
    );
  };
  const inTrouble = async (): Promise<string | undefined> => {
    const what = await trouble();
    if (!what) return undefined;
    const at = await branchAt(exec, cwd);
    const on = at === "HEAD" ? "" : ` This checkout is on branch ${at}. Before, it was on ${orig}.`;
    return `${what}.${on}`;
  };
  /** Why everything has to stay as it is, if so. */
  const keepOff = async (): Promise<string | undefined> =>
    (await inTrouble()) ?? (isShared() ? leftHere() : undefined);
  return {
    cwd,
    branch,
    start,
    theirs,
    leftOut,
    elsewhere,
    isShared,
    async gather() {
      return (await inTrouble()) ?? gather();
    },
    async discard() {
      const off = await keepOff();
      if (off) return off;
      await gather();
      const { clean, where } = await putAside(exec, cwd, label, await ignored());
      const made = await commits();
      if (!clean) {
        const on = await branchAt(exec, cwd);
        const still = `What it had changed is still in this checkout, on branch ${on}.`;
        return sentences(made, where, still);
      }
      return sentences(made, where, await back(), await strays());
    },
    async close() {
      return (await keepOff()) ?? sentences(await back(), await strays());
    },
    async abandon() {
      const off = await keepOff();
      if (off) return off;
      await gather();
      const made = await commits();
      if (!(await isDirty(exec, cwd, await ignored()))) {
        const went = (await back()) ?? `This checkout is back on ${orig}.`;
        return sentences(made, went, await strays())!;
      }
      const shown = await exposed(exec, cwd, theirs);
      return sentences(
        made,
        `Its unfinished changes are in this checkout, on branch ${branch}.`,
        shown.length === 0
          ? `To go back: git add -A, git stash, then git checkout ${orig}`
          : `They change what git ignores, and now it sees files of yours: ${some(shown)}. So ` +
              `don't add everything. Undo that change first, then: git checkout ${orig}`,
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
  /** A copy that is kept should not fill the disk with what can be made again. */
  const dropCaches = async (): Promise<void> => {
    for (const name of await mine()) {
      if (!isCache(name)) continue;
      try {
        rmSync(join(path, name), { recursive: true, force: true });
      } catch {
        // in use: then it stays
      }
    }
  };
  /** A branch with nothing on it is of no use to anybody. */
  const dropEmptyBranch = async (): Promise<void> => {
    const end = (await git("rev-parse", `refs/heads/${branch}`)).out.trim();
    if (end === start) await git("branch", "-D", branch);
  };
  /** Take the copy away, unless there is something in it that is nowhere else. */
  const tidy = async (): Promise<string | undefined> => {
    if (existsSync(path)) {
      const { unknown, onlyHere } = await innerRepositories(exec, path, start, true);
      const files = (await leftOut()).filter(isWorthKeeping);
      const kept = [...new Set([...unknown, ...onlyHere, ...files])];
      const isUnsaved = await isDirty(exec, path, await mine());
      if (kept.length > 0 || isUnsaved) {
        await dropCaches();
        // Or nobody could check out its branch, or delete it, as long as the copy is there.
        if (!isUnsaved) {
          await exec("git", ["checkout", "--detach"], { cwd: path });
          await dropEmptyBranch();
        }
        return kept.length > 0
          ? `Its working copy is kept, because of what is in ${some(kept)}: ${path}`
          : `Its working copy still holds changes: ${path}`;
      }
    }
    if (!(await remove())) return `Its working copy could not be removed: ${path}`;
    await dropEmptyBranch();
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
  const { commits, elsewhere, ...branches } = await watchBranches(exec, path, branch, start);
  const { theirs, trouble, mine, settle, leftOut } = await watch(exec, path, start, true);
  /** As in the checkout. */
  const gather = async (): Promise<string | undefined> => {
    await settle();
    const wrong = await branches.gather();
    await mine();
    return wrong;
  };
  /** Why everything has to stay as it is, if so. What it committed is in the person's
   * repository, whatever became of the copy. */
  const keepOff = async (): Promise<string | undefined> => {
    const off = await trouble();
    if (!off) return undefined;
    const range = `${start}..refs/heads/${branch}`;
    const made = Number((await git("rev-list", "--count", range)).out.trim());
    return `${off}.${made ? ` It had made ${count(made)} itself, on branch ${branch}.` : ""}`;
  };
  const inside = join(path, relative(root, cwd));
  const missing = existsSync(join(root, "node_modules")) && !existsSync(join(path, "node_modules"));
  const notes = [
    ...((await isDirty(exec, root))
      ? ["worked from the last commit, without changes in the checkout that are not committed"]
      : []),
    ...(missing
      ? ["worked in a separate copy without node_modules, so tests may not run there"]
      : []),
  ];
  return {
    cwd: existsSync(inside) ? inside : path, // a folder that was never committed isn't there
    branch,
    start,
    ceiling: dirname(path),
    theirs,
    leftOut,
    elsewhere,
    isShared: () => false,
    ...(notes.length > 0 ? { note: notes.join(", and ") } : {}),
    async gather() {
      return (await keepOff()) ?? gather();
    },
    async discard() {
      const off = await keepOff();
      if (off) return off;
      await gather();
      const { clean, where } = await putAside(exec, path, label, await mine());
      const made = await commits();
      if (!clean) return sentences(made, where, `What it had changed is in ${path}`);
      return sentences(made, where, await tidy());
    },
    async close() {
      return (await keepOff()) ?? tidy();
    },
    async abandon() {
      const off = await keepOff();
      if (off) return off;
      await gather();
      const made = await commits();
      if (await isDirty(exec, path)) {
        return sentences(made, `Its unfinished changes are in ${path}`)!;
      }
      return sentences(made, await tidy()) ?? "It had changed nothing yet.";
    },
  };
}
