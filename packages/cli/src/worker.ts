import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
  DelegatedTask,
  ListTasksOutput,
  AcceptTaskOutput,
  OkOutput,
  GetDecisionsOutput,
  HeartbeatWorkerOutput,
  WorkerStatus,
} from "@tower/shared";
import { parseAddress, TOWER_VERSION } from "@tower/shared";
import { isOlderServer, remoteConfig, withRemote } from "./remote.js";
import { buildService, type BuildOptions } from "./lib.js";
import { localIdentity, repoIdentityFor, type Identity, type Writer } from "./commands.js";

/** Shell-out contract; injectable so tests can fake runners and failures. */
export type Exec = (
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs?: number; input?: string; shell?: boolean },
) => Promise<{ code: number; out: string; timedOut?: boolean }>;

/** execFile-based Exec that never throws: captures stdout+stderr, exit code, timeouts. */
export const defaultExec: Exec = (cmd, args, opts) =>
  new Promise((resolve) => {
    // Own the timeout instead of using execFile's: with shell:true the direct child is
    // cmd.exe/sh, and on Windows killing only it orphans the actual agent — which keeps
    // editing files after our git reset and holds the stdio pipes open (so the callback
    // would never fire). taskkill /T reaches the whole tree. Owning the flag also stops
    // a maxBuffer kill from being misreported as a timeout.
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const child = execFile(
      cmd,
      args,
      {
        cwd: opts.cwd,
        // Agent CLIs (`claude`, `codex`) are .cmd shims on Windows; Node refuses to spawn
        // .cmd without a shell (CVE-2024-27980), so runners set shell:true. Their args are
        // all static — the untrusted prompt goes via stdin, never the command line.
        ...(opts.shell ? { shell: true } : {}),
        // cmd.exe needs verbatim args or Node's quoting breaks `/c <template>`.
        windowsVerbatimArguments: cmd === "cmd",
        maxBuffer: 10 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (timer) clearTimeout(timer);
        const out = `${stdout ?? ""}${stderr ?? ""}`;
        if (!err) return resolve({ code: 0, out });
        const code = typeof err.code === "number" ? err.code : 1;
        resolve({ code: code === 0 ? 1 : code, out, timedOut });
      },
    );
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        if (process.platform === "win32" && child.pid) {
          execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], () => {});
        } else {
          child.kill("SIGKILL");
        }
      }, opts.timeoutMs);
      timer.unref();
    }
    if (opts.input != null && child.stdin) {
      child.stdin.on("error", () => {}); // ignore EPIPE if the child exits early
      child.stdin.end(opts.input);
    }
  });

export interface WorkerOptions {
  /** Whose inbox this worker drains. */
  agentId: string;
  repo: string;
  runner: "claude" | "codex" | "cmd";
  /** claude runner: "acceptEdits" (default — edits auto-accepted, Bash still gated) or
   * "bypass" (--dangerously-skip-permissions — lets the task run git pull/tests/builds).
   * Only sensible where a human approves each task (--approve remote) or on a trusted clone. */
  permissionMode?: "acceptEdits" | "bypass";
  /** runner "cmd": operator-authored shell command; receives the task prompt on STDIN. */
  cmdTemplate?: string;
  intervalMs?: number;
  /** Skip per-task confirmation. Required to run without a TTY. */
  auto?: boolean;
  /** Only accept tasks sent by these agent ids. */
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
  /** Tests: stop after N poll cycles (default: run forever). */
  ticks?: number;
  exec?: Exec;
  ask?: (q: string) => Promise<string>;
  /** Injectable clock (tests). */
  now?: () => number;
  /** Tests: where Ctrl+C comes from, and how it is passed on. */
  signals?: Pick<NodeJS.EventEmitter, "once" | "off">;
  reraise?: (signal: NodeJS.Signals) => void;
}

