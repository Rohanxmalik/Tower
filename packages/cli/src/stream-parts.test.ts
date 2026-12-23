import { describe, expect, it } from "vitest";
import type { TowerEvent } from "@tower/shared";
import { DEFAULT_TIMING, type Context } from "./stream-context.js";
import { createDelivery } from "./stream-delivery.js";
import { createHeartbeat } from "./stream-heartbeat.js";

const event = (key: string): TowerEvent => ({
  key,
  type: "message",
  from: "alice/claude",
  to: "bob/claude",
  repo: "app",
  body: key,
  createdAt: 1,
});
const events = (n: number) => Array.from({ length: n }, (_, i) => event(`e${i}`));
const open = new AbortController().signal;

describe("delivery", () => {
  it("doesn't repeat a long list of unread messages when it is sent again", async () => {
    let got = 0;
    const delivery = createDelivery(() => void got++, { log: () => {}, closed: open, slowMs: 1e6 });
    await delivery.accept(events(1_100));
    await delivery.accept([event("one more")]);
    await delivery.accept([...events(1_100), event("one more"), event("new")]);
    expect(got).toBe(1_102);
  });

  it("says once which event a handler is stuck on", async () => {
    const logs: string[] = [];
    let finish = () => {};
    const delivery = createDelivery(() => new Promise<void>((resolve) => (finish = resolve)), {
      log: (line) => logs.push(line),
      closed: open,
      slowMs: 20,
    });
    const done = delivery.accept([event("m0")]);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/m0.*alice\/claude/);
    finish();
    await done;
  });
});

describe("the heartbeat", () => {
  it("after a reconnect is a new one, not one still waiting for the old server", async () => {
    let sent = 0;
    const ctx: Context = {
      opts: {
        cwd: ".",
        identity: { agentId: "bob/claude", sessionId: "b1", repo: "app" },
        mode: "listening",
        runner: "claude",
      },
      timing: { ...DEFAULT_TIMING, beatTimeoutMs: 50 },
      log: () => {},
      closed: open,
      delivery: createDelivery(() => {}, { log: () => {}, closed: open, slowMs: 1e6 }),
      beatOnly: false,
    };
    const answers = [new Promise<never>(() => {}), Promise.resolve({ ok: true })];
    const heartbeat = createHeartbeat(ctx, () => answers[sent++]!);
    void heartbeat.beat();
    await heartbeat.beat({ fresh: true });
    expect(sent).toBe(2);
  });
});
