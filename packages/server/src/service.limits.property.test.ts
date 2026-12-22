import { describe, expect, it } from "vitest";
import type { MessageKind, SendMessageInput } from "@tower/shared";
import { clock, fresh, remark, repo, service } from "./threads.test-helpers.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const AGENTS = ["alice/claude", "alice/codex", "bob/claude", "carol/claude"];

/** The same seed gives the same run, so a failure can be looked at again. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 48271) >>> 0) % 2147483647;
    return state / 2147483647;
  };
}

interface Delivered {
  at: number;
  from: string;
  to: string;
  person: string;
  session: string;
  kind: MessageKind;
  threadId: string;
}

/** 12 hours of agents writing to each other, with no person anywhere. */
function run(seed: number): Delivered[] {
  fresh();
  const next = random(seed);
  const pick = <T>(items: T[]): T => items[Math.floor(next() * items.length)]!;
  const agents = AGENTS.slice(0, 2 + (seed % 3));
  const ids: string[] = [];
  const delivered: Delivered[] = [];
  const end = clock.t + 12 * HOUR;
  while (clock.t < end) {
    // Mostly quick, so that the limits are reached; now and then a long gap.
    clock.t += next() < 0.97 ? Math.floor(next() * 20_000) : Math.floor(next() * 30 * MINUTE);
    const from = pick(agents);
    const to = next() < 0.15 ? "*" : pick(agents);
    const kind = pick<MessageKind>(["message", "message", "message", "task", "task_update"]);
    const id = ids.length ? pick(ids) : "nothing";
    const replyTo = pick([undefined, id, `${id.slice(0, 8)}…`, `invented-${ids.length}`]);
    const sessionId = pick([undefined, "one", "two"]);
    const input: SendMessageInput = {
      fromAgentId: from,
      toAgentId: to,
      repo,
      kind,
      body: remark(ids.length),
      ...(replyTo ? { replyTo } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
    try {
      const out = service.sendMessage(input);
      ids.push(out.id);
      if (out.held) continue;
      delivered.push({
        at: clock.t,
        from,
        to,
        person: from.split("/")[0]!,
        session: sessionId ? `${from}#${sessionId}` : `${delivered.length}`,
        kind,
        threadId: out.threadId!,
      });
    } catch (err) {
      expect(String(err)).toMatch(/a minute/);
    }
  }
  return delivered;
}

/** The most items any hour-long window holds, for each key. */
function busiest(items: Delivered[], key: (d: Delivered) => string | undefined): number {
  const seen = new Map<string, number[]>();
  let most = 0;
  for (const d of items) {
    const k = key(d);
    if (k === undefined) continue;
    const times = [...(seen.get(k) ?? []), d.at].filter((t) => t > d.at - HOUR);
    seen.set(k, times);
    most = Math.max(most, times.length);
  }
  return most;
}

/** The longest run of turns in any one conversation. */
function mostTurns(items: Delivered[]): number {
  const state = new Map<string, { turns: number; speaker: string }>();
  let most = 0;
  for (const d of items) {
    if (d.to === "*" || d.kind === "task") continue;
    const own = d.person === d.to.split("/")[0];
    const speaker = own ? d.session : d.person;
    const before = state.get(d.threadId) ?? { turns: 0, speaker: "" };
    const turns = before.turns + (before.speaker === speaker ? 0 : 1);
    state.set(d.threadId, { turns, speaker });
    most = Math.max(most, turns);
  }
  return most;
}

const pair = (d: Delivered): string => [d.person, d.to.split("/")[0]].sort().join("|");

describe("whatever agents send, with no person there", () => {
  it("never delivers more than the limits allow", () => {
    for (let seed = 1; seed <= 6; seed++) {
      const all = run(seed);
      const chat = all.filter((d) => d.kind !== "task");
      const tasks = all.filter((d) => d.kind === "task");
      expect(all.length).toBeGreaterThan(0);
      expect(mostTurns(all)).toBeLessThanOrEqual(6);
      expect(busiest(chat, (d) => d.person)).toBeLessThanOrEqual(60);
      expect(busiest(tasks, (d) => (d.to === "*" ? undefined : pair(d)))).toBeLessThanOrEqual(30);
      expect(busiest(chat, (d) => (d.to === "*" ? d.person : undefined))).toBeLessThanOrEqual(20);
      expect(busiest(tasks, (d) => (d.to === "*" ? d.person : undefined))).toBeLessThanOrEqual(30);
    }
  }, 120_000);
});
