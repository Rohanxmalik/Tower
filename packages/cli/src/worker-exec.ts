import { execFile, spawn, type ChildProcess } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { checkoutRoot, findProgram, safeEnv } from "./programs.js";
import { quoteArg } from "./start-print.js";
import type { WorkerOptions } from "./worker.js";

/** Running git and the agent for `tower work`. */

export interface ExecOptions {
  cwd: string;
  timeoutMs?: number;
  input?: string;
  shell?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Aborting stops the program and everything it started. */
  signal?: AbortSignal;
  /** It may have to ask something at the terminal, as ssh does for a passphrase. On Linux and
   * macOS that only works in the terminal's own group, so then only it can be stopped, and not
   * what it started. */
  terminal?: boolean;
  /** For lists: all of it, however long, and without the warnings on stderr. */
  quiet?: boolean;
}

/** Shell-out contract; injectable so tests can fake runners and failures. */
export type Exec = (
  cmd: string,
  args: string[],
  opts: ExecOptions,
) => Promise<{ code: number; out: string; timedOut?: boolean }>;

const windows = process.platform === "win32";
/** Only the end is ever shown, and a chatty run must not fill the memory. */
const MAX_OUTPUT = 5_000_000;
/** Something it started may hold the pipes open after it is gone. */
const LINGER_MS = 2_000;

/** The direct child is often a shell. Stopping only that would orphan the actual agent,
 * which then goes on editing files. */
function killTree(child: ChildProcess, grouped: boolean): void {
  const { pid } = child;
  if (pid === undefined) return;
  if (windows) {
    const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
    execFile(join(system, "taskkill.exe"), ["/pid", String(pid), "/T", "/F"], () => {});
    return;
  }
  try {
    process.kill(grouped ? -pid : pid, "SIGKILL"); // its whole group: see `detached`
  } catch {
    // already gone
  }
}

/** Never throws: resolves to stdout and stderr together, the exit code, and timeouts. */
export const defaultExec: Exec = (cmd, args, opts) =>
  new Promise((resolve) => {
    const env = opts.env ?? process.env;
    // Never the repository's own git or gh, also when there is no other: Windows would find
    // that one by itself. A .cmd file can't be started without a shell.
    const found = isAbsolute(cmd) ? cmd : findProgram(cmd, env, checkoutRoot(opts.cwd));
    const program = opts.shell ? cmd : /\.(cmd|bat)$/i.test(found ?? "") ? undefined : found;
    const stoppable = opts.timeoutMs !== undefined || opts.signal !== undefined;
    const detached = !windows && stoppable && !opts.terminal;
    let child: ChildProcess;
    let out = "";
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    let lingering: NodeJS.Timeout | undefined;

    const finish = (code: number): void => {
      clearTimeout(timer);
      clearTimeout(lingering);
      opts.signal?.removeEventListener("abort", kill);
      resolve({ code, out, timedOut });
    };
    const kill = (): void => {
      killTree(child, detached);
      lingering ??= setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(1);
      }, LINGER_MS);
    };

    if (opts.signal?.aborted) return resolve({ code: 1, out });
    if (!program) return resolve({ code: 127, out: `${cmd} was not found` });
    try {
      child = spawn(program, args, {
        cwd: opts.cwd,
        env,
        // Agent CLIs (`claude`, `codex`) are .cmd shims on Windows; Node refuses to spawn
        // .cmd without a shell (CVE-2024-27980), so runners set shell:true. Their args are
        // all static — the untrusted prompt goes via stdin, never the command line.
        ...(opts.shell ? { shell: true } : {}),
        // cmd.exe needs verbatim args or Node's quoting breaks `/c <template>`.
        windowsVerbatimArguments: cmd === "cmd",
        // A group of its own, so all of it can be stopped.
        detached,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      return resolve({ code: 1, out: String(err) });
    }
    const collect = (data: Buffer | string): void => {
      out += String(data);
      if (!opts.quiet) out = out.slice(-MAX_OUTPUT);
    };
    child.stdout?.setEncoding("utf8").on("data", collect);
    child.stderr?.setEncoding("utf8").on("data", opts.quiet ? () => {} : collect);
    child.on("error", (err) => {
      collect(err.message);
      finish(1);
    });
    child.on("close", (code) => finish(code ?? 1));
    if (opts.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, opts.timeoutMs);
    }
    opts.signal?.addEventListener("abort", kill, { once: true });
    child.stdin?.on("error", () => {}); // it may exit before it has read everything
    child.stdin?.end(opts.input ?? "");
  });

