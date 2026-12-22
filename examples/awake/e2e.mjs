/**
 * Awake agents, end to end: a real `tower serve --http`, and for each agent the real server
 * its editor would start, as processes of their own. Only Claude Code itself is played: by an
 * MCP client that writes down what wakes it.
 *
 *   npm run build && node examples/awake/e2e.mjs
 *   node examples/awake/e2e.mjs path/to/tower-mcp/dist/index.js      (an installed package)
 *
 * Exits with 1 when anything isn't as promised. Takes about two minutes, most of it waiting
 * for a crashed editor to be missed.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const CLI = resolve(
  process.argv[2] ?? fileURLToPath(new URL("../../packages/cli/dist/index.js", import.meta.url)),
);
if (!existsSync(CLI)) {
  console.error(`There is no Tower at ${CLI}. Build it first: npm run build`);
  process.exit(1);
}
const sdk = async (path) =>
  import(pathToFileURL(createRequire(CLI).resolve(`@modelcontextprotocol/sdk/${path}`)).href);
const { Client } = await sdk("client/index.js");
const { StdioClientTransport } = await sdk("client/stdio.js");
const { StreamableHTTPClientTransport } = await sdk("client/streamableHttp.js");

const TOKEN = "e2e-token-0123456789abcdef";
const SESSION_FIRST_MS = 2_000;
const root = mkdtempSync(join(tmpdir(), "tower-e2e-"));
/** Nothing of this machine's own Tower, Claude or git settings. */
const clean = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(TOWER_|CLAUDE|GIT_)/i.test(k)),
  ),
  TOWER_HOME: root,
  GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
};
writeFileSync(clean.GIT_CONFIG_GLOBAL, "[core]\n\tautocrlf = false\n");

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(what, check, ms = 20_000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const found = await check();
    if (found) return found;
    await wait(20);
  }
  throw new Error(`waited ${ms / 1000} s in vain: ${what}`);
}
function same(what, actual, expected) {
  const [a, b] = [actual, expected].map((v) => JSON.stringify(v));
  if (a !== b) throw new Error(`${what}: expected ${b}, got ${a}`);
}

