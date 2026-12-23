import { personOf, type TowerEvent } from "@tower/shared";

/**
 * Turns what Tower pushes into Claude Code channel notifications, which is what wakes an
 * idle session.
 *
 * Claude Code never says whether a notification arrived: with the channel switched off it
 * is dropped without a word. So being heard has to be shown. Claude shows it by accepting a
 * task, or answering a message, that it can only know about from here. Until then nothing
 * is marked as read, and a failure means that something is said twice, not never.
 *
 * The hooks also tell Claude that there is mail, and then it looks. What it has seen that
 * way proves nothing about this one.
 */

/** The parameters of `notifications/claude/channel`. Keys of `meta` may only hold letters,
 * digits and underscores. */
export interface ChannelNote {
  content: string;
  meta: Record<string, string>;
}

export interface ChannelOptions {
  /** This window's own address. */
  self: string;
  notify: (note: ChannelNote) => Promise<void>;
  markRead: (ids: string[]) => Promise<void>;
  /** Is this task still waiting for somebody to take it? */
  isOpen: (taskId: string) => Promise<boolean>;
  /** Only these people may wake this window, when the project keeps a list. */
  members?: string[] | undefined;
  log: (line: string) => void;
  now?: () => number;
}

const MAX_TEXT = 4_000;
const MAX_META = 200;
/** How long an offer to this agent by name may go unanswered. */
const ANSWER_MS = 5 * 60_000;
/** Tools whose answers name tasks and messages. */
const REVEALING: ReadonlySet<string> = new Set([
  "fetch_messages",
  "list_tasks",
  "propose_intent",
  "next_task",
]);
/** Not teammates, but who a teammate speaks through. */
const ALWAYS = ["board", "tower"];

/** The text stands inside a <channel> tag, which it must not be able to leave. */
const harmless = (text: string): string => text.replace(/<(?=\/?channel)/gi, "&lt;");

