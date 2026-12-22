import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TOWER_VERSION } from "@tower/shared";
import { savedToken } from "./user-config.js";

/** Hosted Tower connection details. */
export interface RemoteConfig {
  url: string;
  token?: string;
}

/**
 * Read remote-Tower config from the environment. When `TOWER_URL` is set, the CLI (and the
 * enforcement hook) coordinate against a shared hosted Tower instead of the local SQLite
 * file — this is what makes enforcement work across machines. Returns null for local mode.
 */
export function remoteConfig(env: NodeJS.ProcessEnv = process.env): RemoteConfig | null {
  const url = env.TOWER_URL;
  if (!url) return null;
  const token = env.TOWER_TOKEN || savedToken(url, { env });
  return token ? { url, token } : { url };
}

/** The server answered, and the answer is no. Not a connection problem: asking again gets
 * the same answer, or does the thing twice. */
export class ToolRefused extends Error {}

interface ToolReply {
  isError?: boolean;
  structuredContent?: unknown;
  content?: { text?: string }[];
}

async function callTool(client: Client, tool: string, args: Record<string, unknown>) {
  const res = (await client.callTool({ name: tool, arguments: args })) as ToolReply;
  if (res.isError) throw new ToolRefused(res.content?.[0]?.text ?? `remote tool "${tool}" failed`);
  return res.structuredContent;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export type RemoteCall = (tool: string, args: Record<string, unknown>) => Promise<unknown>;

/** Another route of the same server: `/api/stream` next to `/mcp`, whatever comes before. */
export function siblingUrl(remote: RemoteConfig, path: string): URL {
  const url = new URL(remote.url);
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/(\/mcp)?$/, path);
  return url;
}

/** Headers for every connection. The version tells the server it can send fields that a
 * 0.12 proxy would choke on; without it they are stripped. */
export function clientHeaders(cfg: RemoteConfig): Record<string, string> {
  const headers: Record<string, string> = { "x-tower-client": TOWER_VERSION };
  if (cfg.token) headers.authorization = `Bearer ${cfg.token}`;
  return headers;
}

const transportOptions = (cfg: RemoteConfig) => ({ requestInit: { headers: clientHeaders(cfg) } });

export interface OpenRemote {
  call: RemoteCall;
  version: string | undefined;
  close: () => Promise<void>;
}

/**
 * A long-lived connection to a hosted Tower, for the stdio proxy — which must stay up
 * for the whole session rather than connecting per command like `withRemote` does.
 * The caller owns `close()`.
 */
export async function openRemote(cfg: RemoteConfig): Promise<OpenRemote> {
  const transport = new StreamableHTTPClientTransport(new URL(cfg.url), transportOptions(cfg));
  const client = new Client({ name: "tower-proxy", version: TOWER_VERSION });
  await client.connect(transport);
  return {
    call: (tool, args) => callTool(client, tool, args),
    version: client.getServerVersion()?.version,
    close: () => client.close(),
  };
}

/** Asking these twice changes nothing: they only read, or say again what is so already. */
const REPEATABLE: ReadonlySet<string> = new Set([
  "accept_task", // whoever holds it is told so again
  "check_collision",
  "get_decisions",
  "heartbeat",
  "heartbeat_worker",
  "list_claims",
  "list_tasks",
  "next_task",
  "pending",
  "propose_intent",
  "record_reads",
  "release_claim",
]);

function isRepeatable(tool: string, args: Record<string, unknown>): boolean {
  // It marks what it hands out as read, so a second answer would be empty.
  if (tool === "fetch_messages") return args.unreadOnly === false || args.ids !== undefined;
  return REPEATABLE.has(tool);
}

const UNREACHED = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** Is it certain that the server never acted on it? It couldn't be reached, or something in
 * front of it, or a new process that doesn't know this connection, turned the call away. */
function neverArrived(err: unknown): boolean {
  const { code, cause } = (err ?? {}) as { code?: unknown; cause?: { code?: unknown } };
  if ([404, 429, 503].includes(Number(code))) return true;
  return UNREACHED.has(String(cause?.code ?? code));
}

/**
 * A remote connection that dials on first use and re-dials after a drop.
 *
 * The proxy is on the critical path of every session, so it must never take the MCP
 * server down with it: a laptop that slept, a host that idled, or a redeploy would
 * otherwise leave every tool throwing for the rest of the day. One retry on a fresh
 * connection covers the common cases (cold start, dropped socket); a genuine outage
 * surfaces as a clear tool error rather than a silent no-op.
 *
 * A call that may have been carried out is not repeated: the task would be there twice.
 */
export function lazyRemote(
  cfg: { url: string; token?: string },
  log: (line: string) => void = () => {},
  /** A last change to a call, once it is known what the server understands. */
  adapt: (args: Record<string, unknown>, version: string | undefined) => Record<string, unknown> = (
    args,
  ) => args,
): { call: RemoteCall; version: () => Promise<string | undefined>; close: () => Promise<void> } {
  let conn: Promise<OpenRemote> | null = null;
  let closed = false;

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
      if (closed) throw new Error("The connection to Tower is closed.");
      let sent = false;
      try {
        const open = await connect();
        sent = true;
        return await open.call(tool, adapt(args, open.version));
      } catch (err) {
        if (err instanceof ToolRefused) throw err;
        lastError = err;
        conn = null; // drop the socket and dial fresh on the retry
        if (sent && !neverArrived(err) && !isRepeatable(tool, args)) {
          throw new Error(
            `The connection to Tower broke before it answered (${messageOf(err)}), so this may ` +
              `have happened or not. Look before you do it again: list_tasks, list_claims, or ` +
              `fetch_messages with unreadOnly false.`,
          );
        }
        if (attempt === 0 && !closed) log(`Tower: reconnecting to ${cfg.url}…`);
      }
    }
    throw new Error(
      `Tower is unreachable at ${cfg.url} (${messageOf(lastError)}). Coordination is NOT enforced for ` +
        `this call — treat it as unchecked and retry once the server is back.`,
    );
  };

  return {
    call,
    version: async () => (await connect()).version,
    close: async () => {
      closed = true;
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
 * Connect to the hosted Tower over MCP-HTTP, run `fn` with a tool-caller, and always close
 * the connection. Tool errors (validation, auth) are surfaced as thrown Errors.
 */
export async function withRemote<T>(
  cfg: RemoteConfig,
  fn: (call: RemoteCall, serverVersion?: string) => Promise<T>,
  /** Aborting closes the connection, so a server that never answers holds nothing open. */
  opts: { signal?: AbortSignal } = {},
): Promise<T> {
  opts.signal?.throwIfAborted();
  const transport = new StreamableHTTPClientTransport(new URL(cfg.url), transportOptions(cfg));
  const client = new Client({ name: "tower-cli", version: TOWER_VERSION });
  const connecting = client.connect(transport);
  const abort = (): void => void client.close().catch(() => {});
  opts.signal?.addEventListener("abort", abort, { once: true });
  try {
    await connecting;
    const { version } = client.getServerVersion() ?? {};
    return await fn((tool, args) => callTool(client, tool, args), version);
  } finally {
    opts.signal?.removeEventListener("abort", abort);
    await client.close();
  }
}

/** A Tower from before 0.13. An unknown version counts, so nothing new is assumed. */
export function isOlderServer(version: string | undefined): boolean {
  const [major = 0, minor = 0] = (version ?? "").split(".").map(Number);
  return !(major > 0 || minor >= 13);
}
