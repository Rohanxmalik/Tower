# The worker: autonomous cross-machine delegation

`tower work` is a small daemon that makes delegated tasks run **without anyone at the
keyboard**. It watches Tower for tasks addressed to you, runs a local coding agent
headlessly, commits the result on an isolated branch, opens a PR, and reports back to
whoever delegated — all with _your_ machine, _your_ tokens, _your_ git identity.

## The two-laptop story

1. **alice** (or her agent) delegates: `tower send --to bob --task --body "add rate
limiting to /login"` — or her agent calls `send_message` with `kind: "task"`.
2. **bob's machine wakes up.** Tower tells his `tower work` at once; it accepts the task (the
   task flips `open → accepted`, so nobody else gets it) and launches a local agent
   headlessly with the task body as the prompt.
3. The agent does the work in bob's clone. The worker commits on a fresh branch
   (`tower/task-<id8>`), pushes, and opens a PR via `gh` (best-effort — no `gh`, no PR,
   still fine).
4. The task completes (`accepted → done`, or `failed`), and alice's agent receives a
   `task_update` with the commit sha and PR link: at once if her window was opened with
   [`tower start`](./team.md#wake-your-agents), else on its next Tower contact. The whole
   exchange is visible on `/board` — the TASKS lane shows every task's status chip.

Bob never opened his editor. His editor doesn't even need to be installed — just a repo
clone, the agent CLI, and `tower work`.

## Quick start

On the machine that should pick up tasks (with `TOWER_URL` / `TOWER_TOKEN` pointing at
your team Tower, same as in [team.md](./team.md)):

```bash
npx -y tower-mcp work                    # confirm each task in this terminal (default)
npx -y tower-mcp work --approve remote   # approve from the board — including your phone
npx -y tower-mcp work --auto             # unattended: accept and run without prompting
```

**With an editor window open as well?** Fine. The window gets each task first. The worker takes
it when the window is busy or closed, or hasn't accepted it within 10 seconds. Each task
runs once.

By default the worker **asks you before running each task** — you see who sent it and
what it says, and approve or skip. `--auto` removes the prompt for fully unattended
operation; read the [Security](#security--read-this-before---auto) section first.

### Approve from your phone (`--approve remote`)

With `--approve remote` the worker never asks the terminal. It **parks** each task and
waits: the task appears under **"needs your OK"** on the board (`/board`) with **Approve**
and **Reject** buttons. Open that URL on your phone, tap Approve, and the worker on your
laptop accepts the task and runs it. Reject, and it never runs — rejection is enforced in
the store (the task is marked `failed` and can never be accepted), so it holds even if
another worker on the same inbox is running `--auto`. The delegator gets a `task_update`
about the rejection instead of waiting forever. Tap **Approve** and the worker starts within a
second or so.

The board doubles as a **remote control**: its send box delegates a new task
(`POST /api/task`), so you can queue work for your own agent from the couch and approve it
in the same tap. Both endpoints use the same `TOWER_TOKEN` as everything else — anyone who
can open your board can drive your worker, so treat the token accordingly.

> The flags below describe the shipped behavior at a high level; the exact, current CLI
> surface is always `tower work --help` (it prints the full command list, including every
> `work` flag: `--agent`, `--repo`, `--runner`, `--cmd`, `--interval` (seconds, default
> 15: how often to ask when Tower can't tell the worker by itself), `--max-minutes` (per
> task, default 15), `--max-concurrent`, `--budget`, `--allow-from`, `--permission-mode`,
> `--no-push`, `--no-pr`).

## The task lifecycle

```
                 accept_task            complete_task
                 (addressee only,       (success)
                  once)
   open ────────────► accepted ────────────► done
     ▲                    │
     └────────────────────┤ the machine crashed, slept or was closed
       within ~90 s       │
                          │ complete_task (failure) / max-runtime kill
                          ▼
                        failed
```

- A `kind: "task"` message **is** the task — same id, tracked as a `DelegatedTask`.
- **Who may accept:** a task for `bob` can be accepted by bob's agents, one for `bob/codex` by
  that one, and one for `*` by everyone. Anybody else gets `not_addressed`.
- **Exactly once:** `accept_task` atomically flips `open → accepted` and records the assignee.
  Everybody can see a task for `*`, but only one wins.
- **A dead worker doesn't keep a task.** While it works, the worker reports every 20 seconds.
  If it is silent for 90, the task is open again and the delegator is told. After three
  failed attempts like that, the task is marked `failed` instead of going round for ever.
- **No answer, no loss.** If the server is away when a task ends, the worker goes on trying
  to report it until it is back.
- On completion the server auto-sends a `task_update` back to the delegator with the
  result, commit sha, and PR URL, threaded to the original task.

## Runners

The worker runs whatever local agent you point it at:

| Runner   | Command it drives                         | Notes                              |
| -------- | ----------------------------------------- | ---------------------------------- |
| `claude` | `claude -p --permission-mode acceptEdits` | Claude Code headless mode          |
| `codex`  | `codex exec --full-auto -`                | Codex CLI non-interactive mode     |
| `cmd`    | your own command (`--cmd "..."`)          | Reads the task prompt on **stdin** |

### Letting a task run git, tests, or a build (`--permission-mode`)

The `claude` runner defaults to `--permission-mode acceptEdits`, which lets the task
**edit files** but gates Bash behind a permission prompt — and headless runs have no TTY
to approve it. So by default a delegated task can write code but cannot `git pull`, run
`npm test`, or build. (It will often try anyway and then report something misleading like
"I couldn't push" — which is doubly confusing because the **worker** does the committing
and pushing, not the runner.)

| `--permission-mode`     | What a task may do                                               | Use it                                               |
| ----------------------- | ---------------------------------------------------------------- | ---------------------------------------------------- |
| `acceptEdits` (default) | edit files                                                       | anywhere                                             |
| `auto`                  | nearly everything, with Claude's own safety check on each action | for unattended work                                  |
| `bypass`                | anything (`--dangerously-skip-permissions`)                      | in a container or VM, or where you approve each task |

```bash
tower work --auto --permission-mode auto               # works while you sleep
tower work --approve remote --permission-mode bypass   # you tap Approve for each
```

In `auto` and `bypass`, Claude also gets rules that refuse pushes to `main`, `master` and your
default branch, force pushes, and merging pull requests. They are a safety net, not a lock:
protect your default branch on GitHub as well. Your own `ask` rules in Claude's settings
apply here too, and with nobody to ask, they refuse.

> ⚠️ **With `bypass`, an approved task can run any command on that machine.** Only use it
> where a human approves each task (`--approve remote`, or the default terminal
> confirmation), or on a dedicated clone/VM.

### Did the task actually change anything?

The worker reports **`filesChanged`** with every completed task. A run that finished but
changed **no files** shows an amber **"done · no changes"** chip on the board instead of a
green one, and the `task_update` says so — so a permission-blocked or no-op run can't read
as a success.

The task body becomes the prompt, and **every runner receives it on stdin** — task text
is never substituted into the shell command line, so a hostile task body can't inject
shell commands on the worker machine. (`--cmd` templates with the old `{{task}}`
placeholder are refused with an explanation.) Whatever the runner is allowed to do on
your machine, a delegated task can do — that's the point, and it's why the safety
defaults below exist.

## The git flow

The worker never commits to the branch you have checked out, and never touches work that
isn't its own:

1. **Where it works.** Normally in this checkout. A task gets **a separate copy** of the last
   commit, under `.tower/worktrees/`, if there are uncommitted changes here, an editor window is
   open here, another worker is running here, or `--max-concurrent` is above 1. So it does if
   the checkout isn't in its plain state: in the middle of a merge or rebase, still on the
   branch of an earlier task, or with files marked `--assume-unchanged`. The worker says why.
   (A copy has no `node_modules`, so a task that needs them has to install them; the agent and
   the sender are told.)
2. Creates a branch **`tower/task-<id8>`** (the first 8 chars of the task id) and runs
   the agent there.
3. Commits the changes, **pushes** the branch, and tries `gh pr create` (best-effort:
   if `gh` isn't installed or authenticated, you still get the pushed branch).
4. Calls `complete_task` with the commit sha and PR URL — the delegator's agent gets the
   `task_update`, and the board's TASKS lane flips the chip to `DONE`.
5. Goes back to the branch you were on. If it can't, it says which branch you are on and why.

**When it can't finish:** what a failed task had changed goes into `git stash`, under the
task's name, and the worker says so. If the run fails or exceeds the max runtime, the task is
completed as `failed` with the error as the result: the delegator hears about failures too,
not just successes.

**When something unexpected happens in the checkout**, it leaves things alone and tells you:

- **You opened a window there while a task was running**, even if you closed it again: it
  commits nothing, resets nothing, and says which branch you are on and how to go back.
- **The agent switched branches.** If it made its own, its work is moved to the task's branch.
  If it committed to one that was there before, such as `main`, the task fails, nothing is
  pushed, and you are told to look at that branch before you push it.
- **Git can't take what the agent made**, for example because it created a git repository
  inside yours, as some project generators do. The task fails instead of losing the work, and
  you are told where it is.
- **The agent put your ignored files in git**, such as `.env`. The task fails, nothing is
  pushed, and the files stay where they are. If it only changed `.gitignore`, your files are
  left out of the commit.
- **The agent left a rebase half done, removed the repository it worked in, or made a link to a
  folder elsewhere.** The task fails, and you are told what it did and where to look.
- **The computer slept.** Tower will have given the task back after 90 seconds. The worker takes
  it again before it pushes anything. If somebody else has it by then, the work stays on its
  branch on this machine.

**Files that git ignores are not handed over.** The agent is told so, and if it made some, the
result names them. In this checkout they stay where they are. A separate copy that holds some is
kept. Delete the folder when you no longer
need it: the worker lists the ones that are left when it starts. What can be made again doesn't
count: caches such as `node_modules`, what is in `dist`, `build` or `target`, and test reports.

**Commits of yours that you haven't pushed** are part of what a task starts from, so they are
pushed along with its branch.

The worker can't notice an editor that doesn't use Tower. If you edit in the same folder with
one while tasks run, give the worker [a clone of its own](#security--read-this-before---auto).

## When a task hits a conflict

A headless run has no human to ask. If the agent in the worker's clone is refused a
`hard` conflict (by `claim_intent`, or by the PreToolUse hook if you wired it there), what
happens next depends on the rule `tower setup` wrote into that clone:

- **Default rule — stop and ask.** The agent stops and says why. The runner still exits
  normally, so the worker completes the task as done, not `failed`: with no file changes
  the board shows **"done · no changes"**, and the `task_update` result carries the last
  ~2,000 characters of the agent's output — which is where its account of the refusal
  ends up. Anything it had already changed before stopping is committed and pushed like
  any other result. Nobody retries the task for you; the delegator reads the reply and
  decides.
- **`--keep-going` — work around it.** A team can choose this on purpose by running
  `npx -y tower-mcp setup --keep-going` in the worker's clone. The rule then tells the
  agent to work on anything outside the refusal's `alternatives.avoid` (or its
  `nextTask`) and to ask only if nothing safe is left. Tower messages the agent when the
  blocking claim is completed, released or expires — but a headless run only sees that
  message if it is still running and touches Tower again; once the runner exits, the task
  is reported as it stands.

## Keeping the worker alive

`tower work` is a foreground process: close the terminal (or drop the SSH session) and
the worker stops with it. The agent it is running is stopped too, and the task goes back to
open at once. A machine that should pick up tasks around the clock needs a
supervisor that restarts the worker on crash and starts it at boot.

**One rule for every recipe below:** a supervised worker has no terminal to confirm on,
so it must run with `--approve remote` (a human taps Approve on the board) or `--auto`
(fully unattended — read [Security](#security--read-this-before---auto) first). A plain
`tower work` without a TTY prints a hint and exits.

Two things every recipe has to carry: the **environment** (`TOWER_URL` / `TOWER_TOKEN`)
and the **working directory** (the repo clone the worker runs tasks in).

### pm2 (macOS / Linux / Windows)

```bash
npm i -g pm2 tower-mcp
cd /path/to/your/clone                 # the repo the worker works in
export TOWER_URL=https://tower-xxxx.onrender.com/mcp
export TOWER_TOKEN=<your-token>
pm2 start "tower work --approve remote" --name tower-worker
pm2 save                               # remember the process list across reboots
pm2 startup                            # prints ONE command — run it so pm2 itself starts at boot
```

Useful afterwards: `pm2 logs tower-worker` (tail output), `pm2 restart tower-worker`
(after an upgrade). pm2 snapshots the environment at `pm2 start` — if you rotate the
token, `pm2 restart tower-worker --update-env` from a shell with the new value.

### Windows without pm2

**Task Scheduler** (built in) — one line, starts the worker at logon:

```powershell
schtasks /Create /TN TowerWorker /SC ONLOGON /TR "cmd /c cd /d C:\code\app && npx -y tower-mcp work --approve remote"
```

Set the env first, at the user level, because scheduled tasks don't inherit your open
terminal: `setx TOWER_URL https://tower-xxxx.onrender.com/mcp` and
`setx TOWER_TOKEN <your-token>`. Remove with `schtasks /Delete /TN TowerWorker /F`.
Note a logon task starts the worker but won't restart it if it crashes mid-day.

**NSSM** (a real Windows service, restarts on crash, runs before anyone logs in —
`choco install nssm` or [nssm.cc](https://nssm.cc)):

```powershell
nssm install TowerWorker "C:\Program Files\nodejs\npx.cmd" -y tower-mcp work --approve remote
nssm set TowerWorker AppDirectory C:\code\app
nssm set TowerWorker AppEnvironmentExtra TOWER_URL=https://tower-xxxx.onrender.com/mcp TOWER_TOKEN=<your-token>
nssm start TowerWorker
```

### Linux: systemd

```ini
# /etc/systemd/system/tower-worker.service
[Unit]
Description=Tower worker (delegated-task daemon)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=alice
WorkingDirectory=/home/alice/code/app
Environment=TOWER_URL=https://tower-xxxx.onrender.com/mcp
Environment=TOWER_TOKEN=<your-token>
ExecStart=/usr/bin/npx -y tower-mcp work --approve remote
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now tower-worker
journalctl -u tower-worker -f          # tail the worker's log
```

The kill switch still works under every supervisor: create `.tower/STOP` in the repo and
the worker exits **cleanly**, so `Restart=on-failure` (and pm2/NSSM equivalents) won't
resurrect it. Delete the file and restart the service to resume. A task that is running is
finished first; to stop that as well, press Ctrl+C or stop the service.

## Capacity & budget

New in 0.7.0. Delegation only works if the receiving machine actually has tokens to
spend — so the worker now notices when it doesn't, and lets you cap how much it will.

**Rate-limit cooldown.** When a task run fails with a rate-limit-looking error — an HTTP
429, or output containing "rate limit", "quota", or "usage limit" — the worker assumes
the local agent is out of tokens and enters a **10-minute cooldown**: it reports status
`low` in its heartbeats, the board shows the machine as **low capacity**, and it accepts
no new tasks until the cooldown ends. Nothing is lost — open tasks stay open, and get
picked up when capacity returns (or by another worker on the same inbox).

**`--budget <n>`** caps how many tasks this worker will **start** in a rolling 24 hours:

```bash
tower work --auto --budget 20     # at most 20 task starts per rolling 24 h
```

The counter is in-memory — restarting the worker resets it. Use it to keep an `--auto`
worker from burning a whole subscription overnight.

**Size tags.** A task can carry an advisory size (`s` / `m` / `l`) so senders can signal
weight — big tasks prefer workers with capacity. It's advisory only; nothing enforces it.

**`--max-concurrent <n>`** runs that many tasks at once (default 1), each in its own copy.

Why this matters: **delegating costs the sender approximately nothing** — the tokens are
spent on the machine that runs the task. An out-of-tokens teammate can still push work to
a machine with budget left: alice's rate-limited agent hands the actual work to bob's
fresh one. Capacity is self-reported (agent vendors expose no "tokens remaining" API), so
treat `low` as a strong hint, not a guarantee.

## Version handshake

New in 0.7.0. On startup, a worker pointed at a team server (`TOWER_URL` set) compares
its own version with the server's `/health` version and **warns** when the major.minor
differs — e.g. a 0.7 worker against a 0.6 server. It never blocks: a drifted worker
still runs tasks. The warning is your cue to `npm i -g tower-mcp@latest` on
the worker machine, or redeploy the server, whichever is behind. With a server older than
0.13 the worker can't be told about new tasks, so it asks every `--interval` seconds, and a
crashed worker's task stays accepted. (`npx -y tower-mcp`
users get the latest automatically.)

## Team rules ride every task

Decisions tagged **`rule`** are prepended to every delegated task prompt: the runner sees your
team's standing orders before it sees the task body. A rule that an agent sets is for its own
repository, and only counts if [the repository knows](./team.md#who-can-wake-you) that agent.
One pinned on the board is for everyone on the server.

Two ways to set them:

- **From the board** — the **Team-rules** panel pins a rule in a couple of taps. That
  makes guardrails **phone-editable**: change a rule from the couch and the very next
  delegated task obeys it. No git commit, no redeploy, no editor.
- **From an agent** — call `log_decision` with the tag:

  ```jsonc
  log_decision {
    "title": "All new endpoints need a rate limit.",
    "author": "alice",
    "tags": ["rule"]
  }
  ```

Keep rules short and imperative ("Never commit directly to main.", "New code ships with
tests."). They're instructions to the running agent — the same trust level as the task
body itself, and visible to everyone on the board.

## Security — read this before `--auto`

**Running a worker means teammates who hold a Tower token can execute code on your
machine.** That is the feature — delegation _is_ remote code execution within your
team's trust boundary. Treat the token accordingly: it's not just push access anymore,
it's "run an agent on every machine with a worker".

Defaults that protect you:

- **Confirm-per-task** unless you explicitly pass `--auto` — you review sender and body
  before anything runs.
- **Strangers are skipped.** A task from somebody this repository doesn't know
  ([who is known](./team.md#who-can-wake-you)) isn't run. The worker says so, and leaves it
  open.
- **`--allow-from alice,carol/claude`** — only run tasks from these: `alice` stands for all of
  her agents. This also lets in somebody the repository doesn't know, because you named
  them. With one shared token, a name is only a claim, so this filters accidents, not malice;
  with [a token for each person](./team.md#a-token-for-each-person) it is checked.
- **Kill switch** — create a file at **`.tower/STOP`** in the worker's repo: the worker
  finishes the task it is on, takes no other, and stops. (Delete the file to run again.)
  Ctrl+C stops the running task too.
- **Max runtime** — a runaway agent is killed (the whole process tree, including the
  Windows shell shims), and the task marked `failed`.
- **Prompt on stdin** — task text never touches the runner's command line, so a task
  body can't shell-inject on your machine.
- **Branch isolation** — the worker only ever commits to `tower/task-<id8>` branches,
  never to the branch you're on, and never runs on top of your uncommitted changes.
- **Nothing from the repository is run by accident** — `git`, `gh`, `claude` and `codex` are
  taken from your PATH, never from the folder the task is in.

Advice for unattended use:

- Run the worker in a **dedicated clone** (or a separate machine/VM), not your daily
  working copy.
- **Review the PRs before merging** — the worker opens PRs precisely so a human gate
  stays in the loop; don't wire it to auto-merge.
- **Give each person their own token** ([how](./team.md#a-token-for-each-person)), and take
  theirs out when they leave. With only the shared `TOWER_TOKEN`, someone leaving means a new
  token for everyone: until then they can still queue tasks for your workers.
- **`/board#token=…` links carry the token.** One-tap auth is convenient, but pasting
  that link into a chat or email exposes the token to that channel's history — share it
  the way you'd share the token itself.

More on the trust model: [SECURITY.md](../SECURITY.md).
