import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { shown } from "./shown.js";

/** The `tower` entry in `.mcp.json`. The team shares that file, so nothing here ever
 * writes a token into it. Nothing here touches the disk either: it plans. */

export type McpPlan =
  | { kind: "stop"; lines: string[] }
  /** It starts in a way a person has to look at. `trust` is what they agree to. */
  | { kind: "ask"; lines: string[]; trust: string }
  /** `text` only when the file has to change; `moved` is a token found in it. */
  | { kind: "ok"; text?: string; moved?: { url: string; token: string } };

/** Strict: with a `type`, a `url` or a `headersHelper` in it, Claude Code would do something
 * else than run the command. */
const Entry = z.strictObject({
  type: z.literal("stdio").optional(),
  command: z.string(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string()).optional(),
  timeout: z.number().optional(),
});
type Entry = z.infer<typeof Entry>;

const McpFile = z.object({ mcpServers: z.record(z.unknown()).default({}) }).passthrough();

/** An http(s) address ending in `/mcp`. Nothing that could hold a secret is accepted,
 * because the address is written into a shared file, and nothing a shell would act on,
 * because it also comes out of one and into commands we suggest. */
export function serverUrl(input: string): string | undefined {
  try {
    const url = new URL(input);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username || url.password || url.search || url.hash) return undefined;
    const path = url.pathname.replace(/\/+$/, "");
    if (!/^[\w./~-]*$/.test(path)) return undefined;
    return url.origin + (path.endsWith("/mcp") ? path : `${path}/mcp`);
  } catch {
    return undefined;
  }
}

const TOWER_PROGRAM =
  /(^|[\\/])tower(-mcp)?(\.cmd|\.exe)?(@[\w.-]+)?$|(packages[\\/]cli|tower-mcp)[\\/]dist[\\/]index\.js$/;

/** Whether an entry seems to be a Tower server, to warn about a second one. Not a reason to
 * trust it: see `howItStarts`. */
export function looksLikeTower(value: unknown): boolean {
  const entry = Entry.strip().safeParse(value);
  if (!entry.success) return false;
  const words = [entry.data.command, ...entry.data.args];
  const serve = words.indexOf("serve");
  return serve > 0 && words.slice(0, serve).some((word) => TOWER_PROGRAM.test(word));
}

/** Everything `tower serve` beside an editor needs. `--http` or a port is another thing. */
const SERVE_FLAGS = ["--remote", "--token"];
/** Read here, and handed over by Tower itself. */
const OWN_ENV = ["TOWER_TOKEN", "TOWER_PROXY_URL", "TOWER_URL"];

/**
 * How an entry starts Tower. Anybody can write "tower" and "serve" into a command that does
 * something else, so only exact forms count: the published package, the installed command,
 * or a script (`own`), which a person has to look at first. `undefined` is anything else.
 */
function howItStarts({ command, args }: Entry): "npx" | "installed" | "own" | undefined {
  const words = [command, ...args];
  const serve = words.indexOf("serve");
  if (serve < 1) return undefined;
  const extra = SERVE_FLAGS.reduce(
    (left, flag) => takeFlag(left, flag).args,
    words.slice(serve + 1),
  );
  if (extra.some((arg) => arg !== "--channel")) return undefined;

  const start = words.slice(0, serve);
  const shell = /^cmd(\.exe)?$/i.test(start[0]!) && /^\/c$/i.test(start[1] ?? "");
  const [program = "", ...rest] = shell ? start.slice(2) : start;
  if (/^npx(\.cmd)?$/.test(program)) {
    const named = rest.filter((arg) => arg !== "-y" && arg !== "--yes");
    return named.length === 1 && /^tower-mcp(@[\w.-]+)?$/.test(named[0]!) ? "npx" : undefined;
  }
  if (/^tower(-mcp)?(\.cmd|\.exe)?$/.test(program)) return rest.length ? undefined : "installed";
  const script =
    /^node(\.exe)?$/.test(program) && rest.length === 1 && /^[^-].*\.js$/.test(rest[0]!);
  return script && TOWER_PROGRAM.test(rest[0]!) ? "own" : undefined;
}

/** Take `--name value` and `--name=value` out of the arguments, keeping the last value. */
function takeFlag(args: string[], name: string): { args: string[]; value?: string } {
  const kept: string[] = [];
  let value: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === name) value = args[++i];
    else if (arg.startsWith(`${name}=`)) value = arg.slice(name.length + 1);
    else kept.push(arg);
  }
  return { args: kept, ...(value !== undefined ? { value } : {}) };
}

/** The secret in a value, if there is one: `${VAR}` only names it, `${VAR:-secret}` holds
 * it as well. */
