import { z } from "zod";

/**
 * FROZEN: the output schemas of all 20 tools exactly as Tower 0.12 shipped them.
 * Do not edit, and do not import from `protocol.ts` — this file would change along
 * with it, which defeats the point.
 *
 * A 0.12 stdio proxy advertises these to its editor with `additionalProperties: false`,
 * so one unknown field or enum value in a reply fails the whole call. The server parses
 * replies for older clients through these schemas, which drops what they cannot take.
 */

const SymbolRef = z.object({
  file: z.string().min(1),
  symbol: z.string(),
  kind: z.enum(["function", "class", "method", "type", "file"]).optional(),
  sig: z.string().optional(),
  sigText: z.string().max(240).optional(),
  declares: z.string().max(240).optional(),
});

const Claim = z.object({
  id: z.string(),
  agentId: z.string().min(1),
  repo: z.string().min(1),
  repoId: z.string().optional(),
  repoKey: z.string().optional(),
  branch: z.string().min(1),
  files: z.array(z.string()),
  symbols: z.array(SymbolRef),
  reads: z.array(SymbolRef).optional(),
  purpose: z.string(),
  status: z.enum(["active", "completed", "expired", "released"]),
  etaMinutes: z.number().int().positive().optional(),
  createdAt: z.number().int(),
  expiresAt: z.number().int(),
  commitSha: z.string().optional(),
});

const Conflict = z.object({
  claimId: z.string(),
  agentId: z.string(),
  severity: z.enum(["hard", "soft", "info"]),
  reason: z.string(),
  overlap: z.array(SymbolRef),
  etaMinutes: z.number().int().positive().optional(),
  kind: z.enum(["write_write", "write_read"]).default("write_write"),
  wasSigText: z.string().max(240).optional(),
  nowSigText: z.string().max(240).optional(),
  declaredSigText: z.string().max(240).optional(),
});

const Decision = z.object({
  id: z.string(),
  title: z.string().min(1),
  body: z.string(),
  author: z.string().min(1),
  tags: z.array(z.string()),
  relatedFiles: z.array(z.string()),
  createdAt: z.number().int(),
});

const Task = z.object({
  id: z.string().min(1),
  module: z.string().min(1),
  description: z.string().optional(),
});

const Message = z.object({
  id: z.string(),
  repo: z.string().min(1),
  fromAgentId: z.string().min(1),
  toAgentId: z.string().min(1),
  kind: z.enum(["message", "task", "task_update"]),
  body: z.string().min(1),
  replyTo: z.string().optional(),
  createdAt: z.number().int(),
  readAt: z.number().int().optional(),
});

const DelegatedTask = z.object({
  id: z.string(),
  repo: z.string().min(1),
  fromAgentId: z.string().min(1),
  toAgentId: z.string().min(1),
  body: z.string().min(1),
  status: z.enum(["open", "accepted", "done", "failed"]),
  assigneeAgentId: z.string().optional(),
  approval: z.enum(["pending", "approved", "rejected"]).optional(),
  size: z.enum(["s", "m", "l"]).optional(),
  commitSha: z.string().optional(),
  prUrl: z.string().optional(),
  result: z.string().optional(),
  filesChanged: z.number().int().nonnegative().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});

const Recommendation = z.enum(["proceed", "stand_down"]);

const Alternatives = z.object({
  avoid: z.array(SymbolRef),
  nextTask: Task.nullable(),
  notifyOnRelease: z.boolean(),
  advice: z.string(),
});

const IntentMatch = z.object({
  claimId: z.string(),
  agentId: z.string(),
  purpose: z.string(),
  score: z.number(),
  since: z.number().int(),
  files: z.array(z.string()),
});

const Ok = z.object({ ok: z.boolean() });

export const OUTPUT_SCHEMAS_0_12 = {
  claim_intent: z.object({
    claimId: z.string().nullable(),
    conflicts: z.array(Conflict),
    blocking: z.boolean().default(false),
    recommendation: Recommendation.default("proceed"),
    unreadMessages: z.number().int().nonnegative().optional(),
    projectWarning: z.string().optional(),
    alternatives: Alternatives.optional(),
  }),
  check_collision: z.object({ conflicts: z.array(Conflict) }),
  heartbeat: z.object({
    ok: z.boolean(),
    expiresAt: z.number().int(),
    invalidations: z.array(Conflict).default([]),
  }),
  complete_claim: Ok.extend({ notified: z.number().int().nonnegative().default(0) }),
  release_claim: Ok,
  list_claims: z.object({ claims: z.array(Claim) }),
  log_decision: z.object({ id: z.string() }),
  get_decisions: z.object({ decisions: z.array(Decision) }),
  next_task: z.object({ task: Task.nullable(), reason: z.string() }),
  send_message: z.object({ id: z.string() }),
  fetch_messages: z.object({ messages: z.array(Message) }),
  pending: z.object({
    unreadMessages: z.number().int().nonnegative(),
    openTasks: z.number().int().nonnegative(),
  }),
  accept_task: z.object({
    ok: z.boolean(),
    task: DelegatedTask.nullable(),
    reason: z.enum(["not_found", "already_accepted", "awaiting_approval", "rejected"]).optional(),
  }),
  complete_task: Ok,
  list_tasks: z.object({ tasks: z.array(DelegatedTask) }),
  request_approval: Ok,
  resolve_approval: Ok,
  heartbeat_worker: Ok,
  propose_intent: z.object({
    matches: z.array(IntentMatch),
    duplicate: z.boolean().default(false),
    recommendation: Recommendation.default("proceed"),
  }),
  record_reads: z.object({
    ok: z.boolean(),
    recorded: z.number().int(),
    conflicts: z.array(Conflict).default([]),
  }),
} as const;
