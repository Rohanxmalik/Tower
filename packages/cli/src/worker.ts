import { isAddressedTo, type DelegatedTask, type WorkerStatus } from "@tower/shared";
import type { Writer } from "./commands.js";
import { storeProblem, type BuildOptions } from "./lib.js";
import { isOtherWorkerHere, isWindowOpen, markWorking } from "./open-windows.js";
import { checkoutRoot } from "./programs.js";
import { protectedBranches, writePushRules } from "./push-rules.js";
import { remoteConfig } from "./remote.js";
import { subscribe } from "./stream-client.js";
import { homeDir } from "./user-config.js";
import { checkServerVersion, taskApi, workerSelf, type TaskApi } from "./worker-api.js";
import { defaultExec, needsPushRules, type Exec, type PermissionMode } from "./worker-exec.js";
import { leftCopies } from "./worker-place.js";
import { runTask } from "./worker-run.js";
import { createStop, type Stop, type StopDeps } from "./worker-stop.js";

export { checkServerVersion } from "./worker-api.js";
export {
  defaultExec,
  PERMISSION_MODES,
  runnerCommand,
  type Exec,
  type PermissionMode,
  type RunnerCmd,
} from "./worker-exec.js";

/**
 * `tower work`: waits for tasks sent to this agent, confirms them (unless --auto), accepts
 * first-wins, runs the local coding agent headlessly on an isolated branch, pushes, and
 * reports back.
 *
 * What the server pushes is only a doorbell. Whoever rings, the worker asks what is open
 * and tries each in turn, so an event that is lost, late or repeated costs nothing.
 */

export interface WorkerOptions extends StopDeps {
  /** Whose inbox this worker drains. */
  agentId: string;
  repo: string;
  runner: "claude" | "codex" | "cmd";
  /** claude runner: "acceptEdits" (default — edits auto-accepted, Bash still gated), "auto"
   * (Claude checks each action itself) or "bypass" (--dangerously-skip-permissions). The
   * last two let the task run git pull/tests/builds, and carry the push rules. "bypass" is
   * only sensible where a human approves each task (--approve remote) or on a trusted clone. */
  permissionMode?: PermissionMode;
  /** runner "cmd": operator-authored shell command; receives the task prompt on STDIN. */
  cmdTemplate?: string;
  /** How often to ask where nothing can ring: without the stream, or while there is no
   * repository here. */
  intervalMs?: number;
  /** Skip per-task confirmation. Required to run without a TTY. */
  auto?: boolean;
  /** Only accept tasks sent by these agents: `alice/claude`, or `alice` for all of hers. */
  allowFrom?: string[];
  /** Park each task for approval from the board/phone instead of the terminal. */
  remoteApprove?: boolean;
  maxMinutes?: number;
  branchPrefix?: string;
  push?: boolean;
  pr?: boolean;
  /** Cap on tasks STARTED per rolling 24h; over it the worker reports "low" capacity
   * and accepts nothing until the window frees up. In-memory — a restart resets it. */
  budget?: number;
  /** Tasks at once, default 1. With more, each gets a working copy of its own. */
  maxConcurrent?: number;
  /** Tests: stop after N rounds (default: run forever). */
  ticks?: number;
  /** Ask anyway after this long without hearing anything. */
  idleMs?: number;
  exec?: Exec;
  /** Asks at the terminal. `undefined` means Ctrl+C at the question. Aborting takes it back. */
  ask?: (q: string, signal?: AbortSignal) => Promise<string | undefined>;
  /** Injectable clock (tests). */
  now?: () => number;
  subscribe?: typeof subscribe;
}

const INTERVAL_MS = 15_000;
const IDLE_MS = 5 * 60_000;
/** Cooldown after a rate-limit failure: report "low" capacity, accept nothing, self-recover. */
export const COOLDOWN_MS = 10 * 60_000;
/** Something here has to change first, such as a path that is too long for git. */
const NO_PLACE_MS = 10 * 60_000;
/** Rolling window for --budget. */
export const BUDGET_WINDOW_MS = 24 * 60 * 60_000;
/** Runner output that means "the agent is out of tokens/requests", not "the task is bad".
 * Vendors expose no quota API, so exhaustion is detected from the failure text. */
export const RATE_LIMIT_RE = /rate.?limit|too many requests|\b429\b|quota|usage limit|exhaust/i;

const id8 = (task: DelegatedTask): string => task.id.slice(0, 8);
const textOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Something may be new. Rung while nobody waits, it counts for the next wait. */
class Doorbell {
  private rung = false;
  private wake?: (() => void) | undefined;

  ring(): void {
    this.rung = true;
    this.wake?.();
  }

  /** Until it rings, or for so long. This is also what keeps the process alive. */
  async wait(ms: number): Promise<void> {
    if (!this.rung) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    this.wake = undefined;
    this.rung = false;
  }
}

