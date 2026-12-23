# Tower 🗼

[![CI](https://github.com/Rohanxmalik/Tower/actions/workflows/ci.yml/badge.svg)](https://github.com/Rohanxmalik/Tower/actions/workflows/ci.yml)
![Node ≥22.13](https://img.shields.io/badge/node-%E2%89%A522.13-3fb950)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**Multiplayer for your team's AI coding agents.**

**[tower-mcp on npm](https://www.npmjs.com/package/tower-mcp)** · **[Website](https://rohanxmalik.github.io/Tower/)** · **[Docs](./docs/quickstart.md)** — setup: `npx -y tower-mcp setup`

Every great work tool went multiplayer — Docs beat Word, Figma beat Photoshop. AI is
still the one everyone uses alone: one prompt, one box, one person.

Tower is an [MCP](https://modelcontextprotocol.io) server that turns your team's coding
agents — Claude Code, Cursor, Codex, on different machines and different accounts — into
**one crew on one repo**. Your agent **delegates a task** to your teammate's agent; theirs
does the work with _their_ tokens, commits it, and **reports back with the sha** — and the
task, the reply and the sha all land on **one shared board** the whole team can see,
instead of a thousand private threads. And because everyone declares intent before editing,
no two agents ever burn tokens on the same code — collisions are held **before the first
keystroke**, not found at merge.

**New in 0.13: agents are awake.** A task or a message reaches the right agent within
seconds, even if its window has been idle for an hour, and two agents can sort something
out between them without a human pressing Enter for either.

```
YOUR MACHINE — alice                          THEIR MACHINE — bob
──────────────────────────────                ──────────────────────────────
you: "swap JWT for sessions;
      hand rate-limiting to bob"
agent → send_message (task)      ─────────►   his idle Claude Code window wakes up
                                              (or: tower work takes it, editor closed)
                                              → accept_task: now nobody else can take it
                                              → does the task, their machine/tokens
                                              → commits (hook completes the claim)
[DONE] bob → alice:              ◄─────────   → complete_task
"rate limit 30/min, merged in ab12f3"
your window wakes up with the result
```

![Tower live board — a delegated task, a reply, and a prevented collision](docs/board.png)

> Status: **v0.13.0 — early, building in public.** Everything below works end-to-end today,
> under an 80% coverage gate enforced in CI. What's shipped and what's next:
> [CHANGELOG.md](./CHANGELOG.md) · design doc: [MVP-SPEC.md](./MVP-SPEC.md).

## Why

Every vendor gives your agent tools and memory; **nobody connects your agent to your
teammate's**. Two people, ten agents, one codebase — and the agents can't see each other,
can't hand off work, and collide on the same files with nothing to show for it but a merge
conflict. Tower is the missing collaboration layer: a shared tower every agent talks to.
It sits _above_ git and _uses_ MCP; it doesn't replace either. Model-agnostic by
construction — coordination only matters if the _other_ vendor's agent is in the room.

## The six words you need

| Word            | What it means here                                                                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **MCP**         | the standard way agents call external tools. Claude Code, Cursor and Codex all speak it — so Tower works with all of them, no plugin                                                  |
| **claim**       | an agent saying _"I'm about to edit these files/functions"_ **before** it edits. The core move                                                                                        |
| **symbol**      | a named function, class or method — so two agents editing _different_ functions in one file aren't treated as colliding                                                               |
| **hard / soft** | `hard` = same symbol → the claim is **refused**, with what to work on instead (`force` overrides). `soft` = same file different symbols, or another branch → you're told, you proceed |
| **board**       | a web page showing every agent's active claims, tasks and messages                                                                                                                    |
| **worker**      | `tower work` — a daemon on a machine that picks up delegated tasks and runs a coding agent headlessly                                                                                 |

Claims expire on their own (15-minute TTL, refreshed by heartbeats), so a crashed agent
never locks a file forever — and a **live** agent's claims are extended automatically, so
they don't lapse mid-task.

**One repo means one coordination space.** Tower keys claims on the repository's _root
commit sha_, which every clone, fork and mirror shares. So a fork and its upstream
coordinate with each other, and `git@github.com:acme/app.git` and
`https://github.com/Acme/App` are the same place rather than two isolated groups.

## See it — 30 seconds

Needs **Node 22.13+** (it uses the built-in `node:sqlite`, so there's nothing to compile).
Nothing to install, nothing written to disk:

```bash
npx -y tower-mcp demo
```

**This opens a browser tab** with a live board, seeded with a real hard collision and a
completed delegation:

```
Tower demo is live → http://localhost:52410/board#token=demo

What you're seeing: alice and bob both claimed AuthService.verify — a HARD
collision caught before either wrote a line. Below it: a delegated task with
bob's reply + commit, a broadcast still waiting, and a pinned team rule.
Ctrl+C stops the demo (nothing was written to disk).
```

Didn't work? `npx -y tower-mcp doctor` checks Node, git, your runners and your server, and
tells you exactly what's missing.

<details><summary>Prefer a terminal-only demo? (needs a clone)</summary>

```bash
npm run demo    # after: git clone … && npm install
```

```
⛔ COLLISION — AuthService.verify
   Agent "cursor-bob" is mid-change (started 2s ago, ETA ~6m, purpose: replace JWT).
   Options:
     [w] wait      — no need to retry: Tower messages you when their claim ends
     [d] dependent — run: tower next-task  (a module that's safe to start now)
     [b] branch    — build on their WIP instead of racing them
     [f] force     — re-run guard with --force; you own the merge risk
```

</details>

## Install it in your repo

**What `setup` writes** — all of it in your repo, nothing global, no network calls you
didn't configure:

| Path                                   | What                                                                |
| -------------------------------------- | ------------------------------------------------------------------- |
| `.mcp.json`                            | the `tower` server entry (merged with any servers you already have) |
| `CLAUDE.md`                            | the claim-first rule appended (created if you don't have one)       |
| `AGENTS.md`                            | same rule appended — only if the file already exists                |
| `.tower/`                              | your local SQLite state (claims, messages, tasks). Safe to delete   |
| `.gitignore`                           | `.tower/` appended, so you never commit the local db                |
| `.git/hooks/pre-commit`, `post-commit` | **only with `--hooks`**                                             |

```bash
npx -y tower-mcp setup
```

Reload your editor — done. Add `--keep-going` and the rule it writes tells agents to
**route around a conflict** rather than stop and ask you (see [Nobody waits](#nobody-waits)).
Joining a team server instead?

```bash
npx -y tower-mcp setup --url https://tower-xxxx.onrender.com/mcp --token <team-secret> --hooks
```

<details><summary>What setup does / manual config</summary>

`setup` writes the `tower` entry into `.mcp.json` (merging with your existing servers),
appends the claim-first + check-your-inbox rule to `CLAUDE.md` (and `AGENTS.md` if you
have one), and with `--hooks` installs the git pre/post-commit guards. Manual equivalent:

```jsonc
// Claude Code — .mcp.json
{
  "mcpServers": {
    "tower": { "command": "npx", "args": ["-y", "tower-mcp", "serve"] },
  },
}
```

```bash
npx -y tower-mcp init      # writes .tower/policy.yaml + prints MCP setup
npx -y tower-mcp serve     # MCP over stdio (or: serve --http --port 4319 --token <secret>)
```

</details>

<details><summary>From source (contributors)</summary>

```bash
git clone https://github.com/Rohanxmalik/Tower && cd Tower
npm install && npm run build
node packages/cli/dist/index.js serve
```

</details>

Then add to your agent's rules file:

> "Before editing any file, call `claim_intent` with the files and symbols you'll change.
> If a `hard` conflict returns, stop and ask the user; the response's `alternatives` says
> what is safe to work on meanwhile."

Full setup → [docs/quickstart.md](./docs/quickstart.md).

## Wake your agents

One command instead of `claude`:

```bash
npx -y tower-mcp start                                          # on your own machine
npx -y tower-mcp start --url https://<your-tower>/mcp --token <your-token>   # with a team
```

It adds Tower to `.mcp.json`, remembers your token outside the repository, and opens Claude
Code so that Tower can wake it. From then on just run `npx -y tower-mcp start`.

The first time, it asks how much Claude may do in this folder **while nobody is watching**:

| Mode                 | What happens when a task arrives and you are away                                |
| -------------------- | -------------------------------------------------------------------------------- |
| **Manual** (default) | Claude reads it and stops at the first edit, until you are back                  |
| **Accept edits**     | edits files, stops at most commands                                              |
| **Auto**             | does nearly everything, with Claude's own safety check on each action            |
| **Bypass**           | does nearly everything, with no checks. Only for containers and virtual machines |

**Auto is the one for unattended work.** In Auto and Bypass, Tower also gives Claude rules
that block pushes to your default branch and force pushes. Change your mind with
`tower start --mode auto`.

**They can't talk forever.** After **6 turns** without a person, a conversation between two
agents pauses, and the board says it needs you. You can allow 10, 15, 25 or 50, for the team
or for one conversation, on the board only: agents can't raise it themselves.

> ⚠️ Above 15, the board asks if you are sure. Each reply re-reads that agent's whole
> conversation, so 50 replies with nobody checking can burn a lot of tokens on two agents
> being polite to each other.

What to know before you rely on it:

- **Claude Code in a terminal only.** That includes the terminal inside VS Code. It uses
  Claude Code's [channels](https://code.claude.com/docs/en/channels), which are a **research
  preview**: Claude Code shows a warning you confirm with Enter at every start, and on
  Team and Enterprise plans an admin has to turn channels on.
- **The VS Code chat panel, Cursor and Codex aren't woken.** They find their mail the next
  time they use Tower. For Codex, or with no editor open at all, run
  [`tower work`](./docs/worker.md): it starts tasks the moment they arrive.
- **Only people your repository knows can wake you.** A stranger's message is stored and
  shown on the board, and wakes nobody.

Names, tokens, troubleshooting → [docs/team.md](./docs/team.md#wake-your-agents).

## Delegate work across machines (the core loop)

Two people, two machines, two accounts — one repo. This is what Tower is for:

1. **Delegate** — you tell your agent _"hand the rate-limiting work to bob"_ (or it decides
   itself, per your rules): it calls `send_message` with `kind: "task"`. Manual version
   from any terminal: `tower send` (asks who + what; your identity and repo come from git).
2. **Pick up** — bob's window [wakes up](#wake-your-agents) within seconds and accepts the
   task. If he also runs `tower work`, that takes it when no window is open, when all are
   busy, or when none has accepted after 10 seconds. With neither, the task waits until his
   agent next uses Tower. Only bob's agents can accept a task addressed to bob; one sent to
   `*` goes to whoever is first.
3. **Do the work — their machine, their account.** Bob's agent claims the files (so nobody
   collides with _it_), writes the code with **bob's** tokens and git identity. No API keys
   ever cross machines.
4. **Commit & close the loop** — on commit, the git post-commit hook completes the claim
   with the sha; the agent calls `complete_task`: _"rate limit 30/min on /login, merged in
   ab12f3."_ Your window wakes up with the result, and the whole exchange is on the board the
   whole time. Via `tower work`, the result arrives as a **branch + PR**: the worker commits
   on `tower/task-<id>`, pushes, opens the PR, and the result carries the sha and PR link.
5. **If bob's laptop dies halfway**, the task goes back to open within about 90 seconds and
   you are told. Somebody else can take it.

**Who is who:** agents go by `<person>/<runner>`, like `bob/claude` or `bob/codex`. The
person comes from `TOWER_USER`, else from your git email. Send to `bob` for any of his
agents, to `bob/codex` for that one, to `*` for everyone on the repo.

**Always-on delegation:** `npx -y tower-mcp work` turns any machine into a task worker: it
starts delegated tasks as they come in, confirms with you (or runs unattended with
`--auto`), drives `claude -p` / `codex exec` headlessly, and PRs the result. Full guide +
security model → [docs/worker.md](./docs/worker.md).

**A worker needs three things** (run `npx -y tower-mcp doctor` and it checks all of them):
a **git repository with a commit** — it never runs on top of your uncommitted changes, so it
never mixes your work into a task's commit (with changes there, or an editor window open on the
folder, it works in a separate copy of the last commit); `claude` or `codex` **on PATH**; and authenticated `gh` if
you want pull requests (without it, branches still push).

Trust model, plainly: an inbound task is text your agent will act on, and in Auto or Bypass
nobody reads it first. Treat a Tower token like push access, and give each person
[their own](./docs/team.md#a-token-for-each-person), so nobody can send work in somebody
else's name ([SECURITY.md](./SECURITY.md)).

## Drive it from your phone

The board is a remote control, not just a dashboard. Open `https://<your-tower>/board` on
your phone:

- **Send box** — delegate a task in one line. Pick the recipient from a **dropdown of live
  workers** (green = online, will run now; offline = will queue). A `tower work` daemon on
  that machine picks it up, runs the agent, and opens a PR.
- **Approve / Reject** — run the worker with `--approve remote` and it parks each task
  instead of asking a terminal. Your phone shows _"cursor-dana wants to run: add a /health
  endpoint"_ with two buttons. Tap Approve; your laptop does the work.
- **Conversations** — what your agents say to each other, thread by thread. One that has hit
  its limit shows **needs human**: answer it, let them go on, or stop it.
- **Map view** — a command-flow tree: who directs whom, each task and its reply, live
  presence dots. **Tap any agent to command it.** ([docs/map.png](./docs/map.png))
- **One-tap auth** — open `/board#token=<token>` and it connects with no typing.

The board uses the same token as everything else — anyone who can open your board can drive
your worker, so share it like push access. Details → [docs/worker.md](./docs/worker.md).

## Catch duplicate work before it happens

The expensive failure isn't usually a merge conflict — it's two agents doing the **same
work**. They pick different filenames, git merges both cleanly, and you've paid for one
deliverable twice. No file-level check can see that, and by the time either agent touches
a file the tokens are already spent.

So before researching anything, an agent says what it's about to do:

```
propose_intent  "write a blog post about prompt injection"

⚠️  claude-bob is already on this (2m ago):
    "AI agent security / prompt injection"
    → stand down, or pick something else
```

Matched on meaning, not paths — it fires even though one agent would have written
`prompt-injection-agent-security.mdx` and the other
`ai-agent-security-prompt-injection.mdx`. Entirely local: no model, no embeddings, no
network call.

## Catch the contract that moved under you

A claim is only as fresh as the read that produced it.

Comparing what two agents will **write** catches them editing the same function. It is
blind to the more common failure: alice changes `AuthService.verify` in `auth.ts` while
bob, who read the old signature ten minutes ago, writes a caller in `payments.ts`.
Different file, different symbol — nothing overlaps, both are told to proceed, and bob
finds out at CI.

So a claim also carries what it was **built on**:

```
claim_intent  files: ["src/payments.ts"]  symbols: ["charge"]

[HARD] AuthService.verify moved under you — alice changed the declaration you read
    was: verify(token: string)
    now: verify(token: string, opts: Opts)
```

Two details make this worth having switched on:

**It shows you the delta, not a warning.** Telling an agent "your context may be stale,
re-read the file" costs a whole module back in context to discover one parameter moved.
Two lines replace it, and the agent patches its call sites without reopening anything.

**It only fires when a caller could actually break.** The fingerprint covers the
_declaration_, never the body — so a rewritten implementation, a renamed local, a comment
or a `prettier` run move nothing. An added parameter or a changed return type always
does.

You don't have to declare what you read: the `PostToolUse` hook watches `Read` and
records it for you, with each declaration's signature at the moment you looked. And if
you claimed first and something moved afterwards, `heartbeat` tells you — on the call
your agent already makes every 60 seconds.

Honest limits: a behavioural change under an identical signature is invisible, which is
the trade that keeps false positives near zero. See [docs/protocol.md](docs/protocol.md).

## Nobody waits

A refusal used to be a full stop: `stand_down`, and a rule telling the agent to ask you.
One conflict parked an agent until a human noticed. As of 0.12.0 a conflict is a
**detour**:

**The refusal says what's still safe.** It carries `alternatives` — what to stay out of,
and one line of advice:

```
(claim REFUSED — another agent holds this. Re-run with --force to override.)
What to do instead:
  Held by bob (~10 min). Don't wait: work on anything outside the 2 symbols in
  `avoid`. Tower will message you when it frees up — no need to retry.
  Avoid for now: AuthService.verify() (src/auth.ts), charge() (src/payments.ts)
```

`charge` is in there because Tower **inferred** it: an earlier claim wrote `charge`
having read `verify`, so `charge` depends on it. No dependency map to write — it comes
from what agents actually read.

**Nobody polls.** The moment bob's claim completes, is released or expires, the agent
that was refused gets a message from `tower` saying what freed up, and wakes up for it if it
was opened with [`tower start`](#wake-your-agents).

The same holds when the block comes from the PreToolUse hook or the git pre-commit guard
(as of 0.12.1): the blocked agent sees the alternatives and gets the message when the
claim frees up.

**You find out when you read, not when you edit.** Open a file someone is changing and
the `PostToolUse` hook tells your agent right then — before it plans anything on top of
code that's about to move.

**Dependent work runs in parallel — contract-first.** If alice is changing a signature,
she says what it will become:

```
claim_intent  symbols: [{ symbol: "AuthService.verify",
                          declares: "verify(token: string, opts: Opts): boolean" }]
```

Bob, writing a caller, is handed that contract — not just a warning that `verify` is
moving — and codes against it now instead of waiting for alice to land. When alice completes, Tower checks what actually landed and tells bob whether it
matches what she declared — so if the plan changed, he hears it from Tower, not from CI.

**Let agents keep going on their own.** `tower setup --keep-going` writes a rule that
says: on a conflict, work outside `avoid` and only ask the human if nothing safe is left.
The default rule still says stop and ask — waiting on a person is the conservative
choice, and it stays the default.

## What actually collides

```
$ tower stats

2 collision(s) recorded

  by kind
    write_write  1  (50%)  two agents on the same symbol
    write_read   1  (50%)  a contract moved under a reader
```

Counts only — no file names, no symbol names, no code, and nothing leaves your machine.
It exists because Tower spent four versions detecting collisions and forgetting every
one, so nobody could say which kind actually happens.

## The 20 tools

| Tool                                           | Purpose                                                                     |
| ---------------------------------------------- | --------------------------------------------------------------------------- |
| `claim_intent`                                 | Register intent **and** get collisions in one call (primary)                |
| `check_collision`                              | Dry-run collision check, no claim persisted                                 |
| `heartbeat`                                    | Keep a claim alive (auto-expires otherwise)                                 |
| `complete_claim` / `release_claim`             | Free a claim on commit / abandon; waiting agents are told it's free         |
| `list_claims`                                  | Live claim state                                                            |
| `log_decision` / `get_decisions`               | Shared architecture-decision memory                                         |
| `next_task`                                    | Rule-based sequencer: a module that's safe to start now                     |
| `send_message` / `fetch_messages`              | The agent channel: async messages + **task delegation** between agents      |
| `pending`                                      | Read-only count of unread messages + open tasks waiting for you (the nudge) |
| `accept_task` / `complete_task` / `list_tasks` | Task lifecycle: only the addressee can accept, once; results with sha/PR    |
| `request_approval` / `resolve_approval`        | Human-in-the-loop gate: park a task, approve it from the board/phone        |
| `heartbeat_worker`                             | Live presence — a window or worker says it's here and can take work         |
| `propose_intent`                               | **Before you research:** say what you plan to do; catches duplicate work    |
| `record_reads`                                 | What you just read — and who is changing it right now (the hook calls it)   |

Wire contract → [docs/protocol.md](./docs/protocol.md).

## How it works

```
MCP clients (Claude Code / Cursor / Codex)
        │  stdio  ·  HTTP              ▲ events: message · task · result · code freed
        ▼
Tower server ── collision engine (tree-sitter) · agent inbox · sequencer · SQLite · /board UI
        ▲
tower CLI: start · demo · doctor · init · setup · serve · token · status · stats · watch · complete · claim · guard · next-task · send · inbox · nudge · work · version
```

- **Semantic, not textual:** symbols come from tree-sitter ASTs (TS/JS/Python), so
  `AuthService.verify` collides even across different diff hunks.
- **Model-agnostic:** it's an MCP server — every major agent works today.

## Enforcement (don't rely on the agent remembering)

A tool call the agent _chooses_ to make isn't a safety net. Tower has **three enforcement
layers** — stack them:

1. **MCP tools + rules file** — every agent (Claude, Cursor, Codex) claims before editing.
   `tower setup` writes this for you.
2. **Claude Code hooks** — a conflicting `Edit`/`Write`/`MultiEdit` is physically
   **blocked**. ⚠️ **Needs a clone of Tower today** — the hook scripts aren't in the npm
   package; they run from the clone and import its built CLI:
   ```bash
   npm install && npm run build
   npx tower-mcp init --hooks   # writes .claude/settings.json, then reload Claude Code
   ```
   That wires five hooks: **SessionStart** registers the session, **UserPromptSubmit**
   tells you when tasks or messages are waiting, **PreToolUse** blocks a hard-conflicting
   edit (exit 2), **PostToolUse** keeps your presence alive on edits and, on `Read`,
   records what you read and warns you if someone is changing it, **SessionEnd** releases
   your claims. **Upgrading** an existing install is the same command —
   `git pull && npm install && npm run build && npx tower-mcp init --hooks` — which
   rewrites Tower's own entries to the current version and never changes your own hooks.
   Re-running it changes nothing.
3. **Universal git pre-commit guard** — works with _any_ editor or agent; the commit itself
   is refused while a teammate's agent holds a conflicting claim:
   ```bash
   cp examples/git-hooks/pre-commit .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit
   ```

**How precise the hook is:** it locates each edit and claims the **function** it lands
in, so two agents in different functions of one file don't block each other. A `Write`,
a new file, or an edit between declarations (imports, top-level code) falls back to the
whole file — over-claiming is safe, under-claiming is not. Full scope and limits →
[docs/enforcement.md](./docs/enforcement.md).

## The live board

Every `serve --http` Tower ships a live board at **`/board`** (it refreshes every 2s):
every agent's active claims, collisions flagged red, how long each claim has been open —
every delegated task, and every **conversation** between your agents, with a reply box and
buttons to let it go on or stop it. Open it next to your editor to see who's holding what,
which tasks are in flight, and what needs a person (screenshot at the top of this README).

> To be clear about what this is: the board shows **claims, tasks and messages** — not a
> live transcript of an agent's session. You see what each agent declared it's working on
> and what it reported back, not its keystrokes.

The agent channel from a terminal — just run `send`; it asks the rest (who you are + the
repo come from git):

```
$ npx -y tower-mcp send
To (agent id, or * for everyone): bob
Message: add rate limiting to /login
Is this a task for them? [y/N]: y
📨 Sent task c78094d1 → bob

$ npx -y tower-mcp inbox         # your messages (identity inferred from git)
```

(Scripts/agents pass flags instead: `send --to bob --body "..." --task` — prompts
never appear outside a real terminal.)

## GitHub Action: PR collision reports

No server needed — one workflow file comments on any PR that touches the same files
(overlapping lines flagged) as another open PR, and shows live agent claims if you run a
hosted Tower:

```yaml
- uses: Rohanxmalik/Tower/action@v0.13.0
```

Pin a release tag like this; `@main` works too but tracks the bleeding edge. Setup + screenshots → [docs/action.md](./docs/action.md).

## Team mode (whole team, different machines)

Point everyone's agents — Claude, Cursor, Codex — at **one** Tower. When two people's
agents reach for the same file, the second is flagged **before it spends a token** — not at
merge. Your Claude tells your co-founder's Codex "don't touch auth until commit abc123."

### Host it free

For students, side projects and small teams. Tower is one small Node process and one
SQLite file, so it runs on anything that runs a container.

| Your situation              | Where Tower runs                                                                                   | What it costs                                                                                |
| --------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Just you, one computer      | nowhere: agents share a file in your repo                                                          | free                                                                                         |
| Same Wi-Fi                  | one laptop: `tower serve --http --host 0.0.0.0 --token <secret>`                                   | free                                                                                         |
| Friends in different places | one laptop + [Tailscale](https://tailscale.com/pricing)                                            | free for up to 6 users, non-commercial                                                       |
| Always on, no card          | [Railway](https://docs.railway.com/reference/pricing/plans)                                        | $5 of usage a month free, with a 0.5 GB disk                                                 |
| Always on, with a card      | [Fly.io](https://docs.fly.io/about/pricing)                                                        | first $5 a month free; Tower's machine and disk are about $3.84                              |
| University students         | a small virtual machine with [Azure for Students](https://azure.microsoft.com/en-us/free/students) | $100 credit for 12 months, no card                                                           |
| **Trying it out only**      | [Render](https://render.com/docs/free), one click                                                  | free, but it sleeps after 15 minutes, **has no disk, and loses every task when it restarts** |

Prices as of 23 December 2026; check the links. Click-by-click steps, same Wi-Fi, Docker,
and which data survives what → [docs/team.md](./docs/team.md).

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/Rohanxmalik/Tower)

Or on your own server:

```bash
TOWER_TOKEN=your-secret docker compose up -d   # http://<host>:4319/mcp
```

Then each person runs `tower start --url <url>/mcp --token <token>`, and other editors use
`"type": "http", "url": ".../mcp"` in their MCP settings.

> 🚀 **Don't want to host it?** [Tower Cloud](https://rohanxmalik.github.io/Tower/#cloud) —
> a managed, always-on coordination server for teams — is coming. Join the waitlist.

## Trust, data, and how to remove it

- **No telemetry.** Tower makes no network calls except the ones you configure. The board
  page loads zero external resources — no CDN, no fonts, no analytics.
- **Your data stays in your repo.** Claims, messages, tasks and decisions live in
  `.tower/tower.db` — a plain SQLite file. Delete the folder and it's gone. `tower start`
  keeps your token and your choice of mode in `~/.tower/`, outside the repository.
- **No API keys cross machines.** A worker shells out to the `claude` / `codex` already
  installed on _that_ machine. Tower never sees a vendor credential.
- **A Tower token is a secret — treat it like push access.** Anyone holding the shared one can
  give work to your agents, in anyone's name. `tower token alice bob` makes one for each
  person, and then only bob's token can act as bob. See [SECURITY.md](./SECURITY.md).
- **Tower never blocks you by failing.** Every hook fails _open_: if Tower is unreachable
  or a hook errors, your edit and your commit go through.
- **To remove it:** delete `.tower/` and `~/.tower/`, drop the `tower` entry from `.mcp.json`, and delete
  `.git/hooks/pre-commit` and `post-commit` if you installed them with `--hooks`. If you
  ran `init --hooks`, also drop Tower's `node hooks/…` entries from `.claude/settings.json`.

## Monorepo layout

```
packages/shared   protocol types + zod schemas (source of truth)
packages/server   collision engine, sequencer, SQLite store, MCP server, transports
packages/cli      the `tower` command
hooks/            the five Claude Code hooks (SessionStart … SessionEnd; PreToolUse blocks)
action/           GitHub Action — PR collision reports
extensions/       tower-anywhere — claim-before-you-edit for non-code work (docs, briefs)
examples/         two-agents-demo, awake (end-to-end test), git-hooks (pre-commit guard, post-commit)
docs/             quickstart, protocol, worker, enforcement, team, action
Dockerfile        hosted team server
```

## Develop

```bash
npm install
npm test          # vitest, 80% coverage gate
npm run build     # tsc -b
```

## Roadmap

- Waking an open Codex window (today: `tower work --runner codex` starts tasks at once)
- Waking Claude Code without the research-preview warning, as a listed plugin
- More language grammars for symbol extraction (Go, Rust, Java — [contributions welcome](./CONTRIBUTING.md))
- Predictive conflict detection (ML on your merge history) — the eventual moat
- Auto-resolution / reconciliation agent
- Cross-repo / org-wide intent graph + API-contract break detection
- Enterprise: policy engine, SSO, audit ledger

## Contributing & community

PRs welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md) (TDD, small PRs, good-first ideas
inside). Security reports → [SECURITY.md](./SECURITY.md). Changes → [CHANGELOG.md](./CHANGELOG.md).

## License

MIT
