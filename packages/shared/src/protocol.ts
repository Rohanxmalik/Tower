import { z } from "zod";

/**
 * Tower protocol — the single source of truth for every wire type and MCP tool
 * contract. Zod schemas are the validation boundary; TypeScript types are inferred
 * from them so the two can never drift.
 */

/** One version string for the whole release: the MCP server, the remote client and
 * `/health` all report this, and the worker warns when major.minor drifts from the
 * server it talks to. Bump together with packages/cli/package.json. */
export const TOWER_VERSION = "0.13.0";

// ---------------------------------------------------------------------------
// Core domain types
// ---------------------------------------------------------------------------

export const SymbolKind = z.enum(["function", "class", "method", "type", "file"]);
export type SymbolKind = z.infer<typeof SymbolKind>;

/** How work can reach a session: `listening` is an editor session Tower can wake,
 * `interactive` one it can't (it finds out on its next prompt), `worker` a `tower work`
 * daemon. */
export const SessionMode = z.enum(["listening", "interactive", "worker"]);
export type SessionMode = z.infer<typeof SessionMode>;

/** One `<person>/<runner>` address can be running several times at once; these tell the
 * instances apart. Optional everywhere, because older clients send neither. */
const actorFields = {
  sessionId: z.string().min(1).optional(),
  label: z.string().min(1).optional(),
};

/** Caps how much unfinished work an agent is handed at once. */
const maxConcurrent = z.number().int().positive().optional();

/** A reference to a code symbol an agent intends to touch. `symbol: ""` means the whole file. */
export const SymbolRef = z.object({
  file: z.string().min(1),
  symbol: z.string(),
  kind: SymbolKind.optional(),
  /**
   * Fingerprint of the symbol's **declaration** — not its body — when it was read or
   * written. A claim is only as fresh as the read that produced it: two agents can write
   * different symbols and still collide, when one moves a contract the other read
   * against. Comparing declarations catches that; comparing bodies would fire on every
   * reformat and be switched off within a week. Scheme-tagged (`c1:`) so the algorithm
   * can change without silently comparing apples to oranges.
   */
  sig: z.string().optional(),
  /**
   * The normalized declaration, capped. Carried so a staleness report can show what
   * moved — `verify(token)` → `verify(token, opts)` — instead of telling the agent to
   * re-read the file. Tower exists to spend fewer tokens, not more.
   */
  sigText: z.string().max(240).optional(),
  /**
   * Contract-first: the declaration this symbol **will** have once your change lands —
   * `verify(token: string, opts: Opts): boolean`. Only meaningful on a symbol you are
   * claiming. Anyone whose work reads the symbol is handed this text immediately, so
   * they can code against the new contract in parallel instead of waiting for yours
   * to land. Tower checks it against what you actually wrote when you complete.
   */
  declares: z.string().max(240).optional(),
});
export type SymbolRef = z.infer<typeof SymbolRef>;

export const ClaimStatus = z.enum(["active", "completed", "expired", "released"]);
export type ClaimStatus = z.infer<typeof ClaimStatus>;

export const Claim = z.object({
  id: z.string(),
  agentId: z.string().min(1),
  repo: z.string().min(1),
  /** Root commit sha — identical across clones and forks. See `resolveRepoKey`. */
  repoId: z.string().optional(),
  /** The partition key claims are actually compared on: `repoId` or the normalized repo. */
  repoKey: z.string().optional(),
  branch: z.string().min(1),
  files: z.array(z.string()),
  symbols: z.array(SymbolRef),
  /** The declarations this work was built on, as read. Enables heartbeat to report
   * one moving after the claim was taken. */
  reads: z.array(SymbolRef).optional(),
  purpose: z.string(),
  status: ClaimStatus,
  etaMinutes: z.number().int().positive().optional(),
  createdAt: z.number().int(),
  expiresAt: z.number().int(),
  commitSha: z.string().optional(),
  ...actorFields,
});
export type Claim = z.infer<typeof Claim>;

export const Severity = z.enum(["hard", "soft", "info"]);
export type Severity = z.infer<typeof Severity>;

/**
 * `write_write` — the classic: two agents editing the same thing.
 * `write_read` — an antidependency: someone is changing, or has already changed, a
 * declaration you built against. Different symbols, often different files, so the
 * write-write pass is structurally blind to it.
 */
export const ConflictKind = z.enum(["write_write", "write_read"]);
export type ConflictKind = z.infer<typeof ConflictKind>;

