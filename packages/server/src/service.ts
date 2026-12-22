import type {
  ClaimIntentInput,
  ClaimIntentOutput,
  CheckCollisionInput,
  CheckCollisionOutput,
  HeartbeatInput,
  HeartbeatOutput,
  CompleteClaimInput,
  CompleteClaimOutput,
  ReleaseClaimInput,
  OkOutput,
  ListClaimsInput,
  ListClaimsOutput,
  LogDecisionInput,
  LogDecisionOutput,
  GetDecisionsInput,
  GetDecisionsOutput,
  NextTaskInput,
  NextTaskOutput,
  SendMessageInput,
  SendMessageOutput,
  FetchMessagesInput,
  FetchMessagesOutput,
  PendingInput,
  PendingOutput,
  ProposeIntentInput,
  RecordReadsInput,
  RecordReadsOutput,
  ProposeIntentOutput,
  AcceptTaskInput,
  AcceptTaskOutput,
  CompleteTaskInput,
  ListTasksInput,
  ListTasksOutput,
  CreateTaskInput,
  RequestApprovalInput,
  ResolveApprovalInput,
  HeartbeatWorkerInput,
  HeartbeatWorkerOutput,
} from "@tower/shared";
import type {
  Claim,
  Conflict,
  Decision,
  DelegatedTask,
  Message,
  SymbolRef,
  Worker,
} from "@tower/shared";
import { isAddressedTo, looksLikeForkSplit, resolveRepoKey, sameActor } from "@tower/shared";
import type { Actor } from "@tower/shared";

/**
 * "Actively doing something." Short on purpose — it answers a different question from
 * "is this agent still here", which is {@link WORKER_CONNECTED_MS}.
 */
export const WORKER_ONLINE_MS = 30_000;

/**
 * "Still here." A session that made a tool call two minutes ago is plainly still
 * present; a 30-second window made the board report zero agents in the middle of active
 * multi-agent work, which was the single most misleading thing on it.
 */
export const WORKER_CONNECTED_MS = 15 * 60 * 1000;

/** Work completed inside this window still counts as done — redoing it is the same
 * waste as doing it in parallel. */
export const RECENT_INTENT_MS = 6 * 60 * 60 * 1000;

/** How far back claims count as evidence of what depends on what. Matches the store's
 * prune window: nothing older survives anyway, and a week of reads is a fair picture of
 * how the code currently hangs together. */
export const DEPENDENCY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
import { TowerStore } from "./store/sqlite.js";
import { SESSION_LIVE_MS, type Lapse, type TaskOutcome } from "./store/tasks.js";
import { worsePlaced } from "./engine/routing.js";
import {
  claimRepoKey,
  detectCollisions,
  detectAntidependencies,
  pairwiseCollisions,
  type PairConflict,
} from "./engine/collision.js";

/** Most severe first, across both collision passes. */
const SEVERITY_ORDER = { info: 0, soft: 1, hard: 2 } as const;
import { matchIntent } from "./engine/intent.js";
import { nextTask, type Policy } from "./engine/sequencer.js";
import { buildAlternatives } from "./engine/alternatives.js";
import { contractNotice } from "./engine/notices.js";

/** What the live board renders: claims, the collisions between them, and the comms feed. */
export interface BoardSnapshot {
  claims: Claim[];
  conflicts: PairConflict[];
  /** Recent agent-to-agent messages, newest first. */
  messages: Message[];
  /** Delegated tasks, newest first (open/accepted/done/failed). */
  tasks: DelegatedTask[];
  /** Worker daemons currently online (heartbeated recently) — who can run a task now. */
  workers: Worker[];
  /** Pinned team rules (decisions tagged "rule") — every delegated prompt carries them. */
  rules: Decision[];
  /** Server clock (ms) so the board can render TTL countdowns without clock skew. */
  now: number;
}

const EMPTY_POLICY: Policy = { modules: [], maxAgentsPerModule: null };

