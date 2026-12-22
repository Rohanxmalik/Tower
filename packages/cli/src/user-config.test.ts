import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  folderSettings,
  readUserConfig,
  savedToken,
  updateUserConfig,
  withFolder,
} from "./user-config.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
let home: string;
let config: ReturnType<typeof chosen>;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tower-home-"));
  config = chosen();
});
afterEach(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));

const file = () => join(home, ".tower", "config.json");
const chosen = () => ({
  folders: { [join(home, "work")]: { mode: "auto" as const } },
  tokens: { "https://tower.example": "secret-of-bob" },
});
const put = (text: string) => {
  mkdirSync(join(home, ".tower"), { recursive: true });
  writeFileSync(file(), text);
};

describe("the file in the home folder", () => {
  it("is empty when there is none", () => {
    expect(readUserConfig(home)).toEqual({ config: { folders: {}, tokens: {} }, broken: false });
  });

  it("is written whole, keeping what it doesn't know", () => {
    put('{ "theme": "dark" }');
    updateUserConfig(home, (now) => ({ ...now, ...config }));
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({ theme: "dark", ...config });
    expect(readdirSync(join(home, ".tower"))).toEqual(["config.json"]);
  });

  it.skipIf(process.platform === "win32")("can be read by its owner only", () => {
    updateUserConfig(home, () => config);
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, ".tower")).mode & 0o777).toBe(0o700);
  });

  it.each(["{ not json", '{ "tokens": 4 }', '{ "folders": { "x": { "mode": "root" } } }'])(
    "says it is broken: %s",
    (text) => {
      put(text);
      expect(readUserConfig(home).broken).toBe(true);
    },
  );

  it("finds a folder however its path is written", () => {
    const dir = join(home, "work");
    expect(folderSettings(config, join(dir, "src", ".."))).toEqual({ mode: "auto" });
    expect(folderSettings(config, dir.toUpperCase(), "win32")).toEqual({ mode: "auto" });
    expect(folderSettings(config, dir.toUpperCase(), "linux")).toEqual({});
  });

  it("doesn't take one folder for another", () => {
    const mode = "bypass" as const;
    const odd = {
      tokens: {},
      folders: { ".": { mode }, "": { mode }, [join(home, "wor\u212A")]: { mode } },
    };
    expect(folderSettings(odd, process.cwd())).toEqual({});
    expect(folderSettings(odd, join(home, "work"), "win32")).toEqual({});
  });

  it("changes what the file says now, not what it said when it was first read", async () => {
    updateUserConfig(home, () => config);
    const work = join(home, "work");
    // Another window lowers the mode while this one is still asking its question.
    updateUserConfig(home, (now) => withFolder(now, work, { mode: "manual" }));
    updateUserConfig(home, (now) => withFolder(now, join(home, "other"), { mode: "auto" }));
    expect(readUserConfig(home).config.folders).toEqual({
      [work]: { mode: "manual" },
      [join(home, "other")]: { mode: "auto" },
    });
  });

  it("loses nothing when several windows write at once", async () => {
    const script = `
      import { updateUserConfig, withFolder } from ${JSON.stringify(new URL("./user-config.ts", import.meta.url).href)};
      const [home, name] = process.argv.slice(-2);
      for (let i = 0; i < 10; i++) {
        updateUserConfig(home, (now) => withFolder(now, home + "/" + name + i, { mode: "auto" }));
      }
    `;
    const writers = ["a", "b", "c"].map(
      (name) =>
        new Promise<number | null>((done) =>
          spawn(
            process.execPath,
            ["--import", "tsx", "--input-type=module", "-e", script, home, name],
            {
              cwd: root,
              stdio: "ignore",
            },
          ).on("close", done),
        ),
    );
    expect(await Promise.all(writers)).toEqual([0, 0, 0]);
    expect(Object.keys(readUserConfig(home).config.folders)).toHaveLength(30);
    expect(readdirSync(join(home, ".tower"))).toEqual(["config.json"]);
  }, 30_000);

  it("gets past a lock that a crash left behind, and leaves a broken file alone", () => {
    put("{}");
    const lock = `${file()}.lock`;
    writeFileSync(lock, "1");
    const past = new Date(Date.now() - 60_000);
    utimesSync(lock, past, past);
    expect(updateUserConfig(home, () => config)).toBe(true);
    // Or before somebody set the clock back.
    writeFileSync(lock, "1");
    const future = new Date(Date.now() + 3_600_000);
    utimesSync(lock, future, future);
    expect(updateUserConfig(home, () => ({ ...config, tokens: {} }))).toBe(true);
    put("{ not json");
    expect(updateUserConfig(home, () => config)).toBe(false);
    expect(readFileSync(file(), "utf8")).toBe("{ not json");
  });

  it("changes a folder in a copy, under the name it already has", () => {
    const next = withFolder(config, join(home, "WORK"), { url: "https://a.example/mcp" }, "win32");
    expect(next.folders).toEqual({
      [join(home, "work")]: { mode: "auto", url: "https://a.example/mcp" },
    });
    expect(config.folders[join(home, "work")]).toEqual({ mode: "auto" });
  });

  it("hands out the token saved for a server's address", () => {
    updateUserConfig(home, () => config);
    expect(savedToken("https://tower.example/mcp", { home })).toBe("secret-of-bob");
    expect(savedToken("https://tower.example", { env: { TOWER_HOME: home } })).toBe(
      "secret-of-bob",
    );
    expect(savedToken("https://other.example/mcp", { home })).toBeUndefined();
    expect(savedToken("not a url", { home })).toBeUndefined();
  });
});
