import { createParser, type EventSourceMessage } from "eventsource-parser";
import { clientHeaders, type RemoteConfig } from "./remote.js";
import { errorText, HttpError, linked, type Context } from "./stream-context.js";

/** `/api/stream` beside the `/mcp` address, under the same path prefix. */
export function streamUrl(ctx: Context, remote: RemoteConfig, poll = false): URL {
  const url = new URL(remote.url);
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/(\/mcp)?$/, "/api/stream");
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
export async function rejection(res: Response): Promise<HttpError> {
  const body = (await res.json().catch(() => ({}))) as { error?: unknown };
  const why = typeof body.error === "string" ? body.error : res.statusText;
  const after = res.headers.get("retry-after");
  const wait = after ? Number(after) * 1000 || Date.parse(after) - Date.now() : NaN;
  return new HttpError(res.status, why, wait > 0 ? wait : undefined);
}

/** How one connection ended. */
export interface Outcome {
  /** The server greeted us, so the stream got through. */
  hello: boolean;
  /** Another connection took over this window's session. */
  replaced: boolean;
  /** The server turned the request down. */
  error?: HttpError;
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
    const events = message.event === "sync" ? data?.events : data && [data];
    void ctx.delivery.accept(Array.isArray(events) ? events : [], message.id);
  };

  try {
    const res = await fetch(streamUrl(ctx, remote), {
      headers: streamHeaders(ctx, remote, "text/event-stream"),
      signal: attempt.signal,
    });
    if (!res.ok || !res.body) return { ...outcome, error: await rejection(res) };
    const parser = createParser({ onEvent: onMessage });
    const decoder = new TextDecoder();
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      parser.feed(decoder.decode(chunk, { stream: true }));
      if (outcome.hello) attempt.limit(ctx.timing.idleMs);
    }
    return outcome;
  } catch (err) {
    return { ...outcome, why: errorText(err) };
  } finally {
    attempt.abort();
    attempt.done();
  }
}