/** The same for a name, which stands in one of the tag's attributes. */
const plain = (value: string): string => value.replace(/["'<>&\p{C}]/gu, "").slice(0, MAX_META);

function cut(text: string, rest: string): string {
  if (text.length <= MAX_TEXT) return text;
  // Not between the two halves of an emoji.
  const end = /[\uD800-\uDBFF]/.test(text[MAX_TEXT - 1]!) ? MAX_TEXT - 1 : MAX_TEXT;
  return `${text.slice(0, end)}\n\n[Cut here. ${rest}]`;
}

function toNote(event: TowerEvent): ChannelNote {
  const offer = event.type === "task_offered";
  const text = cut(
    harmless(event.body),
    offer
      ? "accept_task returns the whole text."
      : "Call fetch_messages with unreadOnly false to read the whole text.",
  );
  const files = event.files?.length ? `\n\nFiles: ${harmless(event.files.join(", "))}` : "";
  const meta = {
    event_id: event.key,
    kind: event.type,
    from: event.from,
    task_id: event.taskId,
    reply_to: event.messageId,
    thread_id: event.threadId,
    expects_reply: event.expectsReply === undefined ? undefined : String(event.expectsReply),
  };
  const known = Object.entries(meta).filter((e): e is [string, string] => e[1] !== undefined);
  return {
    content: text + files.slice(0, MAX_META),
    meta: Object.fromEntries(known.map(([key, value]) => [key, plain(value)])),
  };
}

export class Channel {
  private readonly members: ReadonlySet<string> | undefined;
  private readonly now: () => number;
  /** Claude has answered something it can only know from here. */
  private proven = false;
  private hearing = true;
  /** Delivered, and still unread as far as the server knows. */
  private unread: string[] = [];
  /** Everything Claude could prove itself with, and when it was brought. */
  private readonly brought = {
    tasks: new Map<string, number>(),
    messages: new Map<string, number>(),
  };
  /** Offers to this agent by name, and when they were made. */
  private readonly unanswered = new Map<string, number>();
  /** Those of them being looked up. */
  private readonly asking = new Set<string>();

  constructor(private readonly opts: ChannelOptions) {
    this.now = opts.now ?? Date.now;
    this.members = opts.members && new Set(opts.members.map(personOf));
  }

  private mayWake(from: string): boolean {
    const person = personOf(from);
    if (!this.members || ALWAYS.includes(person)) return true;
    return this.members.has(person) || person === personOf(this.opts.self);
  }

  /** Throws when the notification can't be sent. It isn't tried again in this window, but it
   * stays unread, so a hook or the next window brings it up. */
  async deliver(event: TowerEvent): Promise<void> {
    if (!this.mayWake(event.from)) {
      this.opts.log(
        `Tower: not shown to Claude, because ${event.from} isn't under "members:" in ` +
          `.tower/policy.yaml. It is on the board.`,
      );
      return;
    }
    await this.opts.notify(toNote(event));
    if (event.messageId) this.brought.messages.set(event.messageId, this.now());
    if (event.taskId && event.type === "task_offered") {
      this.brought.tasks.set(event.taskId, this.now());
      if (event.to !== "*") this.unanswered.set(event.taskId, this.now());
    }
    const id = event.messageId ?? event.taskId; // a task has the id of its message
    if (id) this.unread = [...this.unread, id];
    if (this.proven) await this.markRead();
  }

  /** Claude is calling a tool. */
  async called(tool: string, args: Record<string, unknown>): Promise<void> {
    if (tool === "accept_task") this.took(String(args.taskId ?? ""));
    if (REVEALING.has(tool)) {
      this.brought.tasks.clear();
      this.brought.messages.clear();
      return;
    }
    if (!this.proves(tool, args)) return;
    this.proven = true;
    this.hearing = true;
    this.unanswered.clear();
    await this.markRead();
  }

  /** An offer it takes is answered, whatever that proves. Late, but known from here alone, it
   * does show that this window hears: Claude was busy. */
  private took(taskId: string): void {
    if (taskId === "") return;
    const isIt = (id: string): boolean => id.startsWith(taskId);
    if ([...this.brought.tasks.keys()].some(isIt)) this.hearing = true;
    for (const id of [...this.unanswered.keys()].filter(isIt)) this.unanswered.delete(id);
  }

  /** Only soon after it was brought: later its user may have read it out from the board. */
  private proves(tool: string, { taskId, replyTo }: Record<string, unknown>): boolean {
    const isRecent = (at: number | undefined): boolean =>
      at !== undefined && this.now() - at <= ANSWER_MS;
    if (tool === "send_message") {
      return typeof replyTo === "string" && isRecent(this.brought.messages.get(replyTo));
    }
    if (tool !== "accept_task" || typeof taskId !== "string" || taskId === "") return false;
    // Or its first 8.
    return [...this.brought.tasks].some(([id, at]) => id.startsWith(taskId) && isRecent(at));
  }

  /** What to tell the server about this window. "Listening" gives it first call on tasks,
   * so it is taken back when an offer meant for it goes unanswered. Events still come. */
  mode(): "listening" | "interactive" {
    for (const [taskId, at] of this.unanswered) {
      if (this.now() - at > ANSWER_MS) void this.isOverdue(taskId);
    }
    return this.hearing ? "listening" : "interactive";
  }

  /** Nobody has taken it here. That says something about this window only if nobody has
   * anywhere: another window of the same agent was offered it as well. */
  private async isOverdue(taskId: string): Promise<void> {
    if (!this.hearing || this.asking.has(taskId)) return;
    this.asking.add(taskId);
    try {
      if (!(await this.opts.isOpen(taskId))) this.unanswered.delete(taskId);
      if (!this.unanswered.has(taskId) || !this.hearing) return;
      this.hearing = false;
      this.proven = false; // whatever was heard before, what comes now may not be
      this.opts.log(
        `Tower: Claude hasn't reacted to a task sent to it, so this window may not be hearing ` +
          `Tower. Was it opened with "tower start"?`,
      );
    } catch {
      // Tower is away. It is asked again with the next sign of life.
    } finally {
      this.asking.delete(taskId);
    }
  }

  private async markRead(): Promise<void> {
    const ids = this.unread;
    if (ids.length === 0) return;
    this.unread = [];
    try {
      await this.opts.markRead(ids);
    } catch (err) {
      this.unread = [...ids, ...this.unread]; // with the next one
      this.opts.log(`Tower: could not mark messages as read — ${String(err)}`);
    }
  }
}