export const Conflict = z.object({
  claimId: z.string(),
  agentId: z.string(),
  severity: Severity,
  reason: z.string(),
  overlap: z.array(SymbolRef),
  etaMinutes: z.number().int().positive().optional(),
  kind: ConflictKind.default("write_write"),
  /** For `write_read`: the declaration as you read it, and as it stands now. Carried so
   * an agent can patch its call sites from the delta instead of re-reading the file. */
  wasSigText: z.string().max(240).optional(),
  nowSigText: z.string().max(240).optional(),
  /** For `write_read`: the contract the holder has *declared* it is about to write.
   * When present the conflict is never `hard` — you have the new signature, so code
   * against it and carry on rather than waiting for theirs to land. */
  declaredSigText: z.string().max(240).optional(),
});
export type Conflict = z.infer<typeof Conflict>;

export const Decision = z.object({
  id: z.string(),
  title: z.string().min(1),
  body: z.string(),
  author: z.string().min(1),
  tags: z.array(z.string()),
  relatedFiles: z.array(z.string()),
  createdAt: z.number().int(),
});
export type Decision = z.infer<typeof Decision>;

export const Task = z.object({
  id: z.string().min(1),
  module: z.string().min(1),
  description: z.string().optional(),
});
export type Task = z.infer<typeof Task>;

/** Message kinds: chat, a task request for another agent, or a status update on one. */
export const MessageKind = z.enum(["message", "task", "task_update"]);
export type MessageKind = z.infer<typeof MessageKind>;

/** Who a message is from, as far as Tower knows: a person, an agent, Tower itself, or a
 * sender this repo has never seen, who wakes nobody. */
export const MessageOrigin = z.enum(["human", "agent", "system", "unknown"]);
export type MessageOrigin = z.infer<typeof MessageOrigin>;

/** An async agent-to-agent message (the "Slack" in Slack-for-agents). */
export const Message = z.object({
  id: z.string(),
  repo: z.string().min(1),
  fromAgentId: z.string().min(1),
  /** Target agent id, or "*" to broadcast to everyone on the repo. */
  toAgentId: z.string().min(1),
  kind: MessageKind,
  body: z.string().min(1),
  /** Thread parent (e.g. a task_update pointing at the original task). */
  replyTo: z.string().optional(),
  createdAt: z.number().int(),
  readAt: z.number().int().optional(),
  /** The conversation this belongs to. */
  threadId: z.string().optional(),
  expectsReply: z.boolean().optional(),
  /** Stored but not waking anyone — see `SendMessageOutput.heldReason`. */
  held: z.boolean().optional(),
  /** Left out for an ordinary agent. */
  origin: MessageOrigin.optional(),
});
export type Message = z.infer<typeof Message>;

// ---------------------------------------------------------------------------
// MCP tool I/O contracts (20 tools)
// ---------------------------------------------------------------------------

export const ClaimIntentInput = z.object({
  agentId: z.string().min(1),
  repo: z.string().min(1),
  /** Root commit sha (`git rev-list --max-parents=0 HEAD`). Send it and forks of the
   * same project coordinate with each other; omit it and the normalized repo URL is
   * used instead, which still collapses spelling differences but not forks. */
  repoId: z.string().optional(),
  /** Hand-set team override from `.tower/policy.yaml`; beats `repoId`. */
  projectId: z.string().optional(),
  branch: z.string().min(1),
  files: z.array(z.string()).default([]),
  symbols: z.array(SymbolRef).default([]),
  /**
   * The declarations this work was written against, with the `sig` they carried when the
   * agent read them. A claim is only as fresh as the read that produced it: without this,
   * an agent that read `verify(token)` and writes a caller in another file collides with
   * nobody, and finds out at CI. Optional — omit it and behaviour is exactly as before.
   */
  reads: z.array(SymbolRef).optional(),
  purpose: z.string().default(""),
  etaMinutes: z.number().int().positive().optional(),
  /** Claim anyway despite a hard conflict. Recorded, so the board shows who forced what. */
  force: z.boolean().optional(),
  ...actorFields,
});
export type ClaimIntentInput = z.infer<typeof ClaimIntentInput>;

/** What an agent should do next — the server's directive, not just its data. */
export const Recommendation = z.enum(["proceed", "stand_down"]);
export type Recommendation = z.infer<typeof Recommendation>;

