import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TOWER_VERSION } from "@tower/shared";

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
  const token = env.TOWER_TOKEN;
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

export type RemoteCall = (tool: string, args: Record<string, unknown>) => Promise<unknown>;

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
