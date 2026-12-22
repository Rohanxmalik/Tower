import { basename } from "node:path";
import { normalizeRepoUrl, pickRootCommit } from "@tower/shared";
import { loadProjectId } from "./lib.js";
import { checkoutRoot, git } from "./programs.js";

export { checkoutRoot };

/** Which repository a command is talking about, as every server call must say it. */

/** Root-commit lookups shell out to git, so cache per (cwd, process). */
const repoIdCache = new Map<string, string | undefined>();

/**
 * The repository's root commit sha — identical across every clone, fork and mirror,
 * which is what lets a fork and its upstream share one coordination space.
 * `undefined` for shallow clones and non-repos; callers fall back to the remote URL.
 */
export function gitRepoId(cwd: string): string | undefined {
  if (repoIdCache.has(cwd)) return repoIdCache.get(cwd);
  // Nothing for a shallow clone, an empty repo, or no repo at all.
  const id = pickRootCommit(git(cwd, "rev-list", "--max-parents=0", "HEAD"));
  repoIdCache.set(cwd, id);
  return id;
}

/** Best-effort defaults so `tower send` can skip questions: agent id + repo from git. */
export function gitDefaults(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): {
  defaultFrom: string;
  defaultRepo: string;
  defaultRepoId?: string;
} {
  const origin = git(cwd, "config", "--get", "remote.origin.url");
  const repoId = gitRepoId(cwd);
  return {
    defaultFrom: env.TOWER_AGENT || git(cwd, "config", "user.name") || "dev",
    defaultRepo: origin ? normalizeRepoUrl(origin) : basename(cwd),
    ...(repoId ? { defaultRepoId: repoId } : {}),
  };
}

/**
 * The identity every server call must carry so a fork, a mirror and the upstream all
 * land in one coordination space. Resolution order matches `resolveRepoKey`:
 * an explicit flag, then `.tower/policy.yaml`'s projectId, then the git root commit.
 *
 * Every command that reaches the server sends this — a command that forgets it is
 * invisible to the ones that don't, which is the exact bug this release fixes.
 */
export function repoIdentity(
  cwd: string,
  args: { repoId?: string; projectId?: string } = {},
): { repoId?: string; projectId?: string } {
  const projectId = args.projectId ?? loadProjectId(cwd);
  const repoId = args.repoId ?? gitRepoId(cwd);
  return { ...(repoId ? { repoId } : {}), ...(projectId ? { projectId } : {}) };
}

/** True when `repo` names the checkout at `cwd`: its origin, in full or as `owner/name` or
 * `name` the way people type it, or its folder when there is no origin. */
function isThisRepo(cwd: string, repo: string): boolean {
  const origin = git(cwd, "config", "--get", "remote.origin.url");
  const wanted = normalizeRepoUrl(repo);
  if (origin) {
    const full = normalizeRepoUrl(origin);
    return full === wanted || full.endsWith(`/${wanted}`);
  }
  // The hooks name the top-level folder, `tower send` the current one.
  return [checkoutRoot(cwd), cwd].some((dir) => normalizeRepoUrl(basename(dir)) === wanted);
}

/**
 * {@link repoIdentity} for a command that may name some other repository. This checkout's
 * identity on another repo's row would file it where nobody in that repo looks. Ids the
 * caller passed are always kept.
 */
export function repoIdentityFor(
  cwd: string,
  repo: string | undefined,
  args: { repoId?: string; projectId?: string } = {},
): { repoId?: string; projectId?: string } {
  if (repo === undefined || isThisRepo(cwd, repo)) return repoIdentity(cwd, args);
  return {
    ...(args.repoId ? { repoId: args.repoId } : {}),
    ...(args.projectId ? { projectId: args.projectId } : {}),
  };
}