/**
 * What a refused agent can do instead of stopping. Before 0.12.0 a refusal said only
 * `stand_down`, and the rules `tower setup` writes said "stop and ask the user" — so a
 * single conflict parked the agent until a human noticed. This is the answer to "then
 * what?", carried on the refusal itself so the agent never has to know to ask.
 */
export const Alternatives = z.object({
  /**
   * Stay out of these for now: every symbol the blocking claims hold, plus code Tower
   * has seen written *against* them (inferred from recorded reads — no policy file
   * needed). Anything not listed is free to work on.
   */
  avoid: z.array(SymbolRef),
  /** A task the sequencer says is safe to start now. Only when `.tower/policy.yaml`
   * defines modules; otherwise `null`, and `avoid` is the guide. */
  nextTask: Task.nullable(),
  /** Tower will message you when the blocking claim ends — completed, released or
   * expired — so there is no need to keep retrying. */
  notifyOnRelease: z.boolean(),
  /** One line the agent can act on without parsing the rest. */
  advice: z.string(),
});
export type Alternatives = z.infer<typeof Alternatives>;

export const ClaimIntentOutput = z.object({
  /** `null` when the claim was refused — a hard conflict without `force`. */
  claimId: z.string().nullable(),
  conflicts: z.array(Conflict),
  /** True when the claim was refused. Stop and ask the human; re-send with `force: true`
   * only if they say so. */
  blocking: z.boolean().default(false),
  recommendation: Recommendation.default("proceed"),
  /** Unread inbox count for the claiming agent — "you've got mail" on every claim. */
  unreadMessages: z.number().int().nonnegative().optional(),
  /** Set when another active agent is on a repo with the same name under a different
   * owner — i.e. a fork and its upstream, coordinating in separate spaces. Advisory:
   * the claim still succeeds. Silence was the original failure, so this never is. */
  projectWarning: z.string().optional(),
  /** Present only when the claim was refused: what you can do instead of waiting. */
  alternatives: Alternatives.optional(),
});
export type ClaimIntentOutput = z.infer<typeof ClaimIntentOutput>;

/** A claim whose stated purpose describes the same work as a proposed intent. */
export const IntentMatch = z.object({
  claimId: z.string(),
  agentId: z.string(),
  purpose: z.string(),
  /** 0-1 lexical overlap between the two purposes. */
  score: z.number(),
  since: z.number().int(),
  files: z.array(z.string()),
});
export type IntentMatch = z.infer<typeof IntentMatch>;

/**
 * Announce *what you plan to work on*, before doing the research — the cheapest possible
 * check and the only one that catches duplicated effort when the two agents would pick
 * different filenames.
 */
export const ProposeIntentInput = z.object({
  agentId: z.string().min(1),
  repo: z.string().min(1),
  repoId: z.string().optional(),
  /** Hand-set team override from `.tower/policy.yaml`; beats `repoId`. */
  projectId: z.string().optional(),
  /** Plain English: "write a blog post about prompt injection". */
  purpose: z.string().min(1),
  ...actorFields,
});
export type ProposeIntentInput = z.infer<typeof ProposeIntentInput>;

export const ProposeIntentOutput = z.object({
  matches: z.array(IntentMatch),
  /** True when somebody is already doing this. Ask the human before spending tokens. */
  duplicate: z.boolean().default(false),
  recommendation: Recommendation.default("proceed"),
});
export type ProposeIntentOutput = z.infer<typeof ProposeIntentOutput>;

export const CheckCollisionInput = z.object({
  repo: z.string().min(1),
  repoId: z.string().optional(),
  /** Hand-set team override from `.tower/policy.yaml`; beats `repoId`. */
  projectId: z.string().optional(),
  branch: z.string().min(1),
  files: z.array(z.string()).default([]),
  symbols: z.array(SymbolRef).default([]),
  /** Declarations this work was written against — see `ClaimIntentInput.reads`. */
  reads: z.array(SymbolRef).optional(),
  agentId: z.string().optional(),
  ...actorFields,
});
export type CheckCollisionInput = z.infer<typeof CheckCollisionInput>;

export const CheckCollisionOutput = z.object({ conflicts: z.array(Conflict) });
export type CheckCollisionOutput = z.infer<typeof CheckCollisionOutput>;

export const HeartbeatInput = z.object({ claimId: z.string().min(1) });
export type HeartbeatInput = z.infer<typeof HeartbeatInput>;

