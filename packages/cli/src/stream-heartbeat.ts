import type { HeartbeatWorkerInput, HeartbeatWorkerOutput } from "@tower/shared";
import { errorText, isRefusal, linked, type Context } from "./stream-context.js";

/** Everything the server should know about this window. */
export function beatArgs(ctx: Context): HeartbeatWorkerInput {
  const { identity, mode, runner, maxConcurrent, status } = ctx.opts;
  return {
    ...identity,
    mode: typeof mode === "function" ? mode() : mode,
    runner,
    ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
    status: status?.() ?? "ok",
  };
}

export interface Heartbeat {
  /** Beat now. One at a time; a second call waits for the running one, and a `fresh` one
   * then sends its own, as the running one may have gone to a server that is no more.
   * Never throws. */
  beat(opts?: { fresh?: boolean }): Promise<void>;
  start(): void;
  stop(): void;
  /** While the server refuses the token, the timer stays quiet. */
  hold(refused: boolean): void;
}

export function createHeartbeat(
  ctx: Context,
  send: (signal: AbortSignal) => Promise<HeartbeatWorkerOutput> | HeartbeatWorkerOutput,
  /** A live stream would not notice a refused heartbeat, so it has to be said. */
  connected: () => boolean = () => false,
): Heartbeat {
  let running: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let held = false;
  let notBefore = 0;
  let failing = false;
  let warned = false;

  const once = async (): Promise<void> => {
    const attempt = linked(ctx.closed, ctx.timing.beatTimeoutMs);
    const givenUp = new Promise<never>((_, reject) =>
      attempt.signal.addEventListener("abort", () => reject(new Error("no answer in time"))),
    );
    try {
      const { warning } = await Promise.race([send(attempt.signal), givenUp]);
      failing = false;
      if (warning && !warned) {
        warned = true;
        ctx.log(warning);
      }
    } catch (err) {
      if (ctx.closed.aborted) return;
      if (isRefusal(err)) {
        notBefore = Date.now() + ctx.timing.authRetryMs;
        if (!connected()) return; // the stream is refused too, and says why
      }
      if (!failing) ctx.log(`heartbeat failed, will keep trying — ${errorText(err)}`);
      failing = true;
    } finally {
      attempt.done();
    }
  };

  const beat = async ({ fresh = false } = {}): Promise<void> => {
    if (fresh) await running;
    if (ctx.closed.aborted) return;
    running ??= once().finally(() => (running = undefined));
    return running;
  };

  return {
    beat,
    start() {
      timer = setInterval(() => {
        if (!held && Date.now() >= notBefore) void beat();
      }, ctx.timing.heartbeatMs);
      timer.unref();
    },
    stop: () => clearInterval(timer),
    hold(refused) {
      held = refused;
      if (!refused) notBefore = 0;
    },
  };
}
