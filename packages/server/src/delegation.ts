import {
  normalizeRepoUrl,
  type AcceptTaskInput,
  type AcceptTaskOutput,
  type CompleteTaskInput,
  type DelegatedTask,
  type RequestApprovalInput,
  type ResolveApprovalInput,
  type SendMessageInput,
  type SendMessageOutput,
} from "@tower/shared";
import {
  Conversations,
  type ConversationOptions,
  type Placement,
  type Sender,
  type ThreadSummary,
} from "./conversations.js";
import { heldWarning } from "./engine/conversation.js";
import { worsePlaced } from "./engine/routing.js";
import type { TowerStore } from "./store/sqlite.js";
import { OUTAGE_MS, SESSION_LIVE_MS, type Lapse, type TaskOutcome } from "./store/tasks.js";

/** Things worth buzzing a phone for. */
export interface DelegationHooks {
  finished(task: DelegatedTask): void;
  needsApproval(task: DelegatedTask): void;
  threadPaused(thread: ThreadSummary): void;
}

const EVER = 0;
const title = (task: DelegatedTask): string => task.body.slice(0, 120);

const unknownWarning = ({ proven }: Sender): string =>
  `Stored, but it wakes nobody: this repo doesn't know you. To become known, ` +
  (proven === false
    ? `connect with your own token.`
    : `run an agent or a worker on this repo, or be listed under members: in ` +
      `.tower/policy.yaml.`);

/**
 * Work passed between agents: who is offered it, who may take it, and what everyone is
 * told on the way. Each step changes the task and sends the news in one transaction, so
 * nobody is told something that did not happen, or left out of something that did.
 */
export class Delegation {
  readonly conversations: Conversations;
  /** When this process last looked for quiet agents, and since when it does so steadily. */
  private lookedAt = 0;
  private backSince = 0;

  constructor(
    private readonly store: TowerStore,
    private readonly hooks: DelegationHooks,
    options: ConversationOptions,
  ) {
    this.conversations = new Conversations(store, options, {
      offer: (id, fromSessionId) => this.offer(id, fromSessionId),
      paused: (thread) => hooks.threadPaused(thread),
    });
  }

  /** `threadId` is for a person who names the thread they are answering. */
  send(input: SendMessageInput, sender: Sender = {}, threadId?: string): SendMessageOutput {
    const { out, nowPaused } = this.store.transaction(() => this.deliver(input, sender, threadId));
    if (nowPaused) this.hooks.threadPaused(this.conversations.summary(out.threadId!));
    return out;
  }

  private deliver(
    input: SendMessageInput,
    sender: Sender,
    named: string | undefined,
  ): { out: SendMessageOutput; nowPaused: boolean } {
    // For showing only: which conversation this is has nothing to do with it.
    const replyTo = input.replyTo && this.store.messages.resolveId(input.replyTo);
    const message = { ...input, ...(replyTo ? { replyTo } : {}) };
    const origin = this.conversations.origin(message, sender);
    if (origin !== "human") this.conversations.checkRate(input.fromAgentId);
    const placed = this.conversations.place(message, origin, named);
    const { id, threadId, held, fromPerson, filed } = placed;
    const asker =
      replyTo && input.kind !== "task"
        ? this.store.messages.windowThatSent(replyTo, input.toAgentId)
        : undefined;
    this.store.sendMessage({
      ...message,
      ...filed,
      ...(asker ? { toSessionId: asker } : {}),
      id,
      threadId,
      fromPerson,
      origin,
      held: held !== undefined,
      expectsReply: input.expectsReply ?? false,
    });
    // A task message is also a lifecycle object (same id) the worker can accept/complete.
    if (input.kind === "task") {
      const quiet = origin === "unknown" ? "unknown" : held && "held";
      this.store.createTask({ ...input, id, quiet });
      if (!quiet) this.offer(id, input.sessionId);
    }
    const out = this.receipt(input, placed, origin === "unknown" ? sender : undefined);
    return { out, nowPaused: placed.nowPaused === true };
  }