export const HeartbeatOutput = z.object({
  ok: z.boolean(),
  expiresAt: z.number().int(),
  /**
   * Declarations this claim was built on that have moved since. MCP has no push
   * channel, so this rides the call an agent already makes every ~60s — it learns
   * mid-edit, with no extra round trip and no polling. Each carries the old and new
   * signature so the agent patches its call sites instead of re-reading the file.
   */
  invalidations: z.array(Conflict).default([]),
});
export type HeartbeatOutput = z.infer<typeof HeartbeatOutput>;

/** What the PostToolUse hook saw an agent read, so a read set costs the agent nothing. */
export const RecordReadsInput = z.object({
  agentId: z.string().min(1),
  repo: z.string().min(1),
  repoId: z.string().optional(),
  projectId: z.string().optional(),
  /** So a read of work happening on another branch is warned as `soft`, not `hard`. */
  branch: z.string().optional(),
  reads: z.array(SymbolRef).default([]),
  ...actorFields,
});
export type RecordReadsInput = z.infer<typeof RecordReadsInput>;

export const RecordReadsOutput = z.object({
  ok: z.boolean(),
  recorded: z.number().int(),
  /**
   * Warned at the moment of reading: someone else is changing what you just read. The
   * cheapest point to find out — before any planning has been built on it. Waiting for
   * the edit to learn this meant spending the whole plan's tokens first.
   */
  conflicts: z.array(Conflict).default([]),
});
export type RecordReadsOutput = z.infer<typeof RecordReadsOutput>;

export const CompleteClaimInput = z.object({
  claimId: z.string().min(1),
  commitSha: z.string().optional(),
  /**
   * The claimed symbols as they stand after your change, with fresh `sig`/`sigText`.
   * Where a declaration actually moved, everyone whose work reads it is messaged the new
   * signature — and told whether it matches the contract you declared. Optional; the
   * `tower complete` CLI and post-commit hook fill it in from the working tree.
   */
  symbols: z.array(SymbolRef).optional(),
});
export type CompleteClaimInput = z.infer<typeof CompleteClaimInput>;

export const ReleaseClaimInput = z.object({ claimId: z.string().min(1) });
export type ReleaseClaimInput = z.infer<typeof ReleaseClaimInput>;

export const OkOutput = z.object({ ok: z.boolean() });

export const CompleteClaimOutput = OkOutput.extend({
  /** Agents messaged because a declaration they read landed with a new signature. */
  notified: z.number().int().nonnegative().default(0),
});
export type CompleteClaimOutput = z.infer<typeof CompleteClaimOutput>;
export type OkOutput = z.infer<typeof OkOutput>;

export const ListClaimsInput = z.object({
  /** Hand-set team override from `.tower/policy.yaml`; beats `repoId`. */
  projectId: z.string().optional(),
  repo: z.string().optional(),
  repoId: z.string().optional(),
  branch: z.string().optional(),
  status: ClaimStatus.optional(),
});
export type ListClaimsInput = z.infer<typeof ListClaimsInput>;

export const ListClaimsOutput = z.object({ claims: z.array(Claim) });
export type ListClaimsOutput = z.infer<typeof ListClaimsOutput>;

export const LogDecisionInput = z.object({
  title: z.string().min(1),
  /** Scope the decision to a project. Omitted = the old global behaviour. */
  repo: z.string().optional(),
  /** Root commit sha — identical across clones and forks. See `resolveRepoKey`. */
  repoId: z.string().optional(),
  /** Hand-set team override from `.tower/policy.yaml`; beats `repoId`. */
  projectId: z.string().optional(),
  body: z.string().default(""),
  author: z.string().min(1),
  tags: z.array(z.string()).default([]),
  relatedFiles: z.array(z.string()).default([]),
});
export type LogDecisionInput = z.infer<typeof LogDecisionInput>;

export const LogDecisionOutput = z.object({ id: z.string() });
export type LogDecisionOutput = z.infer<typeof LogDecisionOutput>;

export const GetDecisionsInput = z.object({
  query: z.string().optional(),
  /** Scope the search to a project. Omitted = every decision, as before. */
  repo: z.string().optional(),
  /** Root commit sha — identical across clones and forks. See `resolveRepoKey`. */
  repoId: z.string().optional(),
  /** Hand-set team override from `.tower/policy.yaml`; beats `repoId`. */
  projectId: z.string().optional(),
  tags: z.array(z.string()).optional(),
  relatedFiles: z.array(z.string()).optional(),
});
export type GetDecisionsInput = z.infer<typeof GetDecisionsInput>;

