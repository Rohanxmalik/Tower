import type { Actor, Claim } from "@tower/shared";
import { detectCollisions } from "./collision.js";

/**
 * Of the agents around right now, the ones who should let somebody else take a broadcast
 * task that touches `files`: they would be refused their first edit, while someone else
 * would not. That someone is often the agent already holding those files.
 *
 * Empty when nobody is better placed. Making everyone wait would help no one.
 */
export function worsePlaced(files: string[], candidates: Actor[], active: Claim[]): string[] {
  if (files.length === 0) return [];
  const blocked = new Map<string, boolean>();
  for (const candidate of candidates) {
    const refused = detectCollisions({ ...candidate, files, symbols: [] }, active).some(
      (c) => c.severity === "hard",
    );
    // An agent open in two windows is fine as long as one of them is.
    blocked.set(candidate.agentId, refused && (blocked.get(candidate.agentId) ?? true));
  }
  const ids = [...blocked.keys()];
  const worse = ids.filter((id) => blocked.get(id));
  return worse.length < ids.length ? worse : [];
}
