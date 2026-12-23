import { existsSync } from "node:fs";
import { join } from "node:path";
import { checkoutRoot } from "./programs.js";

/**
 * Stopping a worker. After a file called `.tower/STOP` it takes nothing new, and stops when
 * the task it is on is done. After Ctrl+C, SIGTERM or a closed terminal the agent it runs is
 * stopped as well, and Tower is told, so the task goes back to the others at once. A second Ctrl+C doesn't
 * wait for any of that.
 */

/** How long all of it may take. */
export const GOODBYE_MS = 3_000;
const LOOK_MS = 1_000;
/** The last is a terminal that was closed. The agent has a process group of its own, so
 * nothing else would stop it. */
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export interface StopDeps {
  /** Tests: where Ctrl+C comes from, and how it is passed on. */
  signals?: Pick<NodeJS.EventEmitter, "once" | "off"> | undefined;
  reraise?: ((signal: NodeJS.Signals) => void) | undefined;
}

export interface Stop {
  /** Aborted when nothing new may be started. */
  enough: AbortSignal;
  /** Aborted when what is running has to stop too. */
  now: AbortSignal;
  /** As if Ctrl+C had been pressed. */
  interrupt(): void;
  /** Everything is done: let a signal do what it does. */
  finish(): void;
}

export function createStop(cwd: string, say: (line: string) => void, deps: StopDeps): Stop {
  const signals = deps.signals ?? process;
  const reraise = deps.reraise ?? ((signal: NodeJS.Signals) => process.kill(process.pid, signal));
  const enough = new AbortController();
  const now = new AbortController();
  const files = [checkoutRoot(cwd), cwd].map((folder) => join(folder, ".tower", "STOP"));
  let by: NodeJS.Signals | undefined;
  let patience: NodeJS.Timeout | undefined;

  const pass = (): void => {
    clearTimeout(patience);
    const signal = by;
    by = undefined;
    if (signal) reraise(signal);
  };
  const quiet = (): void => {
    clearInterval(looking);
    for (const name of SIGNALS) signals.off(name, onSignal);
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    if (now.signal.aborted) return;
    by = signal;
    quiet(); // the next one is not ours any more, and ends the process
    patience = setTimeout(pass, GOODBYE_MS);
    enough.abort();
    now.abort();
  };
  const look = (): void => {
    const file = files.find((one) => existsSync(one));
    if (enough.signal.aborted || !file) return;
    say(`🛑 ${file} exists — worker stopping. Delete the file to run again.`);
    clearInterval(looking);
    enough.abort();
  };
  const looking = setInterval(look, LOOK_MS);
  for (const name of SIGNALS) signals.once(name, onSignal);
  look();

  return {
    enough: enough.signal,
    now: now.signal,
    interrupt: () => onSignal("SIGINT"),
    finish() {
      quiet();
      pass();
    },
  };
}
