import { createParser, type EventSourceMessage } from "eventsource-parser";
import { clientHeaders, type RemoteConfig, siblingUrl } from "./remote.js";
import { errorText, HttpError, linked, type Context } from "./stream-context.js";

/** `/api/stream` beside the `/mcp` address, under the same path prefix. */
export function streamUrl(ctx: Context, remote: RemoteConfig, poll = false): URL {
  const url = siblingUrl(remote, "/api/stream");
  const { agentId, sessionId, repo, repoId, projectId } = ctx.opts.identity;
  const query = { agent: agentId, session: sessionId, repo, repoId, projectId };
  for (const [name, value] of Object.entries(query)) {
    if (value) url.searchParams.set(name, value);
  }
  if (poll) url.searchParams.set("poll", "1");
  return url;
}

export function streamHeaders(ctx: Context, remote: RemoteConfig, accept: string) {
  const lastEventId = ctx.delivery.position();
  return {
    ...clientHeaders(remote),
    accept,
    ...(lastEventId ? { "last-event-id": lastEventId } : {}),
  };
}

/** The server's own words for turning a request down, and when it wants to be asked again. */
export async function rejection(ctx: Context, res: Response): Promise<HttpError> {
  const body = (await res.json().catch(() => ({}))) as { error?: unknown };
  const why = typeof body.error === "string" ? body.error : res.statusText;
  const after = res.headers.get("retry-after");
  const wait = after ? Number(after) * 1000 || Date.parse(after) - Date.now() : NaN;
  return new HttpError(
    res.status,
    why,
    wait > 0 ? Math.min(wait, ctx.timing.maxAskedMs) : undefined,
  );
}

/** The events in an answer. They are checked one by one later, so that a bad one doesn't
 * take the rest with it. */
export function eventsIn(ctx: Context, events: unknown): unknown[] {
  if (Array.isArray(events)) return events;
  ctx.log("Tower's answer has no list of events in it, so whatever was new is missed");
  return [];
}

/** How one connection ended. */
export interface Outcome {
  /** The server greeted us, so the stream got through. */
  hello: boolean;
  /** Another connection took over this window's session. */
  replaced: boolean;
  /** The server turned the request down. */
  error?: HttpError;
  /** What else went wrong. */
  why?: string;
}

const parseData = (ctx: Context, message: EventSourceMessage): unknown => {
  try {
    return JSON.parse(message.data) as unknown;
  } catch {
    ctx.log(`could not read a "${message.event}" message, skipped it`);
    return undefined;
  }
};

/** Read one stream until it ends. Never throws. */
export async function openStream(
  ctx: Context,
  remote: RemoteConfig,
  onHello: (version: string) => void,
): Promise<Outcome> {
  const attempt = linked(ctx.closed, ctx.timing.helloMs);
  const outcome: Outcome = { hello: false, replaced: false };

  const onMessage = (message: EventSourceMessage): void => {
    if (message.event === "replaced") {
      outcome.replaced = true;
      return;
    }
    const data = parseData(ctx, message) as
      { version?: unknown; events?: unknown } | null | undefined;
    if (message.event === "hello") {
      outcome.hello = true;
      onHello(String(data?.version ?? ""));
      void ctx.delivery.accept([], message.id);
      return;
    }
    if (data === undefined) return void ctx.delivery.accept([], message.id); // and said so
    const events = message.event === "sync" ? eventsIn(ctx, data?.events) : [data];
    void ctx.delivery.accept(events, message.id);
  };

  try {
    const res = await fetch(streamUrl(ctx, remote), {
      headers: streamHeaders(ctx, remote, "text/event-stream"),
      signal: attempt.signal,
    });
    if (!res.ok || !res.body) return { ...outcome, error: await rejection(ctx, res) };
    const parser = createParser({ onEvent: onMessage });
    const decoder = new TextDecoder();
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      parser.feed(decoder.decode(chunk, { stream: true }));
      if (outcome.hello) attempt.limit(ctx.timing.idleMs);
    }
    return outcome;
  } catch (err) {
    if (!attempt.signal.aborted) return { ...outcome, why: errorText(err) };
    return { ...outcome, why: outcome.hello ? "it went silent" : "no greeting in time" };
  } finally {
    attempt.abort();
    attempt.done();
  }
}