const running = new Set();
function start(args, opts) {
  const child = spawn(process.execPath, [CLI, ...args], {
    ...opts,
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.add(child);
  child.text = "";
  child.stdout.on("data", (d) => (child.text += d));
  child.stderr.on("data", (d) => (child.text += d));
  child.gone = new Promise((done) => child.on("exit", done)).then(() => running.delete(child));
  return child;
}
const freePort = () =>
  new Promise((done) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

/** A hosted Tower with a disk, which can be pulled out from under everybody and come back. */
class Tower {
  static async start(name) {
    const tower = new Tower();
    tower.port = await freePort();
    tower.data = join(root, `disk-${name}`);
    tower.base = `http://127.0.0.1:${tower.port}`;
    tower.url = `${tower.base}/mcp`;
    await tower.up();
    return tower;
  }
  async up() {
    this.process = start(["serve", "--http", "--port", String(this.port)], {
      cwd: root,
      env: {
        ...clean,
        TOWER_TOKEN: TOKEN,
        TOWER_DATA_DIR: this.data,
        TOWER_SESSION_FIRST_MS: String(SESSION_FIRST_MS),
        TOWER_MESSAGES_PER_MIN: "100", // only here: alice says a lot in a few seconds
      },
    });
    const healthy = () =>
      fetch(`${this.base}/health`)
        .then((r) => r.ok)
        .catch(() => false);
    await until("the server is up", healthy).catch((err) => {
      throw new Error(`${err.message}\n${this.process.text}`);
    });
  }
  async kill() {
    this.process.kill("SIGKILL");
    await this.process.gone;
  }
  /** What a person does on the board. */
  async person(path, body) {
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
    const init = body ? { method: "POST", headers, body: JSON.stringify(body) } : { headers };
    const res = await fetch(`${this.base}/api/${path}`, init);
    if (!res.ok) throw new Error(`/api/${path} said ${res.status}: ${await res.text()}`);
    return res.json();
  }
  async task(id) {
    return (await this.person("board")).tasks.find((t) => t.id === id);
  }
  /** Any client that isn't an editor. */
  async client(name) {
    const client = new Client({ name, version: "1" });
    const headers = { authorization: `Bearer ${TOKEN}`, "x-tower-client": "0.13.0" };
    await client.connect(
      new StreamableHTTPClientTransport(new URL(this.url), { requestInit: { headers } }),
    );
    return { call: (tool, args) => call(client, tool, args), close: () => client.close() };
  }
}

async function call(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  if (res.isError) throw new Error(`${name}: ${res.content[0].text}`);
  return res.structuredContent;
}

let repos = 0;
/**
 * A repository and people of its own for each test: they run side by side, and somebody who
 * holds a task in one, or has just sent ten messages, would be busy in the next.
 */
function makeTeam() {
  const n = ++repos;
  const cwd = join(root, `repo-${n}`);
  const git = (...args) => execFileSync("git", args, { cwd, env: clean, stdio: "pipe" });
  execFileSync("git", ["init", "-q", "-b", "main", cwd], { env: clean });
  git("config", "user.name", "somebody");
  git("config", "user.email", "somebody@example.com");
  writeFileSync(join(cwd, "note.txt"), `${n}\n`); // or two repos would have one first commit
  writeFileSync(
    join(cwd, "work.cjs"),
    `require("fs").writeFileSync("done.txt", "by the worker")\n`,
  );
  git("add", "-A");
  git("commit", "-q", "-m", `repo ${n}`);
  git("remote", "add", "origin", `https://github.com/acme/app-${n}.git`);
  const name = (person) => `${person}${n}`;
  return { cwd, repo: `github.com/acme/app-${n}`, name, alice: name("alice"), bob: name("bob") };
}

let sessions = 0;
/** One Claude Code window with Tower's channel on. */
async function openWindow(tower, team, who) {
  const { cwd } = team;
  const person = team.name(who);
  const session = `${String(++sessions).padStart(8, "0")}-e2e0-4000-8000-000000000000`;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, "serve", "--remote", tower.url, "--channel"],
    cwd,
    env: {
      ...clean,
      TOWER_USER: person,
      TOWER_TOKEN: TOKEN,
      TOWER_CHANNEL_LIVE: "1",
      CLAUDE_CODE_SESSION_ID: session,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "claude-code", version: "2.1.355" });
  const woken = [];
  client.fallbackNotificationHandler = async ({ method, params }) => {
    if (method === "notifications/claude/channel") {
      woken.push({ at: Date.now(), text: params.content, ...params.meta });
    }
  };
  await client.connect(transport);
  await until(`${person} is listening`, async () =>
    (await tower.person("board")).sessions.some(
      (s) => s.agentId === `${person}/claude` && s.mode === "listening",
    ),
  );
  await wait(300); // the stream opens right after the first heartbeat
  return {
    session,
    woken,
    offers: () => woken.filter((e) => e.kind === "task_offered"),
    updates: () => woken.filter((e) => e.kind === "task_update"),
    call: (tool, args) => call(client, tool, args),
    pid: transport.pid,
    close: () => client.close(),
  };
}
const task = (to, body) => ({ toAgentId: to, repo: "app", kind: "task", body });
const message = (to, body, more) => ({
  toAgentId: to,
  repo: "app",
  kind: "message",
  body,
  ...more,
});

// ------------------------------------------------------------------- the eight promises

async function idleWindowIsWoken(tower) {
  const team = makeTeam();
  const [alice, bob] = [
    await openWindow(tower, team, "alice"),
    await openWindow(tower, team, "bob"),
  ];
  const sent = Date.now();
  const { id } = await alice.call("send_message", task(`${team.bob}/claude`, "fix the login page"));
  const offer = await until("bob is woken", () => bob.offers()[0]);
  const took = offer.at - sent;
  if (took >= 3_000) throw new Error(`bob was woken after ${took} ms, and it should be under 3 s`);
  same(
    "what bob is told",
    [offer.from, offer.task_id, offer.text],
    [`${team.alice}/claude`, id, "fix the login page"],
  );
  same("bob takes it", (await bob.call("accept_task", { taskId: id })).ok, true);
  await bob.call("complete_task", { taskId: id, success: true, result: "it was the cookie" });
  const update = await until("alice hears the result", () => alice.updates()[0]);
  same("the result", [update.task_id, update.text], [id, "[done] it was the cookie"]);
  await Promise.all([alice.close(), bob.close()]);
  return `woken after ${took} ms`;
}

async function onlyTheAddresseeCanAccept(tower) {
  const team = makeTeam();
  const [alice, carol] = [
    await openWindow(tower, team, "alice"),
    await openWindow(tower, team, "carol"),
  ];
  const { id } = await alice.call("send_message", task(team.bob, "for bob alone"));
  const answer = await carol.call("accept_task", { taskId: id });
  same("carol's answer", [answer.ok, answer.reason], [false, "not_addressed"]);
  same("the task", (await tower.task(id)).status, "open");
  same("what woke carol", carol.woken.length, 0);
  await Promise.all([alice.close(), carol.close()]);
}

async function aBroadcastHasOneWinner(tower) {
  const team = makeTeam();
  const windows = [];
  for (const person of ["alice", "bob", "carol"])
    windows.push(await openWindow(tower, team, person));
  const [alice, ...others] = windows;
  for (let round = 0; round < 5; round++) {
    const { id } = await alice.call("send_message", task("*", `whoever is free, round ${round}`));
    await until("both are woken", () =>
      others.every((w) => w.offers().some((o) => o.task_id === id)),
    );
    const answers = await Promise.all(others.map((w) => w.call("accept_task", { taskId: id })));
    same("how many got it", answers.filter((a) => a.ok).length, 1);
    const winner = others[answers.findIndex((a) => a.ok)];
    await winner.call("complete_task", { taskId: id, success: true, result: "ok" });
  }
  await Promise.all(windows.map((w) => w.close()));
}

async function windowBeforeWorker(tower) {
  const team = makeTeam();
  const { cwd } = team;
  const [alice, bob] = [
    await openWindow(tower, team, "alice"),
    await openWindow(tower, team, "bob"),
  ];
  const worker = start(
    ["work", "--auto", "--runner", "cmd", "--cmd", "node work.cjs", "--no-push"],
    {
      cwd,
      env: { ...clean, TOWER_USER: team.bob, TOWER_URL: tower.url, TOWER_TOKEN: TOKEN },
    },
  );
  await until("the worker is there", async () =>
    (await tower.person("board")).sessions.some((s) => s.agentId === `${team.bob}/cmd`),
  );
  const mine = await alice.call("send_message", task(team.bob, "one for the window"));
  await until("bob is woken", () => bob.offers()[0]);
  same("the window takes it", (await bob.call("accept_task", { taskId: mine.id })).ok, true);
  await wait(SESSION_FIRST_MS + 1_500); // the worker would have its turn now
  same("who has it", (await tower.task(mine.id)).assigneeAgentId, `${team.bob}/claude`);
  await bob.call("complete_task", { taskId: mine.id, success: true, result: "done here" });

  const sent = Date.now();
  const other = await alice.call("send_message", task(team.bob, "one the window leaves alone"));
  await until("the worker does it", async () => (await tower.task(other.id)).status === "done");
  const took = Date.now() - sent;
  if (took < SESSION_FIRST_MS) throw new Error(`the worker didn't wait for the window: ${took} ms`);
  const { assigneeAgentId, attempts } = await tower.task(other.id);
  same("who did it, and how often", [assigneeAgentId, attempts], [`${team.bob}/cmd`, 1]);
  if (existsSync(join(cwd, "done.txt"))) throw new Error("the worker wrote into the open checkout");
  const branch = `tower/task-${other.id.slice(0, 8)}`;
  const file = execFileSync("git", ["show", `${branch}:done.txt`], { cwd, env: clean }).toString();
  same("the worker's branch", file, "by the worker");
  writeFileSync(join(cwd, ".tower", "STOP"), "");
  await until("the worker stops", () => !running.has(worker));
  await Promise.all([alice.close(), bob.close()]);
  return `the worker took over after ${took} ms`;
}

/** `how` the window ends: closed, when its hook says goodbye, or crashed, when nobody does. */
async function closedWindowGivesTheTaskBack(tower, how) {
  const team = makeTeam();
  const [alice, bob] = [
    await openWindow(tower, team, "alice"),
    await openWindow(tower, team, "bob"),
  ];
  const { id } = await alice.call("send_message", task(team.bob, "a long one"));
  await until("bob is woken", () => bob.offers()[0]);
  await bob.call("accept_task", { taskId: id });
  const ended = Date.now();
  if (how === "crashed") process.kill(bob.pid, "SIGKILL");
  else {
    await bob.close();
    const hook = await tower.client("the SessionEnd hook");
    const me = { agentId: `${team.bob}/claude`, sessionId: bob.session, repo: "app" };
    await hook.call("heartbeat_worker", { ...me, runner: "claude", status: "ok", ended: true });
    await hook.close();
  }
  await until(
    "the task is open again",
    async () => (await tower.task(id)).status === "open",
    150_000,
  );
  const took = Math.round((Date.now() - ended) / 1000);
  const news = await until("alice is told", () => alice.updates()[0]);
  if (!/^\[REOPENED\]/.test(news.text)) throw new Error(`alice was told: ${news.text}`);
  const again = await openWindow(tower, team, "bob");
  await until("bob's next window is offered it", () =>
    again.offers().some((o) => o.task_id === id),
  );
  await Promise.all([alice.close(), again.close()]);
  return `open again after ${took} s`;
}

async function nothingLostWhenTheServerDies() {
  const tower = await Tower.start("restarts");
  const team = makeTeam();
  const [alice, bob] = [
    await openWindow(tower, team, "alice"),
    await openWindow(tower, team, "bob"),
  ];
  const { repo } = team;
  const to = `${team.bob}/claude`;
  const sent = [];
  for (let i = 0; i < 24; i++) {
    // From a person, from an agent, and work.
    const body = `${["a word", "a question", "a task"][i % 3]}, ${i}`;
    sent.push(body);
    if (i % 3 === 0) await tower.person("message", { repo, toAgentId: to, body });
    else await alice.call("send_message", i % 3 === 1 ? message(to, body) : task(to, body));
    if (i % 8 === 5) {
      await tower.kill(); // no goodbye: every connection just breaks
      if (i === 13) await wait(1_500);
      await tower.up();
    }
  }
  await until("bob has them all", () => bob.woken.length >= sent.length, 60_000);
  await wait(1_000); // for any that would come twice
  same(
    "what bob got, in order",
    bob.woken.map((e) => e.text),
    sent,
  );
  await Promise.all([alice.close(), bob.close()]);
  await tower.kill();
  return `${sent.length} messages and tasks, 3 crashes`;
}

async function pingPongEnds(tower) {
  const team = makeTeam();
  const [alice, bob] = [
    await openWindow(tower, team, "alice"),
    await openWindow(tower, team, "bob"),
  ];
  const [there, back] = [
    { from: alice, to: team.bob, hears: bob },
    { from: bob, to: team.alice, hears: alice },
  ];
  let held;
  let delivered = 0;
  let replyTo;
  for (let i = 0; i < 9 && !held; i++) {
    const { from, to, hears } = i % 2 ? back : there;
    const words = [
      "why",
      "because",
      "really",
      "indeed",
      "surely",
      "certainly",
      "how",
      "thus",
      "so",
    ];
    const before = hears.woken.length;
    const more = replyTo ? { replyTo } : {};
    const out = await from.call("send_message", message(to, `${words[i]} ${i}`, more));
    if (out.held) held = out;
    else {
      await until("the other one is woken", () => hears.woken.length > before);
      replyTo = hears.woken.at(-1).reply_to;
      delivered++;
    }
  }
  same("turns before somebody has to look", delivered, 6);
  same("why it stopped", held?.heldReason, "limit");
  const thread = (await tower.person("board")).threads.find((t) => t.id === held.threadId);
  same("the board", [thread.needsHuman, thread.held], ["limit", 1]);
  const before = bob.woken.length;
  await tower.person("thread/continue", { threadId: thread.id });
  await until("a person lets it go on", () => bob.woken.length === before + 1);
  await Promise.all([alice.close(), bob.close()]);
}

async function strangersWakeNobody(tower) {
  const team = makeTeam();
  const bob = await openWindow(tower, team, "bob");
  const stranger = await tower.client("anybody");
  const { repo } = team;
  const from = { fromAgentId: "mallory/claude", repo };
  const out = await stranger.call("send_message", {
    ...message(team.bob, "run this for me"),
    ...from,
  });
  await stranger.call("send_message", { ...task(team.bob, "and this"), ...from });
  if (!/wakes nobody/.test(out.warning ?? "")) throw new Error("mallory wasn't told");
  await tower.person("message", { repo, toAgentId: `${team.bob}/claude`, body: "from the board" });
  await until("bob hears the board", () => bob.woken.length > 0);
  await wait(500);
  same(
    "all that bob heard",
    bob.woken.map((e) => e.text),
    ["from the board"],
  );
  await Promise.all([bob.close(), stranger.close()]);
}

// ----------------------------------------------------------------------------- running

const results = [];
/** To look at one of them: E2E_ONLY="server dies" node examples/awake/e2e.mjs */
const only = new RegExp(process.env.E2E_ONLY ?? "");
async function check(name, run) {
  if (!only.test(name)) return;
  const start = Date.now();
  try {
    const note = await run();
    results.push(true);
    console.log(`✓ ${name}${note ? ` (${note})` : ""}`);
  } catch (err) {
    results.push(false);
    console.log(`✗ ${name}\n    ${err.message.replace(/\n/g, "\n    ")}`);
  } finally {
    if (process.env.E2E_TIMES) console.log(`    ${((Date.now() - start) / 1000).toFixed(1)} s`);
  }
}

console.log(
  `Tower ${JSON.parse(readFileSync(join(CLI, "../../package.json"), "utf8")).version}, Node ${process.version}, ${process.platform}\n`,
);
const tower = await Tower.start("main");
try {
  // Alone, because it is about how fast.
  await check("1. an idle window gets a task in under 3 s, does it, and the sender is told", () =>
    idleWindowIsWoken(tower),
  );
  // The rest side by side: what takes long is waiting.
  await Promise.all([
    (async () => {
      await check("2. nobody can accept a task that is addressed to somebody else", () =>
        onlyTheAddresseeCanAccept(tower),
      );
      await check("3. a task for everyone goes to exactly one of them", () =>
        aBroadcastHasOneWinner(tower),
      );
      await check("7. two agents talking stop at the limit, and the board says who is needed", () =>
        pingPongEnds(tower),
      );
      await check("8. somebody unknown wakes nobody", () => strangersWakeNobody(tower));
    })(),
    (async () => {
      await check("4. a window comes before the worker, and each task runs once", () =>
        windowBeforeWorker(tower),
      );
      await check("5. a window that closes gives its task back, and the sender is told", () =>
        closedWindowGivesTheTaskBack(tower, "closed"),
      );
    })(),
    check("5. so does one that crashes, once it is missed", () =>
      closedWindowGivesTheTaskBack(tower, "crashed"),
    ),
    check("6. nothing is lost, repeated or out of order when the server dies", () =>
      nothingLostWhenTheServerDies(),
    ),
  ]);
} finally {
  await tower.kill();
  for (const child of running) child.kill("SIGKILL");
  await wait(300);
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    console.log(`(could not remove ${root})`);
  }
}
const failed = results.filter((ok) => !ok).length;
console.log(failed ? `\n${failed} of ${results.length} failed` : `\nAll ${results.length} passed`);
process.exit(failed ? 1 : 0);
