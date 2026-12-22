import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { checkoutRoot } from "./repo-identity.js";
import {
  claudeArgs,
  claudeVersion,
  findClaude,
  protectedBranches,
  quoteArg,
  startClaude,
} from "./start-claude.js";
import { planMcp, serverUrl } from "./start-mcp.js";
import { askMode, BYPASS_MEANS, type AskMode } from "./start-mode.js";
import {
  askRuleWarnings,
  secondServerWarnings,
  sharedTokenWarning,
  TEAM_ACCOUNTS,
  versionWarning,
} from "./start-warnings.js";
import {
  configPath,
  folderSettings,
  homeDir,
  MODES,
  readUserConfig,
  withFolder,
  writeUserConfig,
  type Mode,
  type UserConfig,
} from "./user-config.js";

/** `tower start`: set this folder up and open Claude Code so that Tower can wake it. */

export interface StartDeps {
  out: (line: string) => void;
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Asks at the terminal; absent when there is none. */
  ask?: AskMode;
  fetchImpl?: typeof fetch;
}

interface Options {
  url?: string;
  token?: string;
  mode?: Mode;
  print: boolean;
  rest: string[];
}

/** The server and the token to use, and where each came from. */
interface Server {
  url: string;
  token?: string;
  from: "saved" | "--token" | "TOWER_TOKEN";
}

/** Claude Code's own ways to choose a mode. They would go round the one kept for this
 * folder, and round the push rules that belong to it. */
const MODE_FLAG =
  /^--(permission-mode|dangerously-skip-permissions|allow-dangerously-skip-permissions)(=|$)/;

function parseOptions(argv: string[]): Options {
  const dashes = argv.indexOf("--");
  const rest = dashes < 0 ? [] : argv.slice(dashes + 1);
  const flag = rest.find((arg) => MODE_FLAG.test(arg));
  if (flag) {
    throw new Error(
      `Leave out ${flag.split("=")[0]}. Tower keeps a mode for each folder, with its own ` +
        `safeguards: tower start --mode ${MODES.join("|")}`,
    );
  }
  const { values } = parseArgs({
    args: dashes < 0 ? argv : argv.slice(0, dashes),
    options: {
      url: { type: "string" },
      token: { type: "string" },
      mode: { type: "string" },
      print: { type: "boolean" },
    },
    allowPositionals: false,
  });
  const mode = MODES.find((m) => m === values.mode);
  if (values.mode !== undefined && !mode) {
    throw new Error(`unknown --mode "${values.mode}" (${MODES.join(" | ")})`);
  }
  return {
    ...(values.url ? { url: values.url } : {}),
    ...(values.token ? { token: values.token } : {}),
    ...(mode ? { mode } : {}),
    print: values.print ?? false,
    rest,
  };
}

const originOf = (url: string): string => new URL(url).origin;

/** `--url`, else last time's, else TOWER_URL, else none. */
function chooseUrl(options: Options, saved: string | undefined, env: NodeJS.ProcessEnv) {
  const chosen = options.url ?? saved ?? (env.TOWER_URL || undefined);
  if (chosen === undefined) return undefined;
  const url = serverUrl(chosen);
  // Not echoed: a bad address may be bad because it holds a password.
  if (!url) throw new Error("The server address must be a plain http:// or https:// URL.");
  return url;
}

function chooseToken(
  url: string,
  options: Options,
  config: UserConfig,
  env: NodeJS.ProcessEnv,
  moved?: { url: string; token: string },
): Server {
  if (options.token) return { url, token: options.token, from: "--token" };
  const origin = originOf(url);
  const saved =
    config.tokens[origin] ?? (moved && originOf(moved.url) === origin ? moved.token : undefined);
  if (saved) return { url, token: saved, from: "saved" };
  // TOWER_TOKEN belongs to the server in TOWER_URL, and goes to no other.
  const theirs = env.TOWER_URL ? serverUrl(env.TOWER_URL) : undefined;
  const elsewhere = env.TOWER_URL && (!theirs || originOf(theirs) !== origin);
  const token = elsewhere ? undefined : env.TOWER_TOKEN;
  return { url, from: "TOWER_TOKEN", ...(token ? { token } : {}) };
}