export const GetDecisionsOutput = z.object({ decisions: z.array(Decision) });
export type GetDecisionsOutput = z.infer<typeof GetDecisionsOutput>;

export const NextTaskInput = z.object({
  agentId: z.string().min(1),
  repo: z.string().min(1),
  /** Root commit sha — identical across clones and forks. See `resolveRepoKey`. */
  repoId: z.string().optional(),
  /** Hand-set team override from `.tower/policy.yaml`; beats `repoId`. */
  projectId: z.string().optional(),
  candidates: z.array(Task).default([]),
});
export type NextTaskInput = z.infer<typeof NextTaskInput>;

export const NextTaskOutput = z.object({
  task: Task.nullable(),
  reason: z.string(),
});
export type NextTaskOutput = z.infer<typeof NextTaskOutput>;

/** Lifecycle of a delegated task: open → accepted → done | failed. */
export const TaskStatus = z.enum(["open", "accepted", "done", "failed"]);
export type TaskStatus = z.infer<typeof TaskStatus>;

/** Human-in-the-loop gate: a worker can park a task until someone approves it (e.g. from a phone). */
export const ApprovalState = z.enum(["pending", "approved", "rejected"]);
export type ApprovalState = z.infer<typeof ApprovalState>;

/** A delegated unit of work between agents (id doubles as the originating message id). */
export const DelegatedTask = z.object({
  id: z.string(),
  repo: z.string().min(1),
  fromAgentId: z.string().min(1),
  /** Direct assignee, or "*" — open to whoever accepts first. */
  toAgentId: z.string().min(1),
  body: z.string().min(1),
  status: TaskStatus,
  assigneeAgentId: z.string().optional(),
  /** Set when a worker is waiting on human approval before running (remote-approve mode). */
  approval: ApprovalState.optional(),
  /** Advisory size tag ("s" | "m" | "l") — big tasks prefer workers with capacity. */
  size: z.enum(["s", "m", "l"]).optional(),
  commitSha: z.string().optional(),
  prUrl: z.string().optional(),
  result: z.string().optional(),
  /** Files the run changed. 0 = the runner did nothing (board shows amber, not green
   * "done"); undefined = pre-0.8.0 task or not reported. */
  filesChanged: z.number().int().nonnegative().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  /** Files the task is expected to touch. */
  files: z.array(z.string()).optional(),
  /** When an accepted task stops being the assignee's unless they are still alive. */
  leaseUntil: z.number().int().optional(),
  /** How many times it has been accepted. */
  attempts: z.number().int().nonnegative().optional(),
});
export type DelegatedTask = z.infer<typeof DelegatedTask>;

/** Rough task size — advisory routing metadata ("l" tasks prefer fresh workers). */
export const TaskSize = z.enum(["s", "m", "l"]);
export type TaskSize = z.infer<typeof TaskSize>;

/** Create a delegated task directly (used by the board's mobile send box). */
export const CreateTaskInput = z.object({
  repo: z.string().min(1),
  body: z.string().min(1),
  fromAgentId: z.string().min(1).default("board"),
  toAgentId: z.string().min(1).default("*"),
  size: TaskSize.optional(),
  files: z.array(z.string()).optional(),
});
export type CreateTaskInput = z.infer<typeof CreateTaskInput>;

/** A worker parks a task for human approval before running it. */
export const RequestApprovalInput = z.object({
  taskId: z.string().min(1),
  agentId: z.string().min(1),
  sessionId: actorFields.sessionId,
  mode: SessionMode.optional(),
});
export type RequestApprovalInput = z.infer<typeof RequestApprovalInput>;

/** A human approves/rejects a parked task (from the board, incl. mobile). */
export const ResolveApprovalInput = z.object({
  taskId: z.string().min(1),
  approved: z.boolean(),
});
export type ResolveApprovalInput = z.infer<typeof ResolveApprovalInput>;

export const AcceptTaskInput = z.object({
  taskId: z.string().min(1),
  agentId: z.string().min(1),
  sessionId: actorFields.sessionId,
  mode: SessionMode.optional(),
  maxConcurrent,
});
export type AcceptTaskInput = z.infer<typeof AcceptTaskInput>;

/** Why an accept failed. `already_accepted` is the normal first-accept-wins outcome and
 * the one an agent most needs to tell apart from a genuine error. */
