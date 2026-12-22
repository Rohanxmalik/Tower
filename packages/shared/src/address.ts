/**
 * Stable agent addresses: `<person>/<runner>`, e.g. `bob/claude`. A person is whoever
 * you delegate to, a runner is which of their agents. Ids that don't have this shape
 * predate 0.13 and stay opaque: matched exactly, never split.
 */

export interface Address {
  person: string;
  runner: string;
}

/** Who is acting. Session and label narrow an agent down when it runs more than once. */
export interface Actor {
  agentId: string;
  sessionId?: string | undefined;
  label?: string | undefined;
}

const ADDRESS = /^([a-z0-9._-]+)\/([a-z0-9._-]+)$/i;
const RUNNERS = ["claude", "codex", "cursor"] as const;

/** `null` means an old free-form id. */
export function parseAddress(id: string): Address | null {
  const match = ADDRESS.exec(id);
  if (!match) return null;
  return { person: match[1]!.toLowerCase(), runner: match[2]!.toLowerCase() };
}

/** Whose agent this is: `bob`, `bob/claude` and `Bob/Codex` are all bob. A free-form id
 * stands for itself. */
export function personOf(agentId: string): string {
  return parseAddress(agentId)?.person ?? agentId.toLowerCase();
}

/** One side of an address. A result with no letter or digit (a name in another script
 * turns into all dashes) is `null`, so different people can't collapse into one. */
function slug(value: string): string | null {
  const out = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-");
  return /[a-z0-9]/.test(out) ? out : null;
}

export function personFromEmail(email: string): string | null {
  const local = email.split("@")[0] ?? "";
  // GitHub's private address is `<digits>+<login>`, so that prefix goes before any tag.
  const name = local.replace(/^\d+\+/, "").split("+")[0] ?? "";
  return slug(name);
}

export function runnerFromClient(name?: string): string {
  const lower = (name ?? "").toLowerCase();
  return RUNNERS.find((r) => lower.includes(r)) ?? slug(lower) ?? "agent";
}

export function resolveIdentity(input: {
  towerAgent?: string;
  towerUser?: string;
  email?: string;
  gitName?: string;
  runner: string;
}): { agentId: string; legacyId?: string } {
  // An explicit id is someone's deliberate choice: don't rewrite it.
  if (input.towerAgent) return { agentId: input.towerAgent };
  const person =
    slug(input.towerUser ?? "") ??
    personFromEmail(input.email ?? "") ??
    slug(input.gitName ?? "") ??
    "dev";
  const agentId = `${person}/${slug(input.runner) ?? "agent"}`;
  return input.gitName ? { agentId, legacyId: input.gitName } : { agentId };
}

/** Would a message or task sent `to` reach `me`? A bare person reaches all their agents. */
export function isAddressedTo(to: string, me: string, legacyId?: string): boolean {
  if (to === "*" || to === me || (legacyId !== undefined && to === legacyId)) return true;
  const mine = parseAddress(me);
  if (!mine) return false;
  const target = to.toLowerCase();
  return target === me.toLowerCase() || target === mine.person;
}

function sameAgent(a: string, b: string): boolean {
  if (parseAddress(a) && parseAddress(b)) return a.toLowerCase() === b.toLowerCase();
  return a === b;
}

/** Unknown on either side counts as a match: older clients send neither. */
function compatible(a?: string, b?: string): boolean {
  return !a || !b || a === b;
}

/** 0.12 hooks called themselves `claude-<first 8 of the session id>`. */
function isOldHookOf(hook: Actor, other: Actor): boolean {
  return !!other.sessionId && hook.agentId === `claude-${other.sessionId.slice(0, 8)}`;
}

/** The git hooks commit for a person, whichever of their agents made the edit. */
function commitsFor(git: Actor, other: Actor): boolean {
  const committer = parseAddress(git.agentId);
  return committer?.runner === "git" && committer.person === parseAddress(other.agentId)?.person;
}

export function sameActor(a: Actor, b: Actor): boolean {
  if (isOldHookOf(a, b) || isOldHookOf(b, a)) return true;
  if (commitsFor(a, b) || commitsFor(b, a)) return true;
  return (
    sameAgent(a.agentId, b.agentId) &&
    compatible(a.sessionId, b.sessionId) &&
    compatible(a.label, b.label)
  );
}
