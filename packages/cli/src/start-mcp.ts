import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

/** The `tower` entry in `.mcp.json`. The team shares that file, so nothing here ever
 * writes a token into it. Nothing here touches the disk either: it plans. */

export type McpPlan =
  | { kind: "stop"; lines: string[] }
  /** `text` only when the file has to change; `moved` is a token found in it. */
  | { kind: "ok"; text?: string; moved?: { url: string; token: string } };

const Entry = z
  .object({
    command: z.string(),
    args: z.array(z.string()).default([]),
    env: z.record(z.string()).optional(),
  })
  .passthrough();
type Entry = z.infer<typeof Entry>;

const McpFile = z.object({ mcpServers: z.record(z.unknown()).default({}) }).passthrough();

/** An http(s) address ending in `/mcp`. Nothing that could hold a secret is accepted,
 * because the address is written into a shared file. */
export function serverUrl(input: string): string | undefined {
  try {
    const url = new URL(input);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username || url.password || url.search || url.hash) return undefined;
    const path = url.pathname.replace(/\/+$/, "");
    return url.origin + (path.endsWith("/mcp") ? path : `${path}/mcp`);
  } catch {
    return undefined;
  }
}

const TOWER_PROGRAM =
  /(^|[\\/])tower(-mcp)?(\.cmd|\.exe)?(@[\w.-]+)?$|(packages[\\/]cli|tower-mcp)[\\/]dist[\\/]index\.js$/;

/** A stdio entry that starts `tower serve`, whichever way it gets there. */
export function isTowerServer(value: unknown): boolean {
  const entry = Entry.safeParse(value);
  if (!entry.success) return false;
  const words = [entry.data.command, ...entry.data.args];
  const serve = words.indexOf("serve");
  return serve > 0 && words.slice(0, serve).some((word) => TOWER_PROGRAM.test(word));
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

/** `${VAR}` names a secret without being one. */
const isSecret = (value: string | undefined): value is string =>
  Boolean(value) && !value!.startsWith("${");

function withoutToken(entry: Entry): { entry: Entry; token?: string } {
  const fromArgs = takeFlag(entry.args, "--token");
  const fromEnv = entry.env?.TOWER_TOKEN;
  const token = [fromArgs.value, fromEnv].find(isSecret);
  if (!token) return { entry };
  const { TOWER_TOKEN: _, ...env } = entry.env ?? {};
  const next = { ...entry, args: isSecret(fromArgs.value) ? fromArgs.args : entry.args };
  if (!isSecret(fromEnv)) return { entry: next, token };
  const { env: __, ...rest } = next;
  return { entry: Object.keys(env).length ? { ...rest, env } : rest, token };
}

const example = (url: string | undefined): string =>
  JSON.stringify({
    tower: {
      command: "npx",
      args: ["-y", "tower-mcp", "serve", ...(url ? ["--remote", url] : []), "--channel"],
    },
  });

const stop = (...lines: string[]): McpPlan => ({
  kind: "stop",
  lines: [...lines, "Nothing was changed."],
});

/** Add `--channel` and the chosen server to an entry, keeping the way it starts. */
function listening(entry: Entry, url: string | undefined): Entry {
  const channel = entry.args.includes("--channel");
  const remote = takeFlag(entry.args, "--remote");
  const same = remote.value !== undefined && serverUrl(remote.value) === url;
  if (!url || (same && remote.value === url)) {
    return channel ? entry : { ...entry, args: [...entry.args, "--channel"] };
  }
  const args = remote.args.filter((arg) => arg !== "--channel");
  return { ...entry, args: [...args, "--remote", url, "--channel"] };
}

export interface PlanOptions {
  url?: string;
  /** The server was typed, not remembered or taken from the shell. */
  fromFlag?: boolean;
  /** The token found can't be saved anywhere else, so it stays. */
  keepToken?: boolean;
}

function planEntry(
  value: unknown,
  opts: PlanOptions,
): McpPlan | { entry: Entry; moved?: { url: string; token: string } } {
  if (value === undefined) {
    const args = ["-y", "tower-mcp", "serve", ...(opts.url ? ["--remote", opts.url] : [])];
    return { entry: { command: "npx", args: [...args, "--channel"] } };
  }
  if (!isTowerServer(value)) {
    return stop(
      'The "tower" server in .mcp.json is not one I know how to change.',
      "Replace it with this, then run tower start again:",
      `  ${example(opts.url)}`,
    );
  }
  const parsed = Entry.parse(value);
  const found = opts.keepToken ? { entry: parsed } : withoutToken(parsed);
  const theirs = takeFlag(found.entry.args, "--remote").value;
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
  if (
    current !== undefined &&
    isDeepStrictEqual(Entry.parse(current), Entry.parse(planned.entry))
  ) {
    return { kind: "ok", ...moved };
  }
  const next = { ...file, mcpServers: { ...file.mcpServers, tower: planned.entry } };
  return { kind: "ok", text: JSON.stringify(next, null, 2) + "\n", ...moved };
}
