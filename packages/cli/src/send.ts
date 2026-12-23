import type { SendMessageOutput } from "@tower/shared";
import { buildService, type BuildOptions } from "./lib.js";
import {
  ToolRefused,
  clientHeaders,
  remoteConfig,
  siblingUrl,
  withRemote,
  type RemoteConfig,
} from "./remote.js";
import { repoIdentityFor } from "./repo-identity.js";
import type { Writer } from "./commands.js";

/** `tower send`: a message or a task, from a person at a terminal or from a script. */

const stdout: Writer = (l) => process.stdout.write(l + "\n");

export interface SendArgs {
  from: string;
  to: string;
  repo: string;
  body: string;
  /** Send as a task request instead of a plain message. */
  task?: boolean;
  replyTo?: string;
}

export type Ask = (question: string) => Promise<string>;

/**
 * Interactive completion for `tower send`: derivable fields (from/repo) come from git,
 * everything else is asked — so the command can be just `tower send`.
 */
export async function gatherSendArgs(
  partial: Partial<SendArgs>,
  ctx: { defaultFrom: string; defaultRepo: string; ask: Ask },
): Promise<SendArgs> {
  const required = async (given: string | undefined, question: string): Promise<string> => {
    if (given) return given;
    let answer = "";
    while (!answer) answer = (await ctx.ask(question)).trim();
    return answer;
  };
  const to = await required(partial.to, "To (agent id, or * for everyone): ");
  const body = await required(partial.body, "Message: ");
  let task = partial.task;
  if (task === undefined) {
    task = /^y(es)?$/i.test((await ctx.ask("Is this a task for them? [y/N]: ")).trim());
  }
  return {
    from: partial.from ?? ctx.defaultFrom,
    to,
    repo: partial.repo ?? ctx.defaultRepo,
    body,
    task,
    ...(partial.replyTo ? { replyTo: partial.replyTo } : {}),
  };
}

type Outgoing = ReturnType<typeof outgoing>;

function outgoing(cwd: string, args: SendArgs) {
  return {
    fromAgentId: args.from,
    toAgentId: args.to,
    repo: args.repo,
    ...repoIdentityFor(cwd, args.repo),
    body: args.body,
    kind: (args.task ? "task" : "message") as "task" | "message",
    ...(args.replyTo ? { replyTo: args.replyTo } : {}),
  };
}

/**
 * Send by the route only people use. That is what tells the server that somebody is
 * watching: it lets two agents carry on talking, and wakes whoever it is for even where the
 * sender has never run an agent. `undefined` when the server doesn't have the route.
 */
async function sendAsPerson(
  remote: RemoteConfig,
  { kind, ...message }: Outgoing,
): Promise<SendMessageOutput | undefined> {
  if (kind === "task" && message.replyTo) return undefined; // the route takes no answers
  // With a token of your own the server puts your name in place of "board".
  const res = await fetch(siblingUrl(remote, kind === "task" ? "/api/task" : "/api/message"), {
    method: "POST",
    headers: { ...clientHeaders(remote), "content-type": "application/json" },
    body: JSON.stringify(message),
  });
  if (res.status === 404 || res.status === 405) return undefined;
  const answer = (await res.json().catch(() => ({}))) as SendMessageOutput & { error?: string };
  if (!res.ok) throw new ToolRefused(answer.error ?? `the server answered ${res.status}`);
  return answer;
}

export async function cmdSend(
  cwd: string,
  args: SendArgs,
  out: Writer = stdout,
  build?: BuildOptions,
  /** Somebody typed this at a terminal. An agent's shell or a script isn't one. */
  { human = false }: { human?: boolean } = {},
): Promise<void> {
  const message = outgoing(cwd, args);
  const remote = remoteConfig();
  const send = async (): Promise<SendMessageOutput> => {
    if (remote) {
      const sent = human ? await sendAsPerson(remote, message) : undefined;
      const asAgent = (): Promise<unknown> =>
        withRemote(remote, (call) => call("send_message", message));
      return sent ?? ((await asAgent()) as SendMessageOutput);
    }
    const service = buildService(cwd, build);
    try {
      // The route people use does the same: see `sendAsPerson`.
      const expectsReply = !args.task && args.to !== "*";
      return service.sendMessage({ ...message, ...(human ? { expectsReply } : {}) }, { human });
    } finally {
      service.store.close();
    }
  };
  const { id, held, warning } = await send();
  const what = `${args.task ? "task" : "message"} ${id.slice(0, 8)} → ${args.to}`;
  out(held ? `⏸ Not delivered yet: ${what}` : `📨 Sent ${what}`);
  if (warning) out(`⚠ ${warning}`);
}
