import { randomBytes } from "node:crypto";
import { parseMembers } from "@tower/server";
import type { Writer } from "./commands.js";

const TOKEN_BYTES = 24;

const HELP = [
  "Give each person on a shared Tower a token of their own, so nobody else can act as them:",
  "",
  "  tower token alice bob",
  "",
  "Use the names their agents go by: the part before the slash in alice/claude.",
];

/**
 * `tower token <name>...`: make tokens and say where each one goes. Prints and forgets.
 * They live in the server's environment, which survives hosts that wipe their disk.
 */
export function cmdToken(names: string[], opts: { url?: string }, out: Writer): number {
  if (names.length === 0) {
    HELP.forEach((line) => out(line));
    return 1;
  }
  const people = names.map((n) => n.toLowerCase());
  if (new Set(people).size < people.length) {
    out("Each name once, please.");
    return 1;
  }
  const entries = people.map((person) => ({
    person,
    token: randomBytes(TOKEN_BYTES).toString("base64url"),
  }));
  const line = entries.map((e) => `${e.person}:${e.token}`).join(",");
  try {
    parseMembers(line); // the server's own check, so what is printed is what it accepts
  } catch (err) {
    out(err instanceof Error ? err.message : String(err));
    return 1;
  }
  const url = opts.url ?? "<your Tower URL>";
  out("1. On the server, set TOWER_MEMBERS to this, then restart it. If it already has people");
  out("   in it, add this to the end after a comma:");
  out("");
  out(`     ${line}`);
  out("");
  out("2. Send each person their own command, somewhere private. It is their key:");
  out("");
  for (const { person, token } of entries) {
    out(`   ${person}`);
    out(`     npx -y tower-mcp start --url ${url} --token ${token}`);
  }
  out("");
  out("Tower keeps no copy of these. Lost one? Make a new one and replace it on the server.");
  return 0;
}