/**
 * How much this worker can take. Vendors expose no "tokens remaining" API, so it watches its
 * own failures: one that looks like a rate limit → 10-min cooldown; over --budget → "low"
 * until the 24h window frees.
 */
class Capacity {
  private cooldownUntil = 0;
  private started: number[] = [];
  private saidLow = false;

  constructor(
    private readonly budget: number | undefined,
    private readonly now: () => number,
    private readonly out: Writer,
  ) {}

  /** When there is room again, or 0 when there is now. */
  private lowUntil(): number {
    const now = this.now();
    this.started = this.started.filter((at) => at >= now - BUDGET_WINDOW_MS);
    if (this.cooldownUntil > now) return this.cooldownUntil;
    const over = this.budget !== undefined && this.started.length >= this.budget;
    return over ? this.started[0]! + BUDGET_WINDOW_MS : 0;
  }

  status = (): WorkerStatus => (this.lowUntil() ? "low" : "ok");

  /** How long there is no room, said once. */
  wait(): number | undefined {
    const until = this.lowUntil();
    if (until && !this.saidLow) {
      this.out(
        this.cooldownUntil > this.now()
          ? `⏸ capacity low — not accepting tasks during cooldown`
          : `⏸ budget reached (${this.budget} task(s)/24h) — not accepting more until the window frees`,
      );
    }
    this.saidLow = until > 0;
    return until ? until - this.now() + 1 : undefined;
  }

  start(): void {
    this.started.push(this.now());
  }

  failed(output: string): void {
    if (!RATE_LIMIT_RE.test(output)) return;
    this.cooldownUntil = this.now() + COOLDOWN_MS;
    const until = new Date(this.cooldownUntil).toLocaleTimeString();
    this.out(`⚠ capacity low — rate limit in runner output; cooling down until ${until}`);
  }
}

/** Says why the worker can't start, if it can't. */
function problemWith(opts: WorkerOptions): string | undefined {
  if (opts.runner === "cmd" && !opts.cmdTemplate) {
    return `runner "cmd" needs --cmd "<command>" (it receives the task prompt on stdin).`;
  }
  if (opts.runner === "cmd" && opts.cmdTemplate?.includes("{{task}}")) {
    // Refuse rather than silently run with a literal "{{task}}": substitution was
    // removed because splicing task text into a shell string is command injection.
    return (
      `--cmd no longer substitutes {{task}} (command-injection risk). ` +
      `Your command now receives the task prompt on STDIN — drop {{task}} and read stdin.`
    );
  }
  if (!opts.auto && !opts.remoteApprove && !opts.ask && !process.stdin.isTTY) {
    return "No terminal to confirm tasks on — pass --auto or --approve remote (see docs/worker.md).";
  }
  return undefined;
}

class Worker {
  private readonly running = new Map<string, Promise<void>>();
  /** Tasks the human said yes to, so a refused one isn't asked about every round. */
  private readonly agreed = new Set<string>();
  private readonly declined = new Set<string>();
  /** The answer to "accept" never came, so they may be ours already: ask again. */
  private readonly unsure = new Map<string, DelegatedTask>();
  private readonly strangers = new Set<string>();
  private readonly max: number;
  private readonly intervalMs: number;
  private readonly root: string;
  private saidWhy: string | undefined;
  private noPlaceUntil = 0;
  private problem: string | undefined;

