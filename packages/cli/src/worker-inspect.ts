import { existsSync, lstatSync } from "node:fs";
import { basename, join } from "node:path";
import type { Exec } from "./worker-exec.js";

/**
 * What state a folder is in, before and after an agent worked there. It may have left any:
 * without a repository, in the middle of a rebase, with a link to somebody's photos. So look
 * first, and add, stash, switch and delete only where that takes in nothing but its own work.
 */

/** The paths a git command lists with -z. */
async function paths(exec: Exec, cwd: string, args: string[]): Promise<string[]> {
  const { out } = await exec("git", args, { cwd, quiet: true });
  return out.split("\0").filter(Boolean);
}

/** What git was told to ignore, from the top. Whole folders end in a slash. */
export const ignoredIn = (exec: Exec, cwd: string): Promise<string[]> =>
  paths(exec, cwd, [
    ...["ls-files", "--others", "--ignored", "--exclude-standard", "--directory"],
    ...["--full-name", "-z", ":/"],
  ]);

/** Made again by whatever made them, so of no use to anybody. */
const CACHES = new Set([
  ...["node_modules", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".turbo"],
  ...[".next", ".eslintcache", ".DS_Store", "Thumbs.db"],
]);
export const isCache = (path: string): boolean =>
  /\.(pyc|tsbuildinfo)$/.test(path) || CACHES.has(basename(path));

/** Is it one of these, or inside one of these folders? */
export const isWithin = (path: string, list: readonly string[]): boolean =>
  list.some((one) => path === one || (one.endsWith("/") && path.startsWith(one)));

const topOf = async (exec: Exec, cwd: string): Promise<string> =>
  (await exec("git", ["rev-parse", "--show-toplevel"], { cwd, quiet: true })).out.trim();

/** Those of `theirs` that git would take now, as the agent has changed what is ignored. */
export async function exposed(
  exec: Exec,
  cwd: string,
  theirs: readonly string[],
): Promise<string[]> {
  if (theirs.length === 0) return [];
  const input = theirs.join("\0");
  const args = ["check-ignore", "-z", "--stdin"];
  const still = await exec("git", args, { cwd: await topOf(exec, cwd), input, quiet: true });
  const ignored = new Set(still.out.split("\0"));
  return theirs.filter((path) => !ignored.has(path));
}

/** The first few by name. */
export const some = (names: readonly string[]): string =>
  names.slice(0, 5).join(", ") + (names.length > 5 ? ` and ${names.length - 5} more` : "");

const gitDirOf = async (exec: Exec, cwd: string): Promise<string | undefined> => {
  const found = await exec("git", ["rev-parse", "--absolute-git-dir"], { cwd, quiet: true });
  return found.code === 0 ? found.out.trim() : undefined;
};

/** Which branch is checked out, or "HEAD" when none is. Not by its short name, which git
 * changes when there is a tag called the same. */
export const branchAt = async (exec: Exec, cwd: string): Promise<string> => {
  const at = await exec("git", ["symbolic-ref", "--quiet", "HEAD"], { cwd });
  return at.code === 0 ? at.out.trim().replace(/^refs\/heads\//, "") : "HEAD";
};

/** Beside a task's branch, the commit it was started from. Goes away with the branch. */
export const startNote = (branch: string): string => `branch.${branch}.towerstart`;

/** What git may be in the middle of: where it notes that, and how to make it forget, which
 * leaves the files and commits as they are. */
const HALF_DONE: [note: string, what: string, forget: string[]][] = [
  ["rebase-apply/applying", "git am", ["am", "--quit"]],
  ["rebase-apply", "rebase", ["rebase", "--quit"]],
  ["rebase-merge", "rebase", ["rebase", "--quit"]],
  ["sequencer", "cherry-pick", ["cherry-pick", "--quit"]],
  ["BISECT_LOG", "bisect", ["bisect", "reset", "HEAD"]],
];
/** These are finished by the next commit. */
const ONE_COMMIT_TO_GO = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"];

/** Make git forget what the agent has left half done. Returns what that was. */
export async function forgetHalfDone(exec: Exec, cwd: string): Promise<string | undefined> {
  const gitDir = await gitDirOf(exec, cwd);
  let found: string | undefined;
  for (const [note, what, forget] of gitDir ? HALF_DONE : []) {
    if (!existsSync(join(gitDir!, note))) continue;
    await exec("git", forget, { cwd });
    found ??= what;
  }
  return found;
}

/** Folders here that are links. Git for Windows takes what is behind one for part of the
 * repository, so that going back to another branch deletes it there. */
async function links(exec: Exec, cwd: string): Promise<string[]> {
  if (process.platform !== "win32") return []; // elsewhere it adds the link, and stops there
  const args = ["ls-files", "--cached", "--others", "--exclude-standard", "--full-name", "-z"];
  const folders = new Set<string>();
  for (const path of await paths(exec, cwd, [...args, ":/"])) {
    for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
      const folder = path.slice(0, end);
      if (folders.has(folder)) break;
      folders.add(folder);
    }
  }
  const top = await topOf(exec, cwd);
  return [...folders].filter((folder) => {
    const found = lstatSync(join(top, folder), { throwIfNoEntry: false });
    return found?.isSymbolicLink() ?? false;
  });
}

