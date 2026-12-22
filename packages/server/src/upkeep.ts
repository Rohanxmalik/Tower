import type { TowerService } from "./service.js";

/** How often to look for agents that went quiet. */
const SWEEP_MS = 5_000;
/** How often to look for events another process wrote: a CLI beside a local server. */
const WATCH_MS = 1_000;

/**
 * The work nobody calls Tower for. A crashed editor tells no one, so somebody has to
 * notice; and that somebody is every process that serves agents, hosted or local.
 * `everyMs` replaces both intervals in tests. Returns how to stop.
 */
export function startUpkeep(service: TowerService, everyMs?: number): () => void {
  const guarded = (what: string, fn: () => void) => (): void => {
    try {
      fn();
    } catch (err) {
      process.stderr.write(`Tower: could not ${what} — ${String(err)}\n`);
    }
  };
  const sweep = guarded("reclaim lapsed work", () => service.sweep());
  const watch = guarded("look for new events", () => {
    service.store.adoptForeign();
    service.store.events.announce();
  });
  const timers = [setInterval(sweep, everyMs ?? SWEEP_MS), setInterval(watch, everyMs ?? WATCH_MS)];
  for (const timer of timers) timer.unref();
  return () => timers.forEach((timer) => clearInterval(timer));
}
