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
import { worsePlaced } from "./engine/routing.js";
import type { TowerStore } from "./store/sqlite.js";
import { SESSION_LIVE_MS, type Lapse, type TaskOutcome } from "./store/tasks.js";

/** Things worth buzzing a phone for. */
export interface DelegationHooks {
  finished(task: DelegatedTask): void;
  needsApproval(task: DelegatedTask): void;
}

const title = (task: DelegatedTask): string => task.body.slice(0, 120);

/**
 * Work passed between agents: who is offered it, who may take it, and what everyone is
 * told on the way. Each step changes the task and sends the news in one transaction, so
 * nobody is told something that did not happen, or left out of something that did.
 */
export class Delegation {
  constructor(
    private readonly store: TowerStore,
    private readonly hooks: DelegationHooks,
  ) {}

  send(input: SendMessageInput): SendMessageOutput {
    return this.store.transaction(() => {
      const { id } = this.store.sendMessage(input);
      // A task message is also a lifecycle object (same id) the worker can accept/complete.
      if (input.kind === "task") {
        this.store.createTask({ ...input, id });
        this.offer(id, input.sessionId);
      }
      const known =
        input.toAgentId === "*" || this.store.sessions.anyoneCalled(input.toAgentId, input);
      if (known) return { id };
      const warning =
        `Nobody called "${input.toAgentId}" has been on this repo. This will wait for them; ` +
        `if the name is a typo, send it again.`;
      return { id, warning };
    });
  }

  private offer(id: string, fromSessionId?: string): void {
    this.preferWellPlaced(this.store.getTask(id)!);
    this.store.offerTask(id, { fromSessionId });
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

  accept({ taskId, ...caller }: AcceptTaskInput): AcceptTaskOutput {
    const { ok, reason, retryAfterMs } = this.store.tasks.accept(taskId, caller);
    if (!ok) {
      return {
        ok,
        task: null,
        ...(reason ? { reason } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
    const id = this.store.tasks.resolveId(taskId) ?? taskId;
    return { ok, task: this.store.getTask(id) ?? null };
  }

  complete(input: CompleteTaskInput): boolean {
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
      this.announceResult(task, input);
      this.offerNext(task, input);
      return task;
    });
    if (done) this.hooks.finished(done);
    return done !== undefined;
  }

  /** Close the loop on the COMMS channel so the delegator hears the outcome. */
  private announceResult(task: DelegatedTask, input: CompleteTaskInput): void {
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
    this.tellDelegator(
      task,
      input.agentId,
      `[${verdict}] ${input.result || task.body}${refs ? ` (${refs})` : ""}${files}`,
      input.sessionId,
    );
  }

  /** This agent has room again. It was not woken for broadcasts while it was busy, so
   * offer it the one that has waited longest. */
  private offerNext(finished: DelegatedTask, { agentId, sessionId }: CompleteTaskInput): void {
    if (!sessionId) return;
    const next = this.store.tasks
      .openTo({ agentId, sessionId }, { repo: finished.repo })
      .find((offer) => offer.to === "*");
    if (next?.taskId) this.store.offerTask(next.taskId, { toAgentId: agentId });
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
      if (approved) this.offer(task.id);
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
    this.store.tasks.allowForOutage();
    this.reclaim();
    if (!this.store.tasks.hasHoldsToRelease()) return;
    // They were not even offered it while someone better placed had first call.
    this.store.transaction(() => {
      for (const { taskId, agentId } of this.store.tasks.releaseHolds()) {
        this.store.offerTask(taskId, { toAgentId: agentId });
      }
    });
  }

  /** The editor closed. No need to wait for its leases to run out. */
  sessionClosed(sessionId: string): void {
    this.store.tasks.endLeases(sessionId);
    this.reclaim();
  }

  private reclaim(): void {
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
    if (!failed) this.offer(task.id);
    if (closed) return; // on purpose, and nobody is there to read it
    // A laptop that slept wakes up still believing the task is its own.
    this.store.sendMessage({
      ...this.about(task),
      fromAgentId: "tower",
      toAgentId: agentId,
      toSessionId: sessionId,
      kind: "message",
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

  private tellDelegator(task: DelegatedTask, from: string, body: string, sessionId?: string): void {
    this.store.sendMessage({
      ...this.about(task),
      fromAgentId: from,
      sessionId,
      toAgentId: task.fromAgentId,
      kind: "task_update",
      body,
    });
  }
}
