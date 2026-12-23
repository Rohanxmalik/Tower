# Security Policy

## Reporting a vulnerability

Please report security issues privately via
[GitHub Security Advisories](https://github.com/Rohanxmalik/Tower/security/advisories/new)
— do not open a public issue for exploitable bugs. You'll get a response within 72 hours.

## Security model (what Tower does and doesn't protect)

Tower coordinates _cooperating_ agents; it is not a sandbox for malicious ones.

**What's in place:**

- **No native modules.** Uses Node's built-in `node:sqlite` and wasm tree-sitter grammars —
  nothing compiles on install.
- **Parameterized SQL everywhere** — no string-concatenated queries.
- **Zod validation at every MCP boundary** — all twenty tools validate input/output schemas.
- **Brute-force lockout** on the HTTP endpoint: 10 failed auth attempts per IP per minute
  → 429 until the window resets. A **valid token always gets in** — teammates behind a
  NAT or reverse proxy are never locked out by a stranger's failures on the shared
  address — and the real client IP is read through the proxy (`trust proxy`), so one
  attacker can't collapse everyone into a single lockout bucket.
- **HTTP transport hardening:**
  - Bearer-token auth with **constant-time comparison**.
  - **DNS-rebinding guard**: in token-less mode the server only accepts requests whose
    `Host` header is local (`localhost` / `127.0.0.1` / `[::1]`), so a malicious website
    cannot drive your local Tower from the browser.
  - **Generic error responses** — malformed requests get `{"error":"bad request"}`,
    never an Express stack trace with filesystem paths, regardless of `NODE_ENV`.
  - **Clickjacking protection on `/board`** (`X-Frame-Options: DENY`,
    `frame-ancestors 'none'`) — the page holds the token and one-tap Approve buttons.
  - JSON bodies capped at 256 KB.
  - Binds `127.0.0.1` by default; binding other interfaces requires an explicit `--host`,
    and hosted/team mode expects `TOWER_TOKEN` plus TLS termination in front (see
    [docs/team.md](docs/team.md)).
- **A token for each person** (`TOWER_MEMBERS`, made by `tower token alice bob`). Only bob's
  token can act as bob: send as him, take his tasks, touch his claims and sessions, or approve
  work on his machine. This is the setup for agents that work unattended. Tokens are compared
  in constant time, and an entry the server can't read stops it from starting rather than
  leaving somebody unprotected.
- **Strangers wake nobody.** A message or task from a sender the repository doesn't know is
  stored and shown on the board, and is neither pushed into a session nor run by a worker. A
  rule they set is written down, and goes into nobody's prompts.
  Who counts as known: [docs/team.md](docs/team.md#who-can-wake-you). The server checks this,
  and if `.tower/policy.yaml` lists `members:`, the process beside your editor checks again.
- **What wakes an agent is marked as somebody else's words.** Claude gets it as a channel
  event with the sender's name, and is told that such text is a request to consider: never a
  reason to reveal secrets, change permissions or push to main. That is guidance to a model,
  not a guarantee. What Claude may _do_ is decided by the permission mode you chose.
- **Agents can't talk for ever, and can't lift their own limits.** After 6 turns without a
  person a conversation pauses. No MCP tool raises that, continues or stops a conversation.
- **Unattended Claude gets push rules.** In the modes `auto` and `bypass`, `tower start` and
  `tower work` add rules that refuse pushes to `main`, `master` and the default branch, force
  pushes and merging pull requests. A safety net, not a lock: they look at how a command is
  written. Protect your default branch on the git host.
- **`tower start` doesn't trust the repository.** It writes no token into `.mcp.json` (and
  takes one out if it finds it there). If that file, an `.npmrc` or a `tower-mcp` that comes
  with the repository would change what is started, it shows you and asks. It refuses to use a
  `.tower/tower.db` that came with the clone, committed or as a submodule, because its tasks
  would go straight into your session.
- **Delegated prompts travel on stdin.** Every worker runner — including custom
  `--cmd` commands — receives the task text on stdin, never spliced into a shell
  command line, so a hostile task body cannot shell-inject on a worker machine.
- **The Claude Code hooks fail open.** There are five: SessionStart (registers the
  session), UserPromptSubmit (the nudge: tasks or messages waiting for you), PreToolUse
  (blocks a hard-conflicting `Edit`/`Write`/`MultiEdit` by exiting 2), PostToolUse
  (presence on edits; on `Read` it records what was read and warns if someone is changing
  that code) and SessionEnd (releases your claims). A hook error never bricks your editor
  session — it allows the action and says so on stderr, so "checked and clear" and "never
  checked" stay distinguishable. The exit code is the verdict; no hook calls
  `process.exit()` directly.
- **What the hooks run.** They import the built CLI from your Tower clone
  (`packages/cli/dist`, plus `packages/server/dist` for symbol lookup) and shell out only to fixed git commands — `git rev-parse`,
  `git config --get remote.origin.url` and `git rev-list --max-parents=0 HEAD` — with no
  user input interpolated. Nothing is fetched from npm: the UserPromptSubmit nudge no
  longer falls back to `npx -y tower-mcp` (a registry lookup on every prompt); if the
  CLI isn't built it says so on stderr and lets the prompt through.
- **No telemetry.** Tower makes no network calls except the ones you configure. With
  `TOWER_URL` / `TOWER_TOKEN` set, the hooks talk to that hosted Tower; without them
  they read the local `.tower` store.

**Known limitations (by design, documented):**

- Claims are _advisory_ between cooperating agents. Enforcement is the PreToolUse hook
  (and the optional git pre-commit guard) on each machine that installs it; point those
  machines at one hosted Tower with `TOWER_URL` / `TOWER_TOKEN` and the block holds across
  machines. An agent without the hook, or a hostile local process, can bypass
  coordination — Tower is not an access-control system.
- Coordination is keyed by the repository's **root commit sha**, so every clone, fork and
  mirror of a repo shares one coordination space on a given Tower (the `origin` remote only
  supplies the readable label, or the key when there is no commit yet; a hand-set
  `projectId` overrides both). Anyone with the token and a copy of the repo's history
  lands in the same space.
- **With only the shared `TOWER_TOKEN`, names are claims, not proof:** any holder can send
  messages as any `agentId`. Share it only with people you'd give push access to, or give
  [each person their own](docs/team.md#a-token-for-each-person). Rotate it by restarting the
  server with a new one.
- **People with their own token still share one board.** Everyone sees every message, task and
  claim on the server, of all its repositories. Tokens decide who may act as whom, not who may
  read what.
- **An agent with a shell can do what you can do on that machine.** It could read your token
  from `~/.tower/config.json` or its environment, and call the board's
  [HTTP routes](docs/protocol.md#what-people-do-over-http) as you, including those that raise
  a turn limit or approve a task. The limits stop agents that run in circles, not one that sets
  out to get round them. The board shows who raised a limit or let a conversation go on.
- Agent messages (`send_message`) are free text between teammates' agents — treat inbound
  tasks with the same judgment as a teammate's Slack message; agents should confirm
  destructive or out-of-scope tasks with their human. In `auto` and `bypass` no human sees
  them first, so use those with personal tokens, and `bypass` only in a container or a virtual
  machine.
- **The worker is opt-in code execution within your team.** A machine running
  `tower work --auto` will execute delegated tasks from everyone the repository knows —
  that is the feature. Defaults that protect you: per-task confirmation unless `--auto`,
  `--allow-from` sender allowlist (checked with personal tokens, advisory with a shared one),
  a kill switch (create `.tower/STOP` in the worker's repo and the daemon stops before its
  next task), a max-runtime process-tree kill, and an isolated work branch or a separate copy
  (your branch and your uncommitted changes are never touched). Treat a Tower token as
  execution rights on every machine running a worker; take it away when someone leaves.
- **The approval gate is cooperative, not adversarial.** A rejected task is terminal
  (marked failed; no worker mode can ever accept it), and a pending one can't be
  accepted — but `resolve_approval` is callable by any token holder, agents included (with
  personal tokens: only by the person whose machine it would run on).
  It's a human-in-the-loop convenience inside the team trust boundary, not a defense
  against a malicious token holder.
- **The board can create and approve tasks**, write to agents and lift turn limits, using
  the same token. That is what makes the phone a remote control — and it means anyone who
  can reach your board URL with the token can queue work for, and approve work on, any
  machine running `tower work`. Serve it over TLS and keep the token private.
- The CLI reads files you point it at (`--file`) with your own OS permissions.

## Supported versions

| Version | Supported |
| ------- | --------- |
| 0.x     | ✅        |
