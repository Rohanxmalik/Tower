import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const HOOKS = fileURLToPath(new URL("../../../hooks/", import.meta.url));
export const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
export const built = existsSync(CLI);

export const AUTH_TS = "export function verify(token: string): boolean {\n  return !!token;\n}\n";

/** A repo with its own git identity, so no test depends on this machine's. */
export function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "tower-id-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "bob@example.com");
  git("config", "user.name", "Bob Builder");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(dir, ".gitignore"), ".tower/\n");
  writeFileSync(join(dir, "auth.ts"), AUTH_TS);
  writeFileSync(join(dir, "other.ts"), "export function other(): void {}\n");
  git("add", "-A");
  git("commit", "-q", "-m", "root");
  return dir;
}

export function removeRepo(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

export interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Asynchronous on purpose: a test that hosts the server must keep its event loop free. */
export function runNode(
  args: string[],
  opts: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      env: { ...process.env, ...opts.env },
      timeout: 30_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input ?? "");
  });
}

/** A hook as Claude Code runs it, in the window whose process id is `pid`. Hooks give up after
 * a few seconds rather than keep anybody waiting, and on a busy computer they do. That says
 * nothing about the hook, so then it gets another try. */
export async function runHook(
  dir: string,
  hook: string,
  payload: object,
  pid = "4242",
  env: NodeJS.ProcessEnv = {},
): Promise<Run> {
  const run = () =>
    runNode([join(HOOKS, `${hook}.mjs`)], {
      cwd: dir,
      input: JSON.stringify({ cwd: dir, ...payload }),
      env: { CLAUDE_PID: pid, ...env },
    });
  let res = await run();
  for (let tries = 1; tries < 3 && res.stderr.includes("ETIMEDOUT"); tries++) res = await run();
  return res;
}
