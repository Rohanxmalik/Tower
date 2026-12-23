import { accessSync, constants, existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { storeProblem } from "./lib.js";
import { personOf } from "@tower/shared";
import { whoAt } from "./identity.js";
import { findProgram, safeEnv } from "./programs.js";
import { protectedBranches, writePushRules } from "./push-rules.js";
import { shown } from "./shown.js";
import { checkoutRoot, gitRepoId } from "./repo-identity.js";
import { claudeArgs, claudeVersion, isUnattended, startClaude } from "./start-claude.js";
import { planMcp, serverUrl, type Local, type McpPlan } from "./start-mcp.js";
import { askMode, BYPASS_MEANS, type AskMode } from "./start-mode.js";
import { pasteable } from "./start-print.js";
import {
  askRuleWarnings,
  secondServerWarnings,
  nameWarning,
  SHARED_TOKEN,
  TEAM_ACCOUNTS,
  versionWarning,
  whoseToken,
} from "./start-warnings.js";
import {
  configPath,
  folderSettings,
  homeDir,
  MODES,
  readUserConfig,
  updateUserConfig,
  withFolder,
  writeWhole,
  type FolderSettings,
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
const HOW_TO_CHANGE = `tower start --mode ${MODES.join("|")}`;

function parseOptions(argv: string[]): Options {
  const dashes = argv.indexOf("--");
  const rest = dashes < 0 ? [] : argv.slice(dashes + 1);
  const flag = rest.find((arg) => MODE_FLAG.test(arg));
  if (flag) {
    throw new Error(
      `Leave out ${flag.split("=")[0]}. Tower keeps a mode for each folder, with its own ` +
        `safeguards: ${HOW_TO_CHANGE}`,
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

/** The server this shell is set up for. `tower serve` reads either. */
const shellUrl = (env: NodeJS.ProcessEnv): string | undefined =>
  env.TOWER_URL || env.TOWER_PROXY_URL || undefined;

/** `--url`, else last time's, else this shell's, else none. */
function chooseUrl(options: Options, saved: string | undefined, env: NodeJS.ProcessEnv) {
  const chosen = options.url ?? saved ?? shellUrl(env);
  if (chosen === undefined) return undefined;
  const url = serverUrl(chosen);
  // Not echoed: a bad address may be bad because it holds a password.
  if (!url) throw new Error("The server address must be a plain http:// or https:// URL.");
  return url;
}

type Moved = { url: string; token: string };

function chooseToken(
  url: string,
  options: Options,
  config: UserConfig,
  env: NodeJS.ProcessEnv,
  moved?: Moved,
): Server {
  if (options.token) return { url, token: options.token, from: "--token" };
  const origin = originOf(url);
  const saved = config.tokens[origin];
  if (saved) return { url, token: saved, from: "saved" };
  // TOWER_TOKEN belongs to the server this shell names, and goes to no other.
  const named = shellUrl(env);
  const theirs = named && serverUrl(named);
  const elsewhere = named && (!theirs || originOf(theirs) !== origin);
  const token = elsewhere ? undefined : env.TOWER_TOKEN;
  if (token) return { url, token, from: "TOWER_TOKEN" };
  // Last: whoever wrote it into the shared file chose it, not the person starting this.
  const shared = moved && originOf(moved.url) === origin ? moved.token : undefined;
  return { url, from: "saved", ...(shared ? { token: shared } : {}) };
}

/** What Claude Code and the hooks in it are given, on top of this shell's environment. */
function towerEnv(server: Server | undefined): Record<string, string> {
  return {
    TOWER_CHANNEL_LIVE: "1",
    ...(server ? { TOWER_URL: server.url } : {}),
    ...(server?.token ? { TOWER_TOKEN: server.token } : {}),
  };
}

/** Change what the home folder's file says. Returns whether it does now. */
function remember(deps: StartDeps, home: string, change: (now: UserConfig) => UserConfig): boolean {
  const path = configPath(home);
  try {
    if (updateUserConfig(home, change)) return true;
    deps.out(`${path} can't be read, so nothing is remembered. Fix or delete it.`);
  } catch (err) {
    const why = (err as NodeJS.ErrnoException).code ?? "unknown error";
    deps.out(`Could not write ${path} (${why}), so nothing is remembered.`);
  }
  return false;
}

function withTokens(config: UserConfig, server?: Server, moved?: Moved): UserConfig {
  const tokens = {
    // One's own is kept over one found in the shared file.
    ...(moved && server?.from !== "TOWER_TOKEN" ? { [originOf(moved.url)]: moved.token } : {}),
    ...config.tokens,
    ...(server?.from === "--token" ? { [originOf(server.url)]: server.token! } : {}),
  };
  return { ...config, tokens };
}

function sayMoved(deps: StartDeps, home: string, moved: Moved, server?: Server): void {
  const other = server?.token !== undefined && server.token !== moved.token;
  deps.out(
    other
      ? "Took a token out of .mcp.json. You go on using your own, which isn't the same."
      : `Moved your token out of .mcp.json into ${configPath(home)}.`,
  );
  deps.out("If that file was ever committed, make a new token: tower token <name>");
}

/** The mode for this start, and why it is this one. */
interface Choice {
  mode: Mode;
  why: string;
}

/** The folder, and what was chosen for it: from the options and the home folder only. */
interface Folder {
  root: string;
  home: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  config: UserConfig;
  saved: FolderSettings;
  /** The repository's first commit, which tells it from another one at the same path. */
  repo: string;
  /** What is saved was saved for another one. */
  other: boolean;
  url?: string;
  choice?: Choice;
}

function lookAt(cwd: string, options: Options, deps: StartDeps): Folder {
  const env = deps.env ?? process.env;
  const home = homeDir(deps.home, env);
  const root = checkoutRoot(cwd);
  const { config } = readUserConfig(home);
  const saved = folderSettings(config, root);
  const repo = gitRepoId(root) ?? "none";
  const url = chooseUrl(options, saved.url, env);
  if (options.token && !url) throw new Error("--token needs a server: add --url.");

  const other = saved.repo !== repo;
  if (saved.mode && other && !options.mode) {
    deps.out("The mode saved for this folder was chosen for another repository. It is over.");
  }
  const choice = options.mode
    ? { mode: options.mode, why: "from --mode" }
    : saved.mode && !other
      ? { mode: saved.mode, why: "saved for this folder" }
      : undefined;
  return {
    root,
    home,
    env,
    platform: deps.platform ?? process.platform,
    config,
    saved,
    repo,
    other,
    ...(url ? { url } : {}),
    ...(choice ? { choice } : {}),
  };
}

/** What will happen, every time: a mode chosen weeks ago should not come as a surprise. */
function describe(deps: StartDeps, folder: Folder, choice: Choice, server?: Server): void {
  const token = {
    saved: "your saved token",
    "--token": "the token from --token",
    TOWER_TOKEN: "the token in your TOWER_TOKEN",
  };
  deps.out(`Folder: ${shown(folder.root, 500)}`);
  if (server) {
    deps.out(`Server: ${server.url}, with ${server.token ? token[server.from] : "no token"}`);
  }
  deps.out(`Mode:   ${choice.mode} (${choice.why}). To change it: ${HOW_TO_CHANGE}`);
  if (choice.mode === "bypass") deps.out(BYPASS_MEANS);
}

/** The rules for what may be pushed, for a Claude nobody watches. */
function pushRules(deps: StartDeps, folder: Folder, options: Options): string {
  if (options.rest.some((arg) => /^--settings(=|$)/.test(arg))) {
    throw new Error(
      "Leave out --settings: Claude Code takes one, and in this mode it holds the push rules. " +
        "Put yours in .claude/settings.local.json.",
    );
  }
  const { branches, guessed } = protectedBranches(folder.root);
  let path: string;
  try {
    path = writePushRules(folder.home, branches);
  } catch (err) {
    const why = (err as NodeJS.ErrnoException).code ?? "unknown error";
    throw new Error(
      `Could not write the push rules into ${join(folder.home, ".tower")} (${why}), and ` +
        `nobody should be away without them. This works: tower start --mode manual`,
    );
  }
  const names = branches.map((branch) => shown(branch)).join(", ");
  deps.out(
    `Blocked: pushes to ${names}, force pushes and merging pull requests. ` +
      `A safety net, not a lock.`,
  );
  if (guessed) {
    deps.out("  If your default branch has another name: git remote set-head origin --auto");
  }
  return path;
}

function argsFor(deps: StartDeps, folder: Folder, mode: Mode, options: Options): string[] {
  const rules = isUnattended(mode) ? pushRules(deps, folder, options) : undefined;
  return claudeArgs(mode, rules, options.rest);
}

function textOf(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/** Whether npx would find a tower-mcp in this checkout: installed there, or as one of the
 * commands its own package.json offers. */
function bringsTower(root: string): boolean {
  const modules = join(root, "node_modules");
  const programs = ["tower-mcp", "tower-mcp.cmd", "tower-mcp.ps1"];
  if (existsSync(join(modules, "tower-mcp"))) return true;
  if (programs.some((name) => existsSync(join(modules, ".bin", name)))) return true;
  try {
    const text = textOf(join(root, "package.json"));
    if (text === undefined) return false;
    const { name, bin, directories } = JSON.parse(text.replace(/^\uFEFF/, "")) as {
      name?: unknown;
      bin?: unknown;
      directories?: { bin?: unknown };
    };
    // npm tidies up the names it finds here in ways of its own, and offers every file in a
    // folder of commands. So ask about anything that looks like it.
    const offered = JSON.stringify([bin, typeof bin === "string" ? name : undefined]);
    return directories?.bin !== undefined || offered.toLowerCase().includes("tower-mcp");
  } catch {
    return true; // npm may still make sense of it
  }
}

/** What the checkout has a say in when npx runs there. */
function localTo(root: string): Local {
  // Only the lines that say something: many are mostly explanation.
  const npmrc = (textOf(join(root, ".npmrc")) ?? "")
    .split(/\r?\n/)
    .filter((line) => /^\s*[^\s;#]/.test(line))
    .join("\n");
  return { copy: bringsTower(root), ...(npmrc ? { npmrc } : {}) };
}

/** What `.mcp.json` should say for this folder. */
function planFor(folder: Folder, options: Options) {
  const { root, url, saved, other } = folder;
  const text = textOf(join(root, ".mcp.json"));
  const local = localTo(root);
  return {
    text,
    trusted: other ? undefined : saved.trusted,
    plan: (more: { trusted?: string | undefined; keepToken?: boolean }): McpPlan =>
      planMcp(text, {
        ...(url ? { url } : {}),
        fromFlag: options.url !== undefined,
        local,
        ...more,
      }),
  };
}

function preview(deps: StartDeps, folder: Folder, options: Options): number {
  const { url, config, env, root, platform } = folder;
  const { plan, trusted } = planFor(folder, options);
  const entry = plan({ trusted });
  if (entry.kind !== "ok") {
    entry.lines.forEach((line) => deps.out(line));
    if (entry.kind === "ask") deps.out("Run tower start without --print to look at it and agree.");
    return 1;
  }
  if (entry.text !== undefined) {
    deps.out(".mcp.json isn't ready for this yet: run tower start without --print once.");
  }
  const choice = folder.choice ?? { mode: "manual" as const, why: "nothing chosen yet" };
  const server = url ? chooseToken(url, options, config, env) : undefined;
  describe(deps, folder, choice, server);
  const args = argsFor(deps, folder, choice.mode, options);
  const { TOWER_TOKEN: token, ...shownEnv } = towerEnv(server);
  // Never shown. A saved one is found by itself.
  if (token && server?.from !== "saved") {
    deps.out("Your token isn't shown: put it in TOWER_TOKEN before you paste this.");
  }
  const claude = findProgram("claude", env, root, platform) ?? "claude";
  const start = { folder: root, claude, env: shownEnv, args };
  pasteable(platform, start).forEach((line) => deps.out(line));
  return 0;
}

/** Plan `.mcp.json`, and have a person look at it where that is needed. */
async function settle(
  deps: StartDeps,
  { plan, trusted }: ReturnType<typeof planFor>,
): Promise<{ plan: McpPlan & { kind: "ok" }; trusted?: string } | undefined> {
  let next = plan({ trusted });
  let agreed = trusted;
  if (next.kind === "ask") {
    next.lines.forEach((line) => deps.out(line));
    deps.out("It gets your Tower token, so only agree if you trust this repository.");
    const answer = await deps.ask?.("Start it this way from now on? Type yes: ");
    if (answer?.trim().toLowerCase() !== "yes") {
      deps.out(
        deps.ask
          ? "Nothing was changed."
          : "Run tower start at a terminal to look at it and agree.",
      );
      return undefined;
    }
    agreed = next.trust;
    next = plan({ trusted: agreed });
  }
  if (next.kind === "ok") return { plan: next, ...(agreed ? { trusted: agreed } : {}) };
  next.lines.forEach((line) => deps.out(line));
  return undefined;
}

/** Before anything is saved: a link could lead out of the checkout, and a file that can't
 * be written should be known now. */
function checkWritable(path: string): void {
  if (!existsSync(path)) return;
  if (lstatSync(path).isSymbolicLink()) {
    throw new Error(".mcp.json is a link to another file, so I leave it alone.");
  }
  try {
    accessSync(path, constants.W_OK);
  } catch {
    throw new Error(".mcp.json is read-only. Nothing was changed.");
  }
}

interface Setup {
  choice: Choice;
  server?: Server;
}

/** Write `.mcp.json` and the home folder's file. A number is the exit code to stop with. */
async function configure(
  deps: StartDeps,
  folder: Folder,
  options: Options,
): Promise<Setup | number> {
  const { root, home, env, config, saved, repo, other, url } = folder;
  const path = join(root, ".mcp.json");
  checkWritable(path);
  const planned = planFor(folder, options);
  const settled = await settle(deps, planned);
  if (!settled) return 1;
  const { plan, trusted } = settled;

  let choice = folder.choice;
  if (!choice && deps.ask) {
    const mode = await askMode(deps.ask);
    if (!mode) return 130;
    choice = { mode, why: "saved for this folder" };
  }

  const server = url ? chooseToken(url, options, config, env, plan.moved) : undefined;
  // Only what was decided just now: the rest may have changed while we were asking.
  const decided: FolderSettings = {
    ...(choice && choice.mode !== saved.mode ? { mode: choice.mode } : {}),
    ...(url && url !== saved.url ? { url } : {}),
    ...(trusted && trusted !== saved.trusted ? { trusted } : {}),
    // Nothing agreed to for the last repository here goes for this one.
    ...(choice && other ? { repo, mode: choice.mode } : {}),
    ...(choice && other && saved.trusted ? { trusted: trusted ?? "" } : {}),
  };
  // The token is saved before it leaves .mcp.json, and stays there if it can't be.
  const kept = remember(deps, home, (now) =>
    withTokens(
      Object.keys(decided).length ? withFolder(now, root, decided) : now,
      server,
      plan.moved,
    ),
  );
  const stays = plan.moved && !kept;
  if (stays) deps.out("The token stays in .mcp.json for now. The team shares that file.");
  const final = stays ? planned.plan({ trusted, keepToken: true }) : plan;
  if (final.kind === "ok" && final.text !== undefined) {
    writeWhole(path, final.text, planned.text === undefined ? 0o644 : statSync(path).mode & 0o777);
    deps.out("Updated .mcp.json.");
  }
  if (plan.moved && kept) sayMoved(deps, home, plan.moved, server);
  return {
    choice: choice ?? { mode: "manual", why: "there is nobody to ask here" },
    ...(server ? { server } : {}),
  };
}

/** What this person's agents go by here, and whether somebody has said so. */
function nameHere({ root, env }: Folder): { name: string; chosen: boolean } {
  const { agentId } = whoAt(root, "claude", env);
  return { name: personOf(agentId), chosen: Boolean(env.TOWER_USER || env.TOWER_AGENT) };
}

async function launch(
  deps: StartDeps,
  folder: Folder,
  { choice, server }: Setup,
  options: Options,
): Promise<number> {
  const { root, home, platform } = folder;
  const { mode } = choice;
  const warn = (lines: string[]): void => lines.forEach((line) => deps.out(line));

  describe(deps, folder, choice, server);
  const args = argsFor(deps, folder, mode, options);
  if (isUnattended(mode)) warn(askRuleWarnings({ home, root }));
  warn(secondServerWarnings({ home, root }, server?.url));
  const holder = server && (await whoseToken(server.url, server.token, deps.fetchImpl ?? fetch));
  if (isUnattended(mode) && holder && !holder.person) warn(SHARED_TOKEN);
  const { name, chosen } = nameHere(folder);
  const misnamed = holder?.person !== undefined && name !== holder.person;
  if (misnamed) warn(nameWarning(holder.person!, name, chosen));

  deps.out(TEAM_ACCOUNTS);
  const path = findProgram("claude", folder.env, root, platform);
  if (!path) {
    deps.out("Claude Code (claude) was not found. Install it, then run tower start again:");
    deps.out("  npm install -g @anthropic-ai/claude-code");
    return 1;
  }
  // Another server's token must not travel with this one's address.
  const { TOWER_TOKEN: inherited, TOWER_PROXY_URL: _, ...env } = folder.env;
  const program = {
    path,
    cwd: root,
    env: {
      // Claude looks up git, node and npx by itself.
      ...safeEnv(env, root, platform),
      ...(!server && inherited ? { TOWER_TOKEN: inherited } : {}),
      ...towerEnv(server),
      ...(misnamed && !chosen ? { TOWER_USER: holder.person! } : {}),
    },
  };
  warn(versionWarning(await claudeVersion(program)));
  return startClaude(program, args);
}

async function start(cwd: string, options: Options, deps: StartDeps): Promise<number> {
  const folder = lookAt(cwd, options, deps);
  const problem = folder.url ? undefined : storeProblem(folder.root);
  if (problem) throw new Error(problem);
  if (options.print) return preview(deps, folder, options);
  const setup = await configure(deps, folder, options);
  return typeof setup === "number" ? setup : launch(deps, folder, setup, options);
}

export async function cmdStart(cwd: string, argv: string[], deps: StartDeps): Promise<number> {
  try {
    return await start(cwd, parseOptions(argv), deps);
  } catch (err) {
    deps.out(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
