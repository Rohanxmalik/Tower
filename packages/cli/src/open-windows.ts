import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkoutRoot } from "./programs.js";

/**
 * Who else is in a checkout. The server beside each editor window leaves
 * `.tower/windows/server-<pid>`, and `tower work` leaves `worker-<pid>-<session>`; both take
 * it away when they stop. A worker looks for them: somebody may be editing there, or another
 * task may be running, so it does its work elsewhere.
 */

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

/** Is this the mark of a process that still exists? */
export function isLiveMark(name: string, kind = "server|worker"): boolean {
  const pid = Number(new RegExp(`^(?:${kind})-(\\d+)(?:-|$)`).exec(name)?.[1]);
  return Number.isSafeInteger(pid) && pid > 0 && isAlive(pid);
}

/** Returns a function that takes the mark away. Never throws: a window works without. */
function mark(cwd: string, name: string, text = ""): () => void {
  const path = join(folderOf(cwd), name);
  try {
    makeIgnoredFolder(folderOf(cwd));
    writeFileSync(path, text);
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

/** When a window was last opened here. It stays when the window closes: what was typed there
 * doesn't go away with it. */
const OPENED = "opened";

export function markOpen(cwd: string, pid = process.pid): () => void {
  mark(cwd, OPENED, String(Date.now()));
  return mark(cwd, `server-${pid}`);
}

const workerMark = (sessionId: string, pid = process.pid): string =>
  `worker-${pid}-${sessionId.slice(0, 8)}`;

export const markWorking = (cwd: string, sessionId: string): (() => void) =>
  mark(cwd, workerMark(sessionId));

function marks(cwd: string): string[] {
  try {
    return readdirSync(folderOf(cwd));
  } catch {
    return []; // nobody has ever been here
  }
}

/** Is an editor window open here? */
export const isWindowOpen = (cwd: string): boolean =>
  marks(cwd).some((name) => isLiveMark(name, "server"));

/** Has one been opened here since then, even if it is closed again? */
export function wasWindowOpened(cwd: string, since: number): boolean {
  if (isWindowOpen(cwd)) return true;
  try {
    return Number(readFileSync(join(folderOf(cwd), OPENED), "utf8")) >= since;
  } catch {
    return false;
  }
}

/** Is any worker here but this one? */
export const isOtherWorkerHere = (cwd: string, sessionId: string): boolean =>
  marks(cwd).some((name) => name !== workerMark(sessionId) && isLiveMark(name, "worker"));
