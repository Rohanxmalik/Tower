import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  folderSettings,
  readUserConfig,
  savedToken,
  withFolder,
  writeUserConfig,
} from "./user-config.js";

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
    writeUserConfig(home, { ...readUserConfig(home).config, ...config });
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({ theme: "dark", ...config });
    expect(readdirSync(join(home, ".tower"))).toEqual(["config.json"]);
  });

  it.skipIf(process.platform === "win32")("can be read by its owner only", () => {
    writeUserConfig(home, config);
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

  it("changes a folder in a copy, under the name it already has", () => {
    const next = withFolder(config, join(home, "WORK"), { url: "https://a.example/mcp" }, "win32");
    expect(next.folders).toEqual({
      [join(home, "work")]: { mode: "auto", url: "https://a.example/mcp" },
    });
    expect(config.folders[join(home, "work")]).toEqual({ mode: "auto" });
  });

  it("hands out the token saved for a server's address", () => {
    writeUserConfig(home, config);
    expect(savedToken("https://tower.example/mcp", { home })).toBe("secret-of-bob");
    expect(savedToken("https://tower.example", { env: { TOWER_HOME: home } })).toBe(
      "secret-of-bob",
    );
    expect(savedToken("https://other.example/mcp", { home })).toBeUndefined();
    expect(savedToken("not a url", { home })).toBeUndefined();
  });
});
