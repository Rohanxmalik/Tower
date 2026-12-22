import { parseAddress, type ToolName } from "@tower/shared";
import type { Caller } from "./auth.js";
import type { TowerService } from "./service.js";

/** `bob`, `bob/claude` and `Bob/Codex` are all bob. */
const personOf = (agentId: string): string =>
  parseAddress(agentId)?.person ?? agentId.toLowerCase();

/**
 * What one caller may do. Each method returns why not, in words the agent can act on, or
 * `undefined` when it may.
 *
 * An agent id is something a client says about itself. When the people on a server have
 * their own tokens this holds it to that: only bob's token can act as bob. The team still
 * sees everything on the board; this is about speaking and deciding for someone else.
 */
export class Access {
  constructor(
    private readonly service: TowerService,
    private readonly caller: Caller,
    /** Everyone with a token of their own. */
    private readonly listed: ReadonlySet<string>,
  ) {}

  /** Call yourself this. */
  speakAs(agentId: string): string | undefined {
    const { person } = this.caller;
    if (person) {
      return personOf(agentId) === person
        ? undefined
        : `This token belongs to ${person}, so your agent id must be "${person}/<runner>", ` +
            `for example "${person}/claude". You sent "${agentId}".`;
    }
    const other = personOf(agentId);
    return this.listed.has(other)
      ? `"${other}" has their own token on this server, and only that token can act as them.`
      : undefined;
  }

  useTool(tool: ToolName, args: unknown): string | undefined {
    const a = (args ?? {}) as Record<string, unknown>;
    for (const id of [a.agentId, a.fromAgentId]) {
      const refused = typeof id === "string" ? this.speakAs(id) : undefined;
      if (refused) return refused;
    }
    // Whoever has it is handed everything still being sent to the old name.
    if (typeof a.legacyId === "string") {
      const refused = this.touch(a.legacyId, "The name");
      if (refused) return refused;
    }
    // Session ids are no secret: they are on every claim. Using bob's would keep his tasks
    // locked, or make Tower believe he is listening as somebody else.
    if (typeof a.sessionId === "string") {
      const owner = this.service.store.sessions.ownerOf(a.sessionId);
      const refused = owner && this.touch(owner, "That session");
      if (refused) return refused;
    }
    // These name only the thing, so ask whose it is.
    if (typeof a.claimId === "string") {
      const claim = this.service.store.getClaim(a.claimId);
      return claim && this.touch(claim.agentId, "That claim");
    }
    if (tool === "resolve_approval") return this.approve(String(a.taskId));
    return undefined;
  }

  /** Approving a parked task lets it run on the machine that parked it. */
  approve(taskId: string): string | undefined {
    const { tasks } = this.service.store;
    const parkedBy = tasks.get(tasks.resolveId(taskId) ?? taskId)?.assigneeAgentId;
    return parkedBy === undefined
      ? undefined
      : this.touch(parkedBy, "That task would run on their machine: it");
  }

  /** Only protects people with their own token: for the rest there is no telling. */
  private touch(owner: string, what: string): string | undefined {
    const person = personOf(owner);
    if (person === this.caller.person || !this.listed.has(person)) return undefined;
    return `${what} belongs to ${person}, and only their own token can change it.`;
  }
}