/** What Claude Code and the hooks in it are given, on top of this shell's environment. */
function towerEnv(server: Server | undefined): Record<string, string> {
  return {
    TOWER_CHANNEL_LIVE: "1",
    ...(server ? { TOWER_URL: server.url } : {}),
    ...(server?.token ? { TOWER_TOKEN: server.token } : {}),
  };
}

function print(deps: StartDeps, server: Server | undefined, args: string[]): void {
  const shell = (deps.platform ?? process.platform) === "win32" ? "cmd" : "posix";
  const source = server?.from === "saved" ? `saved for ${originOf(server.url)}` : undefined;
  const shownEnv = {
    ...towerEnv(server),
    ...(server?.token ? { TOWER_TOKEN: `<${source ?? `from your ${server.from}`}>` } : {}),
  };
  for (const [name, value] of Object.entries(shownEnv)) deps.out(`${name}=${value}`);
  deps.out(["claude", ...args].map((arg) => quoteArg(arg, shell)).join(" "));
}

type Moved = { url: string; token: string };

/** Returns whether the home folder's file now says `after`. */
function save(
  deps: StartDeps,
  home: string,
  before: UserConfig,
  after: UserConfig,
  broken: boolean,
): boolean {
  if (broken) {
    deps.out(`${configPath(home)} can't be read, so nothing is remembered. Fix or delete it.`);
    return false;
  }
  if (JSON.stringify(before) === JSON.stringify(after)) return true;
  try {
    writeUserConfig(home, after);
    return true;
  } catch (err) {
    const why = (err as NodeJS.ErrnoException).code ?? "unknown error";
    deps.out(`Could not write ${configPath(home)} (${why}), so nothing is remembered.`);
    return false;
  }
}

function withTokens(config: UserConfig, server?: Server, moved?: Moved): UserConfig {
  const tokens = {
    // A token already saved is kept over one found in the shared file.
    ...(moved ? { [originOf(moved.url)]: moved.token } : {}),
    ...config.tokens,
    ...(server?.from === "--token" ? { [originOf(server.url)]: server.token! } : {}),
  };
  return { ...config, tokens };
}

function sayMoved(deps: StartDeps, home: string, config: UserConfig, moved: Moved): void {
  const kept = config.tokens[originOf(moved.url)];
  deps.out(
    kept && kept !== moved.token
      ? "Took a token out of .mcp.json. The one already saved for this server is kept."
      : `Moved your token out of .mcp.json into ${configPath(home)}.`,
  );
  deps.out("If that file was ever committed, make a new token: tower token <name>");
}

/** Everything settled before claude is started. */
interface Setup {
  root: string;
  home: string;
  env: NodeJS.ProcessEnv;
  mode: Mode;
  server?: Server;
}

interface Folder extends Omit<Setup, "mode" | "server"> {
  config: UserConfig;
  broken: boolean;
  url?: string;
  mode?: Mode;
}

/** The folder, and what was chosen for it: from the options and the home folder only. */
function lookAt(cwd: string, options: Options, deps: StartDeps): Folder {
  const env = deps.env ?? process.env;
  const home = homeDir(deps.home, env);
  const root = checkoutRoot(cwd);
  const { config, broken } = readUserConfig(home);
  const saved = folderSettings(config, root);
  const url = chooseUrl(options, saved.url, env);
  if (options.token && !url) throw new Error("--token needs a server: add --url.");
  const mode = options.mode ?? saved.mode;
  return {
    root,
    home,
    env,
    config,
    broken,
    ...(url ? { url } : {}),
    ...(mode ? { mode } : {}),
  };
}

function preview(deps: StartDeps, folder: Folder, options: Options): number {
  const { url, config, env, root } = folder;
  const mode = folder.mode ?? "manual";
  if (mode === "bypass") deps.out(BYPASS_MEANS);
  const server = url ? chooseToken(url, options, config, env) : undefined;
  print(deps, server, claudeArgs(mode, protectedBranches(root), options.rest));
  return 0;
}

