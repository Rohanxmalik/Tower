import {
  normalizeRepoUrl,
  personOf,
  resolveRepoKey,
  type HeldReason,
  type MessageKind,
  type MessageOrigin,
  type SendMessageInput,
} from "@tower/shared";
import { randomUUID } from "node:crypto";
import {
  DEFAULT_TURNS,
  NO_TURNS,
  PAUSED_RECENT_MS,
  REPEATS,
  isRepeating,
  pickThread,
  sameParty,
  sameTwo,
  takeTurn,
  whyHeld,
} from "./engine/conversation.js";
import type { Policy } from "./engine/sequencer.js";
import type { RepoScope } from "./store/scope.js";
import type { TowerStore } from "./store/sqlite.js";
import type { Thread, ThreadRow } from "./store/threads.js";

const MESSAGES_PER_MIN = 10;
const MINUTE_MS = 60_000;
const BOARD_THREADS = 50;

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
  turns: number;
  limit: number;
  needsHuman?: HeldReason;
  held: number;
  updatedAt: number;
}

export interface ConversationOptions {
  policy: () => Policy;
  messagesPerMin?: number | undefined;
}

export interface ConversationHooks {
  /** Offer a task that a person has just released. */
  offer(taskId: string, fromSessionId: string | undefined): void;
  /** A thread has started to need a person. Once each time, not once per held message. */
  paused(thread: ThreadSummary): void;
}

/** Where a new message goes, and whether it may wake anyone. */
export interface Placement {
  id: string;
  threadId: string;
  held?: HeldReason;
  /** The limit that applied, for the words of the warning. */
  limit?: number;
  /** Set when this message is what paused the thread. */
  nowPaused?: boolean;
}