export const AcceptFailure = z.enum([
  "not_found",
  "already_accepted",
  "awaiting_approval",
  "rejected",
  "not_addressed",
  "held_for_session",
  "at_capacity",
]);
export type AcceptFailure = z.infer<typeof AcceptFailure>;

export const AcceptTaskOutput = z.object({
  ok: z.boolean(),
  task: DelegatedTask.nullable(),
  /** Present only when `ok` is false. A newer server may name a failure this version has
   * never heard of; losing the word is better than losing the whole reply. */
  reason: AcceptFailure.optional().catch(undefined),
  /** When it is worth trying again. */
  retryAfterMs: z.number().int().nonnegative().optional(),
});
export type AcceptTaskOutput = z.infer<typeof AcceptTaskOutput>;

export const CompleteTaskInput = z.object({
  taskId: z.string().min(1),
  agentId: z.string().min(1),
  success: z.boolean().default(true),
  result: z.string().default(""),
  commitSha: z.string().optional(),
  prUrl: z.string().optional(),
  /** How many files the run changed (0 = no-op). Surfaced on the board so a task that
   * committed nothing doesn't read as a green success. */
  filesChanged: z.number().int().nonnegative().optional(),
  sessionId: actorFields.sessionId,
});
export type CompleteTaskInput = z.infer<typeof CompleteTaskInput>;

export const ListTasksInput = z.object({
  repo: z.string().optional(),
  /** Root commit sha — identical across clones and forks. See `resolveRepoKey`. */
  repoId: z.string().optional(),
  /** Hand-set team override from `.tower/policy.yaml`; beats `repoId`. */
  projectId: z.string().optional(),
  status: TaskStatus.optional(),
  /** Tasks addressed to this agent (including "*" broadcasts). */
  forAgentId: z.string().optional(),
  assigneeAgentId: z.string().optional(),
});
export type ListTasksInput = z.infer<typeof ListTasksInput>;

export const ListTasksOutput = z.object({ tasks: z.array(DelegatedTask) });
export type ListTasksOutput = z.infer<typeof ListTasksOutput>;

/** Worker capacity: "ok", or "low" — cooling down after a rate-limit hit / over its
 * --budget. Vendors expose no "tokens remaining" API, so capacity is self-reported. */
export const WorkerStatus = z.enum(["ok", "low"]);
export type WorkerStatus = z.infer<typeof WorkerStatus>;

/**
 * Liveness, as three states rather than a binary.
 *
 * A 30-second on/off window made the board read "0 workers online" during active
 * multi-agent work, because `lastSeen` only moved on an explicit `heartbeat_worker`
 * that ordinary agent sessions never make. Widening the window alone would just let
 * stale entries linger, so "recently doing something" and "still here" are now
 * separate questions.
 */
export const Presence = z.enum(["working", "idle", "offline"]);
export type Presence = z.infer<typeof Presence>;

/** A worker daemon announcing it is online and ready to run delegated tasks. */
export const Worker = z.object({
  agentId: z.string().min(1),
  repo: z.string().min(1),
  /** Which local agent it runs: "claude" | "codex" | "cmd" (free-form for forward-compat). */
  runner: z.string().default(""),
  status: WorkerStatus.default("ok"),
  lastSeen: z.number().int(),
  /** working = tool activity or an active claim recently; idle = here but quiet. */
  presence: Presence.default("idle"),
  /** What this agent currently holds — the view that actually prevents duplicate work. */
  claims: z
    .array(z.object({ claimId: z.string(), purpose: z.string(), files: z.array(z.string()) }))
    .default([]),
});
export type Worker = z.infer<typeof Worker>;

export const HeartbeatWorkerInput = z.object({
  agentId: z.string().min(1),
  repo: z.string().min(1),
  /** Root commit sha — identical across clones and forks. See `resolveRepoKey`. */
  repoId: z.string().optional(),
  /** Hand-set team override from `.tower/policy.yaml`; beats `repoId`. */
  projectId: z.string().optional(),
  runner: z.string().default(""),
  status: WorkerStatus.default("ok"),
  sessionId: actorFields.sessionId,
  mode: SessionMode.optional(),
  maxConcurrent,
  /** The id this machine used before 0.13, so what was sent to it still arrives. */
  legacyId: z.string().min(1).optional(),
  /** A hash of the git email. Two different ones on one address mean two people share it. */
  personKey: z.string().min(1).optional(),
  /** The session named by `sessionId` is over: let go of what it holds. The only way a
   * client on another machine can say so; a 0.12 server ignores it. */
  ended: z.boolean().optional(),
});
export type HeartbeatWorkerInput = z.infer<typeof HeartbeatWorkerInput>;

