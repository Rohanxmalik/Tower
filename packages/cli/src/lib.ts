import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { git } from "./programs.js";
import { TowerService, TowerStore, parsePolicy, type Policy } from "@tower/server";

export function towerDir(cwd: string): string {
  return join(cwd, ".tower");
}
/** `tower work` keeps working copies in `.tower/worktrees/`. They belong to that `.tower`:
 * with a store of its own, a copy's claims would never meet those of the window it is
 * keeping out of the way of. */
function sharedDir(cwd: string): string {
  const copy = /^(.*[\\/]\.tower)[\\/]worktrees[\\/][^\\/]+/.exec(resolve(cwd));
  return copy ? copy[1]! : towerDir(cwd);
}
export function dbPath(cwd: string): string {
  return join(sharedDir(cwd), "tower.db");
}
export function policyPath(cwd: string): string {
  return join(sharedDir(cwd), "policy.yaml");
}
/**
 * What is wrong with this repository's own store, if anything. One that git tracks came with
 * the clone, and so did the messages and tasks in it: somebody else's words, in the names of
 * people one knows, for an agent that acts on them.
 */
export function storeProblem(cwd: string): string | undefined {
  const folder = dirname(dbPath(cwd));
  if (!existsSync(folder)) return undefined;
  // Asked from inside the folder, wherever it really is: `.tower` may be a link, or a
  // submodule, whose files only its own repository knows about. On Windows `.Tower` is the
  // same folder. With the files SQLite keeps beside the database.
  const real = realpathSync.native(folder);
  const tracked = git(real, "--icase-pathspecs", "ls-files", "--", "tower.db*");
  if (!tracked) return undefined;
  return (
    ".tower/tower.db came with this repository, so anybody could have put messages and tasks " +
    "into it. Take it out: git rm --cached .tower/tower.db (or .tower, if that is a submodule), " +
    "add .tower/ to .gitignore, and delete the file if you don't know what is in it."
  );
}
export function claimIdPath(cwd: string): string {
  return join(towerDir(cwd), "claim-id");
}

export function loadPolicy(cwd: string): Policy {
  const p = policyPath(cwd);
  if (!existsSync(p)) return { modules: [], maxAgentsPerModule: null };
  return parsePolicy(readFileSync(p, "utf8"));
}

/**
 * A team-wide project id from `.tower/policy.yaml`, e.g. `projectId: nimbus`.
 *
 * This is the escape hatch that beats git entirely: commit it to the repo and every
 * clone — fork, mirror, vendored copy, or a directory that isn't a git repo at all —
 * lands in the same coordination space. `TOWER_PROJECT_ID` overrides it for one-offs.
 *
 * Parsed with a line regex rather than a YAML dependency, matching how `parsePolicy`
 * already reads this file.
 */
export function loadProjectId(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const fromEnv = (env.TOWER_PROJECT_ID ?? "").trim();
  if (fromEnv !== "") return fromEnv;
  const p = policyPath(cwd);
  if (!existsSync(p)) return undefined;
  // `projectId: nimbus`, optionally quoted, ignoring commented-out lines.
  const match = /^[ \t]*projectId[ \t]*:[ \t]*["']?([^"'\r\n#]+)/m.exec(readFileSync(p, "utf8"));
  const value = match?.[1]?.trim();
  return value ? value : undefined;
}

export interface BuildOptions {
  /** Use an in-memory DB (tests). Otherwise a file-backed DB shared across CLI invocations. */
  memory?: boolean;
  /** The folder for the DB, when that isn't the repository's `.tower`: a host's disk. */
  dataDir?: string;
  /** For a server: rather not start than fail at every call. */
  writable?: boolean;
}

/** Hosts mount a disk as another user, or nowhere at all, and "unable to open database file"
 * doesn't say which file, or what to do. */
function openStore(
  path: string,
  { writable, ...opts }: { sessionFirstMs?: number; writable?: boolean | undefined },
): TowerStore {
  const folder = dirname(path);
  let store: TowerStore | undefined;
  try {
    mkdirSync(folder, { recursive: true });
    store = new TowerStore({ path, ...opts });
    if (writable) store.checkWritable();
    return store;
  } catch (err) {
    store?.close();
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Tower can't keep its data in ${folder} (${why}). That folder has to belong to the user ` +
        `Tower runs as. For another folder, set TOWER_DATA_DIR.`,
    );
  }
}

/**
 * Build a TowerService backed by the repo's `.tower/tower.db` so separate CLI
 * invocations (and a running server) all share the same claim state.
 */
export function buildService(cwd: string, opts: BuildOptions = {}): TowerService {
  const policy = loadPolicy(cwd);
  if (opts.memory) {
    return new TowerService({ store: new TowerStore(), policy });
  }
  const sessionFirstMs = envMs(process.env.TOWER_SESSION_FIRST_MS);
  const path = opts.dataDir ? join(opts.dataDir, "tower.db") : dbPath(cwd);
  const store = openStore(path, {
    writable: opts.writable,
    ...(sessionFirstMs !== undefined ? { sessionFirstMs } : {}),
  });
  const messagesPerMin = envCount(process.env.TOWER_MESSAGES_PER_MIN);
  return new TowerService({
    store,
    policy,
    ...(messagesPerMin !== undefined ? { messagesPerMin } : {}),
  });
}

