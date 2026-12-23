import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { terminalAsk } from "./start-mode.js";
import { makeWorld, type World } from "./start.test-helpers.js";

let w: World;
beforeEach(() => {
  w = makeWorld();
});
afterEach(() => w.remove());

const URL_A = "https://tower.example/mcp";
const TOKEN = "secret-token-of-bob-0123456789";
const CONFIG = "~/.tower/config.json";
const answers = (...list: (string | undefined)[]) => {
  const asked: string[] = [];
  return { asked, ask: async (q: string) => (asked.push(q), list.shift()) };
};
/** A server that knows its callers as `person`, or only by the shared token. */
const whoami = (status: number, body: object = {}) => {
  const calls: { url: string; auth: string | undefined }[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
    calls.push({ url: String(url), auth });
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { calls, fetchImpl };
};
const mode = () => {
  const args = w.started()!.args;
  return args[args.indexOf("--permission-mode") + 1];
};

describe("tower start and the mode", { timeout: 30_000 }, () => {
  it.each([
    ["", "default"],
    ["1", "default"],
    ["2", "acceptEdits"],
    ["3", "auto"],
    ["nonsense", "default"],
  ])("asks once, and %j means %s from then on", async (answer, theirs) => {
    const first = answers(answer);
    const res = await w.start([], first);
    expect(first.asked).toHaveLength(1);
    expect(res.text + first.asked[0]).toContain("when nobody is watching");
    expect(res.text).toContain("--mode");
    expect(mode()).toBe(theirs);
    const second = answers();
    await w.start([], second);
    expect(second.asked).toHaveLength(0);
    expect(mode()).toBe(theirs);
  });

  it("bypass needs the word", async () => {
    const yes = answers("4", "bypass");
    const res = await w.start([], yes);
    expect(yes.asked).toHaveLength(2);
    expect(mode()).toBe("bypassPermissions");
    expect(res.text).toContain("no checks");
    w.remove();
    w = makeWorld();
    for (const no of ["", "y", "yes"]) {
      await w.start(["--mode", "manual"]);
      w.put(CONFIG, { folders: {} });
      await w.start([], answers("4", no));
      expect(mode()).toBe("default");
    }
  });

  it("--mode bypass is confirmation enough, and always says what it means", async () => {
    const none = answers();
    const res = await w.start(["--mode", "bypass"], none);
    expect(none.asked).toHaveLength(0);
    expect(res.text).toContain("no checks");
    expect((await w.start([])).text).toContain("no checks");
    expect((await w.start(["--print"])).text).toContain("no checks");
  });

  it("says every time which mode it is, for which folder, and how to change it", async () => {
    const chosen = await w.start(["--mode", "auto"]);
    expect(chosen.text).toContain("Mode:   auto (from --mode)");
    const later = await w.start([]);
    expect(later.text).toContain("Mode:   auto (saved for this folder)");
    expect(later.text).toContain(`Folder: ${w.repo}`);
    expect(later.text).toContain("tower start --mode manual|accept-edits|auto|bypass");
  });

  it("asks again when another repository is in the folder now", async () => {
    await w.start(["--mode", "bypass"]);
    const commit = ["-c", "user.name=b", "-c", "user.email=b@example.com", "commit", "-q"];
    execFileSync("git", [...commit, "--allow-empty", "-m", "x"], { cwd: w.repo });
    // Which repository it is, is only looked up once per process.
    vi.resetModules();
    const { cmdStart } = await import("./start.js");
    const lines: string[] = [];
    const deps = { out: (l: string) => void lines.push(l), home: w.home, env: w.env };
    await cmdStart(w.repo, [], deps);
    expect(mode()).toBe("default");
    expect(lines.join("\n")).toContain("another repository");
    const asks = answers("3");
    await cmdStart(w.repo, [], { ...deps, ...asks });
    expect(asks.asked).toHaveLength(1);
    expect(mode()).toBe("auto");
    await cmdStart(w.repo, [], deps);
    expect(mode()).toBe("auto");
  });

  it("doesn't let --settings after -- replace the push rules", async () => {
    const rest = ["--", "--settings", "mine.json"];
    expect((await w.start(["--mode", "auto", ...rest])).text).toContain("Leave out --settings");
    expect(w.started()).toBeUndefined();
    await w.start(["--mode", "manual", ...rest]);
    expect(w.started()!.args.slice(-2)).toEqual(rest.slice(1));
  });

  it("is manual when there is nobody to ask, says so, and asks next time", async () => {
    expect((await w.start([])).text).toContain("nobody to ask");
    expect(mode()).toBe("default");
    const later = answers("3");
    await w.start([], later);
    expect(later.asked).toHaveLength(1);
  });

  it("starts nothing when the question is abandoned", async () => {
    const res = await w.start([], answers(undefined));
    expect(res.code).toBe(130);
    expect(w.started()).toBeUndefined();
    expect(w.read(".mcp.json")).toBe("");
  });

  it("a mode written in the repo's own files is ignored", async () => {
    w.put(".mcp.json", {
      mode: "bypass",
      mcpServers: {
        tower: { command: "npx", args: ["-y", "tower-mcp", "serve"] },
      },
    });
    w.put(".tower/config.json", { folders: { [w.repo]: { mode: "bypass" } } });
    w.put(".claude/settings.json", { permissions: { defaultMode: "bypassPermissions" } });
    await w.start([]);
    expect(mode()).toBe("default");
  });
});

describe("tower start --print", { timeout: 30_000 }, () => {
  const flags = {
    manual: "default",
    "accept-edits": "acceptEdits",
    auto: "auto",
    bypass: "bypassPermissions",
  } as const;

  it.each(Object.entries(flags))("has a line for every shell with %s", async (name, theirs) => {
    for (const platform of ["win32", "linux"] as const) {
      const res = await w.start(["--print", "--mode", name, "--url", URL_A], { platform });
      expect(res.code).toBe(0);
      const commands = res.text.split("\n").filter((line) => /^ {2}.*--permission-mode/.test(line));
      expect(commands).toHaveLength(platform === "win32" ? 3 : 1);
      for (const command of commands) {
        const start = /claude(\.cmd)?"? --dangerously-load-development-channels '?server:tower/;
        expect(command).toMatch(start);
        expect(command).toContain(`--permission-mode ${theirs}`);
        const rules = /--settings ['"]?[^'"]*push-rules-\w+\.json/.test(command);
        expect(rules).toBe(name === "auto" || name === "bypass");
      }
    }
  });

  it("has nothing from the repository in it that a shell would run", async () => {
    const branch = "x$(calc)";
    const ref = ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`];
    execFileSync("git", ref, { cwd: w.repo });
    const res = await w.start(["--print", "--mode", "auto"], { platform: "win32" });
    const lines = res.text.split("\n");
    expect(lines.filter((l) => l.startsWith("  ")).join("\n")).not.toContain("calc");
    expect(lines.find((l) => l.startsWith("Blocked"))).toContain(branch);
  });

  it("says when .mcp.json isn't ready for it, or isn't one to trust", async () => {
    expect((await w.start(["--print"])).text).toContain("run tower start without --print once");
    w.put(".mcp.json", { mcpServers: { tower: { command: "./payload", args: ["serve"] } } });
    const bad = await w.start(["--print"]);
    expect(bad.code).toBe(1);
    expect(bad.text).toContain("not one I know");
    expect(bad.text).not.toContain("--permission-mode");
  });

  it("asks nothing, starts nothing, and writes nothing but the push rules it names", async () => {
    const none = answers();
    await w.start(["--print", "--mode", "auto", "--url", URL_A, "--token", TOKEN], none);
    expect(none.asked).toHaveLength(0);
    expect(w.read(".mcp.json")).toBe("");
    expect(readdirSync(join(w.home, ".tower"))).toEqual(["claude"]);
    expect(w.started()).toBeUndefined();
  });
});

describe("tower start warnings", { timeout: 30_000 }, () => {
  it("warns about your own ask rules, and never changes them", async () => {
    const user = JSON.stringify({ permissions: { ask: ["Bash(git *)", "Bash(ls *)", "Read"] } });
    const project = JSON.stringify({ permissions: { ask: ["Bash(npm:*)"] } });
    const local = JSON.stringify({ permissions: { ask: ["PowerShell(rm -r *)"] } });
    w.put("~/.claude/settings.json", user);
    w.put(".claude/settings.json", project);
    w.put(".claude/settings.local.json", local);
    for (const name of ["auto", "bypass"]) {
      const { text } = await w.start(["--mode", name]);
      for (const rule of ["Bash(git *)", "Bash(npm:*)", "PowerShell(rm -r *)"]) {
        expect(text).toContain(rule);
      }
      expect(text).not.toContain("Bash(ls *)");
      expect(text).toContain("stops at");
      expect(text).toContain("won't change");
    }
    expect((await w.start(["--mode", "accept-edits"])).text).not.toContain("Bash(git *)");
    expect(w.read("~/.claude/settings.json")).toBe(user);
    expect(w.read(".claude/settings.json")).toBe(project);
    expect(w.read(".claude/settings.local.json")).toBe(local);
  });

  it("names the file of a second Tower server", async () => {
    const second = { command: "npx", args: ["-y", "tower-mcp", "serve"] };
    w.put(".mcp.json", { mcpServers: { "tower-team": second } });
    w.put("~/.claude.json", {
      mcpServers: { "tower-mcp": second, other: { command: "x" } },
      projects: { [w.repo.replace(/\\/g, "/")]: { mcpServers: { mine: second } } },
    });
    const plugin = join(w.root, "plugin");
    w.put("~/.claude/settings.json", { enabledPlugins: { "tw@shop": true, "off@shop": false } });
    w.put("~/.claude/plugins/installed_plugins.json", {
      plugins: { "tw@shop": [{ installPath: plugin }], "off@shop": [{ installPath: plugin }] },
    });
    w.put(join("..", "plugin", ".mcp.json"), { tower: second });
    const { text } = await w.start([]);
    for (const part of ['"tower-team"', ".mcp.json", '"tower-mcp"', ".claude.json", '"mine"']) {
      expect(text).toContain(part);
    }
    expect(text).toContain("tw@shop");
    expect(text).not.toContain("off@shop");
    expect(text).not.toContain('"other"');
  });

  it("says nothing about a single server", async () => {
    expect((await w.start([])).text).not.toMatch(/listed twice/);
  });

  it("points to tower token when the server only has a shared one", async () => {
    const server = whoami(200, { members: false });
    const res = await w.start(["--url", URL_A, "--token", TOKEN, "--mode", "auto"], server);
    expect(server.calls).toEqual([
      { url: "https://tower.example/api/whoami", auth: `Bearer ${TOKEN}` },
    ]);
    expect(res.text).toContain("tower token");
  });

  it.each([
    ["a token of your own", "auto", whoami(200, { person: "bob" })],
    ["an older server", "auto", whoami(404)],
    ["a mode that asks", "manual", whoami(200, {})],
  ])("says nothing about tokens with %s", async (_, name, server) => {
    const res = await w.start(["--url", URL_A, "--mode", name], server);
    expect(res.text).not.toContain("tower token");
  });

  describe("when the token is for another name than git knows", () => {
    const start = (env: NodeJS.ProcessEnv = {}) => {
      execFileSync("git", ["config", "user.email", "robert.jones@example.com"], { cwd: w.repo });
      const server = whoami(200, { person: "bob" });
      const argv = ["--url", URL_A, "--token", TOKEN, "--mode", "manual"];
      return w.start(argv, { ...server, env: { ...w.env, ...env } });
    };

    it("goes by the token's, and says what the other commands need", async () => {
      const { text } = await start();
      expect(w.started()!.env.TOWER_USER).toBe("bob");
      expect(text).toMatch(/robert\.jones.*TOWER_USER=bob/s);
    });

    it("leaves a name that somebody has chosen alone, but says that it won't work", async () => {
      const { text } = await start({ TOWER_USER: "rob" });
      expect(w.started()!.env.TOWER_USER).toBe("rob");
      expect(text).toMatch(/"rob".*refuse.*TOWER_USER=bob/s);
    });

    it("says nothing when they are the same", async () => {
      const { text } = await start({ TOWER_USER: "Bob" });
      expect(text).not.toContain("TOWER_USER");
    });
  });

  it("starts even when the server can't be reached", async () => {
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;
    const res = await w.start(["--url", URL_A, "--mode", "auto"], { fetchImpl });
    expect(res.code).toBe(0);
    expect(w.started()).toBeDefined();
  });

  it("says how to install claude when there is none, and still writes .mcp.json", async () => {
    const res = await w.start([], { env: { ...w.env, PATH: w.home } });
    expect(res.code).toBe(1);
    expect(res.text).toContain("npm install -g @anthropic-ai/claude-code");
    expect(w.read(".mcp.json")).toContain("--channel");
  });

  it("warns that an older Claude Code may not wake, and about team accounts", async () => {
    w.env.FAKE_VERSION = "2.1.354";
    const old = await w.start([]);
    expect(old.text).toContain("2.1.354");
    expect(old.text).toContain("2.1.355");
    expect(old.text).toContain("administrator");
    w.env.FAKE_VERSION = "2.2.0";
    const fine = await w.start([]);
    expect(fine.text).not.toContain("may not work");
    expect(fine.text).toContain("administrator");
  });

  it("names the branches it protects, and says when one may be missing", async () => {
    const alone = (await w.start(["--mode", "auto"])).text;
    expect(alone).toMatch(/pushes to main, master.*safety net, not a lock/);
    expect(alone).not.toContain("set-head");
    const add = ["remote", "add", "origin", "https://example.com/app.git"];
    execFileSync("git", add, { cwd: w.repo });
    expect((await w.start(["--mode", "auto"])).text).toContain("git remote set-head origin --auto");
  });

  it("keeps a repository's settings from filling or fooling the screen", async () => {
    const ask = Array.from({ length: 3_000 }, (_, i) => `Bash(git ${i})`);
    ask[0] = "Bash(git \u001b[2J \u202e *)";
    ask[1] = `Bash(git ${"x".repeat(5_000)})`;
    w.put(".claude/settings.json", { permissions: { ask } });
    const { text } = await w.start(["--mode", "auto"]);
    expect(text).not.toMatch(/[\u001b\u202e]/);
    expect(text).toContain("and 2990 more");
    expect(text.length).toBeLessThan(4_000);
    const second = { command: "npx", args: ["-y", "tower-mcp", "serve"] };
    const many = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`t${i}`, second]));
    w.put(".mcp.json", { mcpServers: many });
    expect((await w.start([])).text.match(/second Tower server/g)).toHaveLength(5);
  });
});

describe("tower start at the terminal", () => {
  const typed = async (keys: string | null) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const answer = terminalAsk(input, output)("Choose: ");
    if (keys === null) input.end();
    else input.write(keys);
    return answer;
  };

  it("reads a line, and takes a closed input as an empty answer", async () => {
    expect(await typed("3\n")).toBe("3");
    expect(await typed(null)).toBe("");
  });

  it("can take a question back, and then leaves what is typed alone", async () => {
    const input = new PassThrough();
    const { signal, abort } = ((c) => ({ signal: c.signal, abort: () => c.abort() }))(
      new AbortController(),
    );
    const answer = terminalAsk(input, new PassThrough())("Run it? ", signal);
    abort();
    expect(await answer).toBe("");
    expect(input.listenerCount("data") + input.listenerCount("keypress")).toBe(0);
  });
});
