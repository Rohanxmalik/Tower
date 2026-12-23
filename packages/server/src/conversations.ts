import {
  normalizeRepoUrl,
  parseAddress,
  personOf,
  resolveRepoKey,
  type HeldReason,
  type MessageOrigin,
  type SendMessageInput,
} from "@tower/shared";
import { randomUUID } from "node:crypto";
import {
  BROADCASTS_PER_HOUR,
  BROADCAST_TASKS_PER_HOUR,
  DEFAULT_TURNS,
  HOUR_MS,
  IDLE_MS,
  NO_TURNS,
  REPEATS,
  TASKS_PER_HOUR,
  TASKS_UNWATCHED,
  TOTAL_PER_TURN_LIMIT,
  UNWATCHED_PER_TURN_LIMIT,
  isBroadcast,
  isRepeating,
  isUsedUp,
  pairKey,
  personsIn,
  speakerIn,
  takeTurn,
  type Count,
  type Speaker,
} from "./engine/conversation.js";
import type { Policy } from "./engine/sequencer.js";
import type { RepoScope } from "./store/scope.js";
import type { TowerStore } from "./store/sqlite.js";
import type { Line, SteppedIn, Thread, ThreadRow } from "./store/threads.js";

const MESSAGES_PER_MIN = 10;
const MINUTE_MS = 60_000;
const BOARD_THREADS = 30;

/** What the transport knows about who is sending. Names in a request prove nothing. */
export interface Sender {
  /** A person, on one of the routes only people use. */
  human?: boolean;
  /** On a server with a token per person: did the caller use their own? */
  proven?: boolean | undefined;
}

export interface ThreadSummary {
  id: string;
  repo: string;
  participants: string[];
  /** Those of them who are persons at the board. */
  people: string[];
  turns: number;
  limit: number;
  needsHuman?: HeldReason;
  held: number;
  updatedAt: number;
  steppedIn?: SteppedIn;
  /** The last few lines, oldest first. */
  recent: Line[];
}

export interface ConversationOptions {
  policy: () => Policy;
  messagesPerMin?: number | undefined;
}

export interface ConversationHooks {
  /** Offer a task that a person has just released. */
  offer(taskId: string, fromSessionId: string | undefined): void;
  /** A conversation has started to need a person. Once each time, not per held message. */
  paused(thread: ThreadSummary): void;
}

/** Where a new message goes, and whether it may wake anyone. */
export interface Placement {
  id: string;
  threadId: string;
  /** The person sending it, which an old name doesn't say by itself. */
  fromPerson: string;
  /** Where to file it, when that isn't what the message itself says. */
  filed?: { repo: string; repoKey: string };
  held?: HeldReason;
  /** Set when this message is what paused the conversation. */
  nowPaused?: boolean;
}

/**
 * Conversations: who is talking with whom, what they have used up, and the limits and
 * buttons people have. The rules are in engine/conversation.ts.
 */
export class Conversations {
  constructor(
    private readonly store: TowerStore,
    private readonly opts: ConversationOptions,
    private readonly hooks: ConversationHooks,
  ) {}

  origin(input: SendMessageInput, sender: Sender): MessageOrigin {
    if (sender.human) return "human";
    return this.knows(input.fromAgentId, input, sender) ? "agent" : "unknown";
  }

  /** Has this repo any reason to believe in this sender? Without a `scope`, has any? */
  knows(agentId: string, scope: FiledScope | undefined, { proven }: Sender): boolean {
    if (proven !== undefined) return proven;
    const { members } = this.opts.policy();
    if (members?.length) return members.some((m) => personOf(m) === personOf(agentId));
    if (!scope) return this.store.sessions.isMemberSomewhere(agentId);
    return keysOf(scope).some((key) => this.store.sessions.isMember(key, agentId));
  }

  /** Counted from the messages table, so every process on one file agrees. */
  checkRate(agentId: string): void {
    const max = this.opts.messagesPerMin ?? MESSAGES_PER_MIN;
    const now = this.store.now();
    const sent = this.store.messages.sentSince(agentId, now - MINUTE_MS);
    if (sent.length < max) return;
    const wait = Math.ceil((sent[max - 1]! + MINUTE_MS - now) / 1000);
    throw new Error(
      `Not sent: ${agentId} may send ${max} messages a minute. Wait ${wait} seconds, ` +
        `then send it again if it still matters.`,
    );
  }

  private person(name: string): string {
    const old = parseAddress(name) ? undefined : this.store.threads.personBehind(name);
    return old ?? personOf(name);
  }

