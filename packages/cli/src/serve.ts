import type { Server } from "node:http";
import {
  startStdio,
  connectStdio,
  startHttp,
  buildProxyMcpServer,
  parseMembers,
} from "@tower/server";
import { buildService } from "./lib.js";
import { ToolRefused, openRemote, type OpenRemote, type RemoteCall } from "./remote.js";
import { repoIdentity } from "./repo-identity.js";
import type { Ask, Writer } from "./commands.js";

/** `tower serve`: the shared server, the server beside an editor, and the proxy to a hosted one. */

export interface ServeArgs {
  http?: boolean;
  port?: number;
  token?: string;
  host?: string;
  /** Proxy mode: forward every tool to this hosted Tower, stamping identity on the way. */
  remote?: string;
}

/**
 * Resolve the HTTP port: an explicit `--port` wins, else the `PORT` env var (set by
 * Render/Railway/Fly and most PaaS), else 4319. Lets the deploy buttons "just work".
 */
export function resolvePort(
  argPort: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (argPort != null) return argPort;
  const fromEnv = env.PORT ? Number(env.PORT) : NaN;
  return Number.isFinite(fromEnv) ? fromEnv : 4319;
}

/**
 * The warning shown when `serve` would run a **local** server while `TOWER_URL` points
 * somewhere else — the highest-severity defect found in testing, because it fails with
 * no visible symptom. A decision logged through the MCP tool landed in the local
 * `.tower/tower.db` while the hosted board stayed empty, so a team can believe it is
 * coordinating on a shared server while every write goes to a file on one laptop.
 */
export function localModeWarning(url: string): string {
  return [
    "WARNING: TOWER_URL is set (" + url + "), but `serve` starts a LOCAL server.",
    "",
    "   Everything written through it would go to .tower/tower.db on this machine,",
    "   NOT to the shared Tower - silently. Your teammates would see nothing.",
    "",
    "   Run the client here as a proxy instead, so this repo's identity is computed",
    "   on this machine and stamped onto every call:",
    "",
    '     "tower": { "command": "npx",',
    '                "args": ["-y", "tower-mcp", "serve", "--remote", "' + url + '"] }',
    "",
    "   Or run: npx -y tower-mcp setup --url " + url + " --token <TOWER_TOKEN>",
    "",
    "   Do not point the agent straight at the URL. A direct entry skips this machine,",
    "   so nothing computes repoId and a fork and its upstream coordinate apart.",
  ].join("\n");
}

/**
 * Returns the configured remote URL when starting `serve` here would silently create a
 * **local** server instead — otherwise `undefined`.
 *
 * `--http` *is* the server, so `TOWER_URL` is irrelevant in that mode; only the stdio
 * path (the one an editor spawns) can create the split brain this guards against.
 */
export function localServeConflict(
  args: Pick<ServeArgs, "http">,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (args.http) return undefined;
  const url = env.TOWER_URL?.trim();
  return url ? url : undefined;
}

export interface ServeDeps {
  /** Interactive confirm, used only when stdin is a TTY. */
  ask?: Ask;
  isTTY?: boolean;
  env?: NodeJS.ProcessEnv;
}

/**
 * A remote connection that dials on first use and re-dials after a drop.
 *
 * The proxy is on the critical path of every session, so it must never take the MCP
 * server down with it: a laptop that slept, a host that idled, or a redeploy would
 * otherwise leave every tool throwing for the rest of the day. One retry on a fresh
 * connection covers the common cases (cold start, dropped socket); a genuine outage
 * surfaces as a clear tool error rather than a silent no-op.
 */
export function lazyRemote(
  cfg: { url: string; token?: string },
  log: Writer = () => {},
): { call: RemoteCall; close: () => Promise<void> } {
  let conn: Promise<OpenRemote> | null = null;

  const connect = (): Promise<OpenRemote> => {
    conn ??= openRemote(cfg).catch((err: unknown) => {
      conn = null; // never cache a failure — the next call should dial again
      throw err;
    });
    return conn;
  };

  const call: RemoteCall = async (tool, args) => {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await (await connect()).call(tool, args);
      } catch (err) {
        if (err instanceof ToolRefused) throw err;
        lastError = err;
        conn = null; // drop the socket and dial fresh on the retry
        if (attempt === 0) log(`Tower: reconnecting to ${cfg.url}…`);
      }
    }
    const reason = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(
      `Tower is unreachable at ${cfg.url} (${reason}). Coordination is NOT enforced for ` +
        `this call — treat it as unchecked and retry once the server is back.`,
    );
  };

  return {
    call,
    close: async () => {
      const open = conn;
      conn = null;
      if (!open) return;
      try {
        await (await open).close();
      } catch {
        // already gone
      }
    },
  };
}

