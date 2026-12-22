import { OUTPUT_SCHEMAS_0_12, type ToolName } from "@tower/shared";

/** The first release whose proxy ignores fields it doesn't know. */
const TOLERANT_SINCE = { major: 0, minor: 13 };

function isTolerant(version?: string): boolean {
  const match = /^(\d+)\.(\d+)\.\d+/.exec(version ?? "");
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major > TOLERANT_SINCE.major || minor >= TOLERANT_SINCE.minor;
}

/** `reason` is optional in 0.12, so a failure it can't name is sent without one. */
function withoutNewReason(result: unknown): unknown {
  if (typeof result !== "object" || result === null || !("reason" in result)) return result;
  const { reason, ...rest } = result;
  const known = OUTPUT_SCHEMAS_0_12.accept_task.shape.reason.safeParse(reason).success;
  return known ? result : rest;
}

/**
 * Cut a reply down to what the calling client can take. A client that sends no version
 * is treated as old: losing a new field costs less than failing its whole call.
 */
export function compatOutput(tool: ToolName, result: unknown, clientVersion?: string): unknown {
  if (isTolerant(clientVersion)) return result;
  const candidate = tool === "accept_task" ? withoutNewReason(result) : result;
  const parsed = OUTPUT_SCHEMAS_0_12[tool].safeParse(candidate);
  return parsed.success ? parsed.data : result;
}
