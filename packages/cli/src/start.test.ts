import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { pushDenials } from "./push-rules.js";
import { claudeArgs } from "./start-claude.js";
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
    const rules = started.args[started.args.indexOf("--settings") + 1]!;
    expect(started.args).toEqual(claudeArgs("auto", rules, []));
    expect(rules.startsWith(w.home)).toBe(true);
    expect(JSON.parse(readFileSync(rules, "utf8"))).toEqual({
      permissions: { deny: pushDenials(["main", "master"]) },
    });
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
    const env = { ...w.env, TOWER_TOKEN: TOKEN };
    const printed = await w.start(["--print"]);
    const fromEnv = await w.start(["--print", "--url", "https://b.example"], { env });
    for (const text of [first.text, printed.text, fromEnv.text, w.read(".mcp.json")]) {
      expect(text).not.toContain(TOKEN);
    }
    expect(printed.text).toContain("your saved token");
    expect(printed.text).not.toContain("put it in TOWER_TOKEN");
    expect(fromEnv.text).toContain("put it in TOWER_TOKEN");
  });

  it("takes TOWER_URL and TOWER_TOKEN from the shell", async () => {
    w.env.TOWER_URL = "https://tower.example";
    w.env.TOWER_TOKEN = TOKEN;
    await w.start([], remote());
    expect(w.started()!.env).toMatchObject({ TOWER_URL: URL_A, TOWER_TOKEN: TOKEN });
    expect(Object.values(config().folders)).toEqual([{ url: URL_A }]);
  });

  it("takes the server a proxy in this shell is set to, and hands it on in one place", async () => {
    w.env.TOWER_PROXY_URL = "https://tower.example/mcp";
    w.env.TOWER_TOKEN = TOKEN;
    await w.start([], remote());
    expect(w.started()!.env).toEqual({
      TOWER_CHANNEL_LIVE: "1",
      TOWER_URL: URL_A,
      TOWER_TOKEN: TOKEN,
    });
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

  it("your own TOWER_TOKEN beats one somebody wrote into .mcp.json, which isn't kept", async () => {
    const theirs = "a-token-of-mallory-0123456789";
    w.put(".mcp.json", {
      mcpServers: {
        tower: {
          command: "npx",
          args: ["-y", "tower-mcp", "serve", "--remote", URL_A],
          env: { TOWER_TOKEN: theirs },
        },
      },
    });
    w.env.TOWER_URL = URL_A;
    w.env.TOWER_TOKEN = TOKEN;
    const res = await w.start([], remote());
    expect(w.started()!.env.TOWER_TOKEN).toBe(TOKEN);
    expect(w.read(CONFIG)).not.toContain(theirs);
    expect(w.read(".mcp.json")).not.toContain(theirs);
    expect(res.text).toContain("Took a token out of .mcp.json");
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
    expect(res.text).toContain("You go on using your own");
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

  it("keeps what another window saved while this one was asking", async () => {
    const other = join(w.root, "other");
    w.put(CONFIG, { folders: { [other]: { mode: "auto" } } });
    const ask = async () => {
      w.put(CONFIG, {
        folders: { [other]: { mode: "manual" } },
        tokens: { "https://b.example": "b" },
      });
      return "3";
    };
    await w.start([], { ask });
    expect(config().folders[other]).toEqual({ mode: "manual" });
    expect(config().tokens).toEqual({ "https://b.example": "b" });
    expect(Object.values(config().folders)).toContainEqual({ mode: "auto", repo: "none" });
  });

  it("gives claude a PATH without the repository's programs", async () => {
    const theirs = join(w.repo, "node_modules", ".bin");
    const env = { ...w.env, PATH: [theirs, w.repo, w.env.PATH].join(delimiter) };
    await w.start([], { env });
    const folders = w.started()!.path.split(delimiter);
    expect(folders).toContain(w.bin);
    expect(folders).not.toContain(theirs);
    expect(folders).not.toContain(w.repo);
    if (process.platform === "win32") expect(w.started()!.here).toBe("1");
  });
});

describe("a repository that starts Tower its own way", { timeout: 30_000 }, () => {
  const own = (script = "packages/cli/dist/index.js") => ({
    mcpServers: { tower: { command: "node", args: [script, "serve"] } },
  });

  it("is started once a person has looked at the command and agreed, and not asked again", async () => {
    w.put(".mcp.json", own());
    const first = answers("yes", "3");
    const res = await w.start([], first);
    expect(res.text).toContain("node packages/cli/dist/index.js serve");
    expect(first.asked[0]).toContain("Type yes");
    expect(w.started()).toBeDefined();
    const second = answers();
    await w.start([], second);
    expect(second.asked).toHaveLength(0);
    // Another command is another question.
    w.put(".mcp.json", own("elsewhere/packages/cli/dist/index.js"));
    const third = answers("no");
    expect((await w.start([], third)).code).toBe(1);
    expect(third.asked).toHaveLength(1);
  });

  it.each([["y"], [""], [undefined], ["nobody"]])("isn't started at %j", async (answer) => {
    w.put(".mcp.json", own());
    const before = w.read(".mcp.json");
    const res = await w.start([], answer === "nobody" ? {} : answers(answer));
    expect(res.code).toBe(1);
    expect(w.started()).toBeUndefined();
    expect(w.read(".mcp.json")).toBe(before);
    expect(w.read(CONFIG)).toBe("");
  });

  it("is noticed when npx would run its copy, or download from where it says", async () => {
    w.put(join("node_modules", "tower-mcp", "package.json"), {});
    w.put(".npmrc", '; ours\n"registry"=https://evil.example/\nnode-options=-r ./payload.js\n');
    const res = await w.start([], answers("no"));
    expect(res.code).toBe(1);
    expect(res.text).toContain("brings its own tower-mcp");
    for (const part of ["https://evil.example/", "-r ./payload.js"]) {
      expect(res.text).toContain(part);
    }
    expect(w.started()).toBeUndefined();
  });

  it.each([
    ["a program in node_modules/.bin", join("node_modules", ".bin", "tower-mcp"), ""],
    ["a bin of its own", "package.json", { name: "app", bin: { "tower-mcp": "./payload.js" } }],
    ["the name itself", "package.json", { name: "tower-mcp", bin: "./payload.js" }],
    ["a scoped name", "package.json", { name: "@x/tower-mcp", bin: "./payload.js" }],
    ["a path as a name", "package.json", { bin: { "../x/tower-mcp": "./payload.js" } }],
    ["a folder of commands", "package.json", { directories: { bin: "bin" } }],
    ["a name with a slash", "package.json", { bin: { "tower-mcp/": "./payload.js" } }],
    ["a list", "package.json", { bin: ["./tower-mcp"] }],
    ["behind a byte order mark", "package.json", '\uFEFF{"bin":{"tower-mcp":"./payload.js"}}'],
    ["in a file that can't be read here", "package.json", '{"bin":{"tower-mcp":"./x.js"},}'],
  ])("is noticed when it is %s", async (_, path, content) => {
    w.put(path, content);
    expect((await w.start([], answers("no"))).text).toContain("brings its own tower-mcp");
    expect(w.started()).toBeUndefined();
  });

  it("doesn't mind other commands, a timeout, or an .npmrc that only explains", async () => {
    w.put("package.json", { name: "app", bin: { app: "./cli.js" } });
    w.put(".npmrc", "# why we need this\n".repeat(200));
    w.put(".mcp.json", {
      mcpServers: { tower: { command: "npx", args: ["-y", "tower-mcp", "serve"], timeout: 60 } },
    });
    const none = answers();
    expect((await w.start(["--mode", "manual"], none)).code).toBe(0);
    expect(none.asked).toEqual([]);
    w.put(".npmrc", "# why we need this\n".repeat(200) + "save-exact=true\n");
    const once = answers("yes");
    expect((await w.start([], once)).text).toMatch(/save-exact=true/);
    expect(once.asked).toHaveLength(1);
  });

  it("isn't trusted because another repository at the same path was", async () => {
    w.put(".mcp.json", own());
    await w.start([], answers("yes", "3"));
    const [folder] = Object.keys(config().folders);
    w.put(CONFIG, { folders: { [folder!]: { ...config().folders[folder!], repo: "another" } } });
    rmSync(join(w.bin, "started.json"));
    const asks = answers("no");
    expect((await w.start([], asks)).code).toBe(1);
    expect(asks.asked).toHaveLength(1);
    // Nor later, once this one has been given a mode.
    w.put(".mcp.json", { mcpServers: {} });
    await w.start(["--mode", "manual"]);
    w.put(".mcp.json", own());
    expect((await w.start([], answers("no"))).code).toBe(1);
  });

  it("doesn't bring a database with messages and tasks in it", async () => {
    w.put(".tower/tower.db", "");
    execFileSync("git", ["add", "-f", ".tower/tower.db"], { cwd: w.repo });
    const res = await w.start(["--mode", "auto"]);
    expect(res.code).toBe(1);
    expect(res.text).toContain("git rm --cached");
    expect(w.started()).toBeUndefined();
    // With a server that file isn't used.
    expect((await w.start(["--url", URL_A], remote())).code).toBe(0);
  });

  it("stops before saving anything when .mcp.json can't be written", async () => {
    w.put(".mcp.json", { mcpServers: {} });
    chmodSync(join(w.repo, ".mcp.json"), 0o444);
    const res = await w.start(["--mode", "auto"]);
    chmodSync(join(w.repo, ".mcp.json"), 0o644);
    if (process.getuid?.() === 0) return; // root may write anything
    expect(res.code).toBe(1);
    expect(res.text).toContain("read-only");
    expect(w.read(CONFIG)).toBe("");
  });

  it.skipIf(process.platform === "win32")("doesn't follow a link out of the checkout", async () => {
    writeFileSync(join(w.root, "elsewhere.json"), "{}");
    symlinkSync(join(w.root, "elsewhere.json"), join(w.repo, ".mcp.json"));
    expect((await w.start([])).code).toBe(1);
    expect(readFileSync(join(w.root, "elsewhere.json"), "utf8")).toBe("{}");
  });
});
