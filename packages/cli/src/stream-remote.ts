import type { HeartbeatWorkerOutput } from "@tower/shared";
import { withRemote, type RemoteConfig } from "./remote.js";
import { openStream, streamUrl, type Outcome } from "./stream-connection.js";
import {
  errorText,
  isRefusal,
  linked,
  sleep,
  type Context,
  type Source,
} from "./stream-context.js";
import { createFallback } from "./stream-fallback.js";
import { beatArgs, createHeartbeat } from "./stream-heartbeat.js";
import { isOlder } from "./stream-older.js";

/** Connections in a row without a greeting before polling stands in. */
const ATTEMPTS = 3;
/** Connections in a row that were greeted and cut at once before that is worth saying. */
const CUTS = 5;

/** Up to half, so that many clients don't all come back at the same moment. */
const jittered = (ms: number): number => ms * (1 - Math.random() / 2);

/** Keep this window connected to a hosted Tower, by whatever way gets through. */
export function runRemote(ctx: Context, remote: RemoteConfig): Source {
  streamUrl(ctx, remote); // an address that isn't one fails here, not for ever in the loop
  const { timing } = ctx;
  let live = false;
  let greetedAt = 0;
  let failures = 0;
  let cuts = 0;
  let backoff = timing.backoffMs;
  let saidRefused = false;
  let saidReplaced = false;
  let saidWait = false;
  let wake: (() => void) | undefined;

  const heartbeat = createHeartbeat(
    ctx,
    (signal) =>
      withRemote(
        remote,
        async (call) => (await call("heartbeat_worker", beatArgs(ctx))) as HeartbeatWorkerOutput,
        { signal },
      ),
    () => live,
  );

  const accepted = (): void => {
    saidRefused = false;
    heartbeat.hold(false);
  };
  const refused = (err: unknown): void => {
    heartbeat.hold(true);
    if (saidRefused) return;
    saidRefused = true;
    const minutes = Math.ceil(timing.authRetryMs / 60_000);
    ctx.log(`Tower refused this client: ${errorText(err)}. Trying again every ${minutes} min.`);
  };
  const fallback = createFallback(ctx, remote, {
    refused,
    recovered: () => wake?.(),
    succeeded: accepted,
  });

  const connect = (): Promise<Outcome> =>
    openStream(ctx, remote, (version) => {
      live = true;
      greetedAt = Date.now();
      failures = 0;
      saidWait = false;
      accepted();
      if (fallback.stop()) ctx.log(`back on the stream (Tower ${version})`);
    });

  /** Wait before asking the stream again, or less when the server seems to be back. */
  const waitForProbe = async (ms: number): Promise<void> => {
    const early = linked(ctx.closed);
    wake = early.abort;
    await sleep(ms, early.signal);
    wake = undefined;
    early.done();
  };

  /** One that lasted was fine. Else keep backing off, or this would go round at full speed. */
  const noteEnd = (why: string): void => {
    const lasted = Date.now() - greetedAt >= timing.helloMs;
    cuts = lasted ? 0 : cuts + 1;
    if (lasted) backoff = timing.backoffMs;
    if (cuts === CUTS) ctx.log(`the stream keeps being cut right after it opens (${why})`);
  };

  const turnedAway = (err: unknown): Promise<void> => {
    fallback.stop();
    failures = 0;
    refused(err);
    return sleep(timing.authRetryMs, ctx.closed);
  };

  const afterwards = async ({ error, hello, replaced, why }: Outcome): Promise<void> => {
    if (isRefusal(error)) return turnedAway(error);
    if (error?.status === 404 && (await isOlder(ctx, remote, ctx.closed))) {
      fallback.use("older");
      return waitForProbe(timing.probeMs);
    }
    if (replaced) {
      if (!saidReplaced) {
        ctx.log("another connection took over this session, waiting before trying again");
      }
      saidReplaced = true;
      return sleep(timing.replacedMs, ctx.closed);
    }
    const reason = error ? errorText(error) : (why ?? "the server closed it");
    if (hello) noteEnd(reason);
    else failures++;
    const asked = error?.retryAfterMs ?? 0;
    if (asked > timing.maxBackoffMs && !saidWait) {
      saidWait = true;
      ctx.log(`Tower asked this client to wait ${Math.ceil(asked / 1000)} s (${reason})`);
    }
    if (failures >= ATTEMPTS) {
      fallback.use("poll", reason);
      return waitForProbe(Math.max(timing.probeMs, asked));
    }
    await sleep(Math.max(asked, jittered(backoff)), ctx.closed);
    backoff = Math.min(backoff * 2, timing.maxBackoffMs);
  };

  const run = async (): Promise<void> => {
    await heartbeat.beat(); // the server learns that this window is listening
    heartbeat.start();
    if (ctx.beatOnly) return;
    while (!ctx.closed.aborted) {
      try {
        const outcome = await connect();
        live = false;
        // What is still queued counts as received, so the next request mustn't ask for it.
        await ctx.delivery.idle();
        if (ctx.closed.aborted) return;
        await afterwards(outcome).catch((err: unknown) => {
          if (isRefusal(err)) return turnedAway(err);
          throw err;
        });
      } catch (err) {
        ctx.log(`the stream client hit an error, carrying on — ${errorText(err)}`);
        await sleep(timing.maxBackoffMs, ctx.closed);
      }
      await heartbeat.beat({ fresh: true }); // the server may have forgotten this session
    }
  };
  void run();

  return {
    stop() {
      heartbeat.stop();
      fallback.stop();
    },
    release() {},
  };
}
