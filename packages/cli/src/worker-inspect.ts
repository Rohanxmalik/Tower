import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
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

const topOf = async (exec: Exec, cwd: string): Promise<string> =>
  (await exec("git", ["rev-parse", "--show-toplevel"], { cwd, quiet: true })).out.trim();

/** Which of these git ignores. Folders without a slash at the end, or `logs/*` would count for
 * `logs` as well. */
async function ignoredOf(
  exec: Exec,
  cwd: string,
  names: readonly string[],
): Promise<ReadonlySet<string>> {
  if (names.length === 0) return new Set();
  const args = ["check-ignore", "-z", "--stdin"];
  const at = { cwd: await topOf(exec, cwd), input: names.join("\0"), quiet: true };
  const { code, out } = await exec("git", args, at);
  // 1 is "none of them". Without an answer, nobody knows what is whose.
  if (code > 1) throw new Error("git can't say which files it ignores");
  return new Set(out.split("\0").filter(Boolean));
}

/** What git was told to ignore, from the top: files, and folders as a whole. */
export async function ignoredIn(exec: Exec, cwd: string): Promise<ReadonlySet<string>> {
  const listed = await paths(exec, cwd, [
    ...["ls-files", "--others", "--ignored", "--exclude-standard", "--directory"],
    ...["--full-name", "-z", ":/"],
  ]);
  // Among them are the folders around those, and what else is in there is not ignored at all.
  return ignoredOf(
    exec,
    cwd,
    listed.map((path) => path.replace(/\/$/, "")),
  );
}

/** Those of `theirs` that git would take now, as the agent has changed what is ignored. */
export async function exposed(
  exec: Exec,
  cwd: string,
  theirs: ReadonlySet<string>,
): Promise<string[]> {
  const still = await ignoredOf(exec, cwd, [...theirs]);
  return [...theirs].filter((path) => !still.has(path));
}

const hasPart = (path: string, parts: ReadonlySet<string>): boolean =>
  path.split("/").some((part) => parts.has(part));

/** Made again by whatever made them, so of no use to anybody. */
const CACHES = new Set([
  ...["node_modules", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".turbo"],
  ...[".next", ".nuxt", ".svelte-kit", ".vite", ".parcel-cache", ".cache", ".gradle"],
  ...[".venv", ".tox", ".nox", ".eslintcache", ".DS_Store", "Thumbs.db"],
]);
export const isCache = (path: string): boolean =>
  /\.(pyc|tsbuildinfo)$|(^|\/)\.husky\/_(\/|$)/.test(path) || hasPart(path, CACHES);

/** Built from what is in the commit, or what the tests say about it. Worth a word, but not worth
 * keeping a copy for. */
const BUILT = new Set([
  ...["dist", "build", "target", "coverage", ".coverage", "htmlcov", ".nyc_output"],
  ...["playwright-report", "test-results"],
]);
export const isBuilt = (path: string): boolean =>
  /\.egg-info(\/|$)/.test(path) || hasPart(path, BUILT);

/** Which of these it is, or which of these folders it is in. */
function coveredBy(path: string, list: ReadonlySet<string>): string | undefined {
  if (list.has(path)) return path;
  for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
    if (list.has(path.slice(0, end))) return path.slice(0, end);
  }
  return undefined;
}
export const isWithin = (path: string, list: ReadonlySet<string>): boolean =>
  coveredBy(path, list) !== undefined;

