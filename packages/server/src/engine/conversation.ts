/**
 * Who is talking with whom, whose turn it is, and whether a message may wake anyone. Two
 * agents woken by each other's messages can talk for ever with nobody watching, so this is
 * what stops them. The budget belongs to the two who are talking: nothing an agent writes
 * in a message gets it a new one. No database here: everything it needs is passed in.
 */
import { parseAddress, type HeldReason } from "@tower/shared";
import { similarity, tokenize } from "./intent.js";

export const DEFAULT_TURNS = 6;
/** Silence after which two who were talking start afresh. */
export const IDLE_MS = 60 * 60_000;
/** The window the hourly limits look back over. */
export const HOUR_MS = 60 * 60_000;
export const TASKS_PER_HOUR = 30;
export const BROADCASTS_PER_HOUR = 20;
export const BROADCAST_TASKS_PER_HOUR = 30;
/** One person's messages in an hour, to anybody, as a multiple of the repo's turn limit. */
export const TOTAL_PER_TURN_LIMIT = 10;
/** The most since a person last stepped in, however slowly it goes: tasks two have given
 * each other, and one person's messages as a multiple of the turn limit. The hourly limits
 * only slow a loop down. */
export const TASKS_UNWATCHED = 200;
export const UNWATCHED_PER_TURN_LIMIT = 50;
/** This many messages from one speaker, all saying the same, pause a conversation. */
export const REPEATS = 3;
const REPEAT_SCORE = 0.8;
const EVERYONE = "*";

/** A name can't be allowed to look like two. */
const part = (name: string): string => name.replaceAll("|", "%7C");

/** The key of a conversation: two persons in either order, or one person's broadcasts. */
export function pairKey(from: string, to: string): string {
  const pair = to === EVERYONE ? [part(from), EVERYONE] : [part(from), part(to)].sort();
  return pair.join("|");
}

export const personsIn = (key: string): string[] =>
  key
    .split("|")
    .filter((p) => p !== EVERYONE)
    .map((p) => p.replaceAll("%7C", "|"));

export const isBroadcast = (key: string): boolean => key.endsWith(`|${EVERYONE}`);

/** Are both sides of this conversation one person's own agents? */
export function isOwn(key: string): boolean {
  const [a, b] = key.split("|");
  return a === b;
}

export interface Speaker {
  agentId: string;
  person: string;
  sessionId?: string | null | undefined;
}

/**
 * Who is speaking in a conversation. Between two people, the person, whichever agent or
 * window they use. Among one person's own, the window: `null` when it doesn't say which,
 * and then it can't be taken for the one that spoke last.
 */
export function speakerIn(key: string, { agentId, person, sessionId }: Speaker): string | null {
  if (!isOwn(key)) return person;
  const address = parseAddress(agentId) ? agentId.toLowerCase() : agentId;
  return sessionId ? `${address}#${sessionId}` : null;
}

export interface TurnState {
  /** Turns agents have taken since a person last stepped in. */
  turns: number;
  lastSpeaker: string | null;
  needsHuman: HeldReason | null;
}

export const NO_TURNS: TurnState = { turns: 0, lastSpeaker: null, needsHuman: null };

/** A turn is a change of speaker. */
export function takeTurn<T extends TurnState>(state: T, speaker: string | null): T {
  const same = speaker !== null && state.lastSpeaker === speaker;
  return { ...state, turns: state.turns + (same ? 0 : 1), lastSpeaker: speaker };
}

/** One limit, and how much of it is used up already. */
export interface Count {
  used: number;
  max: number;
}

export const isUsedUp = (counts: Count[]): boolean => counts.some((c) => c.used >= c.max);

const FACTS = /\d+(?:\.\d+)*|[\w.-]*\/[\w./-]+|\b[\w-]+\.[a-z][a-z0-9]{0,4}\b/gi;

/** The numbers, paths and file names in a text. */
const facts = (text: string): string =>
  (text.toLowerCase().match(FACTS) ?? [])
    .map((f) => f.replace(/\.$/, ""))
    .sort()
    .join(" ");

/** "Finished step 1 of 5" and "step 2 of 5" read alike, and are progress. */
function alike(a: string, b: string): boolean {
  if (facts(a) !== facts(b)) return false;
  if (tokenize(a).size > 0 && tokenize(b).size > 0) return similarity(a, b) >= REPEAT_SCORE;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function isRepeating(texts: string[]): boolean {
  return (
    texts.length >= REPEATS && texts.every((a, i) => texts.slice(i + 1).every((b) => alike(a, b)))
  );
}

const WHY: Record<HeldReason, string> = {
  limit: "you have reached the limit of what agents may send with nobody checking",
  repeating: "the last few messages in this conversation say the same thing",
  stopped: "a person stopped this conversation",
};

export const heldWarning = (reason: HeldReason): string =>
  `Held: ${WHY[reason]}. A person has to continue it on the board before this arrives. ` +
  `Stop here and don't send it again.`;
