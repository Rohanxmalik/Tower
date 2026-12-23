import { StreamPage } from "@tower/shared";
import type { RemoteConfig } from "./remote.js";
import { eventsIn, rejection, streamHeaders, streamUrl } from "./stream-connection.js";
import {
  DEFAULT_POLL_MS,
  errorText,
  HttpError,
  isRefusal,
  linked,
  sleep,
  type Context,
} from "./stream-context.js";
import { createOlderLook, isOlder } from "./stream-older.js";

/**
 * What stands in while the stream can't be used: `poll` asks the stream's address for a
 * page at a time, `older` asks the tools of a server that has no such address.
 */
export type FallbackKind = "poll" | "older";

export interface Fallback {
  /** `why` is said along with it. */
  use(kind: FallbackKind, why?: string): void;
  /** Returns whether anything was running. */
  stop(): boolean;
}

interface Hooks {
  refused: (err: unknown) => void;
  /** It works again after failing, or was upgraded, so the server is worth another try. */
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
    if (!res.ok) throw await rejection(ctx, res);
    const body = (await res.json()) as { events?: unknown };
    const page = StreamPage.omit({ events: true }).parse(body);
    if (stop.aborted) return false;
    await ctx.delivery.accept(eventsIn(ctx, body.events), page.id);
    return page.more === true;
  } finally {
    attempt.done();
  }
}

export function createFallback(ctx: Context, remote: RemoteConfig, hooks: Hooks): Fallback {
  let active: { kind: FallbackKind; stop: ReturnType<typeof linked> } | undefined;
  const lookAtOlder = createOlderLook(ctx, remote);

  const run = async (kind: FallbackKind, stop: AbortSignal): Promise<void> => {
    let failing = false;
    while (!stop.aborted) {
      let wait = ctx.opts.pollMs ?? DEFAULT_POLL_MS;
      try {
        const more = kind === "poll" && (await pollPage(ctx, remote, stop));
        const upgraded = kind === "older" && (await lookAtOlder(stop));
        if (stop.aborted) return;
        if (failing || upgraded) hooks.recovered();
        failing = false;
        hooks.succeeded();
        if (more) wait = 0;
      } catch (err) {
        if (stop.aborted) return;
        const missing = kind === "poll" && err instanceof HttpError && err.status === 404;
        let refusal: unknown = isRefusal(err) ? err : undefined;
        try {
          if (missing && (await isOlder(ctx, remote, stop))) return fallback.use("older");
        } catch (refused) {
          refusal = refused;
        }
        if (stop.aborted) return;
        if (refusal) {
          fallback.stop();
          return hooks.refused(refusal);
        }
        if (!failing) ctx.log(`polling failed, will keep trying — ${errorText(err)}`);
        failing = true;
        if (err instanceof HttpError) wait = Math.max(wait, err.retryAfterMs ?? 0);
      }
      if (wait > 0) await sleep(wait, stop);
    }
  };

  const fallback: Fallback = {
    use(kind, why) {
      if (ctx.closed.aborted || active?.kind === kind) return;
      fallback.stop();
      ctx.log(SAYS[kind] + (why ? ` (${why})` : ""));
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
