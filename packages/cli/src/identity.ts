import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { resolveIdentity } from "@tower/shared";
import { towerDir } from "./lib.js";
import { checkoutRoot, gitDefaults, repoIdentity } from "./repo-identity.js";

/** Who is calling Tower from this machine, and about which repository. */
export interface Identity {
  agentId: string;
  legacyId?: string;
  personKey?: string;
  sessionId: string;
  repo: string;
  repoId?: string;
  projectId?: string;
}

/** Arguments, not a shell string: nothing here is ever interpreted. */
function git(cwd: string, ...args: string[]): string {
  try {
    return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch {
    return "";
  }
}

/** Name and email in one call. Where a key is set twice the last line is the one in force. */
function gitUser(cwd: string): { email: string; gitName: string } {
  const lines = git(cwd, "config", "--get-regexp", "^user\\.(name|email)$").split(/\r?\n/);
  const values = new Map(
    lines.map((line) => {
      const space = line.indexOf(" ");
      return [line.slice(0, space), line.slice(space + 1).trim()] as const;
    }),
  );
  return { email: values.get("user.email") ?? "", gitName: values.get("user.name") ?? "" };
}

/** Tells two people with one name apart without the email ever leaving the machine. */
const hashed = (email: string): string =>
  createHash("sha256").update(email.toLowerCase()).digest("hex").slice(0, 16);

/** The part of an identity that is about the person, not the repository. */
export function whoAt(
  cwd: string,
  runner: string,
  env: NodeJS.ProcessEnv = process.env,
): { agentId: string; legacyId?: string; personKey?: string } {
  const { email, gitName } = gitUser(cwd);
  const who = resolveIdentity({
    ...(env.TOWER_AGENT ? { towerAgent: env.TOWER_AGENT } : {}),
    ...(env.TOWER_USER ? { towerUser: env.TOWER_USER } : {}),
    ...(email ? { email } : {}),
    ...(gitName ? { gitName } : {}),
    runner,
  });
  return { ...who, ...(email ? { personKey: hashed(email) } : {}) };
}

export function localIdentity(
  cwd: string,
  opts: { runner: string; sessionId?: string; env?: NodeJS.ProcessEnv },
): Identity {
  const env = opts.env ?? process.env;
  return {
    ...whoAt(cwd, opts.runner, env),
    sessionId: opts.sessionId || env.CLAUDE_CODE_SESSION_ID || randomUUID(),
    repo: gitDefaults(cwd, env).defaultRepo,
    ...repoIdentity(cwd),
  };
}

/** A human at a terminal is a person, not one of their agents: "alice". */
export function personAt(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.TOWER_AGENT) return env.TOWER_AGENT;
  return whoAt(cwd, "cli", env).agentId.split("/")[0]!;
}

/**
 * The git name this caller went by before 0.13, when `agentId` is this machine's own
 * person or editor agent. Nobody else's id gets it: their mail is not ours to read.
 */
export function legacyNameFor(cwd: string, agentId: string): string | undefined {
  const me = whoAt(cwd, "claude");
  const mine = agentId === me.agentId || agentId === personAt(cwd);
  return mine && me.legacyId !== agentId ? me.legacyId : undefined;
}

/** A window file this old belongs to an editor that crashed. */
const STALE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** `.tower/windows/<pid>`, or nothing when the pid can't safely be a file name. */
function windowPath(cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const pid = env.CLAUDE_PID ?? "";
  if (!/^\d+$/.test(pid)) return undefined;
  // The top of the repo: a session may `cd` into a folder and must still be found.
  return join(towerDir(checkoutRoot(cwd)), "windows", pid);
}

/** Left by SessionEnd when `/resume` is about to start another conversation in the window. */
const resumeMark = (path: string): string => `${path}.resume`;

/** Tidying up may fail; the window still needs to know its name. */
function quietly(tidy: () => void): void {
  try {
    tidy();
  } catch {
    // tried again at the next start
  }
}

function removeStale(windows: string): void {
  for (const name of readdirSync(windows)) {
    if (name === ".gitignore") continue;
    const file = join(windows, name);
    if (Date.now() - statSync(file).mtimeMs > STALE_WINDOW_MS) rmSync(file, { force: true });
  }
}

/** The folder ignores itself: the repository's .gitignore may say nothing about .tower,
 * and an untracked file makes `tower work` refuse every task. */
function prepare(windows: string): void {
  mkdirSync(windows, { recursive: true });
  const ignore = join(windows, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
}

/** The id already remembered for this window, marked as still in use. */
function remembered(path: string): string {
  const id = readFileSync(path, "utf8").trim();
  quietly(() => utimesSync(path, new Date(), new Date()));
  return id;
}

/**
 * The session id this editor window goes by. Claude Code hands a window a new id after
 * `/clear` and `/resume` while its MCP server keeps the old one, so the window would
 * collide with itself. Its process id stays put: remember the first id seen for it.
 *
 * Never throws. Without the memory the hook's own id is used, which is only less exact.
 */
export function windowId(
  cwd: string,
  hook: { sessionId: string; source?: string },
  env: NodeJS.ProcessEnv = process.env,
): string {
  try {
    const path = windowPath(cwd, env);
    if (!path) return hook.sessionId;
    const { source } = hook;
    if (source !== "startup" && source !== "resume" && source !== "fork") {
      return remembered(path) || hook.sessionId;
    }
    prepare(dirname(path));
    // Without the mark, "resume" is a new process that may have been given an old pid.
    const sameWindow = source === "resume" && existsSync(resumeMark(path)) && existsSync(path);
    rmSync(resumeMark(path), { force: true });
    const id = (sameWindow && remembered(path)) || hook.sessionId;
    writeFileSync(path, id);
    quietly(() => removeStale(dirname(path)));
    return id;
  } catch {
    return hook.sessionId;
  }
}

/** A session ended. `/clear` and `/resume` keep the window, so they keep its id; after
 * anything else the process id may be handed to another window. */
export function closeWindow(
  cwd: string,
  reason: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): void {
  try {
    const path = windowPath(cwd, env);
    if (!path || reason === "clear") return;
    if (reason === "resume") {
      prepare(dirname(path));
      writeFileSync(resumeMark(path), "");
    } else {
      rmSync(path, { force: true });
      rmSync(resumeMark(path), { force: true });
    }
  } catch {
    // the next SessionStart overwrites it anyway
  }
}
