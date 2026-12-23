import { describe, expect, it } from "vitest";
import { TOOL_SCHEMAS } from "@tower/shared";
import { claudeArgs } from "./start-claude.js";

/** The values that follow a flag, up to the next one. */
const after = (args: string[], flag: string): string[] => {
  const from = args.indexOf(flag);
  if (from < 0) return [];
  const rest = args.slice(from + 1);
  const to = rest.findIndex((a) => a.startsWith("--"));
  return to < 0 ? rest : rest.slice(0, to);
};

describe("the arguments for claude", () => {
  it.each([
    ["manual", "default"],
    ["accept-edits", "acceptEdits"],
    ["auto", "auto"],
    ["bypass", "bypassPermissions"],
  ] as const)("%s is --permission-mode %s", (mode, theirs) => {
    const args = claudeArgs(mode, undefined, []);
    expect(after(args, "--dangerously-load-development-channels")).toEqual(["server:tower"]);
    expect(after(args, "--permission-mode")).toEqual([theirs]);
    expect(args).not.toContain("--settings");
    expect(after(claudeArgs(mode, "rules.json", []), "--settings")).toEqual(["rules.json"]);
  });

  it("approves every Tower tool but the one for people", () => {
    const allowed = after(claudeArgs("manual", undefined, []), "--allowedTools");
    const tools = Object.keys(TOOL_SCHEMAS).filter((t) => t !== "resolve_approval");
    expect(allowed).toEqual(tools.map((t) => `mcp__tower__${t}`));
  });

  // --allowedTools takes any number of values, so a prompt right after it would be one.
  it("puts what came after -- last, behind an option that takes one value", () => {
    const args = claudeArgs("auto", "rules.json", ["fix the bug"]);
    expect(args.slice(-3)).toEqual(["--permission-mode", "auto", "fix the bug"]);
  });
});