export interface RunnerCmd {
  cmd: string;
  args: string[];
  /** Windows cmd.exe templates must be passed through unquoted. */
  verbatim?: boolean;
  /** Prompt to feed on stdin (keeps untrusted text off the command line). */
  input?: string;
  /** Run through a shell (needed for the `.cmd` agent shims on Windows). */
  shell?: boolean;
}

/** The headless command for each runner. Exported for tests and docs honesty. */
export function runnerCommand(
  opts: WorkerOptions,
  prompt: string,
  platform: NodeJS.Platform = process.platform,
): RunnerCmd {
  // claude/codex take the prompt on stdin, and run via the shell so the Windows `.cmd`
  // shim spawns (Node blocks bare .cmd execution). The whole invocation is one static
  // string (no args array → no DEP0190) and carries no untrusted text — the prompt is
  // piped on stdin, so there is nothing to escape or inject.
  if (opts.runner === "claude") {
    // acceptEdits (default) auto-accepts file edits but gates Bash — a task that needs to
    // run git pull / tests / a build gets blocked headlessly. "bypass" removes the gate so
    // the task can run commands (safe only with per-task human approval / a trusted clone).
    const perm =
      opts.permissionMode === "bypass"
        ? "--dangerously-skip-permissions"
        : "--permission-mode acceptEdits";
    return { cmd: `claude -p ${perm}`, args: [], input: prompt, shell: true };
  }
  if (opts.runner === "codex") {
    return { cmd: "codex exec --full-auto -", args: [], input: prompt, shell: true };
  }
  // Custom commands run exactly as the operator wrote them (trusted, static) and get
  // the prompt on STDIN too. Task text is NEVER substituted into the shell string —
  // a `{{task}}`-style splice would let a task body break out of any quoting and run
  // arbitrary commands on the worker machine.
  const template = opts.cmdTemplate ?? "";
  return platform === "win32"
    ? { cmd: "cmd", args: ["/d", "/s", "/c", template], verbatim: true, input: prompt }
    : { cmd: "sh", args: ["-c", template], input: prompt };
}

const TAIL_CHARS = 2000;
const tail = (s: string): string => s.slice(-TAIL_CHARS).trim();

/** Cooldown after a rate-limit failure: report "low" capacity, accept nothing, self-recover. */
export const COOLDOWN_MS = 10 * 60_000;
/** Rolling window for --budget. */
export const BUDGET_WINDOW_MS = 24 * 60 * 60_000;
/** Runner output that means "the agent is out of tokens/requests", not "the task is bad".
 * Vendors expose no quota API, so exhaustion is detected from the failure text. */
export const RATE_LIMIT_RE = /rate.?limit|too many requests|\b429\b|quota|usage limit|exhaust/i;

/** One-shot startup handshake: warn (never block) when server and worker drift by
 * major.minor. Pre-0.7 servers have no version in /health — silently skipped. */
export async function checkServerVersion(
  mcpUrl: string,
  out: Writer,
  f: typeof fetch = fetch,
): Promise<void> {
  try {
    const res = await f(new URL(mcpUrl).origin + "/health");
    if (!res.ok) return;
    const version = ((await res.json()) as { version?: string }).version;
    if (!version) return;
    const mm = (v: string) => v.split(".").slice(0, 2).join(".");
    if (mm(version) !== mm(TOWER_VERSION)) {
      out(
        `⚠ version drift: server ${version} vs worker ${TOWER_VERSION} — ` +
          `upgrade the older side (npm i -g tower-mcp@latest)`,
      );
    }
  } catch {
    // best-effort probe; a worker must start even if the server is briefly down
  }
}