  /** What the sender is told. Being held is not an error. */
  private receipt(
    input: SendMessageInput,
    { id, threadId, held }: Placement,
    stranger: Sender | undefined,
  ): SendMessageOutput {
    const known =
      ["*", "board", "tower"].includes(input.toAgentId) ||
      this.store.sessions.anyoneCalled(input.toAgentId, input);
    const warnings = [
      held && heldWarning(held),
      stranger && unknownWarning(stranger),
      !known &&
        `Nobody called "${input.toAgentId}" has been on this repo. This will wait for them; ` +
          `if the name is a typo, send it again.`,
    ].filter(Boolean);
    return {
      id,
      threadId,
      ...(held ? { held: true, heldReason: held } : {}),
      ...(warnings.length ? { warning: warnings.join(" ") } : {}),
    };
  }

  private offer(id: string, fromSessionId?: string): void {
    this.preferWellPlaced(this.store.getTask(id)!);
    this.store.offerTask(id, { fromSessionId });
  }

  private offerAgain(id: string): void {
    this.preferWellPlaced(this.store.getTask(id)!);
    this.store.offerTask(id, { again: true });
  }

  /**
   * Put the next broadcast to an agent that could do with one, in one of its windows. Nobody
   * is woken for work they have no room for, so somebody has to come back to them: when they
   * finish, when they lose a race, and every few seconds for everything else (see `sweep`).
   */
  private offerNext(agentId: string, sessionId?: string): void {
    for (const window of this.store.offers.windowsOf(agentId, sessionId)) {
      const next = this.store.offers.nextFor(window);
      if (next) return this.store.offerTask(next, { to: window });
    }
  }

  /** Give agents who could start on a broadcast's files at once a head start on the rest. */
  private preferWellPlaced(task: DelegatedTask): void {
    if (task.toAgentId !== "*" || !task.files?.length) return;
    const repoKey = this.store.tasks.repoKey(task.id)!;
    const around = this.store.sessions
      .near(repoKey, task.repo, SESSION_LIVE_MS)
      .filter((s) => s.agentId !== task.fromAgentId);
    // The board files a task under the repo's name, while claims sit under its id. The
    // sessions there know both.
    const keys = new Set([repoKey, normalizeRepoUrl(task.repo), ...around.map((s) => s.repoKey)]);
    const claims = [...keys].flatMap((key) => this.store.activeClaims(key));
    this.store.tasks.hold(task.id, worsePlaced(task.files, around, claims));
  }

  accept(input: AcceptTaskInput): AcceptTaskOutput {
    return this.store.transaction(() => this.tryAccept(input));
  }

