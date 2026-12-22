import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";

/** `~/.tower/config.json`: what this person chose per folder, and their tokens. No
 * repository has a say in any of it. */

export const MODES = ["manual", "accept-edits", "auto", "bypass"] as const;
export type Mode = (typeof MODES)[number];

const Folder = z
  .object({ mode: z.enum(MODES).optional(), url: z.string().optional() })
  .passthrough();

const UserConfig = z
  .object({
    folders: z.record(Folder).default({}),
    tokens: z.record(z.string()).default({}),
  })
  .passthrough();

export type FolderSettings = { mode?: Mode; url?: string };
export interface UserConfig {
  folders: Record<string, FolderSettings>;
  tokens: Record<string, string>;
}

export function homeDir(home?: string, env: NodeJS.ProcessEnv = process.env): string {
  return home ?? (env.TOWER_HOME || homedir());
}

export const configPath = (home: string): string => join(home, ".tower", "config.json");

const empty = (): UserConfig => ({ folders: {}, tokens: {} });

/** `broken` means there is a file we can't read: use the defaults and leave it alone. */
export function readUserConfig(home: string): { config: UserConfig; broken: boolean } {
  let text: string;
  try {
    text = readFileSync(configPath(home), "utf8");
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
    return { config: empty(), broken: !missing };
  }
  try {
    const config = UserConfig.parse(JSON.parse(text.replace(/^\uFEFF/, "")));
    return { config, broken: false };
  } catch {
    return { config: empty(), broken: true };
  }
}

/** Written next to the file and renamed over it, so a crash can't leave half a file. */
export function writeUserConfig(home: string, config: UserConfig): void {
  const path = configPath(home);
  mkdirSync(join(home, ".tower"), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function folderKey(config: UserConfig, dir: string, platform: NodeJS.Platform): string {
  const same = (path: string): string =>
    platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
  return Object.keys(config.folders).find((key) => same(key) === same(dir)) ?? resolve(dir);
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
