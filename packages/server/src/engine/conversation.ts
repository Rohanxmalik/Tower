/**
 * Which conversation a message belongs to, whose turn it is, and whether it may wake
 * anyone. Two agents woken by each other's messages can talk for ever with nobody watching,
 * so this is what stops them. No database here: everything it needs is passed in.
 */
import { isAddressedTo, type HeldReason, type MessageKind } from "@tower/shared";
import { similarity, tokenize } from "./intent.js";

export const DEFAULT_TURNS = 6;
/** Silence after which the next message starts a new conversation. */
export const RECENT_MS = 10 * 60_000;
/** A paused one is waiting for a person, who may take longer. */
export const PAUSED_RECENT_MS = 60 * 60_000;
/** This many messages from one speaker, all saying the same, pause a thread. */
export const REPEATS = 3;
const REPEAT_SCORE = 0.8;

/** One party, however it is named: `bob` and `bob/claude` are. `*` is not a speaker. */
export const sameParty = (a: string, b: string): boolean =>
  isAddressedTo(a, b) || isAddressedTo(b, a);

interface Sent {
  fromAgentId: string;
  toAgentId: string;
}

const names = (to: string, who: string): boolean => to !== "*" && sameParty(to, who);

/** May a reply from `from` to `to` go into the thread of `parent`? */
export function sameTwo(parent: Sent, from: string, to: string): boolean {
  if (parent.toAgentId === "*") return true;
  if (to === "*") return false;
  return (
    (sameParty(parent.fromAgentId, from) && sameParty(parent.toAgentId, to)) ||
    (sameParty(parent.fromAgentId, to) && sameParty(parent.toAgentId, from))
  );
}

/** A recent message, and how its thread stands. */
export interface RecentMessage extends Sent {
  threadId: string;
  kind: MessageKind;
  createdAt: number;
  /** Who took it, when it is a task. */
  assignee: string | null;
  paused: boolean;
  /** A person has said something in the thread. */
  hasHuman: boolean;
}

/** A broadcast is to everyone, so it is part of what any two say to each other. Without
 * that, one side broadcasting would never be counted against the other's answers. */
function between(m: Sent, from: string, to: string): boolean {
  if (to === "*") return m.toAgentId === "*" || names(m.toAgentId, from);
  const toward = (other: string): boolean => m.toAgentId === "*" || names(m.toAgentId, other);
  return (
    (sameParty(m.fromAgentId, from) && toward(to)) || (sameParty(m.fromAgentId, to) && toward(from))
  );
}

/** Did the one now handing out work get work from the other side of this? */
function rolesFlipped(m: RecentMessage, from: string, to: string): boolean {
  if (m.kind !== "task" || sameParty(m.fromAgentId, from)) return false;
  if (to !== "*" && !sameParty(m.fromAgentId, to)) return false;
  if (names(m.toAgentId, from)) return true;
  return m.assignee !== null && sameParty(m.assignee, from);
}

/**
 * The thread a message without a usable `replyTo` carries on, if any. `recent` is newest
 * first. A task only carries one on when roles have flipped: one agent handing another
 * several jobs in a row is work, not chat.
 */
export function pickThread(
  recent: RecentMessage[],
  msg: Sent & { kind: MessageKind },
  now: number,
): string | undefined {
  const newest = new Map<string, number>();
  for (const m of recent) if (!newest.has(m.threadId)) newest.set(m.threadId, m.createdAt);
  const joinable = (m: RecentMessage): boolean => {
    const age = now - newest.get(m.threadId)!;
    return m.paused ? age <= PAUSED_RECENT_MS : !m.hasHuman && age <= RECENT_MS;
  };
  const carriesOn = msg.kind === "task" ? rolesFlipped : between;
  return recent.find((m) => joinable(m) && carriesOn(m, msg.fromAgentId, msg.toAgentId))?.threadId;
}

export interface TurnState {
  /** Turns agents have taken since a person last spoke. */
  turns: number;
  lastSpeaker: string | null;
  needsHuman: HeldReason | null;
}

export const NO_TURNS: TurnState = { turns: 0, lastSpeaker: null, needsHuman: null };

/** A turn is a change of speaker. */
export function takeTurn<T extends TurnState>(state: T, speaker: string): T {
  const same = state.lastSpeaker !== null && sameParty(state.lastSpeaker, speaker);
  return { ...state, turns: state.turns + (same ? 0 : 1), lastSpeaker: speaker };
}

/** Why this agent's message must wait for a person, if it must. */
export function whyHeld(
  state: TurnState,
  speaker: string,
  limit: number,
  repeating: boolean,
): HeldReason | undefined {
  if (state.needsHuman) return state.needsHuman;
  if (repeating) return "repeating";
  return takeTurn(state, speaker).turns > limit ? "limit" : undefined;
}

function alike(a: string, b: string): boolean {
  if (tokenize(a).size > 0 && tokenize(b).size > 0) return similarity(a, b) >= REPEAT_SCORE;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function isRepeating(texts: string[]): boolean {
  return (
    texts.length >= REPEATS && texts.every((a, i) => texts.slice(i + 1).every((b) => alike(a, b)))
  );
}

const WHY: Record<HeldReason, string> = {
  limit: "this conversation has reached its limit of replies with nobody checking",
  repeating: "the last few messages in this conversation say the same thing",
  stopped: "a person stopped this conversation",
};

export const heldWarning = (reason: HeldReason): string =>
  `Held: ${WHY[reason]}. A person has to continue it on the board before this arrives. ` +
  `Stop here and don't send it again.`;