export interface TowerServiceOptions {
  store?: TowerStore;
  policy?: Policy;
}

/**
 * The transport-agnostic core of Tower. Wires the store, collision engine and
 * sequencer into the eighteen operations exposed over MCP. Kept free of MCP/HTTP so
 * it can be unit-tested directly and reused by any transport.
 */
export class TowerService {
  readonly store: TowerStore;
  private policy: Policy;

  constructor(opts: TowerServiceOptions = {}) {
    this.store = opts.store ?? new TowerStore();
    this.policy = opts.policy ?? EMPTY_POLICY;
  }

  setPolicy(policy: Policy): void {
    this.policy = policy;
  }

  /**
   * Register an edit intent — and **refuse it** on a hard conflict unless forced.
   *
   * Before 0.9.0 this returned conflicts and registered the claim anyway, which made
   * severity decorative: an agent that ignored the response behaved exactly like one
   * that never checked. Now a hard conflict is a real stop, and forcing past it is
   * recorded so the board can show who did.
   */
  claimIntent(input: ClaimIntentInput): ClaimIntentOutput {
    const repoKey = resolveRepoKey(input.repoId, input.repo, input.projectId);
    const active = this.store.activeClaims(repoKey);
    const scope = {
      agentId: input.agentId,
      sessionId: input.sessionId,
      label: input.label,
      files: input.files,
      symbols: input.symbols,
      branch: input.branch,
    };
    // The read set the caller sent, or — when it sent none — what the PostToolUse hook
    // watched this agent actually read. An agent that never learns to declare reads
    // still gets covered, which matters because agents are unreliable narrators.
    const reads = input.reads?.length
      ? input.reads
      : this.store.takeReads(input.agentId, repoKey, input.sessionId, input.label);

    // Two passes over the same active set. The write-write pass cannot see an
    // antidependency — different file, different symbol, so it exits on its first
    // line — and the antidependency pass says nothing about overlapping writes.
    const conflicts = [
      ...detectCollisions(scope, active),
      ...detectAntidependencies({ ...scope, reads }, active),
    ].sort((a, b) => SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity]);

    // "You've got mail" rides along on every claim, so agents notice their inbox
    // without polling (MCP has no push channel).
    const unread = this.store.unreadCount(input.agentId, input, input.sessionId);
    const mail = unread > 0 ? { unreadMessages: unread } : {};
    const split = this.forkSplitWarning(repoKey, input.repo);

    const hard = conflicts.find((c) => c.severity === "hard");
    // Counted whether or not the claim is granted — a refused claim is a collision that
    // happened, and forcing past one is the single most interesting event on the board.
    const record = (): void => {
      for (const c of conflicts) {
        this.store.recordConflict({
          repoKey,
          kind: c.kind,
          severity: c.severity,
          forced: Boolean(hard && input.force),
        });
      }
    };

    if (hard && !input.force) {
      const blocking = conflicts.filter((c) => c.severity === "hard");
      // Register for a release notice, so "wait" stops meaning "poll". One row per
      // blocking claim; the store sends the message itself on complete, release or
      // expiry — expiry never passes through here, so it could not be done from here.
      let fresh = false;
      for (const claimId of new Set(blocking.map((c) => c.claimId))) {
        const waiter = {
          agentId: input.agentId,
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          claimId,
          repo: input.repo,
          repoKey,
        };
        if (this.store.addWaiter(waiter)) fresh = true;
      }
      // A hook retries a blocked edit every time the agent reaches for it. That is one
      // collision, not one per attempt — the waiter row already says this agent saw it.
      if (fresh) record();
      return {
        claimId: null,
        conflicts,
        blocking: true,
        recommendation: "stand_down",
        alternatives: buildAlternatives({
          blocking,
          active,
          history: this.store.recentClaims(repoKey, DEPENDENCY_WINDOW_MS),
          policy: this.policy,
          agentId: input.agentId,
        }),
        ...mail,
        ...split,
      };
    }

