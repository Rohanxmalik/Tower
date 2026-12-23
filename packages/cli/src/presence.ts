import {
  parseAddress,
  sameActor,
  type Claim,
  type HeartbeatWorkerOutput,
  type ListClaimsOutput,
  type SessionMode,
} from "@tower/shared";
import { closeWindow, whoAt, windowId } from "./identity.js";
import { buildService } from "./lib.js";
import { isOlderServer, remoteConfig, withRemote } from "./remote.js";
import { gitDefaults, repoIdentity, repoIdentityFor } from "./repo-identity.js";
import type { Writer } from "./commands.js";

export { closeWindow };

const stdout: Writer = (l) => process.stdout.write(l + "\n");

/**
 * Who a Claude Code hook is: `<person>/claude`, in this window. A hook payload without a
 * session id names none, rather than a made-up one that would collide with the last.
 */
export function hookIdentity(
  cwd: string,
  hook: { session_id?: string; source?: string },
): { agentId: string; legacyId?: string; personKey?: string; sessionId?: string } {
  const sessionId = hook.session_id
    ? windowId(cwd, {
        sessionId: hook.session_id,
        ...(hook.source ? { source: hook.source } : {}),
      })
    : undefined;
  // Only who, not which repository: the hook has that already, and each git call counts.
  return { ...whoAt(cwd, "claude"), ...(sessionId ? { sessionId } : {}) };
}

/** What a 0.12 hook called itself: per window, not per person. */
const oldHookId = (sessionId: string): string => `claude-${sessionId.slice(0, 8)}`;

/**
 * The id a window's editor agent goes by on this server. A 0.12 server keeps no sessions,
 * so two `bob/claude` windows would be one agent there: free to edit over each other, and
 * each releasing the other's claims. It gets the old per-window id instead. TOWER_AGENT
 * is somebody's own choice and stays.
 */
export function idOnServer(
  version: string | undefined,
  actor: { agentId: string; sessionId?: string | undefined },
  env: NodeJS.ProcessEnv = process.env,
): string {
  const { agentId, sessionId } = actor;
  const editor = parseAddress(agentId)?.runner === "claude";
  if (!isOlderServer(version) || env.TOWER_AGENT || !sessionId || !editor) return agentId;
  return oldHookId(sessionId);
}

/** What a closing window lets go of. A claim that names no session belongs to no window
 * and runs out by itself. Without a session there is no window to tell apart. */
function heldByClosing(claim: Claim, actor: { agentId: string; sessionId?: string | undefined }) {
  const { sessionId } = actor;
  if (!sessionId) return sameActor(claim, actor);
  if (claim.agentId === oldHookId(sessionId)) return true;
  return claim.sessionId === sessionId && sameActor(claim, actor);
}

export interface PresenceArgs {
  agentId: string;
  repo: string;
  repoId?: string;
  runner?: string;
  sessionId?: string;
  mode?: SessionMode;
  legacyId?: string;
  personKey?: string;
}

/**
 * Announce that an agent session is alive, and extend the claims it holds. Returns the
 * server's warning, if it has one.
 *
 * Presence used to depend on an agent volunteering `heartbeat_worker`, which an
 * interactive editor session never does — so the board reported zero agents during
 * active multi-agent work. The session-lifecycle hooks call this instead, so liveness
 * is driven by the harness rather than by agent goodwill.
 */
export async function cmdPresence(
  cwd: string,
  args: PresenceArgs,
  out: Writer = stdout,
): Promise<string | undefined> {
  const { repoId, ...rest } = args;
  const payload = {
    ...rest,
    ...repoIdentityFor(cwd, args.repo, repoId ? { repoId } : {}),
    runner: args.runner ?? "interactive",
    status: "ok" as const,
  };

  const remote = remoteConfig();
  if (remote) {
    const res = (await withRemote(remote, (call, version) =>
      call("heartbeat_worker", { ...payload, agentId: idOnServer(version, args) }),
    )) as HeartbeatWorkerOutput | undefined;
    out(`presence: ${args.agentId} on ${remote.url}`);
    return res?.warning;
  }

  const service = buildService(cwd);
  const res = service.heartbeatWorker(payload);
  service.store.close();
  out(`presence: ${args.agentId} (local)`);
  return res.warning;
}

/**
 * Release every active claim an agent holds — called when a session ends, so a closed
 * editor stops blocking files it is no longer editing. A known session also gives back
 * its reads and tasks.
 */
export async function cmdRelease(
  cwd: string,
  agentId: string,
  out: Writer = stdout,
  /** Without it, every window of this agent loses its claims, not just the one closing. */
  sessionId?: string,
): Promise<number> {
  const actor = { agentId, sessionId };
  const remote = remoteConfig();
  if (remote) {
    return withRemote(remote, async (call, version) => {
      const { claims } = (await call("list_claims", { status: "active" })) as ListClaimsOutput;
      // A 0.12 server keeps no sessions, so a name somebody chose is all there is to go by.
      const byName = isOlderServer(version) && process.env.TOWER_AGENT;
      const named = {
        agentId: idOnServer(version, actor),
        ...(byName ? {} : { sessionId }),
      };
      const mine = claims.filter((c) => heldByClosing(c, named));
      for (const c of mine) await call("release_claim", { claimId: c.id });
      // A 0.12 server would ignore `ended`, take this for a heartbeat and show the
      // closed session as online.
      if (sessionId && !isOlderServer(version)) {
        await call("heartbeat_worker", {
          agentId,
          sessionId,
          repo: gitDefaults(cwd).defaultRepo,
          ...repoIdentity(cwd),
          ended: true,
        });
      }
      out(`released ${mine.length} claim(s) for ${agentId}`);
      return mine.length;
    });
  }

  const service = buildService(cwd);
  const released = service.endSession(actor);
  service.store.close();
  out(`released ${released} claim(s) for ${agentId}`);
  return released;
}
