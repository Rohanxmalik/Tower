/**
 * The wire types of what people do over HTTP, from the board. None of it is an MCP tool.
 * The rest of the protocol is in protocol.ts.
 */
import { z } from "zod";

/** A browser push subscription (the board's "notify my phone" opt-in). HTTP-only —
 * not an MCP tool; validated at the /api/push-subscribe boundary. */
export const PushSubscriptionInput = z.object({
  endpoint: z.string().url(),
  keys: z.object({ p256dh: z.string().min(1), auth: z.string().min(1) }),
});
export type PushSubscriptionInput = z.infer<typeof PushSubscriptionInput>;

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
/** A thread's id, or enough of its start to tell. */
const threadId = z.string().min(1);

export const HumanMessageInput = z.object({
  repo: z.string().min(1),
  repoId: z.string().optional(),
  projectId: z.string().optional(),
  /** As in `CreateTaskInput`: with a person's own token, "board" is that person. */
  fromAgentId: z.string().min(1).default("board"),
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