/** May a task be done in this checkout itself? Not when there is something in it that wouldn't
 * survive that, or that couldn't be told from what the agent does. */
export async function isPlain(exec: Exec, cwd: string): Promise<boolean> {
  const gitDir = await gitDirOf(exec, cwd);
  if (!gitDir) return false;
  const notes = [...HALF_DONE.map(([note]) => note), ...ONE_COMMIT_TO_GO];
  if (notes.some((note) => existsSync(join(gitDir, note)))) return false;
  // In small letters: files with `--assume-unchanged`. Edits in those are never shown, and
  // `git stash` throws them away.
  const tags = await exec("git", ["ls-files", "-v", ":/"], { cwd, quiet: true });
  if (tags.code !== 0 || /^[a-z] /m.test(tags.out)) return false;
  // Still on the branch of an earlier task, because something was wrong there. Leaving it could
  // take away files that its agent put in git.
  const note = startNote(await branchAt(exec, cwd));
  if ((await exec("git", ["config", "--get", note], { cwd })).code === 0) return false;
  return (await links(exec, cwd)).length === 0;
}

export interface Watch {
  /** What git ignored in the person's checkout before the run. It is theirs, whatever the
   * agent has made of .gitignore since, so it is never added. */
  theirs: readonly string[];
  /** Why nothing here may be touched, if that is so. */
  trouble(): Promise<string | undefined>;
  /** Files that are not in the result, as git ignores them or did so before. */
  leftOut(): Promise<string[]>;
}

/** Call it before the agent runs. `isCopy`: the folder was made for this task. */
export async function watch(
  exec: Exec,
  cwd: string,
  start: string,
  isCopy: boolean,
): Promise<Watch> {
  const gitDir = await gitDirOf(exec, cwd);
  const theirs = isCopy ? [] : await ignoredIn(exec, cwd);

  const look = async (): Promise<string | undefined> => {
    // Without a repository of its own, git goes looking for one further up. For a copy that is
    // the person's checkout.
    const known = await exec("git", ["cat-file", "-e", `${start}^{commit}`], { cwd });
    if (known.code !== 0 || (await gitDirOf(exec, cwd)) !== gitDir) {
      return (
        `the agent removed or replaced the git repository of ${isCopy ? "its working copy" : "this checkout"}, ` +
        `so nothing was touched there: ${cwd}`
      );
    }
    const linked = await links(exec, cwd);
    if (linked.length > 0) {
      return (
        `the agent made a link to a folder elsewhere (${some(linked)}), and git would treat ` +
        `what is in there as part of this repository. Nothing was touched. Remove the link ` +
        `before you use git in ${cwd}`
      );
    }
    if (theirs.length === 0) return undefined;
    const added = ["--name-only", "--no-renames", "--diff-filter=A", "-z"];
    const names = [
      ...(await paths(exec, cwd, ["diff", "--cached", ...added, start])),
      ...(await paths(exec, cwd, ["log", "--format=", ...added, `${start}..HEAD`])),
    ];
    const taken = [...new Set(names)].filter((name) => isWithin(name, theirs));
    if (taken.length === 0) return undefined;
    return (
      `the agent put files in git that were ignored before (${some(taken)}). Nothing was pushed, ` +
      `and this checkout was left as it is. Copy them somewhere else before you change branches: ` +
      `git will remove them from here`
    );
  };

  let looked: Promise<string | undefined> | undefined;
  return {
    theirs,
    // Once, right after the run: later on it is us who changed things.
    trouble: () => (looked ??= look()),
    async leftOut() {
      const ignored = (await ignoredIn(exec, cwd)).filter((path) => !isWithin(path, theirs));
      const top = await topOf(exec, cwd);
      const shown = (await exposed(exec, cwd, theirs)).filter((path) =>
        existsSync(join(top, path)),
      );
      return [...ignored, ...shown].filter((path) => !isCache(path) && !path.startsWith(".tower/"));
    },
  };
}