/** A duration from the environment; anything that isn't one is ignored. */
function envMs(value: string | undefined): number | undefined {
  const ms = Number(value);
  return value?.trim() && Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

/** A whole number of 1 or more from the environment; anything else is ignored. */
function envCount(value: string | undefined): number | undefined {
  const count = Number(value);
  return Number.isInteger(count) && count >= 1 ? count : undefined;
}

export const EXAMPLE_POLICY = `# Tower policy — declare your modules so the sequencer can order agent work safely.
# Uncomment and adapt to your repo layout.
modules:
  # auth: { path: "src/auth/**" }
  # api: { path: "src/api/**", depends_on: [auth] }
  # dashboard: { path: "src/dashboard/**", depends_on: [api] }
limits:
  max_agents_per_module: 3
`;

export const MCP_SNIPPET = `Add Tower to your agent's MCP config, e.g. Claude Code (.mcp.json):

  {
    "mcpServers": {
      "tower": { "command": "npx", "args": ["-y", "tower-mcp", "serve"] }
    }
  }

Then add to your agent's rules (CLAUDE.md / .cursorrules) — \`tower setup\` does this for you:
`;

/** Verbatim copy of examples/git-hooks/pre-commit, embedded so "tower setup" can install it anywhere. */
export const PRE_COMMIT_HOOK = `#!/bin/sh
# Tower pre-commit guard — universal enforcement for ANY agent or editor.
#
# Claude Code gets real-time blocking via the PreToolUse hook; Cursor, Codex, Gemini CLI
# and plain humans get this: the commit itself is refused while another active agent
# holds a hard-conflicting claim on a staged file. Works locally and, with TOWER_URL set,
# against your team's hosted Tower.
#
# Install:
#   cp examples/git-hooks/pre-commit .git/hooks/pre-commit
#   chmod +x .git/hooks/pre-commit
#
# Optional env: TOWER_AGENT (defaults to <person>/git), TOWER_URL, TOWER_TOKEN.

FILES=$(git diff --cached --name-only --diff-filter=ACMR)
[ -z "$FILES" ] && exit 0

WHO="\${TOWER_AGENT:-$(git config user.name || echo dev)}"
BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)
# Stable repo id from origin (host/owner/repo), matching the enforcement hook.
ORIGIN=$(git config --get remote.origin.url 2>/dev/null)
if [ -n "$ORIGIN" ]; then
  REPO=$(printf '%s' "$ORIGIN" | sed -e 's#^git@\\([^:]*\\):#\\1/#' -e 's#^ssh://git@##' \\
    -e 's#^https\\{0,1\\}://##' -e 's#\\.git$##' | tr '[:upper:]' '[:lower:]')
else
  REPO=$(basename "$(git rev-parse --show-toplevel)")
fi

FILE_ARGS=""
for f in $FILES; do FILE_ARGS="$FILE_ARGS --file $f"; done

# guard exits 2 on a hard collision (block), 0 when clear (and registers a claim).
# Without --agent, guard claims as <person>/git.
set --
[ -n "$TOWER_AGENT" ] && set -- --agent "$TOWER_AGENT"
npx -y tower-mcp guard "$@" --repo "$REPO" --branch "$BRANCH" \\
  --purpose "commit by $WHO" $FILE_ARGS
STATUS=$?

if [ "$STATUS" -eq 2 ]; then
  echo ""
  echo "⛔ Tower blocked this commit: another agent is mid-change on a staged file."
  echo "   Wait for them to commit, take a dependent task, or bypass with: git commit --no-verify"
  exit 1
fi
# Fail open on any other Tower error — coordination must never brick your commit.
exit 0
`;

/** Verbatim copy of examples/git-hooks/post-commit, embedded so "tower setup" can install it anywhere. */
export const POST_COMMIT_HOOK_SCRIPT = `#!/bin/sh
# Tower post-commit hook — release an agent's claim once work is committed.
#
# Install:
#   cp examples/git-hooks/post-commit .git/hooks/post-commit
#   chmod +x .git/hooks/post-commit
#
# How it works: your agent stores its active claim id (e.g. in .tower/claim-id
# after calling claim_intent). On commit we complete that claim so others see the
# file freed and the commit sha recorded.

CLAIM_FILE=".tower/claim-id"
if [ -f "$CLAIM_FILE" ]; then
  CLAIM_ID=$(cat "$CLAIM_FILE")
  SHA=$(git rev-parse HEAD)
  # Best-effort; never block a commit on Tower. \`tower claim\`/\`guard\` write .tower/claim-id.
  npx -y tower-mcp complete --claim "$CLAIM_ID" --sha "$SHA" >/dev/null 2>&1 || true
  rm -f "$CLAIM_FILE"
fi
exit 0
`;