/**
 * Threads: which one a message is in, how many turns it has had, and the limits and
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
    return this.knows(input, sender) ? "agent" : "unknown";
  }

  private knows(input: SendMessageInput, { proven }: Sender): boolean {
    if (proven !== undefined) return proven;
    const { members } = this.opts.policy();
    const who = input.fromAgentId;
    if (members?.length) return members.some((m) => personOf(m) === personOf(who));
    return keysOf(input).some((key) => this.store.sessions.isMember(key, who));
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

  /** Decide the thread and count the turn. Call in the transaction that stores it. */
  place(input: SendMessageInput, origin: MessageOrigin, named?: string): Placement {
    const id = randomUUID();
    const threadId = named ?? this.threadFor(input, origin) ?? id;
    if (origin === "unknown") return { id, threadId };
    if (origin === "human") {
      this.restart(threadId, input);
      return { id, threadId };
    }
    return { id, threadId, ...this.turn(this.thread(threadId, input), input) };
  }

  private threadFor(input: SendMessageInput, origin: MessageOrigin): string | undefined {
    const { replyTo, fromAgentId: from, toAgentId: to } = input;
    if (replyTo) {
      const parent = this.store.messages.find(replyTo);
      if (!parent) return replyTo; // pruned: the thread is still named after it
      if (origin === "human" || sameTwo(parent, from, to)) return parent.threadId;
    }
    if (origin !== "agent") return undefined;
    const now = this.store.now();
    const recent = this.store.threads.recent(input, now - PAUSED_RECENT_MS);
    return pickThread(recent, { ...input, kind: this.kindOf(input) }, now);
  }

  /** A `task_update` is only one from whoever has the task. From anybody else it is a
   * message, or it would be a way around the limit. */
  private kindOf({ kind, replyTo, fromAgentId }: SendMessageInput): MessageKind {
    if (kind !== "task_update") return kind;
    return replyTo && this.store.threads.worksOn(replyTo, fromAgentId) ? kind : "message";
  }

  private thread(id: string, scope: RepoScope): Thread {
    const fresh = { ...NO_TURNS, id, repoKey: keysOf(scope)[0]!, turnLimit: null };
    return this.store.threads.get(id) ?? fresh;
  }

  private turn(
    thread: Thread,
    input: SendMessageInput,
  ): Pick<Placement, "held" | "limit" | "nowPaused"> {
    const speaker = input.fromAgentId;
    const kind = this.kindOf(input);
    const limit = thread.turnLimit ?? this.repoTurns(input);
    const repeating = kind === "message" && this.repeats(thread.id, speaker, input.body);
    const held = kind === "task_update" ? undefined : whyHeld(thread, speaker, limit, repeating);
    if (!held) {
      this.store.threads.save(takeTurn(thread, speaker));
      return {};
    }
    this.store.threads.save({ ...thread, needsHuman: held });
    return { held, limit, nowPaused: thread.needsHuman === null };
  }

  private repeats(threadId: string, speaker: string, body: string): boolean {
    const before = this.store.messages
      .saidIn(threadId)
      .filter((m) => sameParty(m.fromAgentId, speaker))
      .slice(0, REPEATS - 1);
    return isRepeating([body, ...before.map((m) => m.body)]);
  }

  /** A task's result always gets through, and still counts as a turn. */
  countResult(taskId: string, speaker: string, scope: RepoScope): void {
    const threadId = this.store.messages.find(taskId)?.threadId ?? taskId;
    this.store.threads.save(takeTurn(this.thread(threadId, scope), speaker));
  }

  /** A person is here: the count starts over and what was held goes out. */
  private restart(threadId: string, scope: RepoScope): void {
    const { turnLimit, repoKey } = this.thread(threadId, scope);
    this.store.threads.save({ ...NO_TURNS, id: threadId, repoKey, turnLimit });
    for (const { id, kind, sessionId } of this.store.messages.release(threadId)) {
      if (kind !== "task") continue;
      this.store.tasks.release(id);
      this.hooks.offer(id, sessionId ?? undefined);
    }
  }

  has(threadId: string): boolean {
    return this.store.threads.get(threadId) !== undefined;
  }

  /** "Continue" on the board. `false` when there is no such thread. */
  resume(threadId: string): boolean {
    return this.store.transaction(() => {
      const thread = this.store.threads.get(threadId);
      if (!thread) return false;
      this.restart(threadId, { repo: thread.repoKey, projectId: thread.repoKey });
      return true;
    });
  }

  stop(threadId: string): boolean {
    const before = this.store.transaction(() => {
      const thread = this.store.threads.get(threadId);
      if (thread) this.store.threads.save({ ...thread, needsHuman: "stopped" });
      return thread;
    });
    if (before && before.needsHuman === null) this.hooks.paused(this.summary(threadId));
    return before !== undefined;
  }

  setThreadLimit(threadId: string, turnLimit: number): boolean {
    return this.store.transaction(() => {
      const thread = this.store.threads.get(threadId);
      if (thread) this.store.threads.save({ ...thread, turnLimit });
      return thread !== undefined;
    });
  }

  setRepoTurns(scope: RepoScope, turns: number): void {
    this.store.transaction(() => this.store.threads.setRepoTurns(keysOf(scope), turns));
  }

  private repoTurns(scope: RepoScope): number {
    return this.store.threads.repoTurns(keysOf(scope)) ?? DEFAULT_TURNS;
  }

  private describe(row: ThreadRow): ThreadSummary {
    return {
      id: row.id,
      repo: row.repo,
      participants: row.participants,
      turns: row.turns,
      limit: row.turnLimit ?? this.repoTurns({ repo: row.repo, projectId: row.repoKey }),
      ...(row.needsHuman ? { needsHuman: row.needsHuman } : {}),
      held: row.held,
      updatedAt: row.updatedAt,
    };
  }

  summary(threadId: string): ThreadSummary {
    return this.describe(this.store.threads.list(1, threadId)[0]!);
  }

  /** The newest threads, for the board. */
  summaries(): ThreadSummary[] {
    return this.store.threads.list(BOARD_THREADS).map((row) => this.describe(row));
  }
}

/** A repo's partition, then its name: people on the board often know only the name. */
function keysOf(scope: RepoScope): string[] {
  const key = resolveRepoKey(scope.repoId, scope.repo, scope.projectId);
  return [...new Set([key, normalizeRepoUrl(scope.repo)])];
}