/** Write `.mcp.json` and the home folder's file. A number is the exit code to stop with. */
async function configure(
  deps: StartDeps,
  folder: Folder,
  options: Options,
): Promise<Setup | number> {
  const { root, home, env, config, broken, url } = folder;
  const path = join(root, ".mcp.json");
  const text = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  const wanted = { ...(url ? { url } : {}), fromFlag: options.url !== undefined };
  const plan = planMcp(text, wanted);
  if (plan.kind === "stop") {
    plan.lines.forEach((line) => deps.out(line));
    return 1;
  }

  let mode = folder.mode;
  if (!mode && deps.ask) {
    mode = await askMode(deps.ask);
    if (!mode) return 130;
    deps.out(`Mode: ${mode}. To change it: tower start --mode manual|accept-edits|auto|bypass`);
  }
  if (mode === "bypass") deps.out(BYPASS_MEANS);

  const server = url ? chooseToken(url, options, config, env, plan.moved) : undefined;
  const settings = { ...(mode ? { mode } : {}), ...(url ? { url } : {}) };
  const remembered = Object.keys(settings).length ? withFolder(config, root, settings) : config;
  // The token is saved before it leaves .mcp.json, and stays there if it can't be.
  const saved = save(deps, home, config, withTokens(remembered, server, plan.moved), broken);
  const keep = plan.moved && !saved;
  if (keep) deps.out("The token stays in .mcp.json for now. The team shares that file.");
  const final = keep ? planMcp(text, { ...wanted, keepToken: true }) : plan;
  if (final.kind === "ok" && final.text !== undefined) {
    writeFileSync(path, final.text);
    deps.out("Updated .mcp.json.");
  }
  if (plan.moved && saved) sayMoved(deps, home, config, plan.moved);
  return { root, home, env, mode: mode ?? "manual", ...(server ? { server } : {}) };
}

async function launch(deps: StartDeps, setup: Setup, rest: string[]): Promise<number> {
  const { root, home, mode, server } = setup;
  const platform = deps.platform ?? process.platform;
  const unattended = mode === "auto" || mode === "bypass";
  const warn = (lines: string[]): void => lines.forEach((line) => deps.out(line));

  if (unattended) {
    warn(askRuleWarnings({ home, root }));
    deps.out("Pushes to the main branch and force pushes are blocked: a safety net, not a lock.");
  }
  warn(secondServerWarnings({ home, root }, server?.url));
  if (unattended && server) {
    warn(await sharedTokenWarning(server.url, server.token, deps.fetchImpl ?? fetch));
  }

  deps.out(TEAM_ACCOUNTS);
  const path = findClaude(setup.env, root, platform);
  if (!path) {
    deps.out("Claude Code (claude) was not found. Install it, then run tower start again:");
    deps.out("  npm install -g @anthropic-ai/claude-code");
    return 1;
  }
  // Another server's token must not travel with this one's address.
  const { TOWER_TOKEN: inherited, ...env } = setup.env;
  const program = {
    path,
    cwd: root,
    env: {
      ...env,
      ...(!server && inherited ? { TOWER_TOKEN: inherited } : {}),
      ...towerEnv(server),
    },
  };
  warn(versionWarning(await claudeVersion(program)));
  return startClaude(program, claudeArgs(mode, protectedBranches(root), rest));
}

async function start(cwd: string, options: Options, deps: StartDeps): Promise<number> {
  const folder = lookAt(cwd, options, deps);
  if (options.print) return preview(deps, folder, options);
  const setup = await configure(deps, folder, options);
  return typeof setup === "number" ? setup : launch(deps, setup, options.rest);
}

export async function cmdStart(cwd: string, argv: string[], deps: StartDeps): Promise<number> {
  try {
    return await start(cwd, parseOptions(argv), deps);
  } catch (err) {
    deps.out(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
