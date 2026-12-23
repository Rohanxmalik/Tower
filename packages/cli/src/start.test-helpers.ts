import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { cmdStart, type StartDeps } from "./start.js";

/** Stands in for Claude Code: writes down how it was started, or prints its version. */
const FAKE = `
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write((process.env.FAKE_VERSION || "2.1.355") + " (Claude Code)\\n");
} else {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("TOWER_")));
  const path = process.env.PATH;
  const here = process.env.NoDefaultCurrentDirectoryInExePath;
  fs.writeFileSync(__dirname + "/started.json", JSON.stringify({ args, env, path, here, cwd: process.cwd() }));
  process.exitCode = Number(process.env.FAKE_EXIT || 0);
}
`;

export interface World {
  root: string;
  home: string;
  repo: string;
  bin: string;
  /** Only what a test sets: nothing of this machine's Tower or Claude settings. */
  env: NodeJS.ProcessEnv;
  put: (path: string, content: string | object) => void;
  read: (path: string) => string;
  /** How the fake claude was started, or undefined. */
  started: () =>
    | {
        args: string[];
        env: Record<string, string>;
        path: string;
        /** Set when Windows is not to look for programs in the current folder. */
        here?: string;
        cwd: string;
      }
    | undefined;
  start: (
    argv: string[],
    deps?: Partial<StartDeps> & { cwd?: string },
  ) => Promise<{ code: number; text: string }>;
  remove: () => void;
}

const pathOf = (env: NodeJS.ProcessEnv): string =>
  env[Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH"] ?? "";

export function makeWorld(): World {
  const root = mkdtempSync(join(tmpdir(), "tower-start-"));
  const [home, repo, bin] = ["home", "repo", "bin dir"].map((name) => join(root, name)) as [
    string,
    string,
    string,
  ];
  for (const dir of [home, repo, bin]) mkdirSync(dir);
  execFileSync("git", ["init", "-q"], { cwd: repo, stdio: "ignore" });
  // Not whoever this computer belongs to.
  execFileSync("git", ["config", "user.email", "bob@example.com"], { cwd: repo });

  writeFileSync(join(bin, "fake.cjs"), FAKE);
  if (process.platform === "win32") {
    writeFileSync(join(bin, "claude.cmd"), `@"${process.execPath}" "%~dp0fake.cjs" %*\r\n`);
  } else {
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/fake.cjs" "$@"\n`,
    );
    chmodSync(join(bin, "claude"), 0o755);
  }

  const inherited = Object.entries(process.env).filter(
    ([k]) => !/^(TOWER_|CLAUDE|PATH$|NoDefault)/i.test(k),
  );
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(inherited),
    PATH: bin + delimiter + pathOf(process.env),
  };

  const at = (path: string) =>
    path.startsWith("~/") ? join(home, path.slice(2)) : join(repo, path);

  return {
    root,
    home,
    repo,
    bin,
    env,
    put: (path, content) => {
      mkdirSync(dirname(at(path)), { recursive: true });
      writeFileSync(at(path), typeof content === "string" ? content : JSON.stringify(content));
    },
    read: (path) => (existsSync(at(path)) ? readFileSync(at(path), "utf8") : ""),
    started: () => {
      const file = join(bin, "started.json");
      return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
    },
    start: async (argv, { cwd, ...deps } = {}) => {
      const lines: string[] = [];
      const code = await cmdStart(cwd ?? repo, argv, {
        out: (l) => lines.push(l),
        home,
        env,
        ...deps,
      });
      return { code, text: lines.join("\n") };
    },
    remove: () => rmSync(root, { recursive: true, force: true, maxRetries: 3 }),
  };
}