    record();
    const claim = this.store.createClaim({
      agentId: input.agentId,
      repo: input.repo,
      ...(input.repoId ? { repoId: input.repoId } : {}),
      // Must travel with the write, not just the lookup: a claim stored under a key the
      // reader never computes is invisible, which is the whole class of bug this fixes.
      ...(input.projectId ? { projectId: input.projectId } : {}),
      branch: input.branch,
      files: input.files,
      symbols: input.symbols,
      // Stored, not just used for the check above: heartbeat needs them to answer
      // "has anything I built on moved since?" — the case claim-time detection cannot
      // see, because at claim time nobody had touched it yet.
      ...(reads.length ? { reads } : {}),
      purpose: input.purpose,
      ...(input.etaMinutes != null ? { etaMinutes: input.etaMinutes } : {}),
      ...(hard && input.force ? { forced: true } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.label ? { label: input.label } : {}),
    });
    return {
      claimId: claim.id,
      conflicts,
      blocking: false,
      recommendation: "proceed",
      ...mail,
      ...split,
    };
  }

  /**
   * Warn when another *active* agent is on a repo with the same name under a different
   * owner — a fork and its upstream, coordinating in separate spaces.
   *
   * Deliberately advisory, and deliberately not a partition rule: two unrelated teams
   * can both own a repo called `api`, so merging on name would be the same silent
   * failure pointed the other way. This only ever adds a sentence to the response.
   */
  private forkSplitWarning(repoKey: string, repo: string): { projectWarning?: string } {
    const others = this.store
      .listClaims({ status: "active" })
      .filter((c) => (c.repoKey ?? "") !== repoKey && looksLikeForkSplit(c.repo, repo));
    const other = others[0];
    if (!other) return {};
    return {
      projectWarning:
        `Possible fork split: ${other.agentId} is active on "${other.repo}" while you are on ` +
        `"${repo}". Same project under a different owner coordinates separately, so neither of ` +
        `you will see the other's claims. Fix it by setting "projectId: <name>" in ` +
        `.tower/policy.yaml on both machines, or by pointing both at the same remote.`,
    };
  }

  /**
   * Plan-time duplicate check (DEV-01). The waste this prevents happens *before* any
   * file exists — by the time an agent touches a claimable path the research tokens are
   * already spent, and if the two agents pick different filenames no file-level check
   * ever fires. One call per task, at the moment the agent decides what to do.
   */
  proposeIntent(input: ProposeIntentInput): ProposeIntentOutput {
    const repoKey = resolveRepoKey(input.repoId, input.repo, input.projectId);
    const cutoff = Date.now() - RECENT_INTENT_MS;
    const candidates = this.store
      .listClaims({ repo: input.repo })
      .filter((c) => (c.repoKey ?? repoKey) === repoKey)
      .filter((c) => c.status === "active" || c.createdAt >= cutoff);

    // Delegated work counts as work. A task already open or accepted is somebody's
    // stated plan just as much as a claim is — matching only against other *intents*
    // let propose_intent return "proceed" while the same job sat in the task queue.
    const taskClaims = this.store
      .listTasks({
        repo: input.repo,
        ...(input.repoId ? { repoId: input.repoId } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
      })
      .filter((t) => t.status === "open" || t.status === "accepted")
      // A task meant for the asker is the work it is announcing, not a duplicate of it.
      .filter((t) => {
        const owner = t.assigneeAgentId ?? t.toAgentId;
        return owner === "*" || !isAddressedTo(owner, input.agentId);
      })
      .map((t): Claim => ({
        id: t.id,
        agentId: t.assigneeAgentId ?? t.toAgentId,
        repo: t.repo,
        branch: "",
        files: [],
        symbols: [],
        purpose: t.body,
        status: "active",
        createdAt: t.createdAt,
        expiresAt: t.updatedAt,
      }));

    const matches = matchIntent(input.purpose, [...candidates, ...taskClaims], {
      agentId: input.agentId,
      sessionId: input.sessionId,
      label: input.label,
    });
    return {
      matches,
      duplicate: matches.length > 0,
      recommendation: matches.length > 0 ? "stand_down" : "proceed",
    };
  }

  checkCollision(input: CheckCollisionInput): CheckCollisionOutput {
    const active = this.store.activeClaims(
      resolveRepoKey(input.repoId, input.repo, input.projectId),
    );
    const scope = {
      ...(input.agentId ? { agentId: input.agentId } : {}),
      sessionId: input.sessionId,
      label: input.label,
      files: input.files,
      symbols: input.symbols,
      branch: input.branch,
    };
    // `guard` runs this before claiming, so it has to see antidependencies too —
    // otherwise the enforcement path is blind to exactly the case the claim path warns
    // about, and a hook would wave through the edit a claim would have flagged.
    const conflicts = [
      ...detectCollisions(scope, active),
      ...detectAntidependencies(
        { ...scope, ...(input.reads ? { reads: input.reads } : {}) },
        active,
      ),
    ].sort((a, b) => SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity]);
    return { conflicts };
  }

  /** Record what an agent read, so its next claim carries a read set it never had to
   * remember. Fed by the PostToolUse hook watching Read. */
  recordReads(input: RecordReadsInput): RecordReadsOutput {
    const repoKey = resolveRepoKey(input.repoId, input.repo, input.projectId);
    const named = input.reads.filter((r) => r.symbol !== "");
    this.store.recordReads(input, repoKey, named);
    // Warn now. This is the cheapest moment an agent can learn that someone is changing
    // what it just read — before a plan has been built on it. Before 0.12.0 the read was
    // stored silently and the agent found out at its next claim, after spending the
    // tokens to plan the edit.
    const conflicts = detectAntidependencies(
      {
        agentId: input.agentId,
        sessionId: input.sessionId,
        label: input.label,
        files: [],
        symbols: [],
        reads: named,
        ...(input.branch ? { branch: input.branch } : {}),
      },
      this.store.activeClaims(repoKey),
    );
    return { ok: true, recorded: named.length, conflicts };
  }

  /**
   * Keep a claim alive, and answer the question the claim could not: has anything this
   * work was built on moved since?
   *
   * Detection at claim time only sees claims already open. When this agent claimed
   * first and someone changed a declaration afterwards, nothing would ever have told
   * it. Heartbeat is the one call an agent already makes on a timer, so the answer
   * rides along — no push channel required, no polling, no extra tokens.
   */
  heartbeat(input: HeartbeatInput): HeartbeatOutput {
    const beat = { ...this.store.heartbeat(input.claimId), invalidations: [] as Conflict[] };
    const claim = this.store.getClaim(input.claimId);
    if (!beat.ok || !claim || !claim.reads?.length) return beat;

    const repoKey = claimRepoKey(claim);
    const invalidations = detectAntidependencies(
      {
        agentId: claim.agentId,
        sessionId: claim.sessionId,
        label: claim.label,
        files: claim.files,
        symbols: claim.symbols,
        reads: claim.reads,
        branch: claim.branch,
      },
      this.store.activeClaims(repoKey),
      // A contract that actually moved, or one somebody has declared is about to — the
      // second is what lets work already in flight adapt before the change lands.
    ).filter((c) => c.severity === "hard" || c.declaredSigText !== undefined);

    return invalidations.length ? { ...beat, invalidations } : beat;
  }

  completeClaim(input: CompleteClaimInput): CompleteClaimOutput {
    const before = this.store.getClaim(input.claimId);
    const ok = this.store.completeClaim(input.claimId, input.commitSha);
    if (!ok || !before || !input.symbols?.length) return { ok, notified: 0 };
    return { ok, notified: this.announceLanded(before, input.symbols) };
  }

  /**
   * Tell every active reader of a declaration what it landed as. Fires whenever a reader
   * could have been told something now untrue: the declaration moved, or its holder had
   * declared a contract — which it may or may not have kept. Returns agents messaged.
   */
  private announceLanded(claim: Claim, landed: SymbolRef[]): number {
    const readers = this.store
      .activeClaims(claimRepoKey(claim))
      .filter((c) => !sameActor(c, claim));
    const told = new Set<string>();

    for (const final of landed) {
      if (!final.sig || !final.sigText) continue;
      const held = claim.symbols.find((s) => s.file === final.file && s.symbol === final.symbol);
      if (!held) continue;
      const moved = held.sig ? held.sig !== final.sig : false;
      if (!moved && !held.declares) continue;

      const body = contractNotice({
        holder: claim.agentId,
        file: final.file,
        symbol: final.symbol,
        landed: { sig: final.sig, sigText: final.sigText },
        ...(held.declares ? { declared: held.declares } : {}),
      });
      for (const reader of readers) {
        const read = (reader.reads ?? []).some(
          (r) => r.file === final.file && r.symbol === final.symbol,
        );
        if (!read) continue;
        this.store.sendMessage({
          fromAgentId: "tower",
          toAgentId: reader.agentId,
          ...(reader.sessionId ? { toSessionId: reader.sessionId } : {}),
          repo: reader.repo,
          ...(reader.repoKey ? { repoKey: reader.repoKey } : {}),
          kind: "message",
          body,
        });
        told.add(reader.agentId);
      }
    }
    return told.size;
  }

  releaseClaim(input: ReleaseClaimInput): OkOutput {
    return { ok: this.store.releaseClaim(input.claimId) };
  }

  listClaims(input: ListClaimsInput): ListClaimsOutput {
    return { claims: this.store.listClaims(input) };
  }

  logDecision(input: LogDecisionInput): LogDecisionOutput {
    const d = this.store.logDecision(input);
    return { id: d.id };
  }

  getDecisions(input: GetDecisionsInput): GetDecisionsOutput {
    return { decisions: this.store.getDecisions(input) };
  }

  boardSnapshot(): BoardSnapshot {
    const claims = this.store.listClaims({ status: "active" });
    return {
      claims,
      conflicts: pairwiseCollisions(claims),
      messages: this.store.listMessages({ limit: 50 }),
      // Newest 100 — matches the 50-message reply window and keeps the DOM bounded.
      tasks: this.store.listTasks({ limit: 100 }),
      workers: this.store.listWorkers(WORKER_CONNECTED_MS, WORKER_ONLINE_MS),
      rules: this.store.getDecisions({ tags: ["rule"] }).slice(0, 20),
      now: Date.now(),
    };
  }

  heartbeatWorker(input: HeartbeatWorkerInput): HeartbeatWorkerOutput {
    this.store.heartbeatWorker(input);
    this.store.sessions.join(input, input.agentId);
    const { sessionId } = input;
    // Without a session (0.12) there is nothing to tell its windows apart by.
    const warning = sessionId
      ? this.store.sessions.beat({ ...input, sessionId, mode: input.mode ?? "interactive" })
      : undefined;
    // A live heartbeat is proof the owner is alive, so its claims should not lapse
    // underneath it (TWR-11).
    this.store.touchClaimsFor(input.agentId, sessionId);
    if (sessionId) this.store.tasks.renewLeases(sessionId);
    return { ok: true, ...(warning ? { warning } : {}) };
  }

  /** The editor closed: let go of what this window holds, and leave its siblings alone.
   * Returns how many claims were released. */
  endSession(actor: Actor): number {
    const mine = this.store.listClaims({ status: "active" }).filter((c) => sameActor(c, actor));
    for (const c of mine) this.store.releaseClaim(c.id);
    if (actor.sessionId) {
      this.store.forgetReads(actor.sessionId);
      this.store.sessions.end(actor.sessionId);
      this.store.tasks.expireLeases(actor.sessionId);
      this.reclaimLapsed({ tellHolder: false }); // it closed on purpose, nobody is there
    }
    return mine.length;
  }

  sendMessage(input: SendMessageInput): SendMessageOutput {
    return this.store.transaction(() => {
      const { id } = this.store.sendMessage(input);
      // A task message is also a lifecycle object (same id) the worker can accept/complete.
      if (input.kind === "task") {
        this.store.createTask({ ...input, id });
        if (input.toAgentId === "*" && input.files?.length) {
          this.preferWellPlaced(id, input, input.files);
        }
        this.store.offerTask(id, { fromSessionId: input.sessionId });
      }
      return { id };
    });
  }

  /** Give agents who could start on these files at once a head start on the others. */
  private preferWellPlaced(taskId: string, input: SendMessageInput, files: string[]): void {
    const around = this.store.sessions
      .on(input, SESSION_LIVE_MS)
      .filter((s) => s.agentId !== input.fromAgentId);
    const active = this.store.activeClaims(
      resolveRepoKey(input.repoId, input.repo, input.projectId),
    );
    this.store.tasks.hold(taskId, worsePlaced(files, around, active));
  }

  fetchMessages(input: FetchMessagesInput): FetchMessagesOutput {
    return { messages: this.store.fetchMessages(input) };
  }

  /** Read-only count of what's waiting for an agent: unread messages + open tasks
   * addressed to it (or "*"). Marks nothing read — this is the interactive nudge. */
  pending(input: PendingInput): PendingOutput {
    const { repo } = input;
    const unreadMessages = this.store.unreadCount(
      input.agentId,
      repo ? { ...input, repo } : undefined,
      input.sessionId,
    );
    const openTasks = this.store.listTasks({
      ...(repo ? { repo } : {}),
      ...(input.repoId ? { repoId: input.repoId } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      forAgentId: input.agentId,
      status: "open",
    }).length;
    return { unreadMessages, openTasks };
  }

  acceptTask({ taskId, ...caller }: AcceptTaskInput): AcceptTaskOutput {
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

  /**
   * Take back what silent agents were holding. Nothing calls Tower when an editor
   * crashes, so this has to run on a timer: the server does it every few seconds.
   */
  sweep(): void {
    this.store.sweepExpired();
    this.reclaimLapsed({ tellHolder: true });
    if (!this.store.tasks.hasHoldsToRelease()) return;
    // They were not even offered it while someone better placed had first call.
    this.store.transaction(() => {
      for (const { taskId, agentId } of this.store.tasks.releaseHolds()) {
        this.store.offerTask(taskId, { toAgentId: agentId });
      }
    });
  }

  private reclaimLapsed({ tellHolder }: { tellHolder: boolean }): void {
    if (!this.store.tasks.hasLapsed()) return;
    const lapses = this.store.transaction(() => {
      const taken = this.store.tasks.reclaimLapsed();
      for (const lapse of taken) this.announceLapse(lapse, tellHolder);
      return taken;
    });
    for (const { task } of lapses) if (task.status === "failed") this.onTaskCompleted?.(task);
  }

  private announceLapse({ task, repoKey, agentId, sessionId }: Lapse, tellHolder: boolean): void {
    const about = {
      fromAgentId: "tower",
      repo: task.repo,
      ...(repoKey ? { repoKey } : {}),
      replyTo: task.id,
    };
    const title = task.body.slice(0, 120);
    this.store.sendMessage({
      ...about,
      toAgentId: task.fromAgentId,
      kind: "task_update",
      body:
        task.status === "failed"
          ? `[FAILED] ${task.result} — ${title}`
          : `[REOPENED] ${agentId} stopped responding, so this is open again — ${title}`,
    });
    if (task.status === "open") this.store.offerTask(task.id);
    if (!tellHolder) return;
    // A laptop that slept wakes up still believing the task is its own.
    this.store.sendMessage({
      ...about,
      toAgentId: agentId,
      toSessionId: sessionId,
      kind: "message",
      body:
        `Tower didn't hear from you for a while, so this task was given back and someone ` +
        `else may be on it. Stop working on it — ${title}`,
    });
  }

  /** Any call from a session proves it is alive, so it keeps what it holds. */
  touchSession(sessionId: string): void {
    this.store.sessions.touch(sessionId);
    this.store.tasks.renewLeases(sessionId);
  }

  /** Optional hook fired when a task finishes (done or failed) — the HTTP transport
   * wires web push here so the delegator's phone hears the outcome. */
  onTaskCompleted?: (task: DelegatedTask) => void;

  completeTask(input: CompleteTaskInput): OkOutput {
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
      const id = this.store.tasks.resolveId(input.taskId)!;
      const task = this.store.getTask(id)!;
      this.announceResult(task, input);
      this.offerNext(task, input);
      return task;
    });
    if (done) this.onTaskCompleted?.(done);
    return { ok: done !== undefined };
  }

  /** Close the loop on the COMMS channel so the delegator hears the outcome. */
  private announceResult(task: DelegatedTask, input: CompleteTaskInput): void {
    const repoKey = this.store.tasks.repoKey(task.id);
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
    this.store.sendMessage({
      fromAgentId: input.agentId,
      sessionId: input.sessionId,
      toAgentId: task.fromAgentId,
      repo: task.repo,
      ...(repoKey ? { repoKey } : {}),
      kind: "task_update",
      body: `[${verdict}] ${input.result || task.body}${refs ? ` (${refs})` : ""}${files}`,
      replyTo: task.id,
    });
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

  listTasks(input: ListTasksInput): ListTasksOutput {
    return { tasks: this.store.listTasks(input) };
  }

  /** Create a delegated task directly (the board's mobile send box). */
  createTask(input: CreateTaskInput): SendMessageOutput {
    return this.sendMessage({
      fromAgentId: input.fromAgentId,
      toAgentId: input.toAgentId,
      repo: input.repo,
      kind: "task",
      body: input.body,
      ...(input.size ? { size: input.size } : {}),
      ...(input.files ? { files: input.files } : {}),
    });
  }

  /** Optional hook fired when a worker parks a task for human approval — the HTTP
   * transport wires web push here so a phone buzzes without the board being open. */
  onApprovalRequested?: (task: DelegatedTask) => void;

  requestApproval({ taskId, ...caller }: RequestApprovalInput): OkOutput {
    const ok = this.store.tasks.requestApproval(taskId, caller);
    if (ok) this.onApprovalRequested?.(this.store.getTask(this.store.tasks.resolveId(taskId)!)!);
    return { ok };
  }

  resolveApproval(input: ResolveApprovalInput): OkOutput {
    return this.store.transaction(() => {
      const ok = this.store.resolveApproval(input.taskId, input.approved);
      if (!ok) return { ok };
      const id = this.store.tasks.resolveId(input.taskId)!;
      if (input.approved) {
        this.store.offerTask(id);
        return { ok };
      }
      // Rejection is terminal (the store marks the task failed) — tell the delegator
      // instead of leaving them waiting on a task that will never run.
      const task = this.store.getTask(id)!;
      const repoKey = this.store.tasks.repoKey(id);
      this.store.sendMessage({
        fromAgentId: task.assigneeAgentId ?? "board",
        toAgentId: task.fromAgentId,
        repo: task.repo,
        ...(repoKey ? { repoKey } : {}),
        kind: "task_update",
        body: `[FAILED] rejected by a human on the board — ${task.body.slice(0, 120)}`,
        replyTo: task.id,
      });
      return { ok };
    });
  }

  nextTask(input: NextTaskInput): NextTaskOutput {
    // Sequencer reasons over all active claims regardless of branch. Identity has to
    // travel with the lookup: a claim registered with a repoId is invisible to a query
    // that only knows the repo string.
    const active = this.store.listClaims({
      repo: input.repo,
      ...(input.repoId ? { repoId: input.repoId } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      status: "active",
    });
    return nextTask(this.policy, input.candidates, active, input.agentId);
  }
}