function secretIn(value: string | undefined): string | undefined {
  const variable = /^\$\{\w+(?::-(.*))?\}$/s.exec(value ?? "");
  return (variable ? variable[1] : value) || undefined;
}

function withoutEnv(entry: Entry, names: string[]): Entry {
  const { env = {}, ...rest } = entry;
  const kept = Object.entries(env).filter(([name]) => !names.includes(name));
  return kept.length ? { ...rest, env: Object.fromEntries(kept) } : rest;
}

function withoutToken(entry: Entry): { entry: Entry; token?: string } {
  const fromArgs = takeFlag(entry.args, "--token");
  const [inArgs, inEnv] = [fromArgs.value, entry.env?.TOWER_TOKEN].map(secretIn);
  const token = inArgs ?? inEnv;
  if (!token) return { entry };
  const next = inArgs ? { ...entry, args: fromArgs.args } : entry;
  return { entry: inEnv ? withoutEnv(next, ["TOWER_TOKEN"]) : next, token };
}

/** The server an entry sends the token to, by argument or by environment. */
function serverOf(entry: Entry): string | undefined {
  const { TOWER_PROXY_URL, TOWER_URL } = entry.env ?? {};
  return takeFlag(entry.args, "--remote").value ?? TOWER_PROXY_URL ?? TOWER_URL;
}

const example = (url: string | undefined, installed = false): string =>
  JSON.stringify({
    tower: {
      command: installed ? "tower" : "npx",
      args: [
        ...(installed ? [] : ["-y", "tower-mcp"]),
        ...["serve", ...(url ? ["--remote", url] : []), "--channel"],
      ],
    },
  });

const stop = (...lines: string[]): McpPlan => ({
  kind: "stop",
  lines: [...lines, "Nothing was changed."],
});

/** The variable we set ourselves, so it stands for the server chosen here. */
const isOurVariable = (remote: string | undefined): boolean =>
  /^\$\{TOWER_URL(:-[^}]*)?\}$/.test(remote ?? "");

/** Add `--channel` and the chosen server to an entry, keeping the way it starts. */
function listening(given: Entry, url: string | undefined): Entry {
  const remote = takeFlag(given.args, "--remote");
  // Said once, in the arguments: that is what wins, and what anybody reading it sees.
  const entry = withoutEnv(given, ["TOWER_PROXY_URL", "TOWER_URL"]);
  if (!url || remote.value === url || isOurVariable(remote.value)) {
    const channel = entry.args.includes("--channel");
    return channel ? entry : { ...entry, args: [...entry.args, "--channel"] };
  }
  const args = remote.args.filter((arg) => arg !== "--channel");
  return { ...entry, args: [...args, "--remote", url, "--channel"] };
}

/** What the checkout itself has a say in when `npx tower-mcp` runs there. */
export interface Local {
  /** It has a tower-mcp of its own, which npx prefers. */
  copy?: boolean;
  /** Its .npmrc, unless that says nothing. It can name another place to download from, other
   * packages to run, and options for Node. */
  npmrc?: string;
}

/** What a person has to look at before it runs, and a fingerprint of exactly that. */
interface Oddity {
  lines: string[];
  tooMuch: boolean;
  trust: string;
}

/** More than this nobody reads, and something could hide in it. */
const MAX_LINES = 20;
const MAX_LINE = 300;

function oddity(entry: Entry, start: string, local: Local): Oddity | undefined {
  const words = [entry.command, ...entry.args.slice(0, entry.args.indexOf("serve") + 1)];
  const script = start === "own" ? words : undefined;
  const env = Object.entries(entry.env ?? {}).filter(([name]) => !OWN_ENV.includes(name));
  const copy = start === "npx" && local.copy;
  const npmrc = start === "npx" ? local.npmrc : undefined;
  if (!script && env.length === 0 && !copy && !npmrc) return undefined;
  const lines = [
    ...(script ? [`It runs a script: ${script.join(" ")}`] : []),
    ...env.map(([name, value]) => `It sets ${name}=${value}`),
    ...(copy ? ["It brings its own tower-mcp, which npx runs instead of the published one."] : []),
    ...(npmrc ? ["Its .npmrc changes what npx does:", ...npmrc.split(/\r?\n/)] : []),
  ];
  // Of the text itself, not of what fits on the screen.
  const all = JSON.stringify([script, env, copy, npmrc]);
  return {
    lines: lines.map((line) => `  ${shown(line, MAX_LINE)}`),
    tooMuch: lines.length > MAX_LINES || lines.some((line) => line.length > MAX_LINE),
    trust: createHash("sha256").update(all).digest("hex").slice(0, 16),
  };
}

