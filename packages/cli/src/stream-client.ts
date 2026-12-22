import type { SessionMode, WorkerStatus } from "@tower/shared";
import type { TowerService } from "@tower/server";
import type { Identity } from "./identity.js";
import type { RemoteConfig } from "./remote.js";
import {
  DEFAULT_TIMING,
  sleep,
  type Context,
  type OnEvent,
  type StreamTiming,
} from "./stream-context.js";
import { createDelivery } from "./stream-delivery.js";
import { runLocal } from "./stream-local.js";
import { runRemote } from "./stream-remote.js";

export { DEFAULT_TIMING, type OnEvent, type StreamTiming };

export interface SubscribeOptions {
  /** Absent: local mode, the .tower/tower.db of `cwd`. */
  remote?: RemoteConfig;
  cwd: string;
  /** From identity.ts, with the session id. */
  identity: Identity;
  /** Asked before every heartbeat, when it can change. */
  mode: SessionMode | (() => SessionMode);
  runner: string;
  maxConcurrent?: number;
  /** Asked before every heartbeat; a worker says "low" while it cools down. */
  status?: () => WorkerStatus;
  /** Only for the fallbacks, default 15 s. */
  pollMs?: number;
  /** Default: stderr. */
  log?: (line: string) => void;
  /** Local mode: the caller's own service, which the caller keeps up and closes. */
  service?: TowerService;
  timing?: Partial<StreamTiming>;
}

const toStderr = (line: string): void => {
  process.stderr.write(`Tower: ${line}\n`);
};

/**
 * Call `onEvent` once for every event meant for this window, in order, until `close()`.
 * Without it, only say that this window is there, so that it keeps its claims and tasks.
 *
 * An event waits until the handler is done with the one before, so a handler that does
 * whole tasks keeps everything else waiting: start those from it, and return.
 *
 * Nothing here keeps the process alive between connections: whoever listens does that.
 * `close()` leaves the session on the server; the caller decides whether it has ended.
 */
export function subscribe(opts: SubscribeOptions, onEvent?: OnEvent): { close(): Promise<void> } {
  const closed = new AbortController();
  let silent = false;
  const log = (line: string): void => {
    if (silent) return;
    try {
      (opts.log ?? toStderr)(line);
    } catch {
      // a log that fails must not stop the events
    }
  };
  const timing = { ...DEFAULT_TIMING, ...opts.timing };
  const ctx: Context = {
    opts,
    timing,
    log,
    closed: closed.signal,
    delivery: createDelivery(onEvent ?? (() => {}), {
      log,
      closed: closed.signal,
      slowMs: timing.slowMs,
    }),
    beatOnly: onEvent === undefined,
  };
  const source = opts.remote ? runRemote(ctx, opts.remote) : runLocal(ctx);

  const shutDown = async (): Promise<void> => {
    closed.abort();
    source.stop();
    // A handler that is running gets a moment to finish. The process stays for that long,
    // or whatever the caller does after closing would never happen.
    const finished = new AbortController();
    await Promise.race([ctx.delivery.idle(), sleep(timing.closeWaitMs, finished.signal, true)]);
    finished.abort();
    silent = true;
    try {
      source.release();
    } catch {
      // nothing left to tell
    }
  };
  let closing: Promise<void> | undefined;
  return { close: () => (closing ??= shutDown()) };
}
