import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { shown } from "./shown.js";
import { looksLikeTower, serverUrl } from "./start-mcp.js";

/** Things that will surprise somebody who walks away. Said, never changed. */

export interface Places {
  home: string;
  root: string;
}

const Settings = z.object({
  permissions: z.object({ ask: z.array(z.string()).optional() }).optional(),
  enabledPlugins: z.record(z.unknown()).optional(),
});

const Servers = z.record(z.unknown());

const ClaudeJson = z.object({
  mcpServers: Servers.optional(),
  projects: z.record(z.object({ mcpServers: Servers.optional() })).optional(),
});

const Installed = z.object({
  plugins: z.record(z.array(z.object({ installPath: z.string() }))),
});

/** Somebody else's file: absent or unexpected just means there is nothing to say. */
function read<T extends z.ZodTypeAny>(path: string, schema: T): z.infer<T> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    return schema.parse(value) as z.infer<T>;
  } catch {
    return undefined;
  }
}

const MAX_RULES = 10;
const MAX_SERVERS = 5;

const settingsFiles = ({ home, root }: Places): [name: string, path: string][] => [
  ["~/.claude/settings.json", join(home, ".claude", "settings.json")],
  [".claude/settings.json", join(root, ".claude", "settings.json")],
  [".claude/settings.local.json", join(root, ".claude", "settings.local.json")],
];

/** A rule for a whole shell, or for one of the commands unattended work leans on. */
function stopsWork(rule: string): boolean {
  const match = /^(?:Bash|PowerShell)(?:\((.*)\))?$/s.exec(rule.trim());
  if (!match) return false;
  return match[1] === undefined || /^\s*(\*|(git|npm|npx|node|docker|rm)(?![\w-]))/.test(match[1]);
}

export function askRuleWarnings(places: Places): string[] {
  const found = settingsFiles(places).flatMap(([name, path]) =>
    (read(path, Settings)?.permissions?.ask ?? [])
      .filter(stopsWork)
      .map((rule) => `  ${shown(rule)}  (${name})`),
  );
  if (found.length === 0) return [];
  return [
    'Your "ask" rules still apply. With nobody there, a session stops at them:',
    ...found.slice(0, MAX_RULES),
    ...(found.length > MAX_RULES ? [`  and ${found.length - MAX_RULES} more`] : []),
    "Tower won't change them.",
  ];
}

function pluginServers(places: Places): [file: string, servers: Record<string, unknown>][] {
  const enabled = Object.assign(
    {},
    ...settingsFiles(places).map(([, path]) => read(path, Settings)?.enabledPlugins),
  ) as Record<string, unknown>;
  const installed = read(
    join(places.home, ".claude", "plugins", "installed_plugins.json"),
    Installed,
  );
  return Object.entries(installed?.plugins ?? {})
    .filter(([plugin]) => enabled[plugin])
    .flatMap(([plugin, copies]) =>
      copies.flatMap(({ installPath }) => {
        // .mcp.json may list the servers directly or under "mcpServers".
        const mcp = read(join(installPath, ".mcp.json"), Servers);
        const manifest = read(
          join(installPath, ".claude-plugin", "plugin.json"),
          z.object({ mcpServers: Servers.optional() }),
        );
        const inMcp = Servers.safeParse(mcp?.mcpServers ?? mcp);
        return [
          [`plugin ${plugin}`, { ...(inMcp.success ? inMcp.data : {}), ...manifest?.mcpServers }],
        ] as [string, Record<string, unknown>][];
      }),
    );
}

/** Claude Code writes project paths with forward slashes. */
const samePath = (a: string, b: string): boolean => {
  const plain = (p: string): string => p.replace(/\\/g, "/").replace(/\/$/, "");
  return process.platform === "win32"
    ? plain(a).toLowerCase() === plain(b).toLowerCase()
    : plain(a) === plain(b);
};

export function secondServerWarnings(places: Places, url: string | undefined): string[] {
  const user = read(join(places.home, ".claude.json"), ClaudeJson);
  const project = Object.entries(user?.projects ?? {}).find(([path]) =>
    samePath(path, places.root),
  )?.[1];
  const ours = read(join(places.root, ".mcp.json"), z.object({ mcpServers: Servers }));
  const sources: [string, Record<string, unknown>][] = [
    [".mcp.json", ours?.mcpServers ?? {}],
    ["~/.claude.json", { ...user?.mcpServers, ...project?.mcpServers }],
    ...pluginServers(places),
  ];
  const byAddress = (server: unknown): boolean => {
    const address = z.object({ url: z.string() }).safeParse(server);
    return address.success && url !== undefined && serverUrl(address.data.url) === url;
  };
  const found = sources.flatMap(([file, servers]) =>
    Object.entries(servers)
      // Under the same name the project's own entry wins; a plugin's is always separate.
      .filter(([name]) => name !== "tower" || file.startsWith("plugin "))
      .filter(([, server]) => looksLikeTower(server) || byAddress(server))
      .map(
        ([name]) =>
          `"${shown(name)}" in ${shown(file)} is a second Tower server: every tool gets listed twice.`,
      ),
  );
  return found.slice(0, MAX_SERVERS);
}

const WhoAmI = z.object({ person: z.string().optional() });

/** Whose token this is: `person` when it is somebody's own. `undefined` when the server doesn't
 * say, because it is older, out of reach, or refuses. */
export async function whoseToken(
  url: string,
  token: string | undefined,
  fetchImpl: typeof fetch,
): Promise<{ person?: string | undefined } | undefined> {
  try {
    const res = await fetchImpl(`${new URL(url).origin}/api/whoami`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    return res.ok ? WhoAmI.parse(await res.json()) : undefined;
  } catch {
    return undefined;
  }
}

/** With one token for everybody, anyone holding it can act as anyone. */
export const SHARED_TOKEN = [
  "You are on a shared token: anyone holding it can pose as anyone and give this window",
  "work. Give each person their own: tower token <names>",
];

/** Only bob's own name goes with bob's token, and Tower would refuse every call. */
export function nameWarning(owner: string, name: string, chosen: boolean): string[] {
  const elsewhere = `For tower work, tower send and git's hooks, set TOWER_USER=${owner} for good.`;
  if (!chosen)
    return [
      `Your token is ${owner}'s, and git calls you ${shown(name)}. Here you are ${owner}.`,
      elsewhere,
    ];
  return [
    `You go by "${shown(name)}", but your token is ${owner}'s, so Tower will refuse what you do.`,
    elsewhere,
  ];
}

/** The version `tower start` was tested with. */
const TESTED = [2, 1, 355] as const;

export function versionWarning(version: string | undefined): string[] {
  if (!version) return [];
  const parts = version.split(".").map(Number);
  const differs = TESTED.findIndex((n, i) => parts[i] !== n);
  if (differs < 0 || parts[differs]! > TESTED[differs]!) return [];
  return [
    `Claude Code ${version} is older than ${TESTED.join(".")}, the version Tower was tested with.`,
    "Waking an idle window may not work. Update: npm install -g @anthropic-ai/claude-code",
  ];
}

export const TEAM_ACCOUNTS =
  "Team or Enterprise account? An administrator has to turn channels on, or nothing wakes.";