export const HeartbeatWorkerOutput = OkOutput.extend({
  warning: z.string().optional(),
});
export type HeartbeatWorkerOutput = z.infer<typeof HeartbeatWorkerOutput>;

/** A browser push subscription (the board's "notify my phone" opt-in). HTTP-only —
 * not an MCP tool; validated at the /api/push-subscribe boundary. */
export const PushSubscriptionInput = z.object({
  endpoint: z.string().url(),
  keys: z.object({ p256dh: z.string().min(1), auth: z.string().min(1) }),
});
export type PushSubscriptionInput = z.infer<typeof PushSubscriptionInput>;

export const SendMessageInput = z.object({
  fromAgentId: z.string().min(1),
  toAgentId: z.string().min(1),
  repo: z.string().min(1),
  /** Root commit sha — identical across clones and forks. See `resolveRepoKey`. */
  repoId: z.string().optional(),
  /** Hand-set team override from `.tower/policy.yaml`; beats `repoId`. */
  projectId: z.string().optional(),
  body: z.string().min(1),
  kind: MessageKind.default("message"),
  replyTo: z.string().optional(),
  /** Advisory size for kind:"task" — see TaskSize. */
  size: TaskSize.optional(),
  sessionId: actorFields.sessionId,
  /** The sender is waiting on an answer. */
  expectsReply: z.boolean().optional(),
  /** Files the message or task is about. */
  files: z.array(z.string()).optional(),
});
export type SendMessageInput = z.infer<typeof SendMessageInput>;

/** Why a message was stored without waking its recipient. */
export const HeldReason = z.enum(["limit", "repeating", "stopped"]);
export type HeldReason = z.infer<typeof HeldReason>;

export const SendMessageOutput = z.object({
  id: z.string(),
  threadId: z.string().optional(),
  held: z.boolean().optional(),
  heldReason: HeldReason.optional(),
  warning: z.string().optional(),
});
export type SendMessageOutput = z.infer<typeof SendMessageOutput>;

export const FetchMessagesInput = z.object({
  agentId: z.string().min(1),
  repo: z.string().optional(),
  /** Root commit sha — identical across clones and forks. See `resolveRepoKey`. */
  repoId: z.string().optional(),
  /** Hand-set team override from `.tower/policy.yaml`; beats `repoId`. */
  projectId: z.string().optional(),
  /** Default true: only unread; fetching marks them read. */
  unreadOnly: z.boolean().default(true),
  /** Leaves out what was meant for another window of the same agent. */
  sessionId: actorFields.sessionId,
});
export type FetchMessagesInput = z.infer<typeof FetchMessagesInput>;

export const FetchMessagesOutput = z.object({ messages: z.array(Message) });
export type FetchMessagesOutput = z.infer<typeof FetchMessagesOutput>;

/** Read-only "what's waiting for me" — unread messages + open tasks addressed to the
 * agent (or "*"). Marks nothing read; powers the interactive nudge. */
export const PendingInput = z.object({
  agentId: z.string().min(1),
  repo: z.string().optional(),
  /** Root commit sha — identical across clones and forks. See `resolveRepoKey`. */
  repoId: z.string().optional(),
  /** Hand-set team override from `.tower/policy.yaml`; beats `repoId`. */
  projectId: z.string().optional(),
  sessionId: actorFields.sessionId,
});
export type PendingInput = z.infer<typeof PendingInput>;

export const PendingOutput = z.object({
  unreadMessages: z.number().int().nonnegative(),
  openTasks: z.number().int().nonnegative(),
});
export type PendingOutput = z.infer<typeof PendingOutput>;

// ---------------------------------------------------------------------------
// The push stream (HTTP only, not an MCP tool): GET /api/stream
// ---------------------------------------------------------------------------

export const EventType = z.enum(["message", "task_offered", "task_update", "claim_freed"]);
export type EventType = z.infer<typeof EventType>;