/**
 * Start the coordination server (stdio by default, or HTTP). Returns the HTTP
 * Server when in `--http` mode (so callers/tests can close it); undefined for stdio.
 */
export async function cmdServe(
  cwd: string,
  args: ServeArgs,
  log: Writer = (l) => process.stderr.write(l + "\n"),
  deps: ServeDeps = {},
): Promise<Server | undefined> {
  const env = deps.env ?? process.env;

  // Proxy mode: run the MCP client here on the developer's machine so the project
  // identity (repoId / projectId) can be computed from cwd and stamped onto every
  // call. Pointing .mcp.json straight at the hosted URL skips this machine entirely,
  // which is how a fork and its upstream silently coordinated in separate spaces.
  const proxyUrl = args.remote ?? (args.http ? undefined : env.TOWER_PROXY_URL);
  if (proxyUrl) {
    const identity = repoIdentity(cwd);
    const token = args.token ?? env.TOWER_TOKEN;
    log(`Tower proxy → ${proxyUrl}`);
    log(
      identity.projectId
        ? `  project: ${identity.projectId} (from .tower/policy.yaml)`
        : identity.repoId
          ? `  repoId:  ${identity.repoId.slice(0, 12)}… (git root commit — forks match)`
          : `  ⚠ no repoId and no projectId — not a git repo. Teammates on a fork will NOT` +
            ` see your claims. Set "projectId: <name>" in .tower/policy.yaml.`,
    );
    // Connect lazily, and serve stdio first. Dialling the server up front means a cold
    // host (Render's free tier sleeps and takes ~50s to wake), a stale token or a flaky
    // network kills the process before it ever speaks MCP — the editor then shows a dead
    // server with no Tower tools at all, which is worse than the bug this replaced. The
    // tools are always present; a call that cannot reach the server fails loudly, once.
    const { call, close } = lazyRemote(token ? { url: proxyUrl, token } : { url: proxyUrl }, log);
    try {
      await connectStdio(buildProxyMcpServer(call, identity));
    } finally {
      await close();
    }
    return undefined;
  }

  const remoteUrl = localServeConflict(args, env);
  if (remoteUrl) {
    log(localModeWarning(remoteUrl));
    const isTTY = deps.isTTY ?? Boolean(process.stdin.isTTY);
    if (!isTTY) {
      // Spawned by an MCP client, so nobody can answer — refuse rather than write
      // somewhere nobody will look.
      log("");
      log("   Refusing to start local-only. Register the HTTP endpoint above, or unset TOWER_URL.");
      throw new Error("serve: TOWER_URL is set - refusing to start a silent local server");
    }
    const answer = deps.ask ? await deps.ask("Start a LOCAL server anyway? [y/N]: ") : "";
    if (!/^y(es)?$/i.test(answer.trim())) {
      throw new Error("serve: cancelled - TOWER_URL is set");
    }
    log("   Continuing with a local server at your request.");
  }

  if (args.http) {
    const port = resolvePort(args.port);
    const token = args.token ?? env.TOWER_TOKEN;
    const host = args.host ?? "127.0.0.1";
    const members = parseMembers(env.TOWER_MEMBERS, token); // may refuse, so before the store
    const service = buildService(cwd);
    const server = await startHttp(service, {
      port,
      host,
      ...(token ? { token } : {}),
      members,
    });
    server.on("close", () => service.store.close());
    const locked = token || members.length > 0;
    log(`Tower listening on http://${host}:${port}/mcp${locked ? " (token required)" : ""}`);
    if (members.length > 0) {
      // How many, not who: a name written in the wrong place may be a token.
      log(`Own tokens:      ${new Set(members.map((m) => m.person)).size} people`);
    }
    log(`Live board:      http://${host}:${port}/board`);
    return server;
  }
  log("Tower serving over stdio.");
  await startStdio(buildService(cwd));
  return undefined;
}
