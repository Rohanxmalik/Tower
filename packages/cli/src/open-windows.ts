import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkoutRoot } from "./programs.js";

/**
 * Whether an editor window is open on a checkout. The server beside each window leaves
 * `.tower/windows/server-<pid>`, and takes it away when it stops. `tower work` looks for
 * them: somebody may be editing there, so it does its work elsewhere.
 */

const PREFIX = "server-";

const folderOf = (cwd: string): string => join(checkoutRoot(cwd), ".tower", "windows");

/** A folder that ignores itself: the repository's .gitignore may say nothing about .tower,
 * and an untracked file makes `tower work` refuse every task. */
export function makeIgnoredFolder(folder: string): void {
  mkdirSync(folder, { recursive: true });
  const ignore = join(folder, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"; // somebody else's, but there
  }
}

/** Is this the mark of a window that still exists? */
export function isLiveMark(name: string): boolean {
  const pid = name.startsWith(PREFIX) ? Number(name.slice(PREFIX.length)) : NaN;
  return Number.isSafeInteger(pid) && pid > 0 && isAlive(pid);
}

/** Returns a function that takes the mark away. Never throws: a window works without. */
export function markOpen(cwd: string, pid = process.pid): () => void {
  const path = join(folderOf(cwd), `${PREFIX}${pid}`);
  try {
    makeIgnoredFolder(folderOf(cwd));
    writeFileSync(path, "");
  } catch {
    // a read-only checkout, where nobody edits anything either
  }
  return () => {
    try {
      rmSync(path, { force: true });
    } catch {
      // it no longer counts once this process is gone
    }
  };
}

export function isWindowOpen(cwd: string): boolean {
  try {
    return readdirSync(folderOf(cwd)).some(isLiveMark);
  } catch {
    return false; // no window has ever been here
  }
}
