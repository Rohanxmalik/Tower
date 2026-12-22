import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, realpathSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { claudeArgs } from "./start-claude.js";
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
const config = () => JSON.parse(w.read(CONFIG));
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
const remote = () => ({ fetchImpl: whoami(200, { person: "bob" }).fetchImpl });
const mode = () => {
  const args = w.started()!.args;
  return args[args.indexOf("--permission-mode") + 1];
};

describe("tower start", { timeout: 30_000 }, () => {
  it("writes .mcp.json and starts claude listening, at the top of the checkout", async () => {
    mkdirSync(join(w.repo, "src"));
    const res = await w.start(["--mode", "auto"], { cwd: join(w.repo, "src") });
    expect(res.code).toBe(0);
    expect(JSON.parse(w.read(".mcp.json")).mcpServers.tower.args).toEqual([
      "-y",
      "tower-mcp",
      "serve",
      "--channel",
    ]);
    const started = w.started()!;
    expect(started.args).toEqual(claudeArgs("auto", ["main", "master"], []));
    expect(started.env).toEqual({ TOWER_CHANNEL_LIVE: "1" });
    expect(realpathSync.native(started.cwd)).toBe(realpathSync.native(w.repo));
  });

  it.each([
    ["--dangerously-skip-permissions"],
    ["--permission-mode", "bypassPermissions"],
    ["--permission-mode=bypassPermissions"],
    ["--allow-dangerously-skip-permissions"],
  ])("doesn't let %s after -- go round the mode of this folder", async (...rest) => {
    const res = await w.start(["--mode", "manual", "--", ...rest]);
    expect(res.code).toBe(1);
    expect(res.text).toContain("tower start --mode");
    expect(w.started()).toBeUndefined();
    expect(w.read(CONFIG)).toBe("");
  });

  it("passes on what came after --, spaces, quotes and all", async () => {
    const rest = [
      "--model",
      "opus",
      "--append-system-prompt",
      'say "hi" & (exit) %PATH% ^ ! < > |',
      "a b\\",
      "--help",
    ];
    await w.start(["--mode", "manual", "--", ...rest]);
    expect(w.started()!.args.slice(-rest.length)).toEqual(rest);
  });

  it("ends with claude's exit code", async () => {
    w.env.FAKE_EXIT = "3";
    expect((await w.start([])).code).toBe(3);
  });

  it("gives claude the server and the token, and saves both for next time", async () => {
    await w.start(["--url", "https://tower.example", "--token", TOKEN], remote());
    expect(w.started()!.env).toEqual({
      TOWER_CHANNEL_LIVE: "1",
      TOWER_URL: URL_A,
      TOWER_TOKEN: TOKEN,
    });
    expect(config().tokens).toEqual({ "https://tower.example": TOKEN });
    rmSync(join(w.bin, "started.json"));
    await w.start([], remote());
    expect(w.started()!.env.TOWER_URL).toBe(URL_A);
    expect(w.started()!.env.TOWER_TOKEN).toBe(TOKEN);
  });

  it("the token is never in .mcp.json, in --print or in the output", async () => {
    const first = await w.start(["--url", URL_A, "--token", TOKEN, "--mode", "auto"], remote());
    const printed = await w.start(["--print"]);
    const fromEnv = await w.start(["--print", "--url", "https://b.example"], {
      env: { ...w.env, TOWER_TOKEN: TOKEN },
    });
    for (const text of [first.text, printed.text, fromEnv.text, w.read(".mcp.json")]) {
      expect(text).not.toContain(TOKEN);
    }
    expect(printed.text).toContain("TOWER_TOKEN=<saved for https://tower.example>");
    expect(fromEnv.text).toContain("TOWER_TOKEN=<from your TOWER_TOKEN>");
  });

  it("takes TOWER_URL and TOWER_TOKEN from the shell", async () => {
    w.env.TOWER_URL = "https://tower.example";
    w.env.TOWER_TOKEN = TOKEN;
    await w.start([], remote());
    expect(w.started()!.env).toMatchObject({ TOWER_URL: URL_A, TOWER_TOKEN: TOKEN });
    expect(Object.values(config().folders)).toEqual([{ url: URL_A }]);
  });

  it("never sends the token of the shell's server to another one", async () => {
    w.env.TOWER_URL = URL_A;
    w.env.TOWER_TOKEN = TOKEN;
    await w.start(["--url", "https://other.example"], remote());
    expect(w.started()!.env).toEqual({
      TOWER_CHANNEL_LIVE: "1",
      TOWER_URL: "https://other.example/mcp",
    });
  });

  it("refuses an address that isn't http, and a token with no server", async () => {
    for (const argv of [
      ["--url", "file:///x"],
      ["--token", TOKEN],
    ]) {
      const res = await w.start(argv);
      expect(res.code).toBe(1);
      expect(res.text).not.toContain(TOKEN);
    }
    expect(w.read(".mcp.json")).toBe("");
    expect(w.started()).toBeUndefined();
  });

  it("refuses a mode or an option it doesn't know", async () => {
    for (const argv of [["--mode", "yolo"], ["--nope"]]) {
      expect((await w.start(argv)).code).toBe(1);
    }
    expect(w.started()).toBeUndefined();
  });

  it("running it twice changes nothing", async () => {
    await w.start(["--url", URL_A, "--mode", "auto"], remote());
    const past = new Date(Date.now() - 60_000);
    for (const path of [join(w.repo, ".mcp.json"), join(w.home, ".tower", "config.json")]) {
      utimesSync(path, past, past);
    }
    const before = [w.read(".mcp.json"), w.read(CONFIG)];
    await w.start([], remote());
    expect([w.read(".mcp.json"), w.read(CONFIG)]).toEqual(before);
    for (const path of [join(w.repo, ".mcp.json"), join(w.home, ".tower", "config.json")]) {
      expect(statSync(path).mtimeMs).toBeLessThan(Date.now() - 30_000);
    }
  });

  it("changes nothing at all when .mcp.json is broken", async () => {
    w.put(".mcp.json", "{ not json");
    const res = await w.start(["--mode", "auto", "--url", URL_A, "--token", TOKEN]);
    expect(res.code).toBe(1);
    expect(res.text).toContain(".mcp.json");
    expect(w.read(".mcp.json")).toBe("{ not json");
    expect(existsSync(join(w.home, ".tower"))).toBe(false);
    expect(w.started()).toBeUndefined();
  });

  it("moves an old entry's token to the home folder, and says so", async () => {
    w.put(".mcp.json", {
      mcpServers: {
        tower: {
          command: "npx",
          args: ["-y", "tower-mcp", "serve", "--remote", URL_A],
          env: { TOWER_TOKEN: TOKEN },
        },
      },
    });
    const res = await w.start(["--url", URL_A], remote());
    expect(w.read(".mcp.json")).not.toContain(TOKEN);
    expect(config().tokens).toEqual({ "https://tower.example": TOKEN });
    expect(w.started()!.env.TOWER_TOKEN).toBe(TOKEN);
    expect(res.text).toMatch(/moved .*token/i);
    expect(res.text).not.toContain(TOKEN);
  });

  it("keeps the token already saved over another one in .mcp.json", async () => {
    w.put(CONFIG, { tokens: { "https://tower.example": TOKEN } });
    w.put(".mcp.json", {
      mcpServers: {
        tower: {
          command: "npx",
          args: ["-y", "tower-mcp", "serve", "--remote", URL_A],
          env: { TOWER_TOKEN: "an-older-token-0123456789" },
        },
      },
    });
    const res = await w.start(["--url", URL_A], remote());
    expect(config().tokens).toEqual({ "https://tower.example": TOKEN });
    expect(w.read(".mcp.json")).not.toContain("an-older-token");
    expect(res.text).toContain("already saved");
    expect(res.text).not.toContain("an-older-token");
  });

  it("leaves a broken home file alone, and a token where it can't be saved", async () => {
    w.put(CONFIG, "{ not json");
    const old = {
      mcpServers: {
        tower: {
          command: "npx",
          args: ["-y", "tower-mcp", "serve", "--remote", URL_A],
          env: { TOWER_TOKEN: TOKEN },
        },
      },
    };
    w.put(".mcp.json", old);
    const res = await w.start(["--url", URL_A, "--mode", "auto"], remote());
    expect(res.code).toBe(0);
    expect(res.text).toContain("config.json");
    expect(w.read(CONFIG)).toBe("{ not json");
    expect(JSON.parse(w.read(".mcp.json")).mcpServers.tower.env).toEqual(old.mcpServers.tower.env);
    expect(JSON.parse(w.read(".mcp.json")).mcpServers.tower.args).toContain("--channel");
    expect(w.started()!.env.TOWER_TOKEN).toBe(TOKEN);
  });
});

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

  it("is manual when there is nobody to ask, and asks next time", async () => {
    await w.start([]);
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
        tower: { command: "npx", args: ["-y", "tower-mcp", "serve"], mode: "bypass" },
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

  it.each(Object.entries(flags))("is right on Windows and Linux for %s", async (name, theirs) => {
    for (const platform of ["win32", "linux"] as const) {
      const res = await w.start(["--print", "--mode", name, "--url", URL_A], { platform });
      expect(res.code).toBe(0);
      const lines = res.text.split("\n");
      const command = lines.at(-1)!;
      expect(
        command.startsWith("claude --dangerously-load-development-channels server:tower "),
      ).toBe(true);
      expect(command).toContain(`--permission-mode ${theirs}`);
      expect(lines).toContain("TOWER_CHANNEL_LIVE=1");
      expect(lines).toContain(`TOWER_URL=${URL_A}`);
      expect(lines).toHaveLength(name === "bypass" ? 4 : 3);
      const q = platform === "win32" ? '"' : "'";
      const denies = name === "auto" || name === "bypass";
      expect(command.includes(`${q}Bash(git push * master*)${q}`)).toBe(denies);
    }
  });

  it("writes nothing, asks nothing and starts nothing", async () => {
    const none = answers();
    await w.start(["--print", "--mode", "auto", "--url", URL_A, "--token", TOKEN], none);
    expect(none.asked).toHaveLength(0);
    expect(w.read(".mcp.json")).toBe("");
    expect(existsSync(join(w.home, ".tower"))).toBe(false);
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

  it("says the push rules are a safety net, not a lock", async () => {
    expect((await w.start(["--mode", "auto"])).text).toContain("safety net, not a lock");
  });

  it("keeps control characters from repository files off the screen", async () => {
    w.put(".claude/settings.json", { permissions: { ask: ["Bash(git \u001b[2J*)"] } });
    expect((await w.start(["--mode", "auto"])).text).not.toContain("\u001b");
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
});
