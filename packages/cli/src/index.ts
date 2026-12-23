// MUST be first: installs the node:sqlite warning filter before the store loads.
import "./hush.js";
import { parseArgs } from "node:util";
import { TOWER_VERSION, withoutLogin } from "@tower/shared";
import {
  cmdInit,
  cmdClaim,
  cmdGuard,
  cmdStatus,
  cmdStats,
  cmdServe,
  cmdWatch,
  cmdComplete,
  cmdNextTask,
  cmdSend,
  cmdInbox,
  cmdNudge,
  cmdSetup,
  gatherSendArgs,
  gitDefaults,
  localIdentity,
  personAt,
  type ClaimArgs,
  type SendArgs,
} from "./commands.js";
import { cmdWork, PERMISSION_MODES, type WorkerOptions } from "./worker.js";
import { cmdDemo } from "./demo.js";
import { cmdDoctor } from "./doctor.js";
import { cmdToken } from "./token.js";
import { cmdStart } from "./start.js";
import { terminalAsk } from "./start-mode.js";

const HELP = `Tower — multiplayer for AI coding agents: delegate across machines, never collide.

Usage: tower <command> [options]

Commands:
  start [--url u] [--token t] [--mode manual|accept-edits|auto|bypass] [--print] [-- <claude args>]
                             Set this folder up and open Claude Code so Tower can wake it.
                             --mode: how much Claude may do while nobody is watching; asked
                             once per folder. --print: only show the command, change nothing.
  demo                       30-second live demo: two agents collide, a task round-trips,
                             the board opens in your browser. In-memory, zero setup.
  doctor [--url u] [--token t]
                             Check this machine: Node, git, runners, gh, server + token
  init [--hooks]             Write .tower/policy.yaml + print MCP setup.
                             --hooks also wires all five Claude Code hooks into
                             .claude/settings.json (an unwired hook enforces nothing).
  setup [--url <https://...>] [--token t] [--hooks] [--keep-going]
                             One-command onboarding: .mcp.json + rules + git hooks.
                             --keep-going: on a hard conflict, agents work around it
                             instead of stopping to ask (opt-in).
  serve [--http] [--port n] [--host h] [--token t] [--remote <url>]
                             Start the coordination server (--host defaults to 127.0.0.1;
                             0.0.0.0 exposes it on your network). --remote runs it as a local
                             proxy to a hosted Tower, stamping this repo's identity onto
                             every call so forks and the upstream coordinate together.
  token <name>... [--url u]  Make a token per person for a shared server, so only bob's
                             token can act as bob. Prints them; keeps no copy.
  status                     Show active claims
  stats                      How often each kind of collision has actually fired
                             (counts only; no file or symbol names are stored)
  watch                      Live-poll active claims
  complete --claim <id> [--sha <sha>]     Complete a claim (used by the git hook)
  claim --agent <id> --repo <r> [--branch b] [--file p]... [--symbol path#name]... [--purpose s] [--eta m]
                             Register an edit intent and print any collisions
  guard <same args as claim> [--force]   (--agent defaults to <person>/git)
                             Enforcement: exit 2 (blocked) on a hard collision, else claim.
                             --force claims anyway (the [f] option). Used by the PreToolUse hook.
  next-task --agent <id> --repo <r>
                             The [d] option: a module that's safe to start right now
                             (needs modules in .tower/policy.yaml)
  send                       Message another agent — just run it; it asks the rest.
                             (from you, on this repo; flags for scripts:
                              --to <id|*> --body <text> [--from n] [--task] [--reply-to <id>])
  inbox [--agent <id>]       Read your messages (marks them read; you are inferred from git)
  nudge [--agent <id>] [--session s] [--json]
                             Count tasks+messages waiting for <person>/claude
                             (marks nothing read; for a Claude Code hook)
  work [--auto | --approve remote] [--runner claude|codex|cmd] [--allow-from a,b] [--budget n]
                             Worker daemon: starts delegated tasks as they come in, runs
                             your local agent headlessly, commits on a branch, opens a PR,
                             reports back. Confirms each task in the terminal by default;
                             --auto runs unattended; --approve remote waits for a tap on the
                             board or phone. While an editor window is open on this checkout,
                             tasks run in a separate copy under .tower/worktrees/.
                             --budget caps tasks per rolling 24h; after a rate-limit
                             failure the worker cools down 10 min and reports low capacity.
                             --permission-mode auto lets a task run git/tests/builds, with
                             Claude's own check on each command; bypass, with none — only with
                             --approve remote / a trusted clone. Both refuse to push to
                             main: a safety net, not a lock.
                             --max-concurrent <n> tasks at once (default 1), each in its copy
                             Also: --agent <id> (default <person>/<runner>) --repo <r> (from git)
                             --cmd "<shell>" (runner cmd; the task prompt arrives on stdin)
                             --interval <s> (default 15; how often to ask when Tower can't
                             tell the worker by itself) --max-minutes <m> (per task,
                             default 15) --no-push --no-pr (keep the result local)
  version                    Print the version (also --version, -v)

Every command accepts --help. Run with no command to print this help.`;

