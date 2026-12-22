import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { TOOL_SCHEMAS } from "@tower/shared";
import type { Mode } from "./user-config.js";

/** How Claude Code is found, what it is told, and how it is started. */

const PERMISSION_MODE: Record<Mode, string> = {
  manual: "default",
  "accept-edits": "acceptEdits",
  auto: "auto",
  bypass: "bypassPermissions",
};

/** Every Tower tool but `resolve_approval`: approving is for people. */
const ALLOWED = Object.keys(TOOL_SCHEMAS)
  .filter((tool) => tool !== "resolve_approval")
  .map((tool) => `mcp__tower__${tool}`);

/** A safety net, not a lock. Without a branch name git pushes whatever is checked out,
 * which may be a protected one, so those two forms are refused as well. */
function pushDenials(branches: string[]): string[] {
  const patterns = [
    "git push",
    "git push origin",
    "git push * HEAD",
    ...branches.flatMap((b) => [`git push * ${b}*`, `git push *:${b}*`]),
    "git push * +*",
    "git push --force*",
    "git push * --force*",
    "git push -f*",
    "git push * -f*",
    "git push *--all*",
    "git push *--mirror*",
  ];
  return ["Bash", "PowerShell"].flatMap((shell) => patterns.map((p) => `${shell}(${p})`));
}

export function claudeArgs(mode: Mode, branches: string[], rest: string[]): string[] {
  const unattended = mode === "auto" || mode === "bypass";
  return [
    "--dangerously-load-development-channels",
    "server:tower",
    "--allowedTools",
    ...ALLOWED,
    ...(unattended ? ["--disallowedTools", ...pushDenials(branches)] : []),
    // Last of ours: the lists above take any number of values, and would take a prompt.
    "--permission-mode",
    PERMISSION_MODE[mode],
    ...rest,
  ];
}

export function protectedBranches(root: string): string[] {
  let head = "";
  try {
    head = execFileSync("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
      cwd: root,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim()
      .replace(/^origin\//, "");
  } catch {
    // no remote, or no default branch recorded for it
  }
  return [...new Set(["main", "master", ...(head ? [head] : [])])];
}

/**
 * One argument, quoted for the shell that reads it. For cmd.exe the quotes stay paired
 * (`""` inside is one quote), so nothing in between is read as a command, and `%` is
 * split up so no variable is filled in. It holds through a .cmd file's `%*` too.
 */
export function quoteArg(arg: string, shell: "cmd" | "posix"): string {
  if (/^[\w.:/\\@=,+-]+$/.test(arg)) return arg;
  if (shell === "posix") return `'${arg.replace(/'/g, `'\\''`)}'`;
  if (/[\r\n]/.test(arg)) throw new Error("cmd.exe can't pass on an argument with a line break.");
  const inner = arg
    .replace(/(\\*)"/g, '$1$1""')
    .replace(/(\\+)$/, "$1$1")
    .replace(/%/g, "%%cd:~,%");
  return `"${inner}"`;
}

/** Environment names are compared without regard to case on Windows. */
function envValue(env: NodeJS.ProcessEnv, name: string): string {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return (key && env[key]) || "";
}

const within = (dir: string, inside: string): boolean => {
  const path = relative(dir, inside);
  return !path.startsWith("..") && !isAbsolute(path);
};

/** Folders a repository can put a program in: itself, and any `node_modules/.bin`, which
 * `npx` puts first on PATH. A checkout that is the home folder keeps the others. */
const fromRepository = (folder: string, root: string): boolean =>
  relative(root, folder) === "" ||
  /[\\/]node_modules[\\/]\.bin[\\/]?$/.test(folder) ||
  (within(root, folder) && /[\\/]node_modules([\\/]|$)/.test(folder));

function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The full path of `claude`. Left to itself cmd.exe looks in the current folder first,
 * so a cloned repository could bring its own. */
export function findClaude(
  env: NodeJS.ProcessEnv,
  root: string,
  platform: NodeJS.Platform,
): string | undefined {
  const windows = platform === "win32";
  const names = windows ? ["claude.exe", "claude.cmd", "claude.bat"] : ["claude"];
  return envValue(env, "PATH")
    .split(windows ? ";" : ":")
    .map((folder) => folder.replace(/^"(.*)"$/, "$1"))
    .filter((folder) => isAbsolute(folder) && !fromRepository(folder, root))
    .flatMap((folder) => names.map((name) => join(folder, name)))
    .find(isProgram);
}

export interface ClaudeProgram {
  path: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** A .cmd file only runs through a shell, and then the quoting is ours. */
function run(program: ClaudeProgram, args: string[], stdio: "inherit" | "pipe") {
  const options = { cwd: program.cwd, env: program.env, stdio };
  if (!/\.(cmd|bat)$/i.test(program.path)) return spawn(program.path, args, options);
  const line = [program.path, ...args].map((arg) => quoteArg(arg, "cmd")).join(" ");
  return spawn(line, { ...options, shell: true });
}

/** "2.1.355", or nothing when it won't say. */
export function claudeVersion(program: ClaudeProgram): Promise<string | undefined> {
  return new Promise((done) => {
    const child = run(program, ["--version"], "pipe");
    let out = "";
    const timer = setTimeout(() => {
      child.stdout?.destroy();
      child.kill();
      done(undefined);
    }, 15_000);
    const finish = (version: string | undefined): void => {
      clearTimeout(timer);
      done(version);
    };
    child.stdout?.on("data", (data) => (out += data));
    child.stdin?.end();
    child.on("error", () => finish(undefined));
    child.on("close", () => finish(/\d+\.\d+\.\d+/.exec(out)?.[0]));
  });
}

/** Start Claude Code in this terminal and end with its exit code. */
export async function startClaude(program: ClaudeProgram, args: string[]): Promise<number> {
  // Ctrl+C reaches both of us; it is Claude's to handle, and we must outlive it.
  const ignore = (): void => {};
  let child: ReturnType<typeof run> | undefined;
  const forward = (signal: NodeJS.Signals): void => void child?.kill(signal);
  process.on("SIGINT", ignore);
  process.on("SIGTERM", forward);
  process.on("SIGHUP", forward);
  try {
    const started = (child = run(program, args, "inherit"));
    return await new Promise<number>((done, fail) => {
      started.on("error", fail);
      started.on("close", (code, signal) =>
        done(code ?? 128 + (signal ? osConstants.signals[signal] : 0)),
      );
    });
  } finally {
    process.off("SIGINT", ignore);
    process.off("SIGTERM", forward);
    process.off("SIGHUP", forward);
  }
}
