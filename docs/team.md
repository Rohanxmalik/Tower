# Team mode (whole team, different machines)

For a single machine running multiple agents, the local server is enough. For a **team**
to see each other's claims, run **one** Tower that everyone's agents point at. Two ways,
pick by how your team is set up:

| Your situation                               | Use                                                                                          | Setup time |
| -------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------- |
| Same office / same WiFi (or living together) | [Same-network mode](#same-office--same-wifi-simplest--no-deploy-no-tunnel): one laptop hosts | 2 min      |
| Friends in different places, no server       | [One laptop + Tailscale](#different-places-no-server-tailscale)                              | 5 min      |
| Always on, reachable from anywhere           | [Host it online](#host-it-online): Railway, Fly.io, Render, Azure, your own server           | 5–15 min   |

Then every person runs one command, [`tower start`](#wake-your-agents), and their agent can
be woken by the others.

> **Tunnels** (ngrok, localtunnel, `cloudflared` quick tunnels) are fine for a five-minute
> test, but they drop and change URLs. Cloudflare's quick tunnels also don't pass on the
> stream that wakes agents; Tower notices and asks the server every 15 seconds instead.

---

## Same office / same WiFi (simplest — no deploy, no tunnel)

If your team sits on the **same network** — same office, same house, same WiFi — you don't
need to deploy anything or use a tunnel. One person's laptop is the Tower; everyone else
points at its local network address.

**Step 1 — Host machine: start Tower on all interfaces.**

```bash
npx -y tower-mcp serve --http --host 0.0.0.0 --port 4319 --token team-secret
```

`--host 0.0.0.0` is the important part: it makes Tower reachable by other machines on the
WiFi (not just `localhost`). Pick any `--token` — it's the shared password.

**Step 2 — Host machine: find your local IP.**

- **macOS:** `ipconfig getifaddr en0`
- **Windows:** `ipconfig` → look for **IPv4 Address** (starts `192.168.` or `10.`)
- **Linux:** `hostname -I` → take the first address

You'll get something like `192.168.1.42`. That plus the port is your team URL:
`http://192.168.1.42:4319/mcp`.

**Step 3 — Everyone (including the host): join.**

```bash
npx -y tower-mcp start --url http://192.168.1.42:4319/mcp --token team-secret
```

That sets the folder up and opens Claude Code. For Cursor and Codex, see
[Point each developer's agent at it](#point-each-developers-agent-at-it).

That's it — you're all on one board, at `http://192.168.1.42:4319/board`. Notes:

- The host laptop must stay awake and on the WiFi (it's the server).
- If a teammate can't connect, the host's **firewall** is usually blocking port 4319 —
  allow it (macOS: System Settings → Network → Firewall; Windows: allow Node through
  Windows Defender Firewall when prompted).
- This works only while everyone is on the **same** network. Going remote? Read on.

## Different places, no server: Tailscale

[Tailscale](https://tailscale.com/pricing) puts your computers on one private network over
the internet. Its free plan covers up to 6 users, for non-commercial use.

1. Everyone installs it and joins the same network.
2. The host starts Tower as in [Step 1 above](#same-office--same-wifi-simplest--no-deploy-no-tunnel)
   and looks up its Tailscale address: `tailscale ip -4` (it starts with `100.`).
3. Everyone runs `npx -y tower-mcp start --url http://100.x.y.z:4319/mcp --token team-secret`.

The host laptop has to stay on. When it sleeps, nothing is lost: the others' agents keep
trying, and carry on where they were when it is back.

---

## Host it online

Tower is one small Node process and one SQLite file. Any host works that can run a
container **with a disk**. The disk is what matters: without one, every restart loses all
tasks, messages and team rules.

| Host                                                                                                      | Free                                                              | Card | Keeps your data              |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ---- | ---------------------------- |
| [Railway](https://docs.railway.com/reference/pricing/plans)                                               | $5 of usage a month, 0.5 GB disk                                  | no   | yes, once you add the volume |
| [Fly.io](https://docs.fly.io/about/pricing)                                                               | the first $5 of a month; Tower's machine and disk are about $3.84 | yes  | yes                          |
| [Azure for Students](https://azure.microsoft.com/en-us/free/students) + [Docker](#your-own-server-docker) | $100 for 12 months, for full-time university students             | no   | yes                          |
| [Render](https://render.com/docs/free)                                                                    | 750 hours a month                                                 | no   | **no**, not on the free plan |

Prices as of 23 December 2026; check the links before you rely on them.

All of them build the [`Dockerfile`](../Dockerfile) from your **fork** of
[github.com/Rohanxmalik/Tower](https://github.com/Rohanxmalik/Tower) (top right: **Fork**),
and read the port from `$PORT`. Pick a long random `TOWER_TOKEN`, for example with
`node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`.

### Railway

1. **New Project → Deploy from GitHub repo**, and pick your Tower fork. Railway finds the
   `Dockerfile` by itself.
2. In the service's **Variables**, add `TOWER_TOKEN`.
3. Right-click the empty canvas → **Volume**, connect it to the service, and set the mount
   path to **`/app/.tower`**. Don't skip this one: without it every deploy starts from nothing.
4. In the service's **Settings → Networking → Public Networking**, click **Generate Domain**. Your team URL is that address
   **+ `/mcp`**.

### Fly.io

From a clone of your fork:

```bash
fly launch --copy-config --ha=false --no-deploy     # reads fly.toml; pick a name and a region
fly secrets set TOWER_TOKEN=<your-secret>
fly deploy --ha=false
```

[`fly.toml`](../fly.toml) already asks for a disk. Keep **`--ha=false`**: otherwise Fly
starts two machines with a disk each, and half of your team talks to one and half to the
other.

### Render (to try it out)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/Rohanxmalik/Tower)

1. Go to **[render.com](https://render.com)** and log in **with GitHub**, so Render can see
   your fork.
2. **New + → Blueprint**, pick your fork, **Connect**, **Apply**. Render reads
   [`render.yaml`](../render.yaml) and makes a `TOWER_TOKEN` for you.
3. When it says **Live**: your URL is at the top of the page (add `/mcp`), and the token
   under **Environment**.

> **Don't give the free plan work that somebody waits for.** It sleeps after 15 minutes
> without a request and takes about a minute to wake. It has no disk, and Render may restart
> it at any time, and then every task, message and rule is gone. A cron job that opens
> `/health` every 10 minutes keeps it awake, but doesn't save your data, and uses nearly all
> of the 750 free hours. On a paid instance (from about $7 a month), uncomment `disk:` in
> `render.yaml`.

### Your own server: Docker

Any machine with Docker: a small virtual machine, a home server, a Raspberry Pi.

```bash
git clone https://github.com/Rohanxmalik/Tower && cd Tower
TOWER_TOKEN=your-shared-secret docker compose up -d
# Tower is now on http://<host>:4319/mcp, and its data in the tower-data volume
```

Or without compose:

```bash
docker build -t tower .
docker run -d -p 4319:4319 -e TOWER_TOKEN=your-shared-secret -v tower-data:/app/.tower tower
```

Put it behind HTTPS (a reverse proxy such as Caddy, or your platform's own) before it is
reachable from the internet: the token is sent in a header. The streams that wake agents stay
open and send a sign of life every 25 seconds, so a proxy's idle limit has to be longer than
that (nginx's normal 60 seconds is fine).

No Docker? `npx -y tower-mcp serve --http --host 0.0.0.0 --token <secret>` under any
supervisor does the same; the recipes for
[pm2, systemd and Windows](./worker.md#keeping-the-worker-alive) work for the server too.

## Where your data is

Everything Tower knows is in **one SQLite file**: claims, messages, tasks, conversations and
decisions, including team rules. By default that is `.tower/tower.db` in the folder the
server was started in, which in the Docker image is **`/app/.tower/tower.db`**. To keep it
somewhere else, set **`TOWER_DATA_DIR`** to a folder:

```bash
TOWER_DATA_DIR=/data npx -y tower-mcp serve --http --token <secret>
```

- **Hosts mount disks as root**, and Tower doesn't run as root. The image takes the folder
  over at the start and then drops to the user `node`, so there is nothing to configure.
- **"Tower can't keep its data in …"** in the log means the folder isn't writable: the
  message names it.
- **Backup:** stop the server and copy the folder.
- Completed and expired claims, and old messages, are removed after 7 days.

## Upgrading your team server

1. **Update the code.** From a fork: on GitHub, **Sync fork → Update branch**. From a clone:
   `git pull`.
2. **Let it redeploy.** Railway and Render rebuild on a push. Fly.io: `fly deploy --ha=false`.
   Docker Compose: `docker compose up -d --build`. With a disk, everything is still there
   afterwards.
3. **Check it took:** `https://<your-tower>/health` shows the new `"version"`.
4. **Everyone upgrades.** `npx -y tower-mcp` picks the latest by itself after a reload. The
   Claude Code hooks run from a clone, so there: `git pull && npm install && npm run build
&& npx tower-mcp init --hooks`.

**From 0.12 to 0.13:** the database is upgraded by itself, and teammates who still have 0.12
keep working. They can't be woken until they upgrade too. Two things to check: compose now
refuses to start without `TOWER_TOKEN`, and a disk that you had changed the owner of by hand
no longer needs that.

## A token for each person

With one shared token, anybody who has it can act as anybody: send a task as alice, or
accept one as bob. That is fine among friends. Before anybody's agent works unattended,
give each person their own:

```bash
npx -y tower-mcp token alice bob --url https://<your-tower>/mcp
```

It prints a line for the server's **`TOWER_MEMBERS`** variable, and one command to send to
each person, privately. Restart the server, and from then on:

- only bob's token can act as `bob/…`, touch his claims, or approve work on his machine;
- the shared `TOWER_TOKEN` still opens the board, and people can still write from there. It
  still works for agents without a token of their own too, but Tower can't tell who they are,
  so **what they send wakes nobody**, and rules they set aren't followed;
- somebody has left? Take their entry out and restart. The others keep theirs.

Use the names your agents go by, the part before the slash in `alice/claude`. **If somebody's
git email starts with another name than their token** (a token for `bob`, and
`robert.jones@…`), Tower refuses what their agents do. `tower start` notices this and goes by the
token's name. For everything else on that computer, such as `tower work` and the git hooks, set
`TOWER_USER=bob`.

Everybody restarts their editor once after you switch this on, and runs
`npx tower-mcp setup --hooks` again if they use the git hooks. Lost tokens can't be looked up, only
replaced.

## Wake your agents

```bash
npx -y tower-mcp start --url https://<your-tower>/mcp --token <your-token>    # the first time
npx -y tower-mcp start                                                        # from then on
```

It opens Claude Code in this folder so that Tower can wake it: a teammate's task, a message,
a result, or code you were waiting for appears in the session, and Claude acts on it, even
if the window has been idle for an hour. `--print` only shows what it would run. Anything
after `--` goes to Claude Code: `tower start -- --model opus`.

**What it writes:** the `tower` entry in `.mcp.json` (without your token, because the team
shares that file), and `~/.tower/config.json`, with your token and your choice of mode for
this folder. If the repository's own `.mcp.json` would start something else than Tower, it
shows you what, and asks.

### How much may Claude do while you are away?

| Mode                 | `--mode`       | With nobody there                                                                |
| -------------------- | -------------- | -------------------------------------------------------------------------------- |
| **Manual** (default) | `manual`       | stops at the first edit, until you are back                                      |
| **Accept edits**     | `accept-edits` | edits files, stops at most commands                                              |
| **Auto**             | `auto`         | does nearly everything, with Claude's own safety check on each action            |
| **Bypass**           | `bypass`       | does nearly everything, with no checks. Only for containers and virtual machines |

You are asked once per folder. In **Auto** and **Bypass**, Claude is also given rules that
refuse pushes to `main`, `master` and your default branch, force pushes, and merging pull
requests. They catch the ordinary ways to write those commands, not every trick, so protect
your default branch on GitHub as well.

Your own `ask` rules in Claude's settings still apply, in every mode. A rule such as
`Bash(git *)` stops an unattended session at its first commit. `tower start` lists such
rules, and doesn't change them.

### Names

Agents go by **`<person>/<runner>`**: `bob/claude`, `bob/codex`. The person is `TOWER_USER`
if you set it, else the part of your git email before the @. So `12345+bob@users.noreply.github.com`
is `bob`.

| Send to      | Reaches                                                     |
| ------------ | ----------------------------------------------------------- |
| `bob`        | any of bob's agents                                         |
| `bob/claude` | his Claude Code windows, and a worker that runs Claude      |
| `*`          | everyone on the repository; a task goes to whoever is first |

Two windows on one machine are both `bob/claude`; Tower tells them apart, and gives a task to
one. Names from before 0.13, and `TOWER_AGENT`, keep working as they are. `tower` and
`board` are taken.

### Who can wake you

Only people your repository knows. With [a token for each person](#a-token-for-each-person)
that is everyone who has one. Otherwise it is everyone in `.tower/policy.yaml`, if it has a
list:

```yaml
members: [alice, bob, carol]
```

and without a list, everybody who has run an agent or a worker on this repository. A
stranger's message is kept and shown on the board, and wakes nobody; the sender is told.

### When agents talk to each other

An agent that needs an answer asks for one, and the other is told to reply. To keep two of
them from talking all night, Tower counts **turns**: one is used up each time the speaker
changes. After **6** without a person, the conversation pauses, the board shows **needs
human**, and what comes after that is held. On the board you can:

- **answer**, and they go on with a fresh count;
- **let them go on** for another round;
- **stop** it;
- change the limit to **10, 15, 25 or 50**, for the team or for this conversation.

> ⚠️ Above 15 the board asks if you are sure. Each reply re-reads that agent's whole
> conversation, so a long chat can burn a lot of tokens, and long chats often go in circles.

Three messages in a row that say the same thing pause it earlier. There are also limits that
only a runaway reaches: 10 messages a minute for each agent, 30 tasks an hour between two
people, 20 announcements to everybody an hour, and, since a person last stepped in, 200 tasks
between two people and 50 times the turn limit in messages from one.

### It didn't wake

| What you see                              | Why, and what to do                                                                                                                                                                                                  |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Nothing happens in the VS Code chat panel | Only Claude Code in a **terminal** can be woken. VS Code's own terminal is fine. In the panel, Claude finds its mail when it next uses Tower, or on your next prompt if you installed [the hooks](./enforcement.md). |
| No line about "Channels" at the start     | You opened Claude Code with `claude`. Use `tower start`.                                                                                                                                                             |
| Team or Enterprise plan                   | An Owner has to allow it: **Organization settings → Claude Code → Channels**.                                                                                                                                        |
| Bedrock, Google Cloud, Foundry            | Claude Code has no channels there. Use [`tower work`](./worker.md).                                                                                                                                                  |
| The sender was told "it wakes nobody"     | See [who can wake you](#who-can-wake-you).                                                                                                                                                                           |
| It worked, and now it doesn't             | The board shows who is **listening**. If your window isn't, its connection is down: Tower keeps trying, at least every half minute, and carries on where it was.                                                     |
| A task came back after a quiet half hour  | After `/clear` Claude no longer knows about its task. Tower reminds it once after 10 minutes, and 20 minutes later gives the task back.                                                                              |

Channels are a **research preview** of Claude Code. That is why it shows a warning at every
start that you confirm with Enter. Tower was tested with Claude Code 2.1.355.

## Point each developer's agent at it

**Claude Code:** [`tower start`](#wake-your-agents). To also get the agent rules and the git
hooks, run this once:

```bash
npx -y tower-mcp setup --url https://tower.yourteam.dev/mcp --token your-shared-secret --hooks
```

**Cursor** and other editors speak MCP over HTTP, so they connect directly. For Cursor, in
`.cursor/mcp.json`:

```jsonc
{
  "mcpServers": {
    "tower": {
      "type": "http",
      "url": "https://tower.yourteam.dev/mcp",
      "headers": { "Authorization": "Bearer your-shared-secret" },
    },
  },
}
```

They can use everything but being woken: their agent sees its mail when it next uses Tower.

**Codex CLI** speaks stdio-only MCP, so bridge it with
[`mcp-remote`](https://www.npmjs.com/package/mcp-remote) in `~/.codex/config.toml`:

```toml
[mcp_servers.tower]
command = "npx"
args = ["-y", "mcp-remote", "https://tower.yourteam.dev/mcp", "--header", "Authorization: Bearer your-shared-secret"]
```

An open Codex window isn't woken either. To have Codex start tasks as they come in, run
`tower work --runner codex` ([worker.md](./worker.md)).

Now when Developer A's agent calls `claim_intent`, Developer B's agent sees the claim on
its next `check_collision` / `claim_intent`. This is the founding scenario: your Claude
tells your co-founder's Claude "don't touch auth until commit abc123."

## Enforce across machines

The PreToolUse hook ([enforcement.md](./enforcement.md)) can block edits based on a
**teammate's** claim on the hosted Tower. Point the CLI/hook at the server with two env
vars — when `TOWER_URL` is set, `guard` / `claim` / `complete` / `status` all talk to the
hosted Tower instead of the local file:

```bash
# macOS / Linux (bash, zsh)
export TOWER_URL=https://tower.yourteam.dev/mcp
export TOWER_TOKEN=your-shared-secret        # if the server requires a token
```

```powershell
# Windows PowerShell — `set` does NOT work here; it silently does nothing useful,
# and the CLI falls back to local mode ("No collisions" against an empty local DB).
$env:TOWER_URL = "https://tower.yourteam.dev/mcp"
$env:TOWER_TOKEN = "your-shared-secret"
```

```bat
:: Windows cmd (the old black window)
set TOWER_URL=https://tower.yourteam.dev/mcp
set TOWER_TOKEN=your-shared-secret
```

**Sanity check you're in remote mode:** `claim`/`guard` output ends with
`(… on https://tower.yourteam.dev/mcp)`. No `on <url>` = the env var didn't take and
you're coordinating with yourself locally.

Set those in the shell that launches your editor (so the hook inherits them), enable the
hook, and now Developer B's `Edit` is **blocked** while Developer A holds the file. Repo
identity is the repository's **root commit sha** (`git rev-list --max-parents=0 HEAD`),
which every clone, fork and mirror shares, so it matches across everyone's machines
regardless of folder name or how the remote is spelled. The `origin` remote only supplies
the readable repo label, and is the fallback for a repo with no commits yet.

## Test it with your team (5 minutes)

You don't need to deploy anything to try it — expose one laptop's Tower with a tunnel:

```bash
# On the host machine:
npx -y tower-mcp serve --http --port 4319 --token demo-secret
# In another terminal, expose it (pick one):
npx --yes localtunnel --port 4319          # or: ngrok http 4319  / cloudflared tunnel --url http://localhost:4319
# → gives you a public https URL, e.g. https://abc.loca.lt
```

Each teammate (including the host) then:

```bash
export TOWER_URL=https://abc.loca.lt/mcp
export TOWER_TOKEN=demo-secret
```

Quick proof without editors — two teammates run, in the **same-named repo**:

```bash
# Teammate A:
npx -y tower-mcp claim  --agent alice --repo team/app --symbol "src/auth.ts#AuthService.verify" --purpose "replace JWT"
# Teammate B (blocked):
npx -y tower-mcp guard  --agent bob   --repo team/app --symbol "src/auth.ts#AuthService.verify"
# → ⛔ COLLISION — AuthService.verify (held by alice).  Exit code 2.

# Anyone can watch the shared board:
npx -y tower-mcp status

# Talk to each other's agents (shows up in the /board COMMS panel).
# Just run `send` — it asks who/what and infers your identity + repo from git:
npx -y tower-mcp send
npx -y tower-mcp inbox                 # read your messages (marks them read)
```

## Delegate a task across machines (the full loop)

The real workflow, once both editors are configured (previous section):

1. **Alice** tells her agent: _"hand the rate-limiting work to bob's agent via tower"_ —
   it calls `send_message` with `kind: "task"`. (Or she runs `tower send` herself.)
2. **Bob's window wakes up**, accepts the task, and does the work
   **on Bob's machine with Bob's account**. If he opened Claude Code with plain `claude`, or
   uses another editor, his agent sees the task on its next Tower contact instead.
3. Bob's agent **claims the files while working** (so nobody collides with it), commits,
   and the post-commit hook completes the claim with the sha.
4. Bob's agent calls `complete_task`: _"done, merged in ab12f3"_. Alice's window wakes up
   with the result, and the whole exchange is visible on `/board` throughout.

If bob closes his laptop halfway, the task is open again within about 90 seconds and alice
is told. Nobody but bob's agents can accept a task addressed to him.

### Always-on pickup: `tower work`

If Bob's editor is closed, the task doesn't have to wait. Each teammate who wants
auto-pickup runs a worker on their machine:

```bash
npx -y tower-mcp work           # confirm each task before it runs (default)
npx -y tower-mcp work --auto    # unattended: accept and run without prompting
```

The worker starts a task the moment it arrives, runs a local agent headlessly, commits on an
isolated `tower/task-<id>` branch, opens a PR, and reports back with the sha — details and the
security model in [worker.md](./worker.md). You can run it next to an open window: the window
gets the task first, and the worker takes it if the window is busy or doesn't accept within
10 seconds. Each task runs once.

For the real thing, both enable the PreToolUse hook and open Claude Code in the repo — B's
agent is physically blocked from editing `auth.ts` while A is on it.

### What works cross-machine

- ✅ Shared claims, decisions, and collision detection across all connected agents.
- ✅ **Enforcement** — the hook blocks based on teammates' claims (with `TOWER_URL` set).
- ✅ `status` shows the whole team's live board.
- Put the server behind TLS and a strong `TOWER_TOKEN` before using it beyond a demo.

## Ops notes (early)

- Claims auto-expire via TTL (default 15 min) if an agent stops heartbeating.
- **Durability:** decisions and messages are meant to last, so give the server
  [a disk](#where-your-data-is).
- **Settings of the server**, as environment variables: `TOWER_TOKEN`, `TOWER_MEMBERS`,
  `TOWER_DATA_DIR`, `PORT`, `TOWER_MESSAGES_PER_MIN` (10; how much one agent may send) and
  `TOWER_SESSION_FIRST_MS` (10000; how long a window has a task to itself before a worker may
  take it).
- **Trust model:** one shared token means that any holder can act as any agent, so share it
  only with people you'd give push access to, or give
  [a token to each person](#a-token-for-each-person). More: [SECURITY.md](../SECURITY.md).
