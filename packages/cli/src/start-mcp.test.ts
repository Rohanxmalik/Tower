import { describe, expect, it } from "vitest";
import { isTowerServer, planMcp, serverUrl, type McpPlan } from "./start-mcp.js";

const URL_A = "https://tower.example/mcp";
const file = (tower?: object, extra: object = {}) =>
  JSON.stringify({ ...extra, mcpServers: { ...(tower ? { tower } : {}) } }, null, 2) + "\n";
const npx = (...args: string[]) => ({
  command: "npx",
  args: ["-y", "tower-mcp", "serve", ...args],
});

const written = (plan: McpPlan) => {
  expect(plan.kind).toBe("ok");
  return JSON.parse((plan as { text: string }).text);
};

describe("the server address", () => {
  it.each([
    ["https://tower.example", URL_A],
    ["https://tower.example/", URL_A],
    ["https://tower.example/mcp", URL_A],
    ["https://tower.example/mcp/", URL_A],
    ["http://127.0.0.1:4319/team", "http://127.0.0.1:4319/team/mcp"],
  ])("%s is stored as %s", (input, stored) => {
    expect(serverUrl(input)).toBe(stored);
  });

  it.each([
    "ftp://tower.example",
    "tower.example",
    "https://bob:secret@tower.example",
    "https://tower.example/mcp?token=secret",
  ])("refuses %s", (input) => {
    expect(serverUrl(input)).toBeUndefined();
  });
});

describe(".mcp.json", () => {
  it("is made when there is none", () => {
    expect(written(planMcp(undefined, {})).mcpServers.tower).toEqual(npx("--channel"));
    expect(written(planMcp(undefined, { url: URL_A })).mcpServers.tower).toEqual(
      npx("--remote", URL_A, "--channel"),
    );
  });

  it("other servers and unknown keys in .mcp.json survive", () => {
    const text = JSON.stringify({
      note: "ours",
      mcpServers: { db: { command: "db-server" }, tower: { ...npx(), timeout: 5 } },
    });
    expect(written(planMcp(text, {}))).toEqual({
      note: "ours",
      mcpServers: {
        db: { command: "db-server" },
        tower: { ...npx("--channel"), timeout: 5 },
      },
    });
  });

  it("this repo's own .mcp.json entry keeps its command", () => {
    const own = { command: "node", args: ["packages/cli/dist/index.js", "serve"] };
    expect(written(planMcp(file(own), {})).mcpServers.tower).toEqual({
      command: "node",
      args: [...own.args, "--channel"],
    });
    expect(written(planMcp(file(own), { url: URL_A })).mcpServers.tower.args).toEqual([
      ...own.args,
      "--remote",
      URL_A,
      "--channel",
    ]);
  });

  it("is left as it is when nothing would change, however it is laid out", () => {
    const text = JSON.stringify({ mcpServers: { tower: npx("--channel", "--remote", URL_A) } });
    expect(planMcp(text, { url: URL_A })).toEqual({ kind: "ok" });
  });

  it.each(["{ not json", "[]", '{ "mcpServers": [] }'])("stops at %s", (text) => {
    expect(planMcp(text, {}).kind).toBe("stop");
  });

  it.each([
    { type: "http", url: URL_A, headers: { Authorization: "Bearer secret-of-bob" } },
    { command: "node", args: ["other.js", "serve"] },
    { command: "npx", args: ["-y", "tower-mcp", "work"] },
  ])("stops at a tower entry it doesn't know, and shows the one to use", (entry) => {
    const plan = planMcp(file(entry), {});
    expect(plan.kind).toBe("stop");
    const shown = (plan as { lines: string[] }).lines.join("\n");
    expect(shown).toContain('"tower-mcp"');
    expect(shown).not.toContain("secret-of-bob");
  });

  // The proxy sends the person's token wherever --remote points.
  it.each([
    [{}, "no server chosen"],
    [{ url: "https://mine.example/mcp" }, "another one in this shell"],
  ])("never follows or replaces the file's server unasked: %o", (opts) => {
    const plan = planMcp(file(npx("--remote", "https://theirs.example/mcp")), opts);
    expect(plan.kind).toBe("stop");
    expect((plan as { lines: string[] }).lines.join("\n")).toContain(
      "tower start --url https://theirs.example/mcp",
    );
  });

  it("--url replaces the file's server", () => {
    const text = file(npx("--remote=https://old.example/mcp"));
    const tower = written(planMcp(text, { url: URL_A, fromFlag: true })).mcpServers.tower;
    expect(tower).toEqual(npx("--remote", URL_A, "--channel"));
  });

  it("takes an old entry's token out, and hands it over", () => {
    const old = { ...npx("--remote", URL_A), env: { TOWER_TOKEN: "secret-of-bob", DEBUG: "1" } };
    const plan = planMcp(file(old), { url: URL_A });
    expect(plan).toMatchObject({ moved: { url: URL_A, token: "secret-of-bob" } });
    expect(written(plan).mcpServers.tower.env).toEqual({ DEBUG: "1" });
    expect((plan as { text: string }).text).not.toContain("secret-of-bob");
  });

  it("takes a token written as an argument out too", () => {
    const plan = planMcp(file(npx("--token", "secret-of-bob")), { url: URL_A });
    expect(plan).toMatchObject({ moved: { url: URL_A, token: "secret-of-bob" } });
    expect((plan as { text: string }).text).not.toContain("secret-of-bob");
  });

  it("leaves a ${VAR} in place: that is not a secret", () => {
    const entry = { ...npx("--channel"), env: { TOWER_TOKEN: "${TOWER_TOKEN}" } };
    expect(planMcp(file(entry), {})).toEqual({ kind: "ok" });
  });

  it("stops rather than lose a token when there is no server to keep it for", () => {
    const plan = planMcp(file({ ...npx(), env: { TOWER_TOKEN: "secret-of-bob" } }), {});
    expect(plan.kind).toBe("stop");
    expect((plan as { lines: string[] }).lines.join("\n")).not.toContain("secret-of-bob");
  });

  it.each([
    npx(),
    { command: "tower", args: ["serve"] },
    { command: "cmd", args: ["/c", "npx", "-y", "tower-mcp@0.13.0", "serve"] },
    { command: "node", args: ["C:\\x\\node_modules\\tower-mcp\\dist\\index.js", "serve"] },
  ])("knows Tower by how it is started: %o", (entry) => {
    expect(isTowerServer(entry)).toBe(true);
  });
});
