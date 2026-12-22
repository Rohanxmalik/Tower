import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveIdentity } from "@tower/shared";
import { towerDir } from "./lib.js";
import { gitDefaults, repoIdentity } from "./repo-identity.js";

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

function whoAt(cwd: string, runner: string, env: NodeJS.ProcessEnv) {
  const email = git(cwd, "config", "user.email");
  const gitName = git(cwd, "config", "user.name");
  const who = resolveIdentity({
    ...(env.TOWER_AGENT ? { towerAgent: env.TOWER_AGENT } : {}),
    ...(env.TOWER_USER ? { towerUser: env.TOWER_USER } : {}),
    ...(email ? { email } : {}),
    ...(gitName ? { gitName } : {}),
    runner,
  });
  return { ...who, email };
}

/** Tells two people with one name apart without the email ever leaving the machine. */
const hashed = (email: string): string =>
  createHash("sha256").update(email.toLowerCase()).digest("hex").slice(0, 16);

export function localIdentity(
  cwd: string,
  opts: { runner: string; sessionId?: string; env?: NodeJS.ProcessEnv },
): Identity {
  const env = opts.env ?? process.env;
  const { agentId, legacyId, email } = whoAt(cwd, opts.runner, env);
  return {
    agentId,
    ...(legacyId ? { legacyId } : {}),
    ...(email ? { personKey: hashed(email) } : {}),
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
  const me = whoAt(cwd, "claude", process.env);
  const mine = agentId === me.agentId || agentId === personAt(cwd);
  return mine && me.legacyId !== agentId ? me.legacyId : undefined;
}

/** `.tower/windows/<pid>`, or nothing when the pid can't safely be a file name. */
function windowPath(cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const pid = env.CLAUDE_PID ?? "";
  if (!/^\d+$/.test(pid)) return undefined;
  // The top of the repo: a session may `cd` into a folder and must still be found.
  const root = git(cwd, "rev-parse", "--show-toplevel") || cwd;
  return join(towerDir(root), "windows", pid);
}

/**
 * The session id this editor window goes by. Claude Code hands a window a new id after
 * `/clear` while its MCP server keeps the old one, so the window would collide with
 * itself. Its process id stays put: remember the first id seen for it.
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
    if (hook.source === "startup" || hook.source === "resume") {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, hook.sessionId);
      return hook.sessionId;
    }
    return readFileSync(path, "utf8").trim() || hook.sessionId;
  } catch {
    return hook.sessionId;
  }
}

/** The window closed: its process id may be handed to another one later. */
export function forgetWindow(cwd: string, env: NodeJS.ProcessEnv = process.env): void {
  try {
    const path = windowPath(cwd, env);
    if (path) rmSync(path, { force: true });
  } catch {
    // the next SessionStart overwrites it anyway
  }
}