/** Something that should wake an agent. */
export const TowerEvent = z.object({
  /** The same thing twice has the same key: after a reconnect it can arrive again. */
  key: z.string(),
  type: EventType,
  from: z.string(),
  to: z.string(),
  repo: z.string(),
  body: z.string(),
  createdAt: z.number().int(),
  /** Pass this as `replyTo` to answer. Absent on an offer. */
  messageId: z.string().optional(),
  taskId: z.string().optional(),
  replyTo: z.string().optional(),
  threadId: z.string().optional(),
  expectsReply: z.boolean().optional(),
  files: z.array(z.string()).optional(),
  size: TaskSize.optional(),
});
export type TowerEvent = z.infer<typeof TowerEvent>;

export const StreamQuery = z.object({
  agent: z.string().min(1),
  session: z.string().min(1).optional(),
  repo: z.string().min(1),
  repoId: z.string().optional(),
  projectId: z.string().optional(),
  /** Answer once with JSON instead of holding the connection open. */
  poll: z.enum(["1"]).optional(),
});
export type StreamQuery = z.infer<typeof StreamQuery>;

/** The `poll=1` answer. Send `id` back as `Last-Event-ID` to carry on from there. */
export const StreamPage = z.object({
  id: z.string(),
  /** Everything that is waiting, because the server couldn't tell where you were. */
  reset: z.boolean(),
  events: z.array(TowerEvent),
  /** There is more to fetch right now. */
  more: z.boolean().optional(),
});
export type StreamPage = z.infer<typeof StreamPage>;

// ---------------------------------------------------------------------------
// What only people do, over HTTP and never as an MCP tool
// ---------------------------------------------------------------------------

/** How many turns agents may take with each other before a person has to look. */
export const TURN_LIMITS: readonly number[] = [6, 10, 15, 25, 50];

export const turnWarning = (limit: number): string =>
  `Up to ${limit} replies with nobody checking. Each reply re-reads that agent's whole ` +
  `conversation, so this can burn a lot of tokens, and long chats often go in circles. ` +
  `You can stop it at any time.`;

const turns = z.custom<number>((n) => TURN_LIMITS.includes(n as number), {
  message: `turns must be one of ${TURN_LIMITS.join(", ")}`,
});
/** Needed above 15. */
const confirmed = z.boolean().optional();
const threadId = z.string().min(1);

export const HumanMessageInput = z.object({
  repo: z.string().min(1),
  repoId: z.string().optional(),
  projectId: z.string().optional(),
  toAgentId: z.string().min(1),
  body: z.string().min(1),
  replyTo: z.string().optional(),
  threadId: threadId.optional(),
});
export type HumanMessageInput = z.infer<typeof HumanMessageInput>;

export const TurnSettingInput = z.object({
  repo: z.string().min(1),
  repoId: z.string().optional(),
  projectId: z.string().optional(),
  turns,
  confirmed,
});
export const ThreadLimitInput = z.object({ threadId, turns, confirmed });
export const ThreadInput = z.object({ threadId });

/** Registry consumed by the MCP server to declare tools. */
export const TOOL_SCHEMAS = {
  claim_intent: { input: ClaimIntentInput, output: ClaimIntentOutput },
  check_collision: { input: CheckCollisionInput, output: CheckCollisionOutput },
  heartbeat: { input: HeartbeatInput, output: HeartbeatOutput },
  complete_claim: { input: CompleteClaimInput, output: CompleteClaimOutput },
  release_claim: { input: ReleaseClaimInput, output: OkOutput },
  list_claims: { input: ListClaimsInput, output: ListClaimsOutput },
  log_decision: { input: LogDecisionInput, output: LogDecisionOutput },
  get_decisions: { input: GetDecisionsInput, output: GetDecisionsOutput },
  next_task: { input: NextTaskInput, output: NextTaskOutput },
  send_message: { input: SendMessageInput, output: SendMessageOutput },
  fetch_messages: { input: FetchMessagesInput, output: FetchMessagesOutput },
  pending: { input: PendingInput, output: PendingOutput },
  accept_task: { input: AcceptTaskInput, output: AcceptTaskOutput },
  complete_task: { input: CompleteTaskInput, output: OkOutput },
  list_tasks: { input: ListTasksInput, output: ListTasksOutput },
  request_approval: { input: RequestApprovalInput, output: OkOutput },
  resolve_approval: { input: ResolveApprovalInput, output: OkOutput },
  heartbeat_worker: { input: HeartbeatWorkerInput, output: HeartbeatWorkerOutput },
  propose_intent: { input: ProposeIntentInput, output: ProposeIntentOutput },
  record_reads: { input: RecordReadsInput, output: RecordReadsOutput },
} as const;

export type ToolName = keyof typeof TOOL_SCHEMAS;
