import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dbPath, policyPath } from "./lib.js";
import { isWindowOpen, markOpen, wasWindowOpened } from "./open-windows.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tower-windows-"));
  mkdirSync(join(dir, ".git"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

/** More than any system hands out. */
const NOBODY = 2 ** 30;

describe("open windows", () => {
  it("are known by their marks, from anywhere in the checkout", () => {
    mkdirSync(join(dir, "src"));
    expect(isWindowOpen(dir)).toBe(false);
    const close = markOpen(join(dir, "src"));
    expect(isWindowOpen(dir)).toBe(true);
    expect(isWindowOpen(join(dir, "src"))).toBe(true);
    expect(existsSync(join(dir, ".tower", "windows", ".gitignore"))).toBe(true);
    close();
    close();
    expect(isWindowOpen(dir)).toBe(false);
  });

  it("don't count once their process is gone, and other files never do", () => {
    markOpen(dir, NOBODY);
    for (const name of ["server-", "server-x", "server-0", String(process.pid)]) {
      writeFileSync(join(dir, ".tower", "windows", name), "");
    }
    expect(isWindowOpen(dir)).toBe(false);
  });

  it("are remembered when they are closed again", () => {
    const before = Date.now();
    expect(wasWindowOpened(dir, before)).toBe(false);
    markOpen(dir)();
    expect(wasWindowOpened(dir, before)).toBe(true);
    expect(wasWindowOpened(dir, Date.now() + 1)).toBe(false);
  });

  it("can't be marked where .tower is no folder, and that hurts nobody", () => {
    writeFileSync(join(dir, ".tower"), "");
    markOpen(dir)();
    expect(isWindowOpen(dir)).toBe(false);
  });
});

describe("a separate working copy", () => {
  it("shares the store and the policy of the checkout it belongs to", () => {
    const copy = join(dir, ".tower", "worktrees", "task-1", "src");
    expect(dbPath(copy)).toBe(join(dir, ".tower", "tower.db"));
    expect(policyPath(copy)).toBe(join(dir, ".tower", "policy.yaml"));
    expect(dbPath(dir)).toBe(join(dir, ".tower", "tower.db"));
  });
});
