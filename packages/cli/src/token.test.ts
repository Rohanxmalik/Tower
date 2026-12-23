import { describe, expect, it } from "vitest";
import { parseMembers } from "@tower/server";
import { cmdToken } from "./token.js";

const run = (names: string[], url?: string) => {
  const lines: string[] = [];
  const code = cmdToken(names, url ? { url } : {}, (l) => lines.push(l));
  return { code, text: lines.join("\n") };
};
const entries = (text: string) => parseMembers(/^\s*(\S+:\S+)$/m.exec(text)![1]);

describe("tower token", () => {
  it("prints a different token each, in the form the server reads", () => {
    const { code, text } = run(["Alice", "bob"], "https://tower.example/mcp");
    expect(code).toBe(0);
    const members = entries(text);
    expect(members.map((m) => m.person)).toEqual(["alice", "bob"]);
    expect(new Set(members.map((m) => m.token)).size).toBe(2);
    for (const { token } of members) {
      expect(token.length).toBeGreaterThanOrEqual(32);
      expect(text).toContain(
        `npx -y tower-mcp start --url https://tower.example/mcp --token ${token}`,
      );
    }
  });

  it("never prints the same token twice", () => {
    expect(entries(run(["bob"]).text)[0]!.token).not.toBe(entries(run(["bob"]).text)[0]!.token);
  });

  it("explains itself without names, or with one that can't be used", () => {
    expect(run([])).toMatchObject({ code: 1 });
    expect(run([]).text).toContain("tower token alice bob");
    expect(run(["alice smith"])).toMatchObject({ code: 1 });
    expect(run(["bob", "Bob"])).toMatchObject({ code: 1 });
  });
});
