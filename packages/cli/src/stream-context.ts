import type { TowerEvent } from "@tower/shared";
import type { SubscribeOptions } from "./stream-client.js";
import type { Delivery } from "./stream-delivery.js";

/** Every wait in the client. Tests shorten them. */
export interface StreamTiming {
  heartbeatMs: number;
  /** A heartbeat that takes longer is given up, so it can't hold the stream back. */
  beatTimeoutMs: number;
  /** A connection with no greeting by then doesn't count. */
  helloMs: number;
  /** The server sends a comment every 25 s; this long without a byte means it is gone. */
  idleMs: number;
  backoffMs: number;
  maxBackoffMs: number;
  replacedMs: number;
  authRetryMs: number;
  /** How often the stream is tried again while something else stands in for it. */
  probeMs: number;
  localMs: number;
  closeWaitMs: number;
  /** The longest wait a server can ask for: until then nothing arrives. */
  maxAskedMs: number;
  /** A handler busy for this long is reported, because everything else waits for it. */
  slowMs: number;
  /** How often unread mail on a 0.12 server is read again when its number hasn't changed. */
  rereadMs: number;
}

export const DEFAULT_TIMING: StreamTiming = {
  heartbeatMs: 20_000,
  beatTimeoutMs: 10_000,
  helloMs: 10_000,
  idleMs: 60_000,
  backoffMs: 1_000,
  maxBackoffMs: 30_000,
  replacedMs: 300_000,
  authRetryMs: 300_000,
  probeMs: 300_000,
  localMs: 500,
  closeWaitMs: 2_000,
  maxAskedMs: 300_000,
  slowMs: 180_000,
  rereadMs: 10 * 60_000,
};

export const DEFAULT_POLL_MS = 15_000;

export type OnEvent = (event: TowerEvent) => void | Promise<void>;

/** What every part of one subscription shares. */
export interface Context {
  opts: SubscribeOptions;
  timing: StreamTiming;
  /** Never throws, and says nothing once the subscription is closed. */
  log: (line: string) => void;
  /** Aborted by `close()`. */
  closed: AbortSignal;
  delivery: Delivery;
  /** Nobody wants the events. */
  beatOnly: boolean;
}

/** A running subscription, local or remote. */
export interface Source {
  /** Stop looking and beating. */
  stop(): void;
  /** Let go of what was opened, once no handler is using it. */
  release(): void;
}

export const errorText = (err: unknown): string => {
  if (!(err instanceof Error)) return String(err);
  // fetch says only "fetch failed"; what went wrong is one level down.
  return err.cause instanceof Error ? `${err.message}: ${err.cause.message}` : err.message;
};

/**
 * A signal of its own that also follows `parent`, with an optional time limit.
 * `done()` lets go of the parent, which lives as long as the subscription: thousands of
 * requests must not pile up on it.
 */
export function linked(
  parent: AbortSignal,
  ms?: number,
): { signal: AbortSignal; abort: () => void; limit: (ms: number) => void; done: () => void } {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const abort = (): void => controller.abort();
  const limit = (within: number): void => {
    clearTimeout(timer);
    timer = setTimeout(abort, within);
    timer.unref();
  };
  if (parent.aborted) abort();
  else parent.addEventListener("abort", abort, { once: true });
  if (ms !== undefined) limit(ms);
  const done = (): void => {
    clearTimeout(timer);
    parent.removeEventListener("abort", abort);
  };
  return { signal: controller.signal, abort, limit, done };
}

/** Wait, or less if `signal` aborts. The process may exit meanwhile, unless it is `held`. */
export function sleep(ms: number, signal?: AbortSignal, held = false): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const end = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    if (!held) timer.unref();
    signal?.addEventListener("abort", end, { once: true });
  });
}

/** A request the server turned down, by HTTP status. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

/** The token is wrong or may not do this. Asking again soon only locks the address out. */
export function isRefusal(err: unknown): boolean {
  const { status, code, name } = (err ?? {}) as { status?: number; code?: number; name?: string };
  return [status, code].some((n) => n === 401 || n === 403) || name === "UnauthorizedError";
}
