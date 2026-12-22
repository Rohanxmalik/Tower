import { randomUUID } from "node:crypto";
import {
  parseAddress,
  StreamPage,
  type DelegatedTask,
  type ListTasksOutput,
  type PendingOutput,
  type TowerEvent,
} from "@tower/shared";
import { withRemote, type RemoteCall, type RemoteConfig } from "./remote.js";
import { rejection, streamHeaders, streamUrl } from "./stream-connection.js";
import {
  DEFAULT_POLL_MS,
  errorText,
  HttpError,
  isRefusal,
  linked,
  sleep,
  type Context,
} from "./stream-context.js";

/**
 * What stands in while the stream can't be used: `poll` asks the stream's address for a
 * page at a time, `older` asks a 0.12 server's tools.
 */
export type FallbackKind = "poll" | "older";

export interface Fallback {
  use(kind: FallbackKind): void;
  /** Returns whether anything was running. */
  stop(): boolean;
}

interface Hooks {
  refused: (err: unknown) => void;
  /** It works again after failing, so the server is worth another try. */
  recovered: () => void;
  succeeded: () => void;
}

const SAYS: Record<FallbackKind, string> = {
  poll: "the stream isn't getting through, polling instead",
  older: "this Tower is older than 0.13, asking it for new tasks and mail instead",
};

/** One page. Resolves to whether there is more to fetch right now. */
async function pollPage(ctx: Context, remote: RemoteConfig, stop: AbortSignal): Promise<boolean> {
  const attempt = linked(stop, ctx.timing.idleMs);
  try {
    const res = await fetch(streamUrl(ctx, remote, true), {
      headers: streamHeaders(ctx, remote, "application/json"),
      signal: attempt.signal,
    });
    if (!res.ok) throw await rejection(res);
    const body = (await res.json()) as { events?: unknown };
    // The events are checked one by one, so that a bad one doesn't take the page with it.
    const page = StreamPage.omit({ events: true }).parse(body);
    if (stop.aborted) return false;
    await ctx.delivery.accept(Array.isArray(body.events) ? body.events : [], page.id);
    return page.more === true;
  } finally {
    attempt.done();
  }
}

const offered = (task: DelegatedTask): TowerEvent => ({
  key: `task:${task.id}`,
  type: "task_offered",
  from: task.fromAgentId,
  to: task.toAgentId,
  repo: task.repo,
  body: task.body,
  createdAt: task.createdAt,
  taskId: task.id,
  ...(task.files ? { files: task.files } : {}),
  ...(task.size ? { size: task.size } : {}),
});

/** A 0.12 server can only hand mail out by marking it read, and then a crash loses it.
 * So it is only counted, and the agent fetches it itself. */
const unreadNotice = (ctx: Context, count: number): TowerEvent => ({
  key: `unread:${randomUUID()}`,
  type: "message",
  from: "tower",
  to: ctx.opts.identity.agentId,
  repo: ctx.opts.identity.repo,
  body: `You have ${count} unread messages. Call fetch_messages to read them.`,
  createdAt: Date.now(),
});

/** A 0.12 server matches ids exactly, so ask under every name this person had there. */
function oldNames(ctx: Context): string[] {
  const { agentId, legacyId } = ctx.opts.identity;
  const names = [agentId, parseAddress(agentId)?.person, legacyId];
  return [...new Set(names.filter((n): n is string => !!n))];
}

async function askOlder(ctx: Context, call: RemoteCall) {
  // The repo's name alone: 0.12 files tasks under it, and finds none when an id is sent too.
  const { repo, sessionId } = ctx.opts.identity;
  const names = oldNames(ctx);
  const tasks = new Map<string, DelegatedTask>();
  let unread = 0;
  for (const agentId of names) {
    const open = { status: "open", forAgentId: agentId, repo };
    const listed = (await call("list_tasks", open)) as ListTasksOutput;
    for (const task of listed.tasks) {
      const ownBroadcast = task.toAgentId === "*" && names.includes(task.fromAgentId);
      if (!ownBroadcast) tasks.set(task.id, task);
    }
    const waiting = (await call("pending", { agentId, sessionId, repo })) as PendingOutput;
    // Counts, not ids: a broadcast is in every answer, so adding them would inflate it.
    unread = Math.max(unread, waiting.unreadMessages);
  }
  return { tasks: [...tasks.values()], unread };
}

export function createFallback(ctx: Context, remote: RemoteConfig, hooks: Hooks): Fallback {
  let active: { kind: FallbackKind; stop: ReturnType<typeof linked> } | undefined;
  let unreadSeen = 0;

  const lookAtOlder = async (stop: AbortSignal): Promise<boolean> => {
    const attempt = linked(stop, ctx.timing.idleMs);
    const { tasks, unread } = await withRemote(remote, (call) => askOlder(ctx, call), {
      signal: attempt.signal,
    }).finally(attempt.done);
    if (stop.aborted) return false;
    const mail = unread > unreadSeen ? [unreadNotice(ctx, unread)] : [];
    unreadSeen = unread;
    await ctx.delivery.accept([...tasks.map(offered), ...mail]);
    return false;
  };

  const run = async (kind: FallbackKind, stop: AbortSignal): Promise<void> => {
    let failing = false;
    while (!stop.aborted) {
      let wait = ctx.opts.pollMs ?? DEFAULT_POLL_MS;
      try {
        const more = await (kind === "poll" ? pollPage(ctx, remote, stop) : lookAtOlder(stop));
        if (stop.aborted) return;
        if (failing) hooks.recovered();
        failing = false;
        hooks.succeeded();
        if (more) wait = 0;
      } catch (err) {
        if (stop.aborted) return;
        if (isRefusal(err)) {
          fallback.stop();
          return hooks.refused(err);
        }
        if (kind === "poll" && err instanceof HttpError && err.status === 404) {
          return fallback.use("older");
        }
        if (!failing) ctx.log(`polling failed, will keep trying — ${errorText(err)}`);
        failing = true;
        if (err instanceof HttpError) wait = Math.max(wait, err.retryAfterMs ?? 0);
      }
      if (wait > 0) await sleep(wait, stop);
    }
  };

  const fallback: Fallback = {
    use(kind) {
      if (ctx.closed.aborted || active?.kind === kind) return;
      fallback.stop();
      ctx.log(SAYS[kind]);
      active = { kind, stop: linked(ctx.closed) };
      void run(kind, active.stop.signal);
    },
    stop() {
      if (!active) return false;
      active.stop.abort();
      active.stop.done();
      active = undefined;
      return true;
    },
  };
  return fallback;
}
