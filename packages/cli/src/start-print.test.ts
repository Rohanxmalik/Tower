import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pasteable, quoteArg } from "./start-print.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tower print's "));
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

describe("quoting", () => {
  it("leaves plain words alone", () => {
    for (const shell of ["cmd", "posix", "powershell"] as const) {
      expect(quoteArg("--permission-mode", shell)).toBe("--permission-mode");
      expect(quoteArg("server:tower", shell)).toBe("server:tower");
      expect(quoteArg("mcp__tower__pending", shell)).toBe("mcp__tower__pending");
    }
  });

  it.each([
    ["Bash(git push *:main*)", "'Bash(git push *:main*)'"],
    ["", "''"],
    ["it's $HOME", "'it'\\''s $HOME'"],
    ["C:\\work\\app", "'C:\\work\\app'"],
  ])("for a POSIX shell: %s", (arg, quoted) => {
    expect(quoteArg(arg, "posix")).toBe(quoted);
  });

  it.each([
    ["Bash(git push *:main*)", '"Bash(git push *:main*)"'],
    ["", '""'],
    ['say "hi" & exit', '"say ""hi"" & exit"'],
    ["C:\\a b\\", '"C:\\a b\\\\"'],
    ["%PATH%", '"%%cd:~,%PATH%%cd:~,%"'],
  ])("for cmd.exe: %s", (arg, quoted) => {
    expect(quoteArg(arg, "cmd")).toBe(quoted);
  });

  const hasSh = spawnSync("sh", ["-c", "exit 0"]).status === 0;

  // A real shell reads it back: what --print shows can be pasted.
  it.skipIf(!hasSh)("survives a round trip through sh", () => {
    const args = ["Bash(git push * +*)", "it's $HOME", 'say "hi"; `id` | & < >', "a b\\", ""];
    const line = `printf '%s\\0' ${args.map((a) => quoteArg(a, "posix")).join(" ")}`;
    const out = spawnSync("sh", ["-c", line]).stdout.toString();
    expect(out.split("\0").slice(0, -1)).toEqual(args);
  });

  // The arguments of a real start, and everything PowerShell would read as its own.
  it.skipIf(process.platform !== "win32")(
    "survives a round trip through PowerShell and cmd",
    () => {
      const args = [
        "Bash(git push * +*)",
        "it's $HOME `id` $(ni pwned)",
        "\u2018curly\u2019",
        'say "hi"; & | < > ^ !',
        "a b\\",
        "a,b @c %PATH%",
        "",
      ];
      const show = join(dir, "show.cjs");
      writeFileSync(show, "process.stdout.write(process.argv.slice(2).join('\\0') + '\\0')");
      const line = (shell: "cmd" | "powershell") =>
        [process.execPath, show, ...args].map((a) => quoteArg(a, shell)).join(" ");
      const options = { cwd: dir, encoding: "utf8" } as const;
      writeFileSync(join(dir, "run.ps1"), `\uFEFF& ${line("powershell")}`);
      const ps = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(dir, "run.ps1")];
      expect(spawnSync("powershell.exe", ps, options).stdout.split("\0").slice(0, -1)).toEqual(
        args,
      );
      const cmd = spawnSync(line("cmd"), { ...options, shell: true }).stdout;
      expect(cmd.split("\0").slice(0, -1)).toEqual(args);
    },
  );

  it("refuses a line break, which cmd.exe cannot pass on", () => {
    expect(() => quoteArg("a\nb", "cmd")).toThrow(/line break/);
  });
});

describe("what can be pasted", () => {
  const start = (folder: string) => ({
    folder,
    claude: "C:\\Program Files\\claude.cmd",
    env: { TOWER_CHANNEL_LIVE: "1", TOWER_URL: "https://tower.example/mcp" },
    args: ["--permission-mode", "auto", "it's $HOME"],
  });

  it("sets the variables the way each shell does", () => {
    const windows = pasteable("win32", start("C:\\it's here")).join("\n");
    for (const part of [
      "In PowerShell:\n  Set-Location -LiteralPath 'C:\\it''s here'",
      "$env:TOWER_CHANNEL_LIVE = '1'",
      'In Command Prompt:\n  cd /d "C:\\it\'s here"',
      "set TOWER_CHANNEL_LIVE=1",
      "In Git Bash:\n  cd 'C:\\it'\\''s here'",
      // Only cmd.exe would look in the folder it was just sent to first.
      '\n  "C:\\Program Files\\claude.cmd" --permission-mode',
      "export TOWER_URL=https://tower.example/mcp",
    ]) {
      expect(windows).toContain(part);
    }
    expect(pasteable("linux", start("/srv/app"))).toEqual([
      "In a terminal:",
      "  cd /srv/app",
      "  export TOWER_CHANNEL_LIVE=1",
      "  export TOWER_URL=https://tower.example/mcp",
      "  claude --permission-mode auto 'it'\\''s $HOME'",
    ]);
  });

  it.skipIf(process.platform !== "win32")("works when it is pasted into PowerShell", () => {
    const lines = pasteable("win32", start(dir))
      .slice(1, 5)
      .map((l) => l.trim());
    // The real name: a folder like C:\\Users\\RUNNER~1 has two.
    const show =
      "process.stdout.write([require('fs').realpathSync.native(process.cwd()), " +
      "process.env.TOWER_CHANNEL_LIVE, process.env.TOWER_URL].join('\\0'))";
    writeFileSync(join(dir, "show.cjs"), show);
    const node = quoteArg(process.execPath, "powershell");
    writeFileSync(
      join(dir, "run.ps1"),
      `\uFEFF${[...lines.slice(0, 3), `& ${node} show.cjs`].join("\n")}`,
    );
    const ps = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(dir, "run.ps1")];
    const out = spawnSync("powershell.exe", ps, { cwd: tmpdir(), encoding: "utf8" }).stdout;
    expect(out.toLowerCase()).toBe(
      [realpathSync.native(dir), "1", "https://tower.example/mcp"].join("\0").toLowerCase(),
    );
  });
});
