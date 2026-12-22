import { sameActor, type HeartbeatWorkerOutput, type ListClaimsOutput } from "@tower/shared";
import type { SessionMode } from "@tower/shared";
import { forgetWindow, localIdentity, windowId } from "./identity.js";
import { buildService } from "./lib.js";
import { isOlderServer, remoteConfig, withRemote } from "./remote.js";
import { gitDefaults, repoIdentity, repoIdentityFor } from "./repo-identity.js";
import type { Writer } from "./commands.js";

export { forgetWindow };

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
  const me = localIdentity(cwd, { runner: "claude", ...(sessionId ? { sessionId } : {}) });
  return {
    agentId: me.agentId,
    ...(me.legacyId ? { legacyId: me.legacyId } : {}),
    ...(me.personKey ? { personKey: me.personKey } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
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
    const res = (await withRemote(remote, (call) => call("heartbeat_worker", payload))) as
      HeartbeatWorkerOutput | undefined;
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
      const mine = claims.filter((c) => sameActor(c, actor));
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
