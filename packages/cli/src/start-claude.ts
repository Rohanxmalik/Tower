import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import { TOOL_SCHEMAS } from "@tower/shared";
import { quoteArg } from "./start-print.js";
import type { Mode } from "./user-config.js";

/** What Claude Code is told, and how it is started. */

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

/** Or it would only learn that "git push" was denied, and try the next way to do it. */
const ABOUT_PUSHES =
  "Name the branch when you push: git push -u origin <your-branch>. Pushing to the default " +
  "branch, force pushes and merging pull requests are blocked here on purpose. Leave those to " +
  "a person, and don't look for another way.";

/** Claude acts by itself in these, so what it may push needs rules. */
export const isUnattended = (mode: Mode): boolean => mode === "auto" || mode === "bypass";

/** `pushRules` is the settings file with them. */
export function claudeArgs(mode: Mode, pushRules: string | undefined, rest: string[]): string[] {
  return [
    "--dangerously-load-development-channels",
    "server:tower",
    "--allowedTools",
    ...ALLOWED,
    ...(pushRules ? ["--settings", pushRules, "--append-system-prompt", ABOUT_PUSHES] : []),
    // Last of ours: the list above takes any number of values, and would take a prompt.
    "--permission-mode",
    PERMISSION_MODE[mode],
    ...rest,
  ];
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