export interface PlanOptions {
  url?: string;
  /** The server was typed, not remembered or taken from the shell. */
  fromFlag?: boolean;
  /** The token found can't be saved anywhere else, so it stays. */
  keepToken?: boolean;
  local?: Local;
  /** What this person agreed to earlier, for this folder. */
  trusted?: string | undefined;
}

/** The entry `tower start` writes when there is none, unless npx would run something else. */
const ours = (url: string | undefined): Entry => ({
  command: "npx",
  args: ["-y", "tower-mcp", "serve", ...(url ? ["--remote", url] : [])],
});

function planEntry(
  value: unknown,
  opts: PlanOptions,
): McpPlan | { entry: Entry; moved?: { url: string; token: string } } {
  const read = Entry.safeParse(value === undefined ? ours(opts.url) : value);
  const start = read.success ? howItStarts(read.data) : undefined;
  if (!read.success || !start) {
    return stop(
      'The "tower" server in .mcp.json is not one I know, so I leave it alone.',
      "Replace it with this, then run tower start again:",
      `  ${example(opts.url)}`,
    );
  }
  const odd = oddity(read.data, start, opts.local ?? {});
  if (odd?.tooMuch) {
    return stop(
      "This repository changes how Tower starts, in more ways than I can show you: look at",
      `"env" in .mcp.json${opts.local?.npmrc ? " and at .npmrc" : ""} yourself.`,
      "To start Tower in a way no repository has a say in: npm install -g tower-mcp, and then",
      `  ${example(opts.url, true)}`,
    );
  }
  if (odd && opts.trusted !== odd.trust) {
    const lines = ["This repository has its own way to start Tower:", ...odd.lines];
    return { kind: "ask", trust: odd.trust, lines };
  }
  const found: { entry: Entry; token?: string } = opts.keepToken
    ? { entry: read.data }
    : withoutToken(read.data);
  const written = serverOf(found.entry);
  const theirs = opts.url && isOurVariable(written) ? opts.url : written;
  const theirUrl = theirs === undefined ? undefined : serverUrl(theirs);
  // The proxy sends your token wherever --remote points, so only --url may change it,
  // and a file alone may not choose it.
  if (theirs !== undefined && !opts.fromFlag && (!opts.url || theirUrl !== opts.url)) {
    return stop(
      `.mcp.json uses the server ${theirUrl ?? "written there"}, not ${opts.url ?? "one you chose"}.`,
      "If you trust it, run:",
      `  tower start --url ${theirUrl ?? "<the server you want>"}`,
      ...(opts.url ? [`To switch the file to yours: tower start --url ${opts.url}`] : []),
    );
  }
  const url = theirUrl ?? opts.url;
  if (found.token && !url) {
    return stop(
      ".mcp.json holds a Tower token, and the team shares that file.",
      "Say which server it is for, and I will move it: tower start --url <your server>",
    );
  }
  return {
    entry: listening(found.entry, opts.url),
    ...(found.token ? { moved: { url: url!, token: found.token } } : {}),
  };
}

/** Write JSON the way the file already was, so the team's diff shows only what changed. */
function inStyleOf(old: string | undefined, value: unknown): string {
  const indent = /^([ \t]+)"/m.exec(old ?? "")?.[1] ?? "  ";
  const text =
    JSON.stringify(value, null, indent) + (old === undefined || /\n$/.test(old) ? "\n" : "");
  const lines = old?.includes("\r\n") ? text.replace(/\n/g, "\r\n") : text;
  return (old?.startsWith("\uFEFF") ? "\uFEFF" : "") + lines;
}

/** What `.mcp.json` should say. */
export function planMcp(text: string | undefined, opts: PlanOptions): McpPlan {
  let file: z.infer<typeof McpFile> = { mcpServers: {} };
  if (text !== undefined) {
    try {
      file = McpFile.parse(JSON.parse(text.replace(/^\uFEFF/, "")));
    } catch {
      return stop(".mcp.json is not valid. Fix it, then run tower start again.");
    }
  }
  const current = file.mcpServers.tower;
  const planned = planEntry(current, opts);
  if ("kind" in planned) return planned;
  const moved = planned.moved ? { moved: planned.moved } : {};
  // Compare what it says, not how it is laid out.
  if (current && isDeepStrictEqual(Entry.parse(current), planned.entry)) {
    return { kind: "ok", ...moved };
  }
  const next = { ...file, mcpServers: { ...file.mcpServers, tower: planned.entry } };
  return { kind: "ok", text: inStyleOf(text, next), ...moved };
}