function toNum(v: string | undefined): number | undefined {
  if (v == null) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** Parse the shared claim/guard options, or return null after printing an error.
 * `defaultAgent` stands in for a missing --agent where a command has one. */
function parseClaimArgs(rest: string[], defaultAgent?: () => string): ClaimArgs | null {
  const { values } = parseArgs({
    args: rest,
    options: {
      agent: { type: "string" },
      repo: { type: "string" },
      branch: { type: "string" },
      file: { type: "string", multiple: true },
      symbol: { type: "string", multiple: true },
      purpose: { type: "string" },
      eta: { type: "string" },
      force: { type: "boolean" },
      "repo-id": { type: "string" },
    },
    allowPositionals: false,
  });
  const agentId = values.agent ?? defaultAgent?.();
  if (!agentId || !values.repo) {
    process.stderr.write(`requires ${defaultAgent ? "" : "--agent and "}--repo\n`);
    return null;
  }
  return {
    agentId,
    repo: values.repo,
    ...(values["repo-id"] ? { repoId: values["repo-id"] } : {}),
    branch: values.branch ?? "main",
    files: values.file ?? [],
    symbols: values.symbol ?? [],
    purpose: values.purpose ?? "",
    ...(toNum(values.eta) != null ? { etaMinutes: toNum(values.eta)! } : {}),
    ...(values.force ? { force: true } : {}),
  };
}

export async function run(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const cwd = process.cwd();

  // `tower work --help` is the first thing a new user types, and every command handed it
  // to parseArgs, which threw "Unknown option" and exited 1.
  // What follows `--` belongs to the program being started, its --help included.
  const own = rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest;
  if (own.includes("--help") || own.includes("-h")) {
    process.stdout.write(HELP + "\n");
    return 0;
  }

  switch (command) {
    case "version":
    case "--version":
    case "-v":
      process.stdout.write(TOWER_VERSION + "\n");
      return 0;

    // --help is the most-run flag on any CLI. Falling through to `default` printed the
    // right text and exited 1, so `tower --help && ...` and every smoke test saw failure.
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(HELP + "\n");
      return 0;

    case "demo": {
      await cmdDemo((l) => process.stdout.write(l + "\n"));
      // The demo server keeps the process alive until Ctrl+C.
      return 0;
    }

    case "start": {
      const terminal = process.stdin.isTTY && process.stdout.isTTY;
      return cmdStart(cwd, rest, {
        out: (l) => process.stdout.write(l + "\n"),
        ...(terminal ? { ask: terminalAsk() } : {}),
      });
    }

    case "doctor": {
      const { values } = parseArgs({
        args: rest,
        options: { url: { type: "string" }, token: { type: "string" } },
        allowPositionals: false,
      });
      return cmdDoctor(
        {
          ...(values.url ? { url: values.url } : {}),
          ...(values.token ? { token: values.token } : {}),
        },
        (l) => process.stdout.write(l + "\n"),
      );
    }

    case "init": {
      const { values } = parseArgs({
        args: rest,
        options: { hooks: { type: "boolean" } },
        allowPositionals: false,
      });
      cmdInit(cwd, undefined, { ...(values.hooks ? { hooks: true } : {}) });
      return 0;
    }

    case "setup": {
      const { values } = parseArgs({
        args: rest,
        options: {
          url: { type: "string" },
          token: { type: "string" },
          hooks: { type: "boolean" },
          "keep-going": { type: "boolean" },
        },
        allowPositionals: false,
      });
      cmdSetup(cwd, {
        ...(values.url ? { url: values.url } : {}),
        ...(values.token ? { token: values.token } : {}),
        ...(values.hooks ? { hooks: true } : {}),
        ...(values["keep-going"] ? { keepGoing: true } : {}),
      });
      return 0;
    }

    case "token": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { url: { type: "string" } },
        allowPositionals: true,
      });
      const url = values.url ?? process.env.TOWER_URL;
      return cmdToken(positionals, url ? { url } : {}, (l) => process.stdout.write(l + "\n"));
    }

    case "status":
      await cmdStatus(cwd);
      return 0;

    case "stats":
      await cmdStats(cwd);
      return 0;

    case "watch":
      await cmdWatch(cwd);
      return 0;

    case "complete": {
      const { values } = parseArgs({
        args: rest,
        options: { claim: { type: "string" }, sha: { type: "string" } },
        allowPositionals: false,
      });
      if (!values.claim) {
        process.stderr.write("complete requires --claim <id>\n");
        return 1;
      }
      const ok = await cmdComplete(cwd, values.claim, values.sha);
      return ok ? 0 : 1;
    }

    case "serve": {
      const { values } = parseArgs({
        args: rest,
        options: {
          http: { type: "boolean" },
          port: { type: "string" },
          token: { type: "string" },
          host: { type: "string" },
          remote: { type: "string" },
          channel: { type: "boolean" },
        },
        allowPositionals: false,
      });
      await cmdServe(cwd, {
        http: values.http ?? false,
        channel: values.channel ?? false,
        ...(toNum(values.port) != null ? { port: toNum(values.port)! } : {}),
        ...(values.token ? { token: values.token } : {}),
        ...(values.host ? { host: values.host } : {}),
        ...(values.remote ? { remote: values.remote } : {}),
      });
      return 0;
    }

    case "claim": {
      const args = parseClaimArgs(rest);
      if (!args) return 1;
      const hardConflict = await cmdClaim(cwd, args);
      return hardConflict ? 2 : 0;
    }

    case "guard": {
      // The git hooks guard a commit for whoever is making it, person or agent.
      const args = parseClaimArgs(rest, () => localIdentity(cwd, { runner: "git" }).agentId);
      if (!args) return 1;
      const blocked = await cmdGuard(cwd, args);
      return blocked ? 2 : 0;
    }

    case "next-task": {
      const { values } = parseArgs({
        args: rest,
        options: { agent: { type: "string" }, repo: { type: "string" } },
        allowPositionals: false,
      });
      if (!values.agent || !values.repo) {
        process.stderr.write("next-task requires --agent and --repo\n");
        return 1;
      }
      await cmdNextTask(cwd, { agentId: values.agent, repo: values.repo });
      return 0;
    }

    case "send": {
      const { values } = parseArgs({
        args: rest,
        options: {
          from: { type: "string" },
          to: { type: "string" },
          repo: { type: "string" },
          body: { type: "string" },
          task: { type: "boolean" },
          "reply-to": { type: "string" },
        },
        allowPositionals: false,
      });
      const partial: Partial<SendArgs> = {
        ...(values.from ? { from: values.from } : {}),
        ...(values.to ? { to: values.to } : {}),
        ...(values.repo ? { repo: values.repo } : {}),
        ...(values.body ? { body: values.body } : {}),
        ...(values.task !== undefined ? { task: values.task } : {}),
        ...(values["reply-to"] ? { replyTo: values["reply-to"] } : {}),
      };
      const interactive = process.stdin.isTTY && (!partial.to || !partial.body);
      if (!interactive && (!partial.to || !partial.body)) {
        // Non-TTY (hooks/CI/agents) must never hang on a prompt.
        process.stderr.write("send requires --to and --body (from/repo are inferred from git)\n");
        return 1;
      }
      const defaults = { ...gitDefaults(cwd), defaultFrom: personAt(cwd) };
      let full: SendArgs;
      if (interactive) {
        const { createInterface } = await import("node:readline/promises");
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          full = await gatherSendArgs(partial, { ...defaults, ask: (q) => rl.question(q) });
        } finally {
          rl.close();
        }
      } else {
        full = {
          from: partial.from ?? defaults.defaultFrom,
          to: partial.to!,
          repo: partial.repo ?? defaults.defaultRepo,
          body: partial.body!,
          ...(partial.task !== undefined ? { task: partial.task } : {}),
          ...(partial.replyTo ? { replyTo: partial.replyTo } : {}),
        };
      }
      // Both ends: an agent's shell may have one of them.
      const human = Boolean(process.stdin.isTTY && process.stdout.isTTY);
      await cmdSend(cwd, full, undefined, undefined, { human });
      return 0;
    }

    case "work": {
      const { values } = parseArgs({
        args: rest,
        options: {
          agent: { type: "string" },
          repo: { type: "string" },
          runner: { type: "string" },
          "permission-mode": { type: "string" },
          cmd: { type: "string" },
          interval: { type: "string" },
          auto: { type: "boolean" },
          approve: { type: "string" },
          "allow-from": { type: "string" },
          "max-minutes": { type: "string" },
          "max-concurrent": { type: "string" },
          budget: { type: "string" },
          "no-push": { type: "boolean" },
          "no-pr": { type: "boolean" },
        },
        allowPositionals: false,
      });
      if (values.budget != null && !(toNum(values.budget) != null && toNum(values.budget)! > 0)) {
        process.stderr.write(`--budget must be a positive number of tasks per 24h\n`);
        return 1;
      }
      const runner = values.runner ?? "claude";
      if (runner !== "claude" && runner !== "codex" && runner !== "cmd") {
        process.stderr.write(`unknown --runner "${runner}" (claude | codex | cmd)\n`);
        return 1;
      }
      if (values.approve != null && values.approve !== "remote") {
        // A typo here must not silently fall back to terminal-confirm mode.
        process.stderr.write(`unknown --approve "${values.approve}" (only: remote)\n`);
        return 1;
      }
      const concurrent = toNum(values["max-concurrent"]);
      if (
        values["max-concurrent"] != null &&
        !(Number.isInteger(concurrent) && concurrent! >= 1 && concurrent! <= 10)
      ) {
        process.stderr.write(`--max-concurrent must be a whole number from 1 to 10\n`);
        return 1;
      }
      const permMode = PERMISSION_MODES.find((mode) => mode === values["permission-mode"]);
      if (values["permission-mode"] != null && !permMode) {
        process.stderr.write(
          `unknown --permission-mode "${values["permission-mode"]}" (${PERMISSION_MODES.join(" | ")}). ` +
            `bypass lets a task run git/tests/builds — only with --approve remote or a trusted clone.\n`,
        );
        return 1;
      }
      const defaults = gitDefaults(cwd);
      const opts: WorkerOptions = {
        agentId: values.agent ?? localIdentity(cwd, { runner }).agentId,
        repo: values.repo ?? defaults.defaultRepo,
        runner,
        ...(permMode ? { permissionMode: permMode } : {}),
        ...(concurrent != null ? { maxConcurrent: concurrent } : {}),
        ...(values.cmd ? { cmdTemplate: values.cmd } : {}),
        ...(toNum(values.interval) != null ? { intervalMs: toNum(values.interval)! * 1000 } : {}),
        ...(values.auto ? { auto: true } : {}),
        ...(values.approve === "remote" ? { remoteApprove: true } : {}),
        ...(values["allow-from"]
          ? { allowFrom: values["allow-from"].split(",").map((s) => s.trim()) }
          : {}),
        ...(toNum(values["max-minutes"]) != null
          ? { maxMinutes: toNum(values["max-minutes"])! }
          : {}),
        ...(toNum(values.budget) != null ? { budget: Math.floor(toNum(values.budget)!) } : {}),
        ...(values["no-push"] ? { push: false } : {}),
        ...(values["no-pr"] ? { pr: false } : {}),
      };
      const asks = !opts.auto && !opts.remoteApprove && process.stdin.isTTY;
      await cmdWork(cwd, { ...opts, ...(asks ? { ask: terminalAsk() } : {}) }, (l) =>
        process.stdout.write(l + "\n"),
      );
      return 0;
    }

    case "inbox": {
      const { values } = parseArgs({
        args: rest,
        options: { agent: { type: "string" }, repo: { type: "string" } },
        allowPositionals: false,
      });
      // No --agent? Read the mail of the person `send` would send as.
      const agentId = values.agent ?? personAt(cwd);
      await cmdInbox(cwd, {
        agentId,
        ...(values.repo ? { repo: values.repo } : {}),
      });
      return 0;
    }

    case "nudge": {
      const { values } = parseArgs({
        args: rest,
        options: {
          agent: { type: "string" },
          repo: { type: "string" },
          json: { type: "boolean" },
          session: { type: "string" },
        },
        allowPositionals: false,
      });
      const agentId = values.agent ?? localIdentity(cwd, { runner: "claude" }).agentId;
      await cmdNudge(cwd, {
        agentId,
        ...(values.repo ? { repo: values.repo } : {}),
        ...(values.json ? { json: true } : {}),
        ...(values.session ? { sessionId: values.session } : {}),
      });
      return 0;
    }

    default:
      process.stdout.write(HELP + "\n");
      return command ? 1 : 0;
  }
}

/** `--repo` as somebody copied it from their remote, without the password that may be in it.
 * What is stored is shown to the team. */
const withoutLogins = (argv: string[]): string[] =>
  argv.map((arg, i) => {
    if (argv[i - 1] === "--repo") return withoutLogin(arg);
    return arg.startsWith("--repo=") ? `--repo=${withoutLogin(arg.slice("--repo=".length))}` : arg;
  });

run(withoutLogins(process.argv.slice(2)))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    process.stderr.write(`tower: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
