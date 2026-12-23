import {
  parseAddress,
  type FetchMessagesOutput,
  type Message,
  type PendingOutput,
} from "@tower/shared";
import { legacyNameFor } from "./identity.js";
import { buildService, type BuildOptions } from "./lib.js";
import { idOnServer } from "./presence.js";
import { isOlderServer, remoteConfig, withRemote } from "./remote.js";
import { formatAgo } from "./render.js";
import { repoIdentityFor } from "./repo-identity.js";
import type { Writer } from "./commands.js";

/** Reading what is waiting: `tower inbox` and the nudge a Claude Code hook runs. */

const stdout: Writer = (l) => process.stdout.write(l + "\n");

function renderMessages(messages: Message[], now: number): string {
  if (!messages.length) return "Inbox empty.";
  return messages
    .map((m) => {
      const tag = m.kind === "task" ? "TASK" : m.kind === "task_update" ? "DONE" : "MSG ";
      return `[${tag}] ${m.fromAgentId} → ${m.toAgentId} (${formatAgo(now - m.createdAt)})\n       ${m.body}${m.replyTo ? `\n       ↪ re: ${m.replyTo.slice(0, 8)}` : ""}\n       (reply: tower send --reply-to ${m.id.slice(0, 8)}… )`;
    })
    .join("\n");
}

/** What a server with a token per person says when asked to act under a free-form name. */
const REFUSED_NAME = /^This token belongs to |who has their own token on this server/;

/** Read (and mark read) an agent's inbox. */
export async function cmdInbox(
  cwd: string,
  args: { agentId: string; repo?: string },
  out: Writer = stdout,
  build?: BuildOptions,
): Promise<void> {
  const input = {
    agentId: args.agentId,
    ...(args.repo ? { repo: args.repo } : {}),
    ...repoIdentityFor(cwd, args.repo),
    unreadOnly: true,
  };
  const legacy = legacyNameFor(cwd, args.agentId);
  /** Reading marks as read, so whatever the first read brought is shown in any case. */
  let failed: unknown;
  const read = async (
    fetch: (i: typeof input) => FetchMessagesOutput | Promise<FetchMessagesOutput>,
  ): Promise<Message[]> => {
    const { messages } = await fetch(input);
    if (!legacy) return messages;
    try {
      const old = await fetch({ ...input, agentId: legacy });
      return withOldMail(args.agentId, messages, old.messages);
    } catch (err) {
      failed = err;
      return messages;
    }
  };
  const remote = remoteConfig();
  let messages: Message[];
  if (remote) {
    messages = await withRemote(remote, (call) =>
      read(async (i) => (await call("fetch_messages", i)) as FetchMessagesOutput),
    );
  } else {
    const service = buildService(cwd, build);
    messages = await read((i) => service.fetchMessages(i));
    service.store.close();
  }
  const refused = failed instanceof Error && REFUSED_NAME.test(failed.message);
  if (refused) out(`Mail sent to your old name "${legacy}" can be read on the board.`);
  if (!failed || refused || messages.length > 0) out(renderMessages(messages, Date.now()));
  if (failed && !refused) throw failed;
}

/** What was sent to the git name a person went by before 0.13 is theirs too. A broadcast
 * comes back under both names, and what they sent themselves is not mail. */
function withOldMail(me: string, messages: Message[], old: Message[]): Message[] {
  const seen = new Set(messages.map((m) => m.id));
  const mine = (from: string): boolean => from === me || from.startsWith(`${me}/`);
  const more = old.filter((m) => !seen.has(m.id) && !mine(m.fromAgentId));
  return [...messages, ...more].sort((a, b) => a.createdAt - b.createdAt);
}

const total = (p: PendingOutput): number => p.unreadMessages + p.openTasks;

/** Read-only nudge: how many tasks/messages are waiting for you. Marks nothing read,
 * prints nothing when the inbox is clear — meant to run from a Claude Code hook so an
 * interactive agent gets "🗼 Tower: N tasks waiting" without polling the board. */
export async function cmdNudge(
  cwd: string,
  args: { agentId: string; repo?: string; json?: boolean; sessionId?: string },
  out: Writer = stdout,
  build?: BuildOptions,
): Promise<void> {
  const input = {
    agentId: args.agentId,
    ...(args.repo ? { repo: args.repo } : {}),
    ...repoIdentityFor(cwd, args.repo),
    ...(args.sessionId ? { sessionId: args.sessionId } : {}),
  };
  const remote = remoteConfig();
  let waiting: PendingOutput;
  /** Whose mail it is, as the server knows it. */
  let owner = args.agentId;
  if (remote) {
    waiting = await withRemote(remote, async (call, version) => {
      const now = (await call("pending", input)) as PendingOutput;
      if (!isOlderServer(version)) return now;
      // A 0.12 server matches ids exactly, so ask under every name this window answers to.
      const names = [
        legacyNameFor(cwd, args.agentId),
        parseAddress(args.agentId)?.person,
        idOnServer(version, args),
      ];
      let most = now;
      for (const agentId of new Set(names)) {
        if (!agentId || agentId === args.agentId) continue;
        const also = (await call("pending", { ...input, agentId })) as PendingOutput;
        // Counts, not ids: a broadcast is in every answer, so adding them would inflate it.
        // One name's answer, so that asking under that name brings just what was announced.
        if (total(also) <= total(most)) continue;
        most = also;
        owner = agentId;
      }
      return most;
    });
  } else {
    const service = buildService(cwd, build);
    waiting = service.pending(input);
    service.store.close();
  }
  const { unreadMessages, openTasks } = waiting;

  if (args.json) {
    out(JSON.stringify({ unreadMessages, openTasks }));
    return;
  }
  if (unreadMessages + openTasks === 0) return; // silent when nothing waits

  // A delegated task IS an unread message (same id), so it's counted in both. Report the
  // inbox unread total as the headline and call out how many of them are delegated tasks —
  // don't add the two numbers, or a single task reads as "2 things waiting".
  const taskNote =
    openTasks > 0 ? ` (${openTasks} delegated task${openTasks === 1 ? "" : "s"})` : "";
  const headline =
    unreadMessages > 0
      ? `${unreadMessages} unread${taskNote}`
      : `${openTasks} open delegated task${openTasks === 1 ? "" : "s"}`;
  out(
    `🗼 Tower: ${headline} waiting for ${owner}. ` + `Call fetch_messages / list_tasks to pick up.`,
  );
}
