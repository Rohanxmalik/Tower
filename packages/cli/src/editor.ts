import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  buildMcpServer,
  buildProxyMcpServer,
  startUpkeep,
  withIdentity,
  type EditorOptions,
  type TowerService,
} from "@tower/server";
import {
  ListTasksOutput,
  runnerFromClient,
  type DelegatedTask,
  type ToolName,
} from "@tower/shared";
import { Channel } from "./channel.js";
import { whoAt, type Identity } from "./identity.js";
import { buildService, loadPolicy, storeProblem } from "./lib.js";
import { idOnServer } from "./presence.js";
import { markOpen } from "./open-windows.js";
import { isOlderServer, lazyRemote, type RemoteConfig } from "./remote.js";
import { gitDefaults, repoIdentity } from "./repo-identity.js";
import { asSelf, forOldServer, type Self } from "./self.js";
import { subscribe as subscribeToTower, type SubscribeOptions } from "./stream-client.js";

/**
 * The MCP server an editor starts for each of its windows. It speaks for that window: every
 * call goes out under the window's address and session, the window is reported as alive, and
 * with the channel on, what Tower pushes wakes the session.
 */

export interface EditorArgs {
  /** A hosted Tower. Without it, the .tower/tower.db of this repository. */
  remote?: RemoteConfig;
  /** `--channel`, which `tower start` writes into .mcp.json. */
  channel?: boolean;
}

export interface EditorDeps {
  env?: NodeJS.ProcessEnv;
  log: (line: string) => void;
  subscribe?: typeof subscribeToTower;
  timing?: SubscribeOptions["timing"];
  /** Tests: the clock by which an offer goes unanswered. */
  now?: () => number;
  stdin?: Readable;
  stdout?: Writable;
}

/** Everything that differs between a hosted Tower and the file next door. */
interface Backend {
  server(editor: EditorOptions): McpServer;
  markRead(self: Self, ids: string[]): Promise<void>;
  openTasks(): Promise<DelegatedTask[]>;
  /** Passed on to `subscribe`. */
  source: Pick<SubscribeOptions, "remote" | "service">;
  close(): Promise<void>;
}

function hosted(remote: RemoteConfig, self: () => Identity, log: EditorDeps["log"]) {
  // The version is only known once connected, and an old server needs other names.
  const connection = lazyRemote(remote, log, (args, version) =>
    isOlderServer(version) ? forOldServer(args, self(), idOnServer(version, self())) : args,
  );
  const backend: Backend = {
    server: (editor) => buildProxyMcpServer(connection.call, {}, editor),
    async markRead({ agentId, sessionId }, ids) {
      // 0.12 doesn't know `ids` and would mark everything as read.
      if (isOlderServer(await connection.version())) return;
      await connection.call("fetch_messages", { agentId, sessionId, ids });
    },
    async openTasks() {
      return ListTasksOutput.parse(await connection.call("list_tasks", { status: "open" })).tasks;
    },
    source: { remote },
    close: connection.close,
  };
  return backend;
}

function local(cwd: string): Backend {
  const service: TowerService = buildService(cwd);
  const stopUpkeep = startUpkeep(service);
  return {
    server: (editor) => buildMcpServer(service, { editor }),
    async markRead({ agentId, sessionId }, ids) {
      service.fetchMessages({ agentId, sessionId, ids, unreadOnly: true });
    },
    openTasks: async () => service.listTasks({ status: "open" }).tasks,
    source: { service },
    async close() {
      stopUpkeep();
      service.store.close();
    },
  };
}

/** Serve one editor window. Resolves when the editor has closed it. */
export async function serveEditor(cwd: string, args: EditorArgs, deps: EditorDeps): Promise<void> {
  const env = deps.env ?? process.env;
  const { log } = deps;
  const stdin = deps.stdin ?? process.stdin;
  const sessionId = env.CLAUDE_CODE_SESSION_ID || randomUUID();

  // The runner is part of the address, and the editor only says who it is when it connects.
  const runner = (): string => runnerFromClient(server.server.getClientVersion()?.name);
  const repoIds = repoIdentity(cwd);
  let identity: Identity | undefined;
  const self = (): Identity => {
    if (identity) return identity;
    const repo = { repo: gitDefaults(cwd, env).defaultRepo, ...repoIds };
    return (identity = { ...whoAt(cwd, runner(), env), sessionId, ...repo });
  };

  // Both, so that a second Tower server in the same window, or an editor opened without
  // `tower start`, doesn't claim to be listening when nobody hears it.
  const asked = Boolean(args.channel) && env.TOWER_CHANNEL_LIVE === "1";
  const problem = asked && !args.remote ? storeProblem(cwd) : undefined;
  if (problem) log(`Tower: nothing will wake this window. ${problem}`);
  const wanted = asked && !problem;
  let channel: Channel | undefined;
  const backend = args.remote ? hosted(args.remote, self, log) : local(cwd);
  const server = backend.server({
    // And under this repository's identity, or what the model calls the repo decides who
    // it shares claims and mail with. The hooks beside it send the same.
    prepare: (tool: ToolName, given: unknown) =>
      withIdentity(tool, asSelf(tool, given, self()), repoIds),
    called: (tool, given) => void channel?.called(tool, given),
    channel: wanted,
  });

  let subscription: { close(): Promise<void> } | undefined;
  server.server.oninitialized = () => {
    const me = self();
    if (wanted && runner() === "claude") {
      channel = new Channel({
        self: me.agentId,
        notify: (note) =>
          server.server.notification({
            method: "notifications/claude/channel",
            params: { ...note },
          }),
        markRead: (ids) => backend.markRead(me, ids),
        // One that a worker has asked a person about isn't waiting for this window.
        isOpen: async (id) => (await backend.openTasks()).some((t) => t.id === id && !t.approval),
        members: loadPolicy(cwd).members,
        ...(deps.now ? { now: deps.now } : {}),
        log,
      });
    }
    subscription = (deps.subscribe ?? subscribeToTower)(
      {
        ...backend.source,
        cwd,
        identity: me,
        mode: () => channel?.mode() ?? "interactive",
        runner: channel ? "claude" : "interactive",
        log: (line) => log(`Tower: ${line}`),
        ...(deps.timing ? { timing: deps.timing } : {}),
      },
      channel && ((event) => channel!.deliver(event)),
    );
  };

  // The SDK doesn't notice that the editor is gone, and an open stream would keep this
  // process running after it.
  const gone = new Promise<void>((resolve) => {
    for (const event of ["end", "close"]) stdin.once(event, () => resolve());
    server.server.onclose = () => resolve();
  });
  // In a task that `tower work` runs there is nobody whose work it could disturb.
  const unmark = env.TOWER_RUN ? () => {} : markOpen(cwd);
  await server.connect(new StdioServerTransport(stdin, deps.stdout ?? process.stdout));
  await gone;
  unmark();
  // Not the end of the session: /mcp can restart this process inside a running one. The
  // SessionEnd hook says when it is over, or else its leases run out.
  await subscription?.close();
  await server.close();
  await backend.close();
}