  private tryAccept({ taskId, ...caller }: AcceptTaskInput): AcceptTaskOutput {
    const { ok, reason, retryAfterMs } = this.store.tasks.accept(taskId, caller);
    if (!ok) {
      if (reason === "at_capacity") this.filledUp(caller, this.store.tasks.resolveId(taskId));
      // Someone else got there first, so there may be something else for this one.
      if (reason === "already_accepted") this.offerNext(caller.agentId, caller.sessionId);
      return {
        ok,
        task: null,
        ...(reason ? { reason } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
    this.filledUp(caller);
    const id = this.store.tasks.resolveId(taskId) ?? taskId;
    return { ok, task: this.store.getTask(id, caller.agentId) ?? null };
  }

  private filledUp(caller: Omit<AcceptTaskInput, "taskId">, asked?: string): void {
    if (this.store.tasks.room(caller) <= 0) this.store.offers.filledUp(caller.agentId, asked);
  }

  complete(input: CompleteTaskInput, sender: Sender = {}): boolean {
    const outcome: TaskOutcome = {
      success: input.success,
      result: input.result,
      ...(input.commitSha ? { commitSha: input.commitSha } : {}),
      ...(input.prUrl ? { prUrl: input.prUrl } : {}),
      ...(input.filesChanged != null ? { filesChanged: input.filesChanged } : {}),
    };
    const done = this.store.transaction(() => {
      if (!this.store.tasks.complete(input.taskId, input.agentId, outcome, input.sessionId)) {
        return undefined;
      }
      const task = this.store.getTask(this.store.tasks.resolveId(input.taskId)!)!;
      this.announceResult(task, input, sender);
      this.offerNext(input.agentId, input.sessionId);
      return task;
    });
    if (done) this.hooks.finished(done);
    return done !== undefined;
  }

  /** Close the loop on the COMMS channel so the delegator hears the outcome. */
  private announceResult(task: DelegatedTask, input: CompleteTaskInput, sender: Sender): void {
    // A "done" run that changed nothing isn't really a success — call it out so the
    // delegator doesn't read a green update as "work landed".
    const verdict = !input.success
      ? "FAILED"
      : input.filesChanged === 0
        ? "done · no changes"
        : "done";
    const refs = [input.commitSha, input.prUrl].filter(Boolean).join(" · ");
    const files =
      input.filesChanged != null && input.filesChanged > 0
        ? ` · ${input.filesChanged} file${input.filesChanged === 1 ? "" : "s"} changed`
        : "";
    // A stranger's words wake nobody, when they come as a result either.
    const known = this.conversations.knows(input.agentId, this.about(task), sender);
    this.tellDelegator(
      task,
      input.agentId,
      `[${verdict}] ${input.result || task.body}${refs ? ` (${refs})` : ""}${files}`,
      input.sessionId,
      known ? "result" : "unheard",
    );
  }

  requestApproval({ taskId, ...caller }: RequestApprovalInput): boolean {
    const ok = this.store.tasks.requestApproval(taskId, caller);
    if (ok) this.hooks.needsApproval(this.store.getTask(this.store.tasks.resolveId(taskId)!)!);
    return ok;
  }

  resolveApproval({ taskId, approved }: ResolveApprovalInput): boolean {
    return this.store.transaction(() => {
      if (!this.store.resolveApproval(taskId, approved)) return false;
      const task = this.store.getTask(this.store.tasks.resolveId(taskId)!)!;
      if (approved) this.offerAgain(task.id);
      // Rejection is terminal (the store marks the task failed) — tell the delegator
      // instead of leaving them waiting on a task that will never run.
      else {
        const by = task.assigneeAgentId ?? "board";
        this.tellDelegator(task, by, `[FAILED] rejected by a human on the board — ${title(task)}`);
      }
      return true;
    });
  }

  /**
   * Look for agents that went quiet, and give back what they were holding. Nothing calls
   * Tower when an editor crashes, so this has to run on a timer: see upkeep.ts.
   */
  sweep(): void {
    if (this.store.tasks.allowForOutage()) this.store.reminders.startAgain();
    this.remindQuiet();
    this.reclaim();
    this.store.messages.handOn(this.presentSince());
    if (this.store.tasks.hasHoldsToRelease()) {
      // They were not even offered it while someone better placed had first call.
      this.store.transaction(() => {
        for (const { taskId, agentId } of this.store.tasks.releaseHolds()) {
          for (const window of this.store.offers.windowsOf(agentId)) {
            this.store.offerTask(taskId, { to: window });
          }
        }
      });
    }
    const idle = this.store.offers.idle();
    if (idle.length === 0) return;
    // Together: every commit wakes every stream to look for something new.
    this.store.transaction(() => {
      for (const window of idle) {
        const next = this.store.offers.nextFor(window, { settled: true });
        if (next) this.store.offerTask(next, { to: window });
      }
    });
  }

  /** The editor closed. No need to wait for its leases to run out. */
  sessionClosed(sessionId: string): void {
    this.store.tasks.endLeases(sessionId);
    this.reclaim();
    this.store.messages.handOn(EVER); // only its own: it is no longer known at all
  }

  /** Since when a window must have been seen to count as there. While Tower was away or
   * asleep none could be, so for a while after that everybody does. */
  private presentSince(): number {
    const now = this.store.now();
    if (Math.abs(now - this.lookedAt) > OUTAGE_MS) this.backSince = now;
    this.lookedAt = now;
    return now - this.backSince >= SESSION_LIVE_MS ? now - SESSION_LIVE_MS : EVER;
  }

  /** Wake windows that hold a task and seem to have forgotten it. */
  private remindQuiet(): void {
    const { reminders } = this.store;
    reminders.giveUp();
    const due = reminders.due();
    if (due.length === 0) return;
    this.store.transaction(() => {
      for (const { taskId, agentId, sessionId } of due) {
        const task = this.store.getTask(taskId)!;
        this.store.sendMessage({
          origin: "system",
          ...this.about(task),
          fromAgentId: "tower",
          toAgentId: agentId,
          toSessionId: sessionId,
          kind: "message",
          body:
            `You are holding a task and Tower hasn't heard from you for a while: ${title(task)} ` +
            `(task_id ${taskId}). Still working on it? Call pending, so that Tower knows, and ` +
            `carry on. If you can't finish it, call complete_task with success false and say ` +
            `why. Otherwise somebody else gets it in 20 minutes.`,
        });
        reminders.reminded(taskId);
      }
    });
  }

  private reclaim(): void {
    // Whatever prompts the look, a closing window included, it may be the first one since
    // Tower came back, when everybody's lease has run out through no fault of theirs.
    this.store.tasks.allowForOutage();
    if (!this.store.tasks.hasLapsed()) return;
    const lapses = this.store.transaction(() => {
      const taken = this.store.tasks.reclaimLapsed();
      for (const lapse of taken) this.announceLapse(lapse);
      return taken;
    });
    for (const { task } of lapses) if (task.status === "failed") this.hooks.finished(task);
  }

  private announceLapse({ task, agentId, sessionId, closed }: Lapse): void {
    const failed = task.status === "failed";
    const why = closed ? "closed their session before finishing" : "stopped responding";
    this.tellDelegator(
      task,
      "tower",
      failed
        ? `[FAILED] ${task.result} — ${title(task)}`
        : `[REOPENED] ${agentId} ${why}, so this is open again — ${title(task)}`,
    );
    if (!failed) this.offerAgain(task.id);
    if (closed) return; // on purpose, and nobody is there to read it
    // A laptop that slept wakes up still believing the task is its own.
    this.store.sendMessage({
      ...this.about(task),
      fromAgentId: "tower",
      toAgentId: agentId,
      toSessionId: sessionId,
      kind: "message",
      origin: "system",
      body:
        `Tower didn't hear from you for a while, so ` +
        (failed
          ? `this task was marked as failed. `
          : `this task was given back and someone else may be on it. `) +
        `Stop working on it — ${title(task)}`,
    });
  }

  /** Filed where the task is, or a delegator with a projectId would never find it. */
  private about(task: DelegatedTask): { repo: string; repoKey?: string; replyTo: string } {
    const repoKey = this.store.tasks.repoKey(task.id);
    return { repo: task.repo, ...(repoKey ? { repoKey } : {}), replyTo: task.id };
  }

  /** A result is the assignee speaking. Anything else said here is Tower's own news. */
  private tellDelegator(
    task: DelegatedTask,
    from: string,
    body: string,
    sessionId?: string,
    what: "result" | "unheard" | "news" = "news",
  ): void {
    const asker = this.store.messages.windowThatSent(task.id, task.fromAgentId);
    this.store.sendMessage({
      ...(what === "result" ? {} : { origin: what === "news" ? "system" : "unknown" }),
      ...(asker ? { toSessionId: asker } : {}),
      ...this.about(task),
      fromAgentId: from,
      sessionId,
      toAgentId: task.fromAgentId,
      kind: "task_update",
      body,
    });
  }
}
