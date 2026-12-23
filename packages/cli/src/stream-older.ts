import { randomUUID } from "node:crypto";
import {
  normalizeRepoUrl,
  parseAddress,
  type DelegatedTask,
  type FetchMessagesOutput,
  type ListTasksOutput,
  type Message,
  type PendingOutput,
  type TowerEvent,
} from "@tower/shared";
import { idOnServer } from "./presence.js";
import { isOlderServer, withRemote, type RemoteCall, type RemoteConfig } from "./remote.js";
import { isRefusal, linked, type Context } from "./stream-context.js";

/**
 * A Tower from before 0.13 has no stream, so its tools are asked for what is new.
 *
 * It matches names exactly, and files a task under the repo's name but most mail under the
 * repo's id, so it has to be asked for each. Only marking mail as read tells which of it is
 * unread, and then a crash would lose it. So the whole of it is read instead, and what
 * wasn't there the last time is new.
 */

/** Whether it really is one. A router answers 404 as well, while the host behind it restarts.
 * Throws when the server refuses this client: asking on would lock its address out. */
export async function isOlder(
  ctx: Context,
  remote: RemoteConfig,
  stop: AbortSignal,
): Promise<boolean> {
  const attempt = linked(stop, ctx.timing.beatTimeoutMs);
  try {
    return await withRemote(remote, async (_, version) => isOlderServer(version), {
      signal: attempt.signal,
    });
  } catch (err) {
    if (isRefusal(err)) throw err;
    return false;
  } finally {
    attempt.done();
  }
}

const taskEvent = (task: DelegatedTask): TowerEvent => ({
  key: `task:${task.id}`,
  type: "task_offered",
  from: task.fromAgentId,
  to: task.toAgentId,
  repo: task.repo,
  body: task.body,
  createdAt: task.createdAt,
  taskId: task.id,
  ...(task.files ? { files: task.files } : {}),
  ...(task.size ? { size: task.size } : {}),
});

/** With the key a newer server gives it, so that an upgrade repeats nothing. */
const mailEvent = (m: Message): TowerEvent => ({
  key: m.id,
  type: m.kind === "task_update" ? "task_update" : "message",
  from: m.fromAgentId,
  to: m.toAgentId,
  repo: m.repo,
  body: m.body,
  createdAt: m.createdAt,
  messageId: m.id,
  ...(m.replyTo ? { replyTo: m.replyTo } : {}),
  ...(m.kind === "task_update" && m.replyTo ? { taskId: m.replyTo } : {}),
});

const earlierMail = (ctx: Context, unread: number): TowerEvent => ({
  key: `unread:${randomUUID()}`,
  type: "message",
  from: "tower",
  to: ctx.opts.identity.agentId,
  repo: ctx.opts.identity.repo,
  body:
    `There is mail for you from before this window opened (${unread} unread, tasks ` +
    `included). Call fetch_messages to read it.`,
  createdAt: Date.now(),
});

/** What one name's mail looked like the last time. */
interface Mailbox {
  unread: number;
  /** When all of it was read. */
  readAt: number;
}

/** Returns a function that hands on what is new. It resolves to whether the server has been
 * upgraded meanwhile, in which case it has a stream. */
export function createOlderLook(ctx: Context, remote: RemoteConfig) {
  const { agentId, sessionId, legacyId, repo, repoId, projectId } = ctx.opts.identity;
  /** Every place this repo's mail may be filed. */
  const scopes = [
    { repo },
    ...(repoId ? [{ repo, repoId }] : []),
    ...(projectId ? [{ repo, projectId }] : []),
  ];
  let mailboxes = new Map<string, Mailbox>();
  let known: ReadonlySet<string> | undefined;

  const namesOn = (version: string | undefined): string[] => {
    const window = idOnServer(version, ctx.opts.identity);
    const names = [agentId, parseAddress(agentId)?.person, legacyId, window];
    return [...new Set(names.filter((n): n is string => !!n))];
  };

  /** Reading all of it each time would be a lot. Unread mail that stays unread gets another
   * look now and then: one message read and one come in leave the number as it was. */
  const mayHaveNews = (unread: number, last: Mailbox): boolean => {
    if (unread === 0) return false;
    return unread !== last.unread || Date.now() - last.readAt >= ctx.timing.rereadMs;
  };

  const ask = async (call: RemoteCall, names: string[]) => {
    const boxes = new Map<string, Mailbox>();
    const mail = new Map<string, Message>();
    const tasks = new Map<string, DelegatedTask>();
    const count = async (name: string): Promise<number> => {
      const waiting = (await call("pending", { agentId: name, sessionId, repo })) as PendingOutput;
      return waiting.unreadMessages;
    };
    const readAll = async (name: string): Promise<void> => {
      for (const scope of scopes) {
        const all = { agentId: name, ...scope, unreadOnly: false };
        const { messages } = (await call("fetch_messages", all)) as FetchMessagesOutput;
        for (const m of messages) mail.set(m.id, m);
      }
    };
    for (const name of names) {
      const last = mailboxes.get(name);
      // The first time, count last: what comes in meanwhile is taken for old mail, and then
      // the number has to include it.
      if (!last) await readAll(name);
      const unread = await count(name);
      const reading = last !== undefined && mayHaveNews(unread, last);
      if (reading) await readAll(name);
      boxes.set(name, { unread, readAt: last && !reading ? last.readAt : Date.now() });
      // Of every repo: which of them are this one's, their messages tell.
      const open = { status: "open", forAgentId: name };
      const listed = (await call("list_tasks", open)) as ListTasksOutput;
      for (const task of listed.tasks) tasks.set(task.id, task);
    }
    return { boxes, mail: [...mail.values()], tasks: [...tasks.values()] };
  };

  return async (stop: AbortSignal): Promise<boolean> => {
    const attempt = linked(stop, ctx.timing.idleMs);
    const found = await withRemote(
      remote,
      async (call, version) => {
        if (!isOlderServer(version)) return undefined;
        const names = namesOn(version);
        return { names, ...(await ask(call, names)) };
      },
      { signal: attempt.signal },
    ).finally(attempt.done);
    if (!found) return true;
    if (stop.aborted) return false;

    const { names, boxes, mail, tasks } = found;
    const before = known;
    const now = new Set([...(before ?? []), ...mail.map((m) => m.id)]);
    const ownBroadcast = (m: { fromAgentId: string; toAgentId: string }): boolean =>
      m.toAgentId === "*" && names.includes(m.fromAgentId);
    const here = normalizeRepoUrl(repo);
    const offers = tasks.filter((t) => now.has(t.id) || normalizeRepoUrl(t.repo) === here);
    const fresh = before ? mail.filter((m) => m.kind !== "task" && !before.has(m.id)) : [];
    const unread = Math.max(...[...boxes.values()].map((box) => box.unread));
    mailboxes = boxes;
    known = now;
    await ctx.delivery.accept([
      ...offers.filter((t) => !ownBroadcast(t)).map(taskEvent),
      ...(before || unread === 0 ? [] : [earlierMail(ctx, unread)]),
      ...fresh
        .filter((m) => !ownBroadcast(m))
        .sort((a, b) => a.createdAt - b.createdAt)
        .map(mailEvent),
    ]);
    return false;
  };
}