  /** Decide the conversation and count the message. Call in the transaction that stores
   * it. `named` is the conversation a person says they are answering. */
  place(input: SendMessageInput, origin: MessageOrigin, named?: string): Placement {
    const id = randomUUID();
    const fromPerson = this.person(input.fromAgentId);
    const to = input.toAgentId;
    const key = pairKey(fromPerson, to === "*" ? "*" : this.person(to));
    if (origin === "unknown") {
      return { id, fromPerson, threadId: this.store.threads.current(key)?.id ?? id };
    }
    if (origin === "human") {
      const answered = this.answered(input, named);
      const thread = answered ?? this.live(key) ?? this.started(id, key, input);
      this.stepIn({ ...thread, activeAt: this.store.now() }, fromPerson);
      // Not where the board says: it only knows a name for the repo, and the agents in this
      // conversation may be looking under its id, or be in another one by now.
      if (!answered) return { id, fromPerson, threadId: thread.id };
      const { repo, repoKey } = this.store.messages.lastPlace(answered.id, to) ?? answered;
      return { id, fromPerson, threadId: thread.id, filed: { repo, repoKey } };
    }
    const thread = this.live(key) ?? this.started(id, key, input);
    const speaker = { agentId: input.fromAgentId, person: fromPerson, sessionId: input.sessionId };
    return { id, fromPerson, threadId: thread.id, ...this.judge(thread, speaker, input) };
  }

  /** The conversation a person is replying into. */
  private answered(input: SendMessageInput, named: string | undefined): Thread | undefined {
    if (named) return this.store.threads.get(named);
    const parent = input.replyTo && this.store.messages.find(input.replyTo);
    return parent ? this.store.threads.get(parent.threadId) : undefined;
  }

  /** The current conversation, unless an hour of silence has ended it. */
  private live(key: string): Thread | undefined {
    const thread = this.store.threads.current(key);
    if (!thread) return undefined;
    const idle = this.store.now() - thread.activeAt > IDLE_MS;
    return idle && thread.needsHuman !== "stopped" ? undefined : thread;
  }

  private started(id: string, key: string, scope: RepoScope): Thread {
    const repoKey = keysOf(scope)[0]!;
    const activeAt = this.store.now();
    const rest = { repo: scope.repo, turnLimit: null, activeAt, tooMuchBy: null };
    return { ...NO_TURNS, id, pairKey: key, repoKey, ...rest };
  }

  private judge(
    thread: Thread,
    speaker: Speaker,
    input: SendMessageInput,
  ): Pick<Placement, "held" | "nowPaused"> {
    const talk = input.kind !== "task";
    const broadcast = isBroadcast(thread.pairKey);
    const who = speakerIn(thread.pairKey, speaker);
    const next = talk && !broadcast ? takeTurn(thread, who) : thread;
    const activeAt = this.store.now();
    if (thread.needsHuman) {
      this.store.threads.save({ ...thread, activeAt });
      return { held: thread.needsHuman, nowPaused: false };
    }
    const held = this.whyHeld(thread, next.turns, speaker, input);
    // Only when nothing in this conversation itself is used up: see `tooMuchBy`.
    const tooMuchBy = !held && this.sentTooMuch(speaker, input) ? speaker.person : null;
    const reason = held ?? (tooMuchBy ? "limit" : undefined);
    if (reason) {
      this.store.threads.save({ ...thread, needsHuman: reason, activeAt, tooMuchBy });
      return { held: reason, nowPaused: true };
    }
    this.store.threads.save({ ...next, activeAt });
    if (talk && broadcast) this.countBroadcast(speaker);
    return {};
  }

  /** What in this conversation itself keeps a message from going out. */
  private whyHeld(
    thread: Thread,
    turns: number,
    speaker: Speaker,
    input: SendMessageInput,
  ): HeldReason | undefined {
    const { messages } = this.store;
    const { pairKey } = thread;
    const broadcast = isBroadcast(pairKey);
    const hour = this.store.now() - HOUR_MS;
    const EVER = 0;
    if (input.kind === "task") {
      const max = broadcast ? BROADCAST_TASKS_PER_HOUR : TASKS_PER_HOUR;
      const tasks: Count[] = [
        { used: messages.countBetween(pairKey, "task", hour), max },
        { used: messages.countBetween(pairKey, "task", EVER), max: TASKS_UNWATCHED },
      ];
      return isUsedUp(tasks) ? "limit" : undefined;
    }
    if (this.repeats(thread, speaker, input.body)) return "repeating";
    const broadcasts = broadcast ? messages.countBetween(pairKey, "message", hour) : 0;
    const tooMany = broadcasts >= BROADCASTS_PER_HOUR || turns > this.limitOf(thread);
    return tooMany ? "limit" : undefined;
  }

