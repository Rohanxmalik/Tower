import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";

/** `~/.tower/config.json`: what this person chose per folder, and their tokens. No
 * repository has a say in any of it. */

export const MODES = ["manual", "accept-edits", "auto", "bypass"] as const;
export type Mode = (typeof MODES)[number];

const Folder = z
  .object({
    mode: z.enum(MODES).optional(),
    url: z.string().optional(),
    repo: z.string().optional(),
    trusted: z.string().optional(),
  })
  .passthrough();

const UserConfig = z
  .object({
    folders: z.record(Folder).default({}),
    tokens: z.record(z.string()).default({}),
  })
  .passthrough();

export interface FolderSettings {
  mode?: Mode;
  url?: string;
  /** The first commit of the repository the mode was chosen for. */
  repo?: string;
  /** The way of starting Tower in .mcp.json that this person has looked at and accepted. */
  trusted?: string;
}
export interface UserConfig {
  folders: Record<string, FolderSettings>;
  tokens: Record<string, string>;
}

export function homeDir(home?: string, env: NodeJS.ProcessEnv = process.env): string {
  return home ?? (env.TOWER_HOME || homedir());
}

export const configPath = (home: string): string => join(home, ".tower", "config.json");

const empty = (): UserConfig => ({ folders: {}, tokens: {} });

const pause = (ms: number): void =>
  void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const codeOf = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code;

/** Windows refuses for a moment while another process has the file open, or deletes it. */
const isPassing = (err: unknown): boolean =>
  process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(codeOf(err) ?? "");

function patiently<T>(fn: () => T, ms = 1_000): T {
  const giveUp = Date.now() + ms;
  for (;;) {
    try {
      return fn();
    } catch (err) {
      if (!isPassing(err) || Date.now() > giveUp) throw err;
      pause(10);
    }
  }
}

/** `broken` means there is a file we can't read: use the defaults and leave it alone. */
export function readUserConfig(home: string): { config: UserConfig; broken: boolean } {
  let text: string;
  try {
    text = patiently(() => readFileSync(configPath(home), "utf8"));
  } catch (err) {
    return { config: empty(), broken: codeOf(err) !== "ENOENT" };
  }
  try {
    const config = UserConfig.parse(JSON.parse(text.replace(/^\uFEFF/, "")));
    return { config, broken: false };
  } catch {
    return { config: empty(), broken: true };
  }
}

/** Written next to the file and renamed over it, so a crash can't leave half a file. */
export function writeWhole(path: string, text: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, text, { mode, flag: "wx" });
    patiently(() => renameSync(temp, path));
  } finally {
    rmSync(temp, { force: true });
  }
}

const LOCK_WAIT_MS = 3_000;
/** Nobody holds it for more than a moment, so one this old was left by a crash. */
const LOCK_STALE_MS = 10_000;

/** Either way: the clock may have been set back since. */
function isLeftBehind(lock: string): boolean {
  const since = statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
  return since !== undefined && Math.abs(Date.now() - since) > LOCK_STALE_MS;
}

function withLock<T>(path: string, fn: () => T): T {
  const lock = `${path}.lock`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const giveUp = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
      break;
    } catch (err) {
      if ((codeOf(err) !== "EEXIST" && !isPassing(err)) || Date.now() > giveUp) throw err;
      if (isLeftBehind(lock)) patiently(() => rmSync(lock, { force: true }));
      else pause(20);
    }
  }
  try {
    return fn();
  } finally {
    patiently(() => rmSync(lock, { force: true }));
  }
}

/**
 * Change the file as it is now, not as it was when somebody started answering a question:
 * another window may have lowered a mode or saved a token since. A broken file is left
 * alone, and then this returns false.
 */
export function updateUserConfig(home: string, change: (now: UserConfig) => UserConfig): boolean {
  const before = readUserConfig(home);
  if (before.broken) return false;
  if (JSON.stringify(change(before.config)) === JSON.stringify(before.config)) return true;
  const path = configPath(home);
  return withLock(path, () => {
    const { config, broken } = readUserConfig(home);
    if (broken) return false;
    writeWhole(path, JSON.stringify(change(config), null, 2) + "\n");
    return true;
  });
}

/** Windows doesn't tell upper from lower case. Both ways round, because there are letters
 * that only look the same one way, and those are different folders. */
function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  if (resolve(a) === resolve(b)) return true;
  const [x, y] = [resolve(a), resolve(b)];
  return (
    platform === "win32" &&
    x.toLowerCase() === y.toLowerCase() &&
    x.toUpperCase() === y.toUpperCase()
  );
}

/** A key that isn't a whole path would mean whatever folder one happens to be in. */
function folderKey(config: UserConfig, dir: string, platform: NodeJS.Platform): string {
  const known = Object.keys(config.folders).filter((key) => isAbsolute(key));
  return known.find((key) => samePath(key, dir, platform)) ?? resolve(dir);
}

export function folderSettings(
  config: UserConfig,
  dir: string,
  platform: NodeJS.Platform = process.platform,
): FolderSettings {
  return config.folders[folderKey(config, dir, platform)] ?? {};
}

export function withFolder(
  config: UserConfig,
  dir: string,
  patch: FolderSettings,
  platform: NodeJS.Platform = process.platform,
): UserConfig {
  const key = folderKey(config, dir, platform);
  const folders = { ...config.folders, [key]: { ...config.folders[key], ...patch } };
  return { ...config, folders };
}

/** The token saved for a server, so a window opened without `tower start` finds it. */
export function savedToken(
  url: string,
  opts: { home?: string; env?: NodeJS.ProcessEnv } = {},
): string | undefined {
  try {
    const { origin } = new URL(url);
    return readUserConfig(homeDir(opts.home, opts.env)).config.tokens[origin];
  } catch {
    return undefined;
  }
}