interface TaskApi {
  listOpen(): Promise<DelegatedTask[]>;
  accept(taskId: string): Promise<boolean>;
  requestApproval(taskId: string): Promise<boolean>;
  /** Returns the server's warning, if it has one. */
  heartbeat(status: WorkerStatus): Promise<string | undefined>;
  /** Pinned team rules (decisions tagged "rule") — prepended to every task prompt. */
  rules(): Promise<GetDecisionsOutput["decisions"]>;
  complete(input: {
    taskId: string;
    success: boolean;
    result: string;
    commitSha?: string;
    prUrl?: string;
    filesChanged?: number;
  }): Promise<boolean>;
  /** The worker is stopping: don't offer it work it can't take. */
  end(): Promise<void>;
}

/**
 * This run of the worker: one session, so the server can give it a lease and renew it from
 * its heartbeats. The old git name and email hash go only with this machine's own address;
 * an `--agent` naming someone else must not inherit their mail.
 */
function workerSelf(cwd: string, opts: WorkerOptions) {
  const me: Identity = localIdentity(cwd, { runner: opts.runner, sessionId: randomUUID() });
  const own = me.agentId === opts.agentId;
  const legacyId = own && me.legacyId !== opts.agentId ? me.legacyId : undefined;
  const caller = { agentId: opts.agentId, sessionId: me.sessionId, mode: "worker" as const };
  return {
    caller,
    legacyId,
    beat: {
      ...caller,
      runner: opts.runner,
      ...(legacyId ? { legacyId } : {}),
      ...(own && me.personKey ? { personKey: me.personKey } : {}),
    },
  };
}

/** Task operations against the hosted Tower (TOWER_URL) or the local repo store. */
function taskApi(cwd: string, opts: WorkerOptions, build?: BuildOptions): TaskApi {
  const remote = remoteConfig();
  // Without it the worker looks in a different partition from the CLI that sent the task.
  const scope = { repo: opts.repo, ...repoIdentityFor(cwd, opts.repo) };
  const { caller, legacyId, beat } = workerSelf(cwd, opts);
  const query = (forAgentId: string) => ({ status: "open" as const, forAgentId, ...scope });
  // A 0.12 server matches ids exactly, so the old name and the bare person are asked for
  // too. Newer servers know both from the heartbeat, and may rightly refuse the old name.
  const queries = (older: boolean) =>
    [
      ...new Set([
        opts.agentId,
        ...(legacyId ? [legacyId] : []),
        ...(older ? [parseAddress(opts.agentId)?.person ?? opts.agentId] : []),
      ]),
    ].map(query);
  const goodbye = { ...beat, ...scope, status: "ok" as const, ended: true };
  // The first list wins: a task approved for this worker is not approved for its old name.
  const merged = (lists: DelegatedTask[][]): DelegatedTask[] =>
    lists.flat().filter((t, i, all) => all.findIndex((other) => other.id === t.id) === i);
  if (remote) {
    const send = async <T>(tool: string, args: Record<string, unknown>): Promise<T> =>
      (await withRemote(remote, (call) => call(tool, args))) as T;
    return {
      listOpen: async () =>
        withRemote(remote, async (call, version) => {
          const older = isOlderServer(version);
          const lists: DelegatedTask[][] = [];
          for (const q of older ? queries(true) : [query(opts.agentId)]) {
            lists.push(((await call("list_tasks", q)) as ListTasksOutput).tasks);
          }
          return merged(lists);
        }),
      accept: async (taskId) =>
        (await send<AcceptTaskOutput>("accept_task", { taskId, ...caller })).ok,
      requestApproval: async (taskId) =>
        (await send<OkOutput>("request_approval", { taskId, ...caller })).ok,
      heartbeat: async (status) =>
        (await send<HeartbeatWorkerOutput>("heartbeat_worker", { ...beat, ...scope, status }))
          .warning,
      rules: async () =>
        (await send<GetDecisionsOutput>("get_decisions", { tags: ["rule"] })).decisions,
      complete: async (input) =>
        (await send<OkOutput>("complete_task", { ...input, ...caller })).ok,
      end: async () => {
        await withRemote(remote, async (call, version) => {
          if (!isOlderServer(version)) await call("heartbeat_worker", goodbye);
        });
      },
    };
  }
  const local = <T>(fn: (svc: ReturnType<typeof buildService>) => T): T => {
    const svc = buildService(cwd, build);
    try {
      return fn(svc);
    } finally {
      svc.store.close();
    }
  };
  return {
    listOpen: async () => local((svc) => merged(queries(false).map((q) => svc.listTasks(q).tasks))),
    accept: async (taskId) => local((svc) => svc.acceptTask({ taskId, ...caller })).ok,
    requestApproval: async (taskId) =>
      local((svc) => svc.requestApproval({ taskId, ...caller })).ok,
    heartbeat: async (status) =>
      local((svc) => svc.heartbeatWorker({ ...beat, ...scope, status })).warning,
    rules: async () => local((svc) => svc.getDecisions({ tags: ["rule"] })).decisions,
    complete: async (input) => local((svc) => svc.completeTask({ ...input, ...caller })).ok,
    end: async () => {
      local((svc) => svc.heartbeatWorker(goodbye));
    },
  };
}

