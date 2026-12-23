import { TOOL_SCHEMAS, isAddressedTo, type ToolName } from "@tower/shared";

/** Who a window is, for every call it makes. */
export interface Self {
  agentId: string;
  sessionId?: string | undefined;
  /** The name its person went by before 0.13. */
  legacyId?: string | undefined;
}

/** The fields that say who is calling. The rest name somebody else, or filter a list. */
const SPEAKER = ["agentId", "fromAgentId", "author"] as const;

const fieldsOf = (tool: ToolName): object =>
  (TOOL_SCHEMAS[tool].input as unknown as { shape: object }).shape;

/**
 * Make a call in the window's own name, whatever name the model came up with.
 *
 * Models invent one, and a different one every time, and then are told that their own task
 * is not addressed to them. The invented name isn't thrown away: helpers inside one session
 * go by different names, and as a label it still keeps them out of each other's files.
 */
export function asSelf(tool: ToolName, args: unknown, self: Self): unknown {
  if (typeof args !== "object" || args === null) return args;
  const given = args as Record<string, unknown>;
  const fields = fieldsOf(tool);
  const speaker = SPEAKER.filter((field) => field in fields);
  if (speaker.length === 0) return args;

  const named = speaker.map((f) => given[f]).find((n) => typeof n === "string" && n !== "") as
    string | undefined;
  const other = named !== undefined && !isAddressedTo(named, self.agentId, self.legacyId);
  return {
    ...given,
    ...Object.fromEntries(speaker.map((field) => [field, self.agentId])),
    ...("sessionId" in fields && self.sessionId ? { sessionId: self.sessionId } : {}),
    ...("label" in fields && given.label === undefined && other ? { label: named } : {}),
  };
}

/**
 * The same call for a 0.12 server. It knows this window by another name. And it files a task
 * under the repo's name alone, so whatever the model calls the repo, everybody has to say
 * the same.
 */
export function forOldServer(
  args: Record<string, unknown>,
  self: Self & { repo: string },
  name: string,
): Record<string, unknown> {
  const speaker = SPEAKER.filter((field) => args[field] === self.agentId);
  return {
    ...args,
    ...Object.fromEntries(speaker.map((field) => [field, name])),
    ...("repo" in args ? { repo: self.repo } : {}),
  };
}