  /** What one person's agents have sent to anybody, in an hour and since a person last
   * looked: a ring of agents never uses up any pair's turns. */
  private sentTooMuch({ person }: Speaker, input: SendMessageInput): boolean {
    return input.kind !== "task" && this.saidTooMuch(person, keysOf(input)[0]!, input.repo);
  }

  private saidTooMuch(person: string, repoKey: string, repo: string): boolean {
    const { messages } = this.store;
    const turns = this.repoTurns(repoKey, repo);
    return isUsedUp([
      {
        used: messages.countFrom(person, this.store.now() - HOUR_MS),
        max: turns * TOTAL_PER_TURN_LIMIT,
      },
      { used: messages.countFrom(person, 0), max: turns * UNWATCHED_PER_TURN_LIMIT },
    ]);
  }

  private repeats(thread: Thread, speaker: Speaker, body: string): boolean {
    const key = thread.pairKey;
    const mine = speakerIn(key, speaker) ?? speaker.agentId.toLowerCase();
    const before = this.store.messages
      .saidIn(thread.id)
      .filter((m) => (speakerIn(key, m) ?? m.agentId.toLowerCase()) === mine)
      .slice(0, REPEATS - 1);
    return isRepeating([body, ...before.map((m) => m.body)]);
  }

  /** A broadcast is also heard by whoever its sender is talking with, so it counts as
   * their turn there: broadcasting isn't a way to answer without being counted. */
  private countBroadcast(speaker: Speaker): void {
    for (const thread of this.store.threads.currentSince(this.store.now() - IDLE_MS)) {
      const key = thread.pairKey;
      if (isBroadcast(key) || !personsIn(key).includes(speaker.person)) continue;
      this.store.threads.save(takeTurn(thread, speakerIn(key, speaker)));
    }
  }

  /** A person has stepped in between two people, or rather their agents. After an hour of
   * silence those have another conversation, and that is the one they are talking in. Others
   * that waited only because one of them had sent too much in all have no reason to now. */
  private stepIn(thread: Thread, who: string): void {
    this.restart(thread, who);
    const current = this.store.threads.current(thread.pairKey);
    if (current && current.id !== thread.id) this.restart(current, who);
    for (const person of personsIn(thread.pairKey)) {
      for (const other of this.store.threads.pausedByTotalOf(person)) {
        if (!this.isStopped(other)) this.letGo(other);
      }
    }
  }

  /** Has a person stopped the two who are in this conversation, or in a newer one? */
  private isStopped({ pairKey }: Thread): boolean {
    return this.store.threads.current(pairKey)?.needsHuman === "stopped";
  }

  /** A person has raised a limit it was waiting at. They may have meant another conversation,
   * so unlike "Continue" this doesn't take back a "Stop". */
  private raised(thread: Thread, who: string): void {
    if (!this.isStopped(thread)) this.stepIn(thread, who);
  }

  /** The counts start over and what was held goes out. */
  private restart(thread: Thread, who: string): void {
    // Now, or after an hour of silence the next message would start another conversation,
    // without the limit a person has just set here.
    const activeAt = this.store.now();
    const fresh = { ...thread, turns: 0, lastSpeaker: null, activeAt };
    this.store.messages.settle(thread.pairKey, personsIn(thread.pairKey));
    this.letGo(fresh);
    this.store.threads.stepIn(thread.id, who);
  }

  private letGo(thread: Thread): void {
    this.store.threads.save({ ...thread, needsHuman: null, tooMuchBy: null });
    this.store.messages.release(thread.id, ({ id, kind, sessionId }) => {
      if (kind !== "task") return;
      this.store.tasks.release(id);
      this.hooks.offer(id, sessionId ?? undefined);
    });
  }

  /** The full id of a thread named by its start, as the board and CLI print them. */
  resolve(idOrPrefix: string): string | undefined {
    return this.store.threads.resolveId(idOrPrefix.replace(/(…|\.\.\.)$/, ""));
  }

  /** "Continue" on the board. `who` when the server knows whose token that was. */
  resume(threadId: string, who = "board"): boolean {
    return this.store.transaction(() => {
      const thread = this.store.threads.get(threadId);
      if (thread) this.stepIn(thread, who);
      return thread !== undefined;
    });
  }