const DIRTY = "working tree dirty";
/** How long Ctrl+C waits for the server before stopping anyway. */
const GOODBYE_MS = 3000;

/** Also true when `git status` itself fails: a tree we cannot read is not safe to run in. */
async function isDirty(exec: Exec, cwd: string): Promise<boolean> {
  return (await exec("git", ["status", "--porcelain"], { cwd })).out.trim() !== "";
}

/** A retried task must not collide with the branch its earlier run left behind. */
async function freeBranch(exec: Exec, cwd: string, base: string): Promise<string> {
  // Bounded so a git that answers "exists" to everything cannot spin the worker forever;
  // the checkout that follows then reports the real problem.
  for (let attempt = 1; attempt < 100; attempt++) {
    const name = attempt === 1 ? base : `${base}-${attempt}`;
    const ref = ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`];
    if ((await exec("git", ref, { cwd })).code !== 0) return name;
  }
  return base;
}

/** One accepted task, end to end: branch → run agent → commit → push/PR → complete. */
async function runTask(
  cwd: string,
  opts: WorkerOptions,
  api: TaskApi,
  task: DelegatedTask,
  out: Writer,
  onFailureOutput?: (runOut: string) => void,
  stopped: () => boolean = () => false,
): Promise<void> {
  const exec = opts.exec ?? defaultExec;
  const git = (...args: string[]) => exec("git", args, { cwd });
  const id8 = task.id.slice(0, 8);
  /** Said when the server no longer counts the task as ours, so nobody is told the outcome. */
  const lost = (where: string): void =>
    out(
      `⚠ task ${id8}: Tower had given it back before it finished, so the result was not ` +
        `recorded. ${where}`,
    );
  const fail = async (result: string): Promise<void> => {
    const recorded = await api.complete({ taskId: task.id, success: false, result });
    if (!recorded) lost("Nothing was committed.");
    out(`❌ task ${id8} failed — ${result}`);
  };

  // Checked before accepting too; this catches an edit made in between.
  if (await isDirty(exec, cwd)) {
    return fail(`${DIRTY} — refusing to run (commit or stash first)`);
  }
  const head = (await git("rev-parse", "--abbrev-ref", "HEAD")).out.trim() || "main";
  // Detached, "HEAD" would mean the task branch by the time we return: keep the commit.
  const orig = head === "HEAD" ? (await git("rev-parse", "HEAD")).out.trim() : head;
  const branch = await freeBranch(exec, cwd, `${opts.branchPrefix ?? "tower/task-"}${id8}`);
  const checkout = await git("checkout", "-b", branch);
  // Carrying on would commit the run onto whatever branch the operator has checked out.
  if (checkout.code !== 0) return fail(`could not create branch ${branch} — ${tail(checkout.out)}`);
  const restore = () => git("checkout", orig);

  // Pinned team rules ride every prompt — phone-editable guardrails, no git commit.
  let rulesHeader = "";
  try {
    const rules = (await api.rules()).slice(0, 10);
    if (rules.length) {
      rulesHeader =
        "Team rules (follow these strictly):\n" +
        rules.map((r) => `- ${r.title}${r.body ? `: ${r.body}` : ""}`).join("\n") +
        "\n\n---\n\n";
    }
  } catch {
    // rules are best-effort — a fetch failure must not block the task
  }
  const prompt =
    rulesHeader +
    `${task.body}\n\n` +
    `(You are completing a task delegated via Tower by agent "${task.fromAgentId}". ` +
    `Work only within this repository; make the change complete and keep tests green. ` +
    `Tower's worker commits and pushes your changes on a fresh branch automatically when ` +
    `you finish — do NOT run git add / commit / push yourself.)`;
  const runner = runnerCommand(opts, prompt);
  const timeoutMs = (opts.maxMinutes ?? 15) * 60_000;
  const run = await exec(runner.cmd, runner.args, {
    cwd,
    timeoutMs,
    ...(runner.input != null ? { input: runner.input } : {}),
    ...(runner.shell ? { shell: true } : {}),
  });

  // Ctrl+C reaches the runner too. Stopping here leaves the tree as it is, not reset.
  if (stopped()) return;
  if (run.timedOut) {
    await git("reset", "--hard");
    await restore();
    onFailureOutput?.(run.out);
    return fail(`runner timed out after ${opts.maxMinutes ?? 15}m — ${tail(run.out)}`);
  }
  if (run.code !== 0) {
    await git("reset", "--hard");
    await restore();
    onFailureOutput?.(run.out);
    return fail(`runner exited ${run.code} — ${tail(run.out)}`);
  }

  await git("add", "-A");
  const staged = await git("diff", "--cached", "--quiet");
  const notes: string[] = [];
  let commitSha: string | undefined;
  let prUrl: string | undefined;
  // How many files the run touched — 0 means the runner did nothing. Surfaced on the task
  // so the board can show a no-op run as amber, not a green "done" (ISSUES/001).
  let filesChanged = 0;

  if (staged.code !== 0) {
    const numstat = await git("diff", "--cached", "--numstat");
    filesChanged = numstat.out.split("\n").filter((l) => l.trim() !== "").length;
    const title = task.body.split("\n")[0]!.slice(0, 60);
    await git("commit", "-m", `tower task ${id8}: ${title}`);
    commitSha = (await git("rev-parse", "HEAD")).out.trim();
    if (opts.push ?? true) {
      const push = await git("push", "-u", "origin", branch);
      if (push.code !== 0) {
        notes.push(`push failed: ${tail(push.out).slice(0, 200)}`);
      } else if (opts.pr ?? true) {
        const pr = await exec(
          "gh",
          [
            "pr",
            "create",
            "--title",
            `tower task ${id8}: ${title}`,
            "--body",
            `Delegated via Tower by ${task.fromAgentId}. Task ${task.id}.`,
            "--head",
            branch,
          ],
          { cwd, timeoutMs: 60_000 },
        );
        prUrl = pr.code === 0 ? /https:\/\/\S+/.exec(pr.out)?.[0] : undefined;
      }
    }
  } else {
    notes.push("runner finished with no file changes");
  }
  await restore();

  const result = [...notes, tail(run.out)].filter(Boolean).join(" — ") || "done";
  const recorded = await api.complete({
    taskId: task.id,
    success: true,
    result,
    filesChanged,
    ...(commitSha ? { commitSha } : {}),
    ...(prUrl ? { prUrl } : {}),
  });
  if (!recorded) {
    const work = commitSha
      ? `The work is commit ${commitSha.slice(0, 7)} on branch ${branch}`
      : `Nothing was committed; the branch is ${branch}`;
    return lost(`${work}${prUrl ? ` (${prUrl})` : ""}.`);
  }
  out(
    `✅ task ${id8} ${filesChanged === 0 ? "done (no file changes)" : "done"} — branch ${branch}` +
      (commitSha ? ` @ ${commitSha.slice(0, 7)}` : "") +
      (prUrl ? ` · ${prUrl}` : ""),
  );
}

/**
 * The worker daemon behind `tower work`: polls for delegated tasks addressed to this
 * agent, confirms (unless --auto), accepts first-wins, runs the local coding agent
 * headlessly on an isolated branch, pushes/PRs, and reports the outcome back.
 */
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
  if (opts.runner === "cmd" && !opts.cmdTemplate) {
    out(`runner "cmd" needs --cmd "<command>" (it receives the task prompt on stdin).`);
    return;
  }
  if (opts.runner === "cmd" && opts.cmdTemplate?.includes("{{task}}")) {
    // Refuse rather than silently run with a literal "{{task}}": substitution was
    // removed because splicing task text into a shell string is command injection.
    out(
      `--cmd no longer substitutes {{task}} (command-injection risk). ` +
        `Your command now receives the task prompt on STDIN — drop {{task}} and read stdin.`,
    );
    return;
  }
  const ask = opts.ask;
  if (!opts.auto && !opts.remoteApprove && !ask && !process.stdin.isTTY) {
    out("No terminal to confirm tasks on — pass --auto or --approve remote (see docs/worker.md).");
    return;
  }
  if (remote) await checkServerVersion(remote.url, out);

  const api = taskApi(cwd, opts, build);
  const intervalMs = opts.intervalMs ?? 15_000;
  const stopFile = join(cwd, ".tower", "STOP");

  // Self-reported capacity: vendors expose no "tokens remaining" API, so the worker
  // watches its own failures. A rate-limit-looking failure → 10-min cooldown; over
  // --budget → "low" until the 24h window frees. Low = heartbeat says so + accept nothing.
  const now = opts.now ?? Date.now;
  let cooldownUntil = 0;
  const startedAt: number[] = [];
  const overBudget = (): boolean => {
    if (opts.budget == null) return false;
    const cutoff = now() - BUDGET_WINDOW_MS;
    while (startedAt.length && startedAt[0]! < cutoff) startedAt.shift();
    return startedAt.length >= opts.budget;
  };
  const capacity = (): WorkerStatus => (now() < cooldownUntil || overBudget() ? "low" : "ok");
  const noteRunFailure = (runOut: string): void => {
    if (!RATE_LIMIT_RE.test(runOut)) return;
    cooldownUntil = now() + COOLDOWN_MS;
    out(
      `⚠ capacity low — rate limit in runner output; cooling down until ` +
        new Date(cooldownUntil).toLocaleTimeString(),
    );
  };
  let wasLow = false;
  let warned = false;
  // Asked before accepting: a task accepted into a dirty tree can only fail, while a
  // task left open can still be run here later or by another worker.
  let wasDirty = false;
  const blockedByDirtyTree = async (taskId: string): Promise<boolean> => {
    const dirty = await isDirty(opts.exec ?? defaultExec, cwd);
    if (dirty && !wasDirty) {
      out(`⏸ ${DIRTY} — leaving task ${taskId.slice(0, 8)} open (commit or stash first)`);
    }
    wasDirty = dirty;
    return dirty;
  };

  // Tasks the human already said yes to, so a refused one isn't asked about every round.
  const agreed = new Set<string>();
  let stopping = false;
  /** False means leave this round: there is nothing more to try. */
  const attempt = async (task: DelegatedTask): Promise<boolean> => {
    if (await blockedByDirtyTree(task.id)) return false;
    if (!opts.auto && !opts.remoteApprove && ask && !agreed.has(task.id)) {
      const answer = await ask(
        `Run task ${task.id.slice(0, 8)} from ${task.fromAgentId}: ` +
          `"${task.body.slice(0, 80)}"? [y/N]: `,
      );
      if (!/^y(es)?$/i.test(answer.trim())) {
        out(`skipped task ${task.id.slice(0, 8)} (answered no)`);
        return false;
      }
      agreed.add(task.id);
    }
    // Refused: someone else won, or it is reserved or not ours. The next one may not be.
    if (!(await api.accept(task.id))) return true;
    startedAt.push(now());
    await runTask(cwd, opts, api, task, out, noteRunFailure, () => stopping);
    return false;
  };

  // Presence must not flap while a long task runs (runTask can hold the loop for
  // minutes; the online window is 30s) — heartbeat on a timer, independent of ticks.
  const hb = setInterval(() => {
    api.heartbeat(capacity()).catch(() => {});
  }, 15_000);
  hb.unref();
  const end = (): Promise<void> =>
    api.end().catch((err: unknown) => {
      out(`could not end the session: ${err instanceof Error ? err.message : String(err)}`);
    });
  // Ctrl+C is how a daemon is stopped: say goodbye, then let the signal do what it did.
  const signals = opts.signals ?? process;
  const reraise = opts.reraise ?? ((signal: NodeJS.Signals) => process.kill(process.pid, signal));
  const stop = (signal: NodeJS.Signals): void => {
    stopping = true;
    unlisten();
    clearInterval(hb);
    const patience = new Promise((r) => setTimeout(r, GOODBYE_MS).unref());
    void Promise.race([end(), patience]).then(() => reraise(signal));
  };
  const unlisten = (): void => {
    signals.off("SIGINT", stop);
    signals.off("SIGTERM", stop);
  };
  signals.once("SIGINT", stop);
  signals.once("SIGTERM", stop);
  try {
    for (let tick = 0; !stopping && (opts.ticks == null || tick < opts.ticks); tick++) {
      if (tick > 0) await new Promise((r) => setTimeout(r, intervalMs));
      if (existsSync(stopFile)) {
        // Kill switch: `touch .tower/STOP` (or create the file from any editor) and the
        // daemon stops accepting work. Delete the file to allow a restart.
        out(`🛑 ${stopFile} exists — worker stopping. Delete the file to run again.`);
        return;
      }
      try {
        // presence + self-reported capacity for the board
        const warning = await api.heartbeat(capacity());
        if (warning && !warned) {
          out(`⚠ ${warning}`);
          warned = true;
        }
        const low = capacity() === "low";
        if (low && !wasLow) {
          out(
            overBudget()
              ? `⏸ budget reached (${opts.budget} task(s)/24h) — not accepting more until the window frees`
              : `⏸ capacity low — not accepting tasks during cooldown`,
          );
        }
        wasLow = low;
        if (low) continue; // heartbeat still reports "low"; accept nothing until it clears
        const candidates = (await api.listOpen())
          .filter((t) => !opts.allowFrom || opts.allowFrom.includes(t.fromAgentId))
          .sort((a, b) => a.createdAt - b.createdAt);

        // Remote-approve: a human OKs each task from the board/phone. Park un-parked
        // tasks, ignore rejected ones, and only run once approved.
        if (opts.remoteApprove) {
          const approved = candidates.filter((t) => t.approval === "approved");
          let moreToTry = true;
          for (const task of approved) {
            moreToTry = await attempt(task);
            if (!moreToTry) break;
          }
          if (!moreToTry) continue;
          for (const task of candidates.filter((t) => t.approval == null)) {
            if (!(await api.requestApproval(task.id))) continue;
            out(
              `⏸ task ${task.id.slice(0, 8)} from ${task.fromAgentId} — awaiting approval on the board`,
            );
            break;
          }
          continue; // pending/rejected tasks just wait
        }

        for (const task of candidates) {
          if (!(await attempt(task))) break;
        }
      } catch (err) {
        out(`worker error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    clearInterval(hb);
    unlisten();
    if (!stopping) await end();
  }
}
