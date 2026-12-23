import { personOf, type Claim, type ToolName } from "@tower/shared";
import type { Caller } from "./auth.js";
import type { TowerService } from "./service.js";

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

  /** Whether this caller has proved who they are. `undefined` when nobody here can. */
  proven(): boolean | undefined {
    return this.listed.size === 0 ? undefined : this.caller.person !== undefined;
  }

  /** Call yourself this, as an agent or as the author of something. */
  speakAs(name: string): string | undefined {
    const claimed = personOf(name);
    const { person } = this.caller;
    if (claimed === "tower" && person !== claimed) {
      return `"tower" is what Tower itself goes by. Use a name of your own.`;
    }
    if (this.listed.size === 0) return undefined;
    if (person) {
      return claimed === person
        ? undefined
        : `This token belongs to ${person}, so call yourself "${person}/<runner>", ` +
            `for example "${person}/claude". You sent "${name}". If you didn't choose that name, ` +
            `it comes from this computer's git email: ask your user to set TOWER_USER=${person} ` +
            `there and to restart the editor.`;
    }
    const owner = this.listed.has(claimed) ? claimed : this.ownerOfOldHook(name);
    return owner === undefined
      ? undefined
      : `"${name}" is ${owner}, who has their own token on this server, and only that token ` +
          `can act as them.`;
  }

  /** 0.12 hooks called themselves `claude-<first 8 of the session id>`, and still count as
   * the window with that id. So that name is as good as the window's own. */
  private ownerOfOldHook(name: string): string | undefined {
    if (!name.startsWith("claude-")) return undefined;
    const users = this.service.store.sessions.usersOfPrefix(name.slice("claude-".length));
    return users.map(personOf).find((p) => this.listed.has(p));
  }

  useTool(tool: ToolName, args: unknown): string | undefined {
    const a = (args ?? {}) as Record<string, unknown>;
    // `author` signs a decision, and one tagged "rule" goes into everybody's prompts.
    for (const id of [a.agentId, a.fromAgentId, a.author]) {
      if (typeof id !== "string") continue;
      // On the people's routes it is what somebody goes by who gives no name.
      if (personOf(id) === "board" && this.caller.person !== "board") {
        return `"board" stands for a person writing on the board. Use a name of your own.`;
      }
      const refused = this.speakAs(id);
      if (refused) return refused;
    }
    // Tower ignores old names here (see `ignoreOldNames`), but this one deserves an answer.
    if (typeof a.legacyId === "string") {
      const refused = this.touch(a.legacyId, "The name");
      if (refused) return refused;
    }
    // Using bob's session would keep his tasks locked, or make Tower believe he is
    // listening as somebody else.
    if (typeof a.sessionId === "string") {
      for (const user of this.service.store.sessions.usersOf(a.sessionId)) {
        const refused = this.touch(user, "That session");
        if (refused) return refused;
      }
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
    const parkedBy = this.service.store.tasks.approvalOwner(taskId);
    return parkedBy === undefined
      ? undefined
      : this.touch(parkedBy, "That task would run on their machine: it");
  }

  /** Claims as this caller may see them. A session id is what proves a window is itself, so
   * it is shown to its owner only, whose client needs it to let go of its claims. Behind the
   * shared token there is no telling who is asking: they see those of people without one. */
  claims(claims: Claim[]): Claim[] {
    if (this.listed.size === 0) return claims;
    return claims.map((claim) => {
      const owner = personOf(claim.agentId);
      const shown = this.caller.person ? owner === this.caller.person : !this.listed.has(owner);
      if (shown || !claim.sessionId) return claim;
      const { sessionId: _hidden, ...rest } = claim;
      return rest;
    });
  }

  /** Only protects people with their own token: for the rest there is no telling. */
  private touch(owner: string, what: string): string | undefined {
    const person = personOf(owner);
    if (person === this.caller.person || !this.listed.has(person)) return undefined;
    return `${what} belongs to ${person}, and only their own token can change it.`;
  }
}
