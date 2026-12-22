import type { Request, Response } from "express";
import { createHash, timingSafeEqual } from "node:crypto";

/** Someone with a token of their own. */
export interface Member {
  person: string;
  token: string;
}

export interface AuthConfig {
  /** The team's shared token. It proves membership, not who you are. */
  token?: string | undefined;
  members?: Member[] | undefined;
}

/** Who a request comes from. No `person` means nobody in particular: the shared token, or
 * a local server that uses none. */
export interface Caller {
  person?: string;
}

const MIN_TOKEN_LENGTH = 16;
/** Shorter than the tokens Tower makes, so one written where the name goes is noticed. */
const MAX_NAME_LENGTH = 30;
/** What a bearer token may hold. A separator that isn't a comma is not in here: it would
 * otherwise turn everyone after the first into part of one long token. */
const TOKEN = /^[A-Za-z0-9._~+/=-]+$/;
/** Names Tower speaks under itself. */
const RESERVED = ["board", "tower"];

/**
 * Read `TOWER_MEMBERS`: `alice:<token>,bob:<token>`. Throws on anything doubtful, because
 * an entry skipped in silence is a person who believes nobody else can act as them.
 * Errors say which entry is wrong by its number and repeat no part of it. They end up in a
 * host's log, and what stands where the name should be may be the token.
 */
export function parseMembers(value: string | undefined, sharedToken?: string): Member[] {
  const members: Member[] = [];
  const entries = (value ?? "").split(",").filter((e) => e.trim() !== "");
  for (const [i, entry] of entries.entries()) {
    const colon = entry.indexOf(":");
    const person = entry.slice(0, Math.max(colon, 0)).trim().toLowerCase();
    const token = entry.slice(colon + 1).trim();
    const fail = (problem: string): never => {
      throw new Error(
        `TOWER_MEMBERS: entry ${i + 1} ${problem}. ` +
          `It should look like alice:<token>,bob:<token>. "tower token alice bob" makes one.`,
      );
    };
    if (colon < 1 || !/^[a-z0-9._-]+$/.test(person)) {
      fail(`needs a name without spaces, a colon, then a token`);
    }
    if (person.length > MAX_NAME_LENGTH) {
      fail(`has a name over ${MAX_NAME_LENGTH} characters. Is the token in its place`);
    }
    if (RESERVED.includes(person)) fail(`uses a name that Tower keeps for itself`);
    if (token.length < MIN_TOKEN_LENGTH) {
      fail(`has a token shorter than ${MIN_TOKEN_LENGTH} characters`);
    }
    if (person.length > token.length) fail(`has a name longer than its token. Are they swapped`);
    if (!TOKEN.test(token)) {
      fail(`has a token with a character that can't be in one. Separate people with commas`);
    }
    if (token === sharedToken) fail(`has the same token as TOWER_TOKEN`);
    if (members.some((m) => m.token === token)) fail(`has the same token as another entry`);
    members.push({ person, token });
  }
  return members;
}

/** Compared as digests: equal length whatever was sent, so timing gives nothing away. */
const digest = (value: string): Buffer => createHash("sha256").update(value).digest();
const same = (a: string, b: string): boolean => timingSafeEqual(digest(a), digest(b));

export function authenticate(
  header: string | undefined,
  { token, members = [] }: AuthConfig,
): ({ ok: true } & Caller) | { ok: false } {
  const sent = /^Bearer (.+)$/.exec(header ?? "")?.[1];
  if (!sent) return { ok: false };
  // Look at every one, so how long it takes doesn't say how far down the list it was.
  const matches = members.filter((m) => same(sent, m.token));
  const shared = token !== undefined && same(sent, token);
  if (matches[0]) return { ok: true, person: matches[0].person };
  return shared ? { ok: true } : { ok: false };
}

/**
 * DNS-rebinding guard: a malicious website can point its own domain at 127.0.0.1 and
 * drive a token-less local Tower from the victim's browser. When no token is configured,
 * only accept requests whose Host header is a local name.
 */
function isLocalHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.replace(/:\d+$/, "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

/**
 * Brute-force guard: after MAX_AUTH_FAILURES failed auth attempts from one IP within
 * WINDOW_MS, refuse all its requests (429) until the window resets. Correct tokens never
 * accumulate failures, so legitimate teammates are unaffected.
 */
const MAX_AUTH_FAILURES = 10;
export const AUTH_WINDOW_MS = 60_000;
/** Hard cap on tracked IPs — an attacker rotating addresses can't grow the map forever. */
export const MAX_TRACKED_IPS = 10_000;

export class AuthThrottle {
  private readonly failures = new Map<string, { count: number; resetAt: number }>();

  private entry(ip: string): { count: number; resetAt: number } | undefined {
    const e = this.failures.get(ip);
    if (e && e.resetAt <= Date.now()) {
      this.failures.delete(ip);
      return undefined;
    }
    return e;
  }

  isLocked(ip: string): boolean {
    const e = this.entry(ip);
    return e !== undefined && e.count >= MAX_AUTH_FAILURES;
  }

  recordFailure(ip: string): void {
    const e = this.entry(ip);
    if (e) {
      this.failures.set(ip, { count: e.count + 1, resetAt: e.resetAt });
    } else {
      this.failures.set(ip, { count: 1, resetAt: Date.now() + AUTH_WINDOW_MS });
    }
  }

  /** Periodic cleanup: entries expire lazily on access, but an IP never seen again
   * would linger — sweep drops them, and the cap bounds worst-case memory. */
  sweep(): void {
    const now = Date.now();
    for (const [ip, e] of this.failures) if (e.resetAt <= now) this.failures.delete(ip);
    if (this.failures.size > MAX_TRACKED_IPS) this.failures.clear();
  }
}

/**
 * The gate in front of everything that carries data: a bearer token, with a brute-force
 * lockout, or in token-less local mode the DNS-rebinding guard. Answers the request itself
 * and returns `null` when it must not go on.
 */
export function createAuthorizer(config: AuthConfig, throttle: AuthThrottle) {
  const needsToken = Boolean(config.token) || Boolean(config.members?.length);
  return (req: Request, res: Response): Caller | null => {
    if (!needsToken) {
      if (isLocalHost(req.header("host"))) return {};
      // Token-less mode is for local use only; block DNS-rebinding from browsers.
      res.status(403).json({ error: "host not allowed without a token — set TOWER_TOKEN" });
      return null;
    }
    const header = req.header("authorization");
    const result = authenticate(header, config);
    // A valid token always wins — teammates behind a NAT/proxy must never be
    // locked out by someone else's failed attempts on the shared address.
    if (result.ok) return result.person ? { person: result.person } : {};
    const ip = req.ip ?? req.socket.remoteAddress ?? "unknown";
    if (throttle.isLocked(ip)) {
      res.status(429).json({ error: "too many failed auth attempts — try again later" });
      return null;
    }
    // Only a *present but wrong* token counts as a brute-force attempt. A missing
    // header is just "not signed in yet" — the board polls before a token is entered,
    // and those requests must not lock out the IP (which is shared by the whole team).
    if (header) throttle.recordFailure(ip);
    res.status(401).json({ error: "unauthorized" });
    return null;
  };
}
