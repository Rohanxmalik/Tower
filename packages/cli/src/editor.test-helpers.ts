import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { serveEditor, type EditorArgs, type EditorDeps } from "./editor.js";
import type { ChannelNote } from "./channel.js";

/** Both ends of an editor's stdio: one JSON message per line. */
function pipes() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const transport: Transport = {
    async start() {
      createInterface({ input: stdout }).on("line", (line) =>
        transport.onmessage?.(JSON.parse(line) as JSONRPCMessage),
      );
    },
    send: async (message) => void stdin.write(JSON.stringify(message) + "\n"),
    close: async () => void stdin.end(),
  };
  return { stdin, stdout, transport };
}

export interface Window {
  /** What Claude Code was woken with, in order. */
  notes: ChannelNote[];
  logs: string[];
  client: Client;
  call(tool: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The editor closes. Resolves once the server beside it has stopped. */
  close(): Promise<void>;
}

/** Open an editor window on `cwd`, as Claude Code does: start the server, say hello. */
export async function openWindow(
  cwd: string,
  args: EditorArgs,
  opts: { session: string; env?: NodeJS.ProcessEnv; name?: string } & Pick<
    EditorDeps,
    "timing" | "now"
  >,
): Promise<Window> {
  const { stdin, stdout, transport } = pipes();
  const logs: string[] = [];
  const stopped = serveEditor(cwd, args, {
    env: { CLAUDE_CODE_SESSION_ID: opts.session, ...opts.env },
    log: (line) => logs.push(line),
    stdin,
    stdout,
    ...(opts.timing ? { timing: opts.timing } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
  const client = new Client({ name: opts.name ?? "claude-code", version: "2.1.355" });
  const notes: ChannelNote[] = [];
  client.fallbackNotificationHandler = async ({ method, params }) => {
    if (method === "notifications/claude/channel") notes.push(params as unknown as ChannelNote);
  };
  await client.connect(transport);
  return {
    notes,
    logs,
    client,
    async call(tool, given = {}) {
      const res = await client.callTool({ name: tool, arguments: given });
      const text = (res.content as { text: string }[])[0]?.text ?? "";
      if (res.isError) throw new Error(text);
      return res.structuredContent as Record<string, unknown>;
    },
    async close() {
      stdin.end();
      await stopped;
    },
  };
}