export interface RunnerCmd {
  cmd: string;
  args: string[];
  /** Windows cmd.exe templates must be passed through unquoted. */
  verbatim?: boolean;
  /** Prompt to feed on stdin (keeps untrusted text off the command line). */
  input?: string;
  /** Run through a shell (needed for the `.cmd` agent shims on Windows). */
  shell?: boolean;
}

/** Edits only, or everything: with Claude's own check on each action, or with none. */
const PERMISSIONS = {
  acceptEdits: "--permission-mode acceptEdits",
  auto: "--permission-mode auto",
  bypass: "--dangerously-skip-permissions",
} as const;

export type PermissionMode = keyof typeof PERMISSIONS;
export const PERMISSION_MODES = Object.keys(PERMISSIONS) as PermissionMode[];

/** Whether Claude runs commands by itself, so that what it may push needs rules. */
export const needsPushRules = (opts: Pick<WorkerOptions, "runner" | "permissionMode">): boolean =>
  opts.runner === "claude" && (opts.permissionMode ?? "acceptEdits") !== "acceptEdits";

/** The headless command for each runner. `pushRules` is a settings file: see
 * push-rules.ts. Exported for tests and docs honesty. */
export function runnerCommand(
  opts: WorkerOptions,
  prompt: string,
  platform: NodeJS.Platform = process.platform,
  pushRules?: string,
): RunnerCmd {
  // claude/codex take the prompt on stdin, and run via the shell so the Windows `.cmd`
  // shim spawns (Node blocks bare .cmd execution). The whole invocation is one static
  // string (no args array → no DEP0190) and carries no untrusted text — the prompt is
  // piped on stdin, so there is nothing to escape or inject.
  if (opts.runner === "claude") {
    const rules = pushRules
      ? ` --settings ${quoteArg(pushRules, platform === "win32" ? "cmd" : "posix")}`
      : "";
    const cmd = `claude -p ${PERMISSIONS[opts.permissionMode ?? "acceptEdits"]}${rules}`;
    return { cmd, args: [], input: prompt, shell: true };
  }
  if (opts.runner === "codex") {
    return { cmd: "codex exec --full-auto -", args: [], input: prompt, shell: true };
  }
  // Custom commands run exactly as the operator wrote them (trusted, static) and get
  // the prompt on STDIN too. Task text is NEVER substituted into the shell string —
  // a `{{task}}`-style splice would let a task body break out of any quoting and run
  // arbitrary commands on the worker machine.
  const template = opts.cmdTemplate ?? "";
  return platform === "win32"
    ? { cmd: "cmd", args: ["/d", "/s", "/c", template], verbatim: true, input: prompt }
    : { cmd: "sh", args: ["-c", template], input: prompt };
}

/** The environment of a run. It isn't a window that could be woken, and it isn't the
 * session this worker may have been started from. */
export function runnerEnv(
  runner: WorkerOptions["runner"],
  root: string,
  from: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const { TOWER_CHANNEL_LIVE: _, CLAUDE_CODE_SESSION_ID: __, CLAUDE_PID: ___, ...rest } = from;
  // Tells the Tower server the agent starts that no person sits at this one: see editor.ts.
  const env = { ...rest, TOWER_RUN: "1" };
  // A custom command is the operator's own, and may well live in the repository.
  return runner === "cmd" ? env : safeEnv(env, root);
}