/** Those that git shows as new files. */
export async function shownAsNew(
  exec: Exec,
  cwd: string,
  names: ReadonlySet<string>,
): Promise<string[]> {
  if (names.size === 0) return [];
  const args = ["ls-files", "--others", "--exclude-standard", "--full-name", "-z", ":/"];
  const found = (await paths(exec, cwd, args)).map((path) => coveredBy(path, names));
  return [...new Set(found)].filter((name) => name !== undefined);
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

/** Why a task can't be done in this checkout itself, if so: there is something in it that
 * wouldn't survive that, or that couldn't be told from what the agent does. */
export async function whyNotHere(exec: Exec, cwd: string): Promise<string | undefined> {
  const gitDir = await gitDirOf(exec, cwd);
  if (!gitDir) return "git finds no repository";
  const notes = [...HALF_DONE.map(([note]) => note), ...ONE_COMMIT_TO_GO];
  if (notes.some((note) => existsSync(join(gitDir, note)))) {
    return "git is in the middle of a merge, a rebase or the like";
  }
  // In small letters: files with `--assume-unchanged`. Edits in those are never shown, and
  // `git stash` throws them away.
  const tags = await exec("git", ["ls-files", "-v", ":/"], { cwd, quiet: true });
  if (tags.code !== 0 || /^[a-z] /m.test(tags.out)) {
    return "there are files that git was told to assume unchanged";
  }
  // Because something was wrong there. Leaving it could take away files that its agent put in
  // git.
  const note = startNote(await branchAt(exec, cwd));
  if ((await exec("git", ["config", "--get", note], { cwd })).code === 0) {
    return "it is still on the branch of an earlier task";
  }
  const linked = await links(exec, cwd);
  return linked.length > 0 ? `${some(linked)} is a link to a folder elsewhere` : undefined;
}

/** By which to tell whether these files were changed. Folders change whenever something in them
 * does. */
function stampsOf(top: string, names: ReadonlySet<string>): ReadonlyMap<string, string> {
  const found = [...names].flatMap((name): [string, string][] => {
    const file = lstatSync(join(top, name), { throwIfNoEntry: false });
    return file?.isFile() ? [[name, `${file.mtimeMs} ${file.size}`]] : [];
  });
  return new Map(found);
}
/** Very many are nobody's settings. */
const MAX_WATCHED = 2_000;

export interface Watch {
  /** What git ignored in the person's checkout before the run. It is theirs, whatever the
   * agent has made of .gitignore since, so it is never added. */
  theirs: ReadonlySet<string>;
  /** Why nothing here may be touched, if that is so. */
  trouble(): Promise<string | undefined>;
  /** Files the agent made that git ignored when it was done. By a rule of its own, maybe, and
   * then git shows them as soon as that is gone. */
  mine(): Promise<ReadonlySet<string>>;
  /** Have git overlook what it showed as changed before the agent began, unless the agent did
   * change that. For a copy only. */
  settle(): Promise<void>;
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
  const theirs = isCopy ? new Set<string>() : await ignoredIn(exec, cwd);
  const top = await topOf(exec, cwd);
  const watched = theirs.size > MAX_WATCHED ? new Set<string>() : theirs;
  const stamps = stampsOf(top, watched);
  // Files that were committed before somebody set up line endings or Git LFS for them look
  // changed in any fresh copy.
  const odd = new Set(isCopy ? await paths(exec, cwd, ["diff", "--name-only", "-z"]) : []);
  const oddStamps = stampsOf(top, odd);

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
    if (theirs.size === 0) return undefined;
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

  const overlook = async (): Promise<void> => {
    const now = stampsOf(top, odd);
    const same = [...odd].filter((path) => now.has(path) && now.get(path) === oddStamps.get(path));
    if (same.length === 0) return;
    const args = ["update-index", "--assume-unchanged", "-z", "--stdin"];
    await exec("git", args, { cwd: top, input: same.join("\0") });
  };
  const findMine = async (): Promise<ReadonlySet<string>> =>
    new Set([...(await ignoredIn(exec, cwd))].filter((path) => !isWithin(path, theirs)));

  // Each once, right after the run: later on it is us who changed things.
  let looked: Promise<string | undefined> | undefined;
  let found: Promise<ReadonlySet<string>> | undefined;
  let settled: Promise<void> | undefined;
  const mine = (): Promise<ReadonlySet<string>> => (found ??= findMine());
  return {
    theirs,
    trouble: () => (looked ??= look()),
    mine,
    settle: () => (settled ??= overlook()),
    async leftOut() {
      const shown = (await exposed(exec, cwd, theirs)).filter((path) =>
        existsSync(join(top, path)),
      );
      const now = stampsOf(top, watched);
      const edited = [...now.keys()].filter((path) => now.get(path) !== stamps.get(path));
      return [...new Set([...(await mine()), ...shown, ...edited])].filter(
        (path) => !isCache(path) && !path.startsWith(".tower/"),
      );
    },
  };
}
