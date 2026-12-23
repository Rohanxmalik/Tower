import { randomUUID } from "node:crypto";
import { normalizeRepoUrl, resolveRepoKey } from "@tower/shared";
import { proxy, repo, repoId, type Seen } from "./stream-client.test-helpers.js";

interface Scope {
  repo?: string;
  repoId?: string;
  projectId?: string;
}
interface Mail extends Scope {
  id: string;
  fromAgentId: string;
  toAgentId: string;
  repo: string;
  kind: string;
  body: string;
  replyTo?: string;
  createdAt: number;
  /** Tasks only. */
  status?: string;
}

/**
 * The mail and tasks of Tower 0.12.1, by the rules of its own code: names match exactly,
 * what is read is remembered per name, unread mail is counted over every repo, and a task is
 * filed under the repo's name alone while its message goes under the repo's id.
 */
export class OldTower {
  private readonly mail: Mail[] = [];
  private readonly read = new Set<string>();
  /** Off once the server has been upgraded. */
  private old = true;

  constructor() {
    proxy.faults.answer = (seen) => (this.old ? this.answer(seen) : undefined);
    proxy.faults.rewrite = (body) =>
      this.old ? body.replace(/"version":"[\d.]+"/, '"version":"0.12.1"') : body;
  }

  upgrade(): void {
    this.old = false;
  }

  send(body: string, extra: Partial<Mail> = {}): string {
    const id = randomUUID();
    this.mail.push({
      id,
      fromAgentId: "alice/claude",
      toAgentId: "bob/claude",
      repo,
      repoId,
      kind: "message",
      body,
      createdAt: Date.now(),
      ...(extra.kind === "task" ? { status: "open" } : {}),
      ...extra,
    });
    return id;
  }

  /** The agent, or a hook, reading its mail. */
  fetch(agentId: string, scope: Scope = {}, unreadOnly = true): Mail[] {
    const found = this.to(agentId).filter(
      (m) =>
        (!scope.repo || keyOf(m) === keyOf({ ...scope, repo: scope.repo })) &&
        (!unreadOnly || !this.read.has(`${m.id} ${agentId}`)),
    );
    if (unreadOnly) for (const m of found) this.read.add(`${m.id} ${agentId}`);
    return found;
  }

  private to = (agentId: string): Mail[] =>
    this.mail.filter(
      (m) => m.fromAgentId !== agentId && (m.toAgentId === agentId || m.toAgentId === "*"),
    );

  private tasks({ repo: name, forAgentId }: { repo?: string; forAgentId?: string }) {
    return this.mail
      .filter((m) => m.kind === "task" && m.status === "open")
      .filter((m) => !name || normalizeRepoUrl(m.repo) === normalizeRepoUrl(name))
      .filter((m) => !forAgentId || m.toAgentId === forAgentId || m.toAgentId === "*")
      .map(({ repoId: _, projectId: __, kind: ___, ...task }) => ({ ...task, updatedAt: 1 }));
  }

  private answer(seen: Seen) {
    if (seen.path === "/api/stream") return { status: 404 };
    const args = (seen.args ?? {}) as Scope & { agentId: string; unreadOnly?: boolean };
    const result =
      seen.tool === "pending"
        ? {
            unreadMessages: this.to(args.agentId).filter(
              (m) => !this.read.has(`${m.id} ${args.agentId}`),
            ).length,
            openTasks: 0,
          }
        : seen.tool === "fetch_messages"
          ? { messages: this.fetch(args.agentId, args, args.unreadOnly ?? true) }
          : seen.tool === "list_tasks"
            ? { tasks: args.repoId || args.projectId ? [] : this.tasks(seen.args ?? {}) }
            : undefined;
    if (!result) return undefined; // the real server behind it says hello and hears heartbeats
    return {
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: seen.id,
        result: { content: [], structuredContent: result },
      }),
    };
  }
}

const keyOf = (m: Scope & { repo: string }): string =>
  resolveRepoKey(m.repoId, m.repo, m.projectId);
