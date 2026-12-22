import { describe, expect, it } from "vitest";
import { authenticate, parseMembers } from "./auth.js";

const A = "alice-token-0123456789";
const B = "bob-token-0123456789ab";
/** As `tower token` makes them. */
const MADE = "Zk3vQ9".repeat(5) + "aB";

describe("parseMembers", () => {
  it("reads one token per person", () => {
    expect(parseMembers(` Alice:${A}, bob:${B} ,`)).toEqual([
      { person: "alice", token: A },
      { person: "bob", token: B },
    ]);
    expect(parseMembers(undefined)).toEqual([]);
    expect(parseMembers("  ")).toEqual([]);
  });

  it("lets one person have two, so a token can be changed without locking them out", () => {
    expect(parseMembers(`bob:${A},bob:${B}`)).toHaveLength(2);
  });

  it.each([
    ["a missing colon", `alice${A}`],
    ["a repeated token", `alice:${A},bob:${A}`],
    ["one under 16 characters", "alice:short-token"],
    ["a name that can't be an address", `alice smith:${A}`],
    ["a name Tower uses itself", `board:${A}`],
    ["no name", `:${A}`],
    ["a space inside the token", "alice:0123456789 0123456789"],
    ["name and token the wrong way round", `${MADE}:alice-the-first-of-many`],
    ["a short token the wrong way round", `${A}:alice-from-sales`],
    ["a name as long as a token", `${"0123456789".repeat(4)}:${A}`],
    ["people separated by a semicolon", `alice:${A};bob:${B}`],
    ["people separated by a bar", `alice:${A}|bob:${B}`],
    ["quotes left around the token", `alice:"${A}"`],
  ])("refuses %s, and doesn't print the token", (_what, value) => {
    let message = "";
    try {
      parseMembers(value);
    } catch (err) {
      message = String(err);
    }
    expect(message).toContain("TOWER_MEMBERS");
    for (const secret of [A, B, MADE.toLowerCase(), MADE, "short-token", "0123456789"])
      expect(message).not.toContain(secret);
  });

  it("refuses the shared token as a person's own", () => {
    expect(() => parseMembers(`alice:${A}`, A)).toThrow(/entry 1.*TOWER_TOKEN/);
  });
});

describe("authenticate", () => {
  const members = parseMembers(`alice:${A},bob:${B}`);

  it("says who a token belongs to", () => {
    expect(authenticate(`Bearer ${A}`, { members })).toEqual({ ok: true, person: "alice" });
    expect(authenticate(`Bearer ${B}`, { members, token: "shared" })).toEqual({
      ok: true,
      person: "bob",
    });
  });

  it("knows the shared token, which belongs to nobody in particular", () => {
    expect(authenticate("Bearer shared", { members, token: "shared" })).toEqual({ ok: true });
  });

  it("refuses everything else", () => {
    for (const header of [undefined, "", A, `Bearer ${A}x`, "Bearer ", "Basic abc"]) {
      expect(authenticate(header, { members, token: "shared" })).toEqual({ ok: false });
    }
    // Without a shared token, an empty one must not match "nothing configured".
    expect(authenticate("Bearer undefined", { members })).toEqual({ ok: false });
  });
});