  stop(threadId: string): boolean {
    return this.change(threadId, (thread) =>
      this.store.threads.save({ ...thread, needsHuman: "stopped" }),
    );
  }

  /** A higher limit is a person's answer to a conversation that ran into the old one. */
  setThreadLimit(threadId: string, turnLimit: number, who = "board"): boolean {
    return this.change(threadId, (thread) => {
      const enough = turnLimit >= this.limitOf(thread) && turnLimit > thread.turns;
      const changed = { ...thread, turnLimit, activeAt: this.store.now() };
      this.store.threads.save(changed);
      if (thread.needsHuman === "limit" && enough) this.raised(changed, who);
    });
  }

  /** What a person does to a conversation on the board goes for the two who are in it. After
   * an hour of silence they have another one, and that is the one they are talking in. */
  private change(threadId: string, apply: (thread: Thread) => void): boolean {
    return this.store.transaction(() => {
      const thread = this.store.threads.get(threadId);
      if (!thread) return false;
      apply(thread);
      const current = this.store.threads.current(thread.pairKey); // as it is after that
      if (current && current.id !== thread.id) apply(current);
      return true;
    });
  }

  /** By name, for every key that repo goes by; with a `projectId`, for the project. */
  setRepoTurns(scope: RepoScope, turns: number, who = "board"): void {
    this.store.transaction(() => {
      const named = !scope.projectId?.trim() && !scope.repoId?.trim();
      const keys = named ? this.store.threads.keysNamed(scope.repo) : keysFor(scope);
      const waiting = this.store.threads
        .atLimitOf(keys)
        .map((thread) => ({ thread, before: this.limitItWaitsAt(thread) }));
      this.store.threads.setRepoTurns(keys, scope.repo, turns);
      for (const { thread, before } of waiting) this.afterChange(thread, before, who);
    });
  }

  /** The repo's limit has changed: does what this conversation waits at give way now? It may
   * be another limit altogether, such as that on broadcasts in an hour. */
  private afterChange(thread: Thread, before: number, who: string): void {
    if (this.limitItWaitsAt(thread) <= before) return; // lower is no reason to go on
    if (thread.tooMuchBy !== null) {
      const still = this.saidTooMuch(thread.tooMuchBy, thread.repoKey, thread.repo);
      if (!still && !this.isStopped(thread)) this.letGo(thread);
    } else if (thread.turns >= before && thread.turns < this.limitOf(thread)) {
      this.raised(thread, who);
    }
  }

  private repoTurns(repoKey: string, repo: string): number {
    return this.store.threads.repoTurns(repoKey, repo) ?? DEFAULT_TURNS;
  }

  /** A person's total goes by the repo's limit, whatever this conversation has of its own. */
  private limitItWaitsAt(thread: Thread): number {
    return thread.tooMuchBy === null
      ? this.limitOf(thread)
      : this.repoTurns(thread.repoKey, thread.repo);
  }

  /** The one place a conversation's limit is worked out, for holding and for showing. */
  private limitOf(thread: Thread): number {
    return thread.turnLimit ?? this.repoTurns(thread.repoKey, thread.repo);
  }

  private describe(row: ThreadRow): ThreadSummary {
    return {
      id: row.id,
      repo: row.repo,
      participants: row.participants,
      people: row.people,
      turns: row.turns,
      limit: this.limitOf(row),
      ...(row.needsHuman ? { needsHuman: row.needsHuman } : {}),
      held: row.held,
      updatedAt: row.updatedAt,
      ...(row.steppedIn ? { steppedIn: row.steppedIn } : {}),
      recent: row.recent,
    };
  }

  summary(threadId: string): ThreadSummary {
    return this.describe(this.store.threads.list(1, threadId)[0]!);
  }

  /** The newest conversations, for the board. */
  summaries(): ThreadSummary[] {
    return this.store.threads.list(BOARD_THREADS).map((row) => this.describe(row));
  }
}

/** Something stored, such as a task or a claim, says where it was filed instead. */
type FiledScope = RepoScope & { repoKey?: string | undefined };

/** A repo's partition, then its name: members are known under either. */
function keysOf(scope: FiledScope): string[] {
  const key = scope.repoKey ?? resolveRepoKey(scope.repoId, scope.repo, scope.projectId);
  return [...new Set([key, normalizeRepoUrl(scope.repo)])];
}

/** The keys a limit is set under: a project only as itself. */
function keysFor(scope: RepoScope): string[] {
  return scope.projectId?.trim() ? keysOf(scope).slice(0, 1) : keysOf(scope);
}
