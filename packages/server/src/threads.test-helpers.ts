import type { SendMessageInput, SendMessageOutput, TowerEvent } from "@tower/shared";
import { TowerService, type TowerServiceOptions } from "./service.js";
import { TowerStore } from "./store/sqlite.js";

export const repo = "github.com/acme/app";
export const clock = { t: 1_000_000_000 };
/** Slow enough that nobody runs into the rate limit, fast enough to stay one conversation. */
const PACE_MS = 7000;

export let service: TowerService;

/** A service on a new database where alice, bob and carol have run an agent. */
export function fresh(opts: TowerServiceOptions = {}): TowerService {
  service = new TowerService({ store: new TowerStore({ now: () => clock.t }), ...opts });
  for (const who of ["alice", "bob", "carol"]) service.store.sessions.join({ repo }, who);
  return service;
}

export function send(
  from: string,
  to: string,
  body: string,
  extra: Partial<SendMessageInput> = {},
): SendMessageOutput {
  clock.t += PACE_MS;
  return service.sendMessage({
    fromAgentId: from,
    toAgentId: to,
    repo,
    kind: "message",
    body,
    ...extra,
  });
}

const WORDS = ["apples", "bridges", "candles", "dolphins", "engines", "forests", "glaciers"];
/** Unlike any other, so nothing counts as said before. */
export const remark = (i: number): string => `${WORDS[i % WORDS.length]!} topic${i}`;

/** alice and bob answering each other, `turns` messages in all. */
export function chat(turns: number, start = 0, replyTo?: string): SendMessageOutput[] {
  const sent: SendMessageOutput[] = [];
  let parent = replyTo;
  for (let i = start; i < start + turns; i++) {
    const [from, to] = i % 2 ? ["bob/claude", "alice/claude"] : ["alice/claude", "bob/claude"];
    const out = send(from!, to!, remark(i), parent ? { replyTo: parent } : {});
    sent.push(out);
    parent = out.id;
  }
  return sent;
}

/** A person writing, as the board does. */
export const human = (
  to: string,
  body: string,
  extra: Partial<SendMessageInput> = {},
  threadId?: string,
  from = "board",
): SendMessageOutput =>
  service.sendMessage(
    { fromAgentId: from, toAgentId: to, repo, kind: "message", body, ...extra },
    { human: true },
    threadId,
  );

/** What has been pushed, or would be, to an agent. */
export const eventsFor = (agentId: string): TowerEvent[] =>
  service.store
    .eventsAfter(0, { agentId, repo })
    .events.map((e) => JSON.parse(e.payload) as TowerEvent);

export const bodiesFor = (agentId: string): string[] => eventsFor(agentId).map((e) => e.body);

export const inbox = (agentId: string): string[] =>
  service.fetchMessages({ agentId, repo, unreadOnly: false }).messages.map((m) => m.body);
