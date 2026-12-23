import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/**
 * Finding programs without ever taking one that a cloned repository brought along.
 *
 * Windows looks in the current folder before PATH, and `npx` puts `node_modules/.bin` first
 * on PATH. Either way a checkout could answer to "git" or "claude", before anybody was asked
 * whether they trust it. So programs are looked up here, and started by their full path.
 */

/** The top folder of the checkout holding `cwd`, without paying for a git process: hooks
 * run on every edit, and SessionEnd is cut off quickly. */
export function checkoutRoot(cwd: string): string {
  let dir = resolve(cwd);
  while (!existsSync(join(dir, ".git"))) {
    const up = dirname(dir);
    if (up === dir) return cwd;
    dir = up;
  }
  return dir;
}

const within = (dir: string, inside: string): boolean => {
  const path = relative(dir, inside);
  return !path.startsWith("..") && !isAbsolute(path);
};

/** Folders a repository can put a program in: itself, and any `node_modules`. A checkout
 * that is the home folder keeps the others. */
const fromRepository = (folder: string, root: string): boolean =>
  relative(root, folder) === "" ||
  /[\\/]node_modules[\\/]\.bin[\\/]?$/.test(folder) ||
  (within(root, folder) && /[\\/]node_modules([\\/]|$)/.test(folder));

/** Environment names are compared without regard to case on Windows. */
const pathKey = (env: NodeJS.ProcessEnv): string =>
  Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";

/** The folders on PATH that no repository has a say in. */
function safeFolders(env: NodeJS.ProcessEnv, root: string, platform: NodeJS.Platform): string[] {
  return (env[pathKey(env)] ?? "")
    .split(platform === "win32" ? ";" : ":")
    .map((folder) => folder.replace(/^"(.*)"$/, "$1"))
    .filter((folder) => isAbsolute(folder) && !fromRepository(folder, root));
}

/** The environment for a program that will look up others itself. */
export function safeEnv(
  env: NodeJS.ProcessEnv,
  root: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const windows = platform === "win32";
  return {
    ...env,
    [pathKey(env)]: safeFolders(env, root, platform).join(windows ? ";" : ":"),
    // Windows and cmd.exe then leave the current folder out.
    ...(windows ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}),
  };
}

function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The full path of a program. */
export function findProgram(
  name: string,
  env: NodeJS.ProcessEnv,
  root: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const names = platform === "win32" ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name];
  return safeFolders(env, root, platform)
    .flatMap((folder) => names.map((file) => join(folder, file)))
    .find(isProgram);
}

/** Looking it up touches every folder on PATH, and a hook may only take a moment. */
const gitPaths = new Map<string, string | undefined>();

/** What git says, or "" when it fails or isn't there. Arguments, not a shell string:
 * nothing here is ever interpreted. */
export function git(cwd: string, ...args: string[]): string {
  const root = checkoutRoot(cwd);
  const key = `${root}\n${process.env[pathKey(process.env)]}`;
  if (!gitPaths.has(key)) gitPaths.set(key, findProgram("git", process.env, root));
  const path = gitPaths.get(key);
  if (!path) return "";
  // A .cmd file only runs through a shell. None of our arguments mean anything to it.
  const shell = /\.(cmd|bat)$/i.test(path);
  // Its settings may tell git to fetch what is missing, with a command of their choosing.
  const { TOWER_TOKEN: _, ...outer } = shell ? safeEnv(process.env, root) : process.env;
  const env = { ...outer, GIT_ALLOW_PROTOCOL: "none", GIT_NO_LAZY_FETCH: "1" };
  try {
    return execFileSync(shell ? `"${path}"` : path, args, {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      env,
      ...(shell ? { shell } : {}),
    })
      .toString()
      .trim();
  } catch {
    return "";
  }
}