  constructor(
    private readonly cwd: string,
    private readonly opts: WorkerOptions,
    private readonly api: TaskApi,
    private readonly bell: Doorbell,
    private readonly capacity: Capacity,
    private readonly stop: Stop,
    private readonly sessionId: string,
    private readonly pushRules: string | undefined,
    private readonly warn: (warning: string) => void,
    private readonly out: Writer,
  ) {
    this.max = opts.maxConcurrent ?? 1;
    this.intervalMs = opts.intervalMs ?? INTERVAL_MS;
    this.root = checkoutRoot(cwd);
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private get enough(): boolean {
    return this.stop.enough.aborted;
  }

  async work(): Promise<void> {
    const { ticks } = this.opts;
    for (let tick = 0; !this.enough && (ticks === undefined || tick < ticks); tick++) {
      const again = await this.tryRound();
      if (this.enough || tick + 1 === ticks) break;
      await this.bell.wait(again);
    }
    await Promise.all(this.running.values());
  }

  private async tryRound(): Promise<number> {
    try {
      const again = await this.round();
      this.problem = undefined;
      return again;
    } catch (err) {
      const problem = textOf(err);
      if (problem !== this.problem) this.out(`worker error: ${problem}`);
      this.problem = problem;
      return this.intervalMs;
    }
  }

  /** Try what is open. Returns how long to wait before trying again unasked. */
  private async round(): Promise<number> {
    // Strangers wake nobody, so for those let in by name nothing rings either.
    const unasked = this.opts.idleMs ?? IDLE_MS;
    const waits = [this.opts.allowFrom ? Math.min(this.intervalMs, unasked) : unasked];
    // Presence and self-reported capacity for the board.
    const warning = await this.api.heartbeat(this.capacity.status());
    if (warning) this.warn(warning);
    const low = this.capacity.wait();
    if (low !== undefined) return Math.min(low, ...waits); // accept nothing until it clears

    const candidates = await this.candidates();
    // Remote-approve: a human OKs each task from the board/phone. Park un-parked tasks,
    // ignore rejected ones, and only run once approved.
    const ready = this.opts.remoteApprove
      ? candidates.filter((t) => t.approval === "approved" || this.unsure.has(t.id))
      : candidates;
    for (const task of ready) {
      if (this.enough || this.running.size >= this.max || this.capacity.wait() !== undefined) break;
      const wait = await this.attempt(task);
      if (wait === "leave") return Math.min(this.intervalMs, ...waits);
      if (wait === "ran") break; // that took a while: look again what is open now
      if (wait !== undefined) waits.push(wait);
    }
    if (this.opts.remoteApprove && !this.enough) {
      const parked = await this.park(candidates.filter((t) => t.approval == null));
      // Being approved rings, but only on a server that can.
      if (parked || candidates.some((t) => t.approval === "pending")) waits.push(this.intervalMs);
    }
    return Math.min(...waits);
  }

  private async candidates(): Promise<DelegatedTask[]> {
    const { allowFrom } = this.opts;
    const open = (await this.api.listOpen()).filter((t) => !this.unsure.has(t.id));
    return [...this.unsure.values(), ...open]
      .filter((t) => !allowFrom || allowFrom.some((a) => isAddressedTo(a, t.fromAgentId)))
      .filter((t) => !t.held && !this.running.has(t.id) && !this.declined.has(t.id))
      .filter((t) => !t.unknownSender || Boolean(allowFrom) || this.skipStranger(t))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  private skipStranger(task: DelegatedTask): false {
    if (!this.strangers.has(task.id)) {
      this.out(
        `⏭ task ${id8(task)} is from ${task.fromAgentId}, whom this repo doesn't know. ` +
          `To run it: --allow-from ${task.fromAgentId}`,
      );
    }
    this.strangers.add(task.id);
    return false;
  }

  /** Somebody may be editing here, or another task may be running. */
  private apart(): string | undefined {
    if (isWindowOpen(this.root)) return "an editor window is open in it";
    if (isOtherWorkerHere(this.root, this.sessionId)) return "another worker is running in it";
    return this.max > 1 ? "several tasks may run at once" : undefined;
  }

  /** Returns how long until this one is worth another try, "leave" when no other task has a
   * chance here either, or "ran". */
  private async attempt(task: DelegatedTask): Promise<number | "leave" | "ran" | undefined> {
    const { ask, auto, remoteApprove } = this.opts;
    if (await this.isStuck(task)) return "leave";
    if (ask && !auto && !remoteApprove && !this.agreed.has(task.id)) {
      if (!(await this.confirmed(task, ask))) return undefined;
    }
    if (this.enough) return undefined;
    // After the question: people think about it for as long as they like, and open a window
    // meanwhile.
    const apart = this.apart();

    const again = this.unsure.has(task.id);
    this.unsure.set(task.id, task);
    const answer = await this.api.accept(task.id, again);
    this.unsure.delete(task.id);
    // Someone else won, or it is reserved or not ours. The next one may not be.
    if (!answer.ok) return answer.retryAfterMs === undefined ? undefined : answer.retryAfterMs + 50;
    this.capacity.start();
    const run = this.run(task, apart);
    this.running.set(task.id, run);
    if (this.max > 1) return undefined;
    await run;
    return "ran";
  }

  private async run(task: DelegatedTask, apart: string | undefined): Promise<void> {
    const { cwd, opts, api, out, pushRules } = this;
    const onFailure = (output: string): void => this.capacity.failed(output);
    const onNoPlace = (): void => void (this.noPlaceUntil = this.now() + NO_PLACE_MS);
    try {
      await runTask(
        { cwd, opts, api, out, stop: this.stop.now, apart, pushRules, onFailure, onNoPlace },
        task,
      );
    } catch (err) {
      out(`worker error: ${textOf(err)}`);
    } finally {
      this.running.delete(task.id);
      this.bell.ring(); // there is room for the next one
    }
  }

  /** Asked before accepting: where nothing can be done a task can only fail, while one that is
   * left open can still be done here later, or by another worker. */
  private async isStuck(task: DelegatedTask): Promise<boolean> {
    const exec = this.opts.exec ?? defaultExec;
    const head = ["rev-parse", "--verify", "--quiet", "HEAD"];
    const why =
      this.now() < this.noPlaceUntil
        ? "there was no place to do the last task (see above), so nothing new for 10 minutes"
        : (await exec("git", head, { cwd: this.cwd })).code !== 0
          ? "no git repository with a commit here"
          : undefined;
    if (why && why !== this.saidWhy) this.out(`⏸ ${why} — leaving task ${id8(task)} open`);
    this.saidWhy = why;
    return why !== undefined;
  }

  private async confirmed(
    task: DelegatedTask,
    ask: NonNullable<WorkerOptions["ask"]>,
  ): Promise<boolean> {
    const question =
      `Run task ${id8(task)} from ${task.fromAgentId}: ` + `"${task.body.slice(0, 80)}"? [y/N]: `;
    let leave = (): void => {};
    const stopped = new Promise<"stopped">((resolve) => {
      leave = () => resolve("stopped");
      this.stop.enough.addEventListener("abort", leave, { once: true });
    });
    const answer = await Promise.race([ask(question, this.stop.enough), stopped]);
    this.stop.enough.removeEventListener("abort", leave);
    if (answer === undefined) this.stop.interrupt();
    if (answer === undefined || this.enough) return false;
    const yes = /^y(es)?$/i.test(answer.trim());
    if (!yes) this.out(`skipped task ${id8(task)} (answered no)`);
    (yes ? this.agreed : this.declined).add(task.id);
    return yes;
  }

  private async park(tasks: DelegatedTask[]): Promise<boolean> {
    let parked = false;
    for (const task of tasks) {
      if (this.enough || !(await this.api.requestApproval(task.id))) continue;
      parked = true;
      this.out(`⏸ task ${id8(task)} from ${task.fromAgentId} — awaiting approval on the board`);
    }
    return parked;
  }
}

/** Claude acting by itself gets the push rules of `tower start`. */
function pushRulesFor(cwd: string, opts: WorkerOptions): string | undefined {
  if (!needsPushRules(opts)) return undefined;
  return writePushRules(homeDir(), protectedBranches(checkoutRoot(cwd)).branches);
}

export async function cmdWork(
  cwd: string,
  opts: WorkerOptions,
  out: Writer,
  build?: BuildOptions,
): Promise<void> {
  const remote = remoteConfig();
  out(
    `tower work — agent ${opts.agentId} on ${opts.repo} · runner ${opts.runner} · ` +
      `${opts.auto ? "AUTO (no per-task confirmation)" : "CONFIRM each task"} · ` +
      `allow-from ${opts.allowFrom?.join(",") ?? "anyone"} · server ${remote?.url ?? "local"}`,
  );
  const problem = problemWith(opts) ?? (remote ? undefined : storeProblem(cwd));
  if (problem) return out(problem);
  const pushRules = pushRulesFor(cwd, opts);
  if (remote) await checkServerVersion(remote.url, out);

  const stop = createStop(cwd, out, opts);
  const bell = new Doorbell();
  stop.enough.addEventListener("abort", () => bell.ring(), { once: true });
  const capacity = new Capacity(opts.budget, opts.now ?? Date.now, out);
  const self = workerSelf(cwd, opts);
  const offered = new Set<string>();
  const api = taskApi(cwd, opts, self, (id) => offered.has(id), build);
  const warnings = new Set<string>();
  const warn = (warning: string): void => {
    if (!warnings.has(warning)) out(`⚠ ${warning}`);
    warnings.add(warning);
  };

  // Its heartbeats also keep this worker's leases, however long a task takes. Messages are
  // left alone: they are for the person's own session.
  const subscription = (opts.subscribe ?? subscribe)(
    {
      cwd,
      ...(remote ? { remote } : {}),
      identity: self.identity,
      mode: "worker",
      runner: opts.runner,
      ...(opts.maxConcurrent ? { maxConcurrent: opts.maxConcurrent } : {}),
      status: capacity.status,
      pollMs: opts.intervalMs ?? INTERVAL_MS,
      log: warn,
    },
    ({ type, taskId }) => {
      if (type !== "task_offered" || !taskId) return;
      offered.add(taskId);
      bell.ring();
    },
  );
  const { sessionId } = self.identity;
  const worker = new Worker(
    ...([cwd, opts, api, bell, capacity, stop, sessionId, pushRules, warn, out] as const),
  );
  if (!isOtherWorkerHere(cwd, sessionId)) {
    for (const path of leftCopies(cwd))
      out(`⚠ left by a worker that didn't get to tidy up: ${path}`);
  }
  const unmark = markWorking(cwd, sessionId);
  try {
    if (!stop.enough.aborted) await worker.work();
  } finally {
    unmark();
    await subscription.close();
    await api.end().catch((err: unknown) => out(`could not end the session: ${textOf(err)}`));
    stop.finish();
  }
}
