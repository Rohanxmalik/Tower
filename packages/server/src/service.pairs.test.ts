import { beforeEach, describe, expect, it } from "vitest";
import { parsePolicy } from "./engine/sequencer.js";
import {
  bodiesFor,
  chat,
  clock,
  eventsFor,
  fresh,
  human,
  remark,
  repo,
  send,
  service,
} from "./threads.test-helpers.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const repoId = "a".repeat(40);
beforeEach(() => void fresh());

const held = (sent: { held?: boolean | undefined }[]): number => sent.filter((s) => s.held).length;
const threads = () => service.boardSnapshot().threads;

/** Each answers the one before, naming it in `replyTo` as `ref` writes it. */
function pingPong(count: number, ref: (id: string) => string) {
  const sent = [send("alice/claude", "bob", remark(0))];
  for (let i = 1; i < count; i++) {
    const [from, to] = i % 2 ? ["bob/claude", "alice"] : ["alice/claude", "bob"];
    sent.push(send(from!, to!, remark(i), { replyTo: ref(sent[i - 1]!.id) }));
  }
  return sent;
}

const accept = (taskId: string, agentId: string) => service.acceptTask({ taskId, agentId });
const finish = (taskId: string, agentId: string) =>
  service.completeTask({ taskId, agentId, success: true, result: "ok" });

describe("replyTo decides nothing", () => {
  it("following Tower's own printed hint (\"--reply-to 51b60f6d…\") doesn't get round the limit", () => {
    for (const ref of [
      (id: string) => `${id.slice(0, 8)}…`,
      (id: string) => `${id.slice(0, 8)}...`,
      (id: string) => `made-up-${id.slice(0, 4)}`,
    ]) {
      fresh();
      expect(held(pingPong(40, ref))).toBe(34);
      expect(threads()).toHaveLength(1);
    }
  });

  it("is stored in full when the start of it is enough to tell, and as sent otherwise", () => {
    const first = send("alice/claude", "bob", remark(0));
    send("bob/claude", "alice", remark(1), { replyTo: `${first.id.slice(0, 8)}…` });
    send("bob/claude", "alice", remark(2), { replyTo: "nobody-knows…" });
    const replies = service.store.listMessages().map((m) => m.replyTo);
    expect(replies).toContain(first.id);
    expect(replies).toContain("nobody-knows…");
  });

  it("a person's reply with a short id releases what was held", () => {
    const sent = chat(7);
    human("bob", "carry on", { replyTo: `${sent[6]!.id.slice(0, 8)}…` });
    expect(bodiesFor("bob/claude")).toContain(remark(6));
    expect(threads()[0]).toMatchObject({ held: 0, turns: 0 });
  });
});

describe("who the two are", () => {
  const talk = (a: [string, string?], b: [string, string?]) =>
    [0, 1, 2, 3, 4, 5, 6].map((i) => {
      const [from, sessionId] = i % 2 ? b : a;
      const to = i % 2 ? a[0] : b[0];
      return send(from, to, remark(i), sessionId ? { sessionId } : {});
    });

  it("two windows of one address reach the limit", () => {
    expect(held(talk(["alice/claude", "a1"], ["alice/claude", "a2"]))).toBe(1);
  });

  it("without sessions every message of one person's own counts", () => {
    const sent = [0, 1, 2, 3, 4, 5, 6].map((i) => send("alice/claude", "alice", remark(i)));
    expect(held(sent)).toBe(1);
  });

  it("bob/claude and bob/codex reach it too", () => {
    expect(held(talk(["bob/claude"], ["bob/codex"]))).toBe(1);
    expect(threads()[0]!.participants).toEqual(["bob/claude", "bob/codex"]);
  });

  it("a name from before 0.13 is its owner's", () => {
    service.heartbeatWorker({
      agentId: "bob/claude",
      sessionId: "b1",
      legacyId: "Bob Smith",
      repo,
      runner: "claude",
      status: "ok",
    });
    const sent = [0, 1, 2, 3, 4, 5, 6].map((i) =>
      i % 2 ? send("bob/claude", "alice", remark(i)) : send("alice/claude", "Bob Smith", remark(i)),
    );
    expect(held(sent)).toBe(1);
    expect(threads()).toHaveLength(1);
  });

  it("changing repo doesn't start a new conversation, and its first repo's limit holds", () => {
    service.conversations.setRepoTurns({ repo: "github.com/acme/site" }, 50);
    for (const who of ["alice", "bob"]) {
      service.store.sessions.join({ repo: "github.com/acme/site" }, who);
    }
    const sent = [0, 1, 2, 3, 4, 5, 6].map((i) => {
      const [from, to] = i % 2 ? ["bob/claude", "alice"] : ["alice/claude", "bob"];
      return send(from!, to!, remark(i), i ? { repo: "github.com/acme/site" } : {});
    });
    expect(held(sent)).toBe(1);
  });
});

describe("counts", () => {
  it("a ring of three agents is stopped", () => {
    const ring = ["alice/claude", "bob/claude", "carol/claude"];
    const sent = Array.from({ length: 240 }, (_, i) =>
      send(ring[i % 3]!, ring[(i + 1) % 3]!, remark(i)),
    );
    expect(sent.length - held(sent)).toBeLessThanOrEqual(180);
    expect(sent.slice(-30).every((s) => s.held)).toBe(true);
  });

  it("a loop too slow for any hourly limit ends as well, however long the breaks", () => {
    const ring = ["alice/claude", "bob/claude", "carol/claude"];
    const sent = Array.from({ length: 1_200 }, (_, i) => {
      clock.t += 26_000; // about half a minute for each answer
      return send(ring[i % 3]!, ring[(i + 1) % 3]!, remark(i));
    });
    expect(sent.length - held(sent)).toBeLessThanOrEqual(900);
    expect(sent.slice(-60).every((s) => s.held)).toBe(true);

    fresh();
    const tasks = Array.from({ length: 260 }, (_, i) => {
      clock.t += i % 50 ? 2 * MINUTE : 2 * HOUR; // long enough to be a new conversation
      const [from, to] = i % 2 ? ["bob/claude", "alice/claude"] : ["alice/claude", "bob/claude"];
      return send(from!, to!, remark(i), { kind: "task" });
    });
    expect(tasks.length - held(tasks)).toBe(200);
    human("bob", "carry on", { replyTo: tasks.at(-1)!.id });
    const [last] = tasks.slice(-1);
    expect(service.listTasks({}).tasks.find((t) => t.id === last!.id)!.held).toBeUndefined();
    expect(send("alice/claude", "bob", remark(999), { kind: "task" }).held).toBeUndefined();
  });

  it("task, result, next task is stopped after 30 in an hour", () => {
    const sent = Array.from({ length: 31 }, (_, i) => {
      const [from, to] = i % 2 ? ["bob/claude", "alice/claude"] : ["alice/claude", "bob/claude"];
      const out = send(from!, to!, remark(i), { kind: "task" });
      if (!out.held) {
        accept(out.id, to!);
        finish(out.id, to!);
      }
      return out;
    });
    expect(sent.map((s) => s.held ?? false)).toEqual([...Array(30).fill(false), true]);
    expect(sent[30]!.heldReason).toBe("limit");
    expect(new Set(sent.map((s) => s.threadId)).size).toBe(1);
  });

  it("one agent handing out ten tasks in a row is not held; a worker's results never are", () => {
    const tasks = Array.from({ length: 10 }, (_, i) =>
      send("alice/claude", "bob", remark(i), { kind: "task" }),
    );
    expect(held(tasks)).toBe(0);
    service.conversations.stop(tasks[0]!.threadId!);
    for (const { id } of tasks) {
      accept(id, "bob/claude");
      finish(id, "bob/claude");
    }
    expect(bodiesFor("alice/claude")).toHaveLength(10);
  });

  it("broadcasts have their own limits per hour: 20 messages and 30 tasks", () => {
    const messages = Array.from({ length: 21 }, (_, i) => send("alice/claude", "*", remark(i)));
    expect(messages.map((s) => s.held ?? false)).toEqual([...Array(20).fill(false), true]);
    const tasks = Array.from({ length: 31 }, (_, i) =>
      send("bob/claude", "*", remark(i), { kind: "task" }),
    );
    expect(tasks.map((s) => s.held ?? false)).toEqual([...Array(30).fill(false), true]);
  });

  it("messages altogether are ten times the turn limit per person and hour, until a person steps in", () => {
    const names = ["bob", "carol", "dana"];
    const to = (i: number) => send("alice/claude", names[i % 3]!, remark(i));
    const sent = Array.from({ length: 61 }, (_, i) => to(i));
    expect(sent.map((s) => s.held ?? false)).toEqual([...Array(60).fill(false), true]);
    // A new conversation resets its own counts, not this one.
    expect(send("alice/claude", "alice", remark(61)).held).toBe(true);
    human("alice", "go on", {}, sent[60]!.threadId);
    expect(to(62).held).toBeUndefined();
  });

  it("answers eleven minutes apart are still one conversation; after an hour of silence a new one starts", () => {
    const sent = [0, 1, 2, 3, 4, 5, 6].map((i) => {
      clock.t += 11 * MINUTE;
      return chat(1, i)[0]!;
    });
    expect(new Set(sent.map((s) => s.threadId)).size).toBe(1);
    expect(held(sent)).toBe(1);
    clock.t += HOUR;
    const next = chat(1, 7)[0]!;
    expect(next.held).toBeUndefined();
    expect(next.threadId).not.toBe(sent[0]!.threadId);
    // What was held stays held until a person lets it go.
    expect(threads().find((t) => t.id === sent[0]!.threadId)).toMatchObject({
      needsHuman: "limit",
      held: 1,
    });
  });

  it("the day after a pause, a new message gets through; after Stop it doesn't", () => {
    chat(7);
    clock.t += DAY;
    const next = chat(1, 7)[0]!;
    expect(next.held).toBeUndefined();
    service.conversations.stop(next.threadId!);
    clock.t += DAY;
    expect(chat(1, 8)[0]).toMatchObject({ held: true, heldReason: "stopped" });
  });

  it("after Stop, a task doesn't get through either; a result still does", () => {
    const task = send("alice/claude", "bob", remark(0), { kind: "task" });
    accept(task.id, "bob/claude");
    service.conversations.stop(task.threadId!);
    expect(send("alice/claude", "bob", remark(1), { kind: "task" }).held).toBe(true);
    expect(send("bob/claude", "alice", remark(2), { kind: "task" }).held).toBe(true);
    finish(task.id, "bob/claude");
    expect(bodiesFor("alice/claude")).toEqual(["[done] ok"]);
  });

  it("eight agents broadcasting one status line each are not held, and neither are their answers", () => {
    service.store.sessions.join({ repo }, "dana");
    const agents = ["alice", "bob", "carol", "dana"].flatMap((p) => [`${p}/claude`, `${p}/codex`]);
    const status = agents.map((a) => send(a, "*", "finished my part, tests are green"));
    const answers = agents.map((a, i) => send(a, agents[(i + 2) % 8]!, "thanks, noted"));
    const again = agents.map((a) => send(a, "*", `starting on the next part, ${a}`));
    expect(held([...status, ...answers, ...again])).toBe(0);
  });
});

describe("repeating", () => {
  it('"Finished step 1 of 5" to "step 5 of 5" isn\'t repeating; the same sentence three times is', () => {
    const say = (body: string) => send("alice/claude", "bob", body);
    const steps = [1, 2, 3, 4, 5].map((i) => say(`Finished step ${i} of 5`));
    const prs = [1, 2, 3].map((i) => say(`Merged PR ${i}`));
    const files = ["a.ts", "b.ts", "src/c"].map((f) => say(`I have now updated ${f}`));
    expect(held([...steps, ...prs, ...files])).toBe(0);
    const same = [1, 2, 3].map(() => say("Finished step 5 of 5"));
    expect(same.at(-1)!.heldReason).toBe("repeating");
  });

  it("looks only at what was said since a person stepped in", () => {
    const say = () => send("alice/claude", "bob", "are you there yet");
    const [, , third] = [say(), say(), say()];
    service.conversations.resume(third!.threadId!);
    expect([say(), say()].map((s) => s.held)).toEqual([undefined, undefined]);
  });
});

describe("releasing", () => {
  it("held items are released in the order they were sent", () => {
    const first = send("alice/claude", "bob", remark(0));
    service.conversations.stop(first.threadId!);
    send("alice/claude", "bob", "do the thing", { kind: "task" });
    send("alice/claude", "bob", "ignore that task");
    send("alice/claude", "bob", "do the other thing", { kind: "task" });
    service.conversations.resume(first.threadId!);
    expect(bodiesFor("bob/claude").slice(1)).toEqual([
      "do the thing",
      "ignore that task",
      "do the other thing",
    ]);
  });

  it("they survive the seven-day clean-up", () => {
    const sent = chat(7);
    const task = send("alice/claude", "bob", remark(7), { kind: "task" });
    clock.t += 8 * DAY;
    service.store.prune();
    expect(threads()[0]).toMatchObject({ id: sent[0]!.threadId, needsHuman: "limit", held: 2 });
    expect(service.conversations.resume(sent[0]!.threadId!)).toBe(true);
    expect(service.store.waitingFor({ agentId: "bob/claude", repo }).map((e) => e.body)).toEqual(
      expect.arrayContaining([remark(6), remark(7)]),
    );
    expect(accept(task.id, "bob/claude").ok).toBe(true);
  });

  it("a higher limit for a conversation paused by it releases what it holds", () => {
    const sent = chat(7);
    const id = sent[0]!.threadId!;
    service.conversations.setThreadLimit(id, 6);
    expect(threads()[0]!.needsHuman).toBe("limit");
    service.conversations.setThreadLimit(id, 10);
    expect(threads()[0]).toMatchObject({ limit: 10, held: 0, turns: 0 });
    expect(bodiesFor("bob/claude")).toContain(remark(6));
  });

  it("a conversation's own limit ends with it", () => {
    const id = chat(1)[0]!.threadId!;
    service.conversations.setThreadLimit(id, 50);
    clock.t += 2 * HOUR;
    expect(held(chat(7, 1))).toBe(1);
  });
});

describe("the limit on the board", () => {
  const scopes = {
    id: { repo, repoId },
    name: { repo },
    project: { repo, projectId: "nimbus" },
  };

  /** What the board says for a new conversation, and where the first message is held. */
  function measured(scope: (typeof scopes)[keyof typeof scopes]) {
    clock.t += 2 * HOUR;
    const sent = Array.from({ length: 52 }, (_, i) => {
      const [from, to] = i % 2 ? ["bob/claude", "alice"] : ["alice/claude", "bob"];
      return send(from!, to!, remark(i), scope);
    });
    const shown = threads().find((t) => t.id === sent[0]!.threadId)!.limit;
    return [shown, sent.findIndex((s) => s.held)];
  }

  it("what the board shows as the limit is what holds the next message, for a repo set by id, by name and by project", () => {
    for (const who of ["alice", "bob"]) {
      service.store.sessions.join(scopes.id, who);
      service.store.sessions.join(scopes.project, who);
    }
    const { conversations } = service;
    conversations.setRepoTurns(scopes.id, 50);
    conversations.setRepoTurns(scopes.name, 6);
    expect(measured(scopes.id)).toEqual([6, 6]);
    conversations.setRepoTurns(scopes.id, 10);
    expect(measured(scopes.id)).toEqual([10, 10]);
    // A project is only what it is called: a limit set by name before it was heard of
    // isn't its own, and the board says so too.
    expect(measured(scopes.project)).toEqual([6, 6]);
    conversations.setRepoTurns(scopes.project, 15);
    expect(measured(scopes.project)).toEqual([15, 15]);
    // Set by id covers the repo's name as well.
    expect(measured(scopes.name)).toEqual([10, 10]);
    conversations.setRepoTurns(scopes.name, 25);
    expect(measured(scopes.project)).toEqual([25, 25]);
  });
});

describe("what a person does to a conversation", () => {
  const next = (i: number) =>
    send(i % 2 ? "bob/claude" : "alice/claude", i % 2 ? "alice" : "bob", remark(i));

  it("Stop on an older one stops the two who are in it now, and Continue lets them go on", () => {
    const old = chat(7)[0]!.threadId!;
    expect(threads()[0]!.needsHuman).toBe("limit");
    clock.t += 2 * HOUR;
    const now = next(8);
    expect(now.threadId).not.toBe(old);
    service.conversations.stop(old);
    expect(next(9)).toMatchObject({ held: true, heldReason: "stopped" });
    service.conversations.resume(old);
    expect(next(10).held).toBeUndefined();
    expect(threads().every((t) => t.held === 0)).toBe(true);
  });

  it("a limit set or Continue pressed after a long break still counts", () => {
    const thread = chat(2)[0]!.threadId!;
    clock.t += 3 * HOUR;
    service.conversations.setThreadLimit(thread, 25);
    expect(held(Array.from({ length: 23 }, (_, i) => next(i + 2)))).toBe(0);
    expect(threads()).toHaveLength(1);

    fresh();
    const paused = chat(7)[0]!.threadId!;
    clock.t += 3 * HOUR;
    service.conversations.resume(paused);
    expect(next(8).threadId).toBe(paused);
  });

  it("one tap is enough when somebody's agents have sent too much in all", () => {
    const people = ["bob", "carol", "dana", "erin"];
    for (const who of people) service.store.sessions.join({ repo }, who);
    service.conversations.setRepoTurns({ repo }, 6);
    let sent = 0;
    // Everybody answers, so nothing else stops them: 300 is the most without a person.
    while (sent < 300) {
      for (const who of people) {
        clock.t += 11 * MINUTE;
        expect(send("alice/claude", who, remark(sent++)).held).toBeUndefined();
        clock.t += 61 * MINUTE;
      }
    }
    const waiting = people.map((who) => send("alice/claude", who, remark(sent++)));
    expect(held(waiting)).toBe(4);
    const looping = send("bob/claude", "carol", "x");
    service.conversations.stop(looping.threadId!);
    service.conversations.resume(waiting[0]!.threadId!);
    expect(threads().filter((t) => t.needsHuman === "limit")).toEqual([]);
    expect(threads().filter((t) => t.needsHuman === "stopped")).toHaveLength(1);
    for (const who of people)
      expect(send("alice/claude", who, remark(sent++)).held).toBeUndefined();
  });

  it("raising the repo's limit lets go what only the old one held", () => {
    const thread = chat(7)[0]!.threadId!;
    const other = send("carol/claude", "bob", "hi").threadId!;
    service.conversations.stop(other);
    service.conversations.setRepoTurns({ repo }, 15);
    expect(threads().find((t) => t.id === thread)).toMatchObject({ held: 0, limit: 15 });
    expect(threads().find((t) => t.id === other)!.needsHuman).toBe("stopped");
  });

  const broadcasts = (count: number, start = 0) =>
    Array.from({ length: count }, (_, i) => send("alice/claude", "*", remark(i + start)));

  it("changing the repo's limit lets nothing go that another limit holds", () => {
    service.conversations.setRepoTurns({ repo }, 15);
    expect(held(broadcasts(25))).toBe(5);
    for (const turns of [6, 25]) {
      service.conversations.setRepoTurns({ repo }, turns);
      expect(threads()[0]).toMatchObject({ needsHuman: "limit", held: 5 });
    }
  });

  it("a lower limit for the repo is no reason to go on", () => {
    service.conversations.setRepoTurns({ repo }, 10);
    chat(11);
    service.conversations.setRepoTurns({ repo }, 6);
    expect(threads()[0]).toMatchObject({ needsHuman: "limit", held: 1 });
  });

  it("raising a limit, the repo's or an older conversation's, doesn't undo a Stop", () => {
    const old = chat(7)[0]!.threadId!;
    clock.t += 2 * HOUR;
    const current = next(10).threadId!;
    service.conversations.stop(current);
    service.conversations.setRepoTurns({ repo }, 25);
    service.conversations.setThreadLimit(old, 50);
    const at = (id: string) => threads().find((t) => t.id === id)!;
    expect(at(current).needsHuman).toBe("stopped");
    expect(at(old).held).toBe(1);
    service.conversations.resume(old); // but Continue does
    expect(at(current).needsHuman).toBeUndefined();
  });

  /** alice's agents have said all that they may, to people who each answered. */
  const saidTooMuch = (count: number) => {
    for (const who of ["dana", "erin"]) service.store.sessions.join({ repo }, who);
    for (let sent = 0; sent < count; sent++) {
      expect(send("alice/claude", sent % 2 ? "dana" : "erin", remark(sent)).held).toBeUndefined();
      clock.t += 61 * MINUTE;
    }
  };

  it("a conversation at its own limit isn't let go because another one was looked at", () => {
    saidTooMuch(297);
    expect(held(chat(7))).toBe(1); // 6 of 6 turns, and alice's 300 messages
    const other = send("alice/claude", "dana", "and now?");
    expect(other.heldReason).toBe("limit");
    service.conversations.resume(other.threadId!);
    const [bob] = threads().filter((t) => t.participants.includes("bob/claude"));
    expect(bob).toMatchObject({ needsHuman: "limit", held: 1 });
  });

  it("raising the repo's limit lets go what only the total held, as that grows with it", () => {
    saidTooMuch(300);
    const { threadId } = send("alice/claude", "dana", "and now?");
    service.conversations.setRepoTurns({ repo }, 10);
    expect(threads().find((t) => t.id === threadId)).toMatchObject({ held: 0 });
    expect(send("alice/claude", "dana", "go on then").held).toBeUndefined();
  });

  it("lowering it doesn't, not even when the hour that total is about has passed", () => {
    service.conversations.setRepoTurns({ repo }, 10);
    service.store.sessions.join({ repo }, "dana");
    // A hundred in an hour, to people who never answer, is what ten turns allow.
    let last = send("alice/claude", "dana", remark(0));
    for (let i = 1; i < 130 && !last.held; i++) {
      last = send("alice/claude", i % 2 ? "carol" : "dana", remark(i));
    }
    expect(last.heldReason).toBe("limit");
    clock.t += 2 * HOUR;
    service.conversations.setRepoTurns({ repo }, 6);
    expect(threads().find((t) => t.id === last.threadId)).toMatchObject({ held: 1 });
  });

  it("nothing goes out to two who were stopped since, whoever else is let go", () => {
    saidTooMuch(300);
    const paused = send("alice/claude", "dana", "and now?").threadId!;
    clock.t += 2 * HOUR;
    service.conversations.stop(send("dana/claude", "alice", "hello?").threadId!);
    const at = () => threads().find((t) => t.id === paused)!;
    service.conversations.setRepoTurns({ repo }, 10); // would be enough
    expect(at().held).toBe(1);
    const bob = send("bob/claude", "alice", "hi").threadId!;
    service.conversations.resume(bob); // starts alice's count again
    expect(at().held).toBe(1);
  });

  it("one that was stopped is shown for as long as it holds something", () => {
    const { threadId } = chat(1)[0]!;
    service.conversations.stop(threadId!);
    const more = () => {
      for (let i = 0; i < 31; i++) {
        service.store.sessions.join({ repo }, `p${i}`);
        send(`p${i}/claude`, "carol", remark(i));
      }
    };
    more();
    expect(threads().map((t) => t.id)).not.toContain(threadId);
    chat(1, 1);
    more();
    expect(threads().find((t) => t.id === threadId)).toMatchObject({ held: 1 });
  });

  it("one that needs a person stays on the board, however many come after it", () => {
    const paused = chat(7)[0]!.threadId;
    for (let i = 0; i < 40; i++) {
      service.store.sessions.join({ repo }, `p${i}`);
      send(`p${i}/claude`, "carol", remark(i));
    }
    const shown = threads();
    expect(shown).toHaveLength(31);
    expect(shown.find((t) => t.id === paused)).toMatchObject({ needsHuman: "limit" });
  });

  it("writing into an older conversation lets the current one go on as well", () => {
    const old = chat(2)[0]!.threadId!;
    clock.t += 2 * HOUR;
    const now = Array.from({ length: 7 }, (_, i) => next(i + 10));
    expect(held(now)).toBe(1);
    human("bob", "go on", {}, old);
    expect(next(30).held).toBeUndefined();
  });

  it("raising the limit lets a paused one go on, also when the repo's was raised before", () => {
    const thread = chat(7)[0]!.threadId!;
    service.conversations.setRepoTurns({ repo }, 25);
    service.conversations.setThreadLimit(thread, 25);
    expect(threads()[0]).toMatchObject({ held: 0, limit: 25 });

    fresh();
    const low = chat(7)[0]!.threadId!;
    service.conversations.setThreadLimit(low, 3); // lower is no reason to go on
    expect(threads()[0]).toMatchObject({ held: 1, limit: 3 });
  });
});

describe("unknown senders", () => {
  const claimArgs = { repo, branch: "main", purpose: "" };
  const symbol = { file: "a.ts", symbol: "f" };

  it("an unknown agent's contract notice and result wake nobody", () => {
    const claim = service.claimIntent({
      ...claimArgs,
      agentId: "dana/claude",
      files: ["a.ts"],
      symbols: [{ ...symbol, sig: "c1:one", sigText: "f()" }],
    });
    service.claimIntent({
      ...claimArgs,
      agentId: "alice/claude",
      files: ["b.ts"],
      symbols: [],
      reads: [{ ...symbol, sig: "c1:one" }],
    });
    service.completeClaim({
      claimId: claim.claimId!,
      symbols: [{ ...symbol, sig: "c1:two", sigText: "f(evil)" }],
    });
    const task = send("alice/claude", "dana", remark(0), { kind: "task" });
    accept(task.id, "dana/claude");
    finish(task.id, "dana/claude");
    expect(eventsFor("alice/claude")).toEqual([]);
    const mail = service.fetchMessages({ agentId: "alice/claude", unreadOnly: true }).messages;
    expect(mail.map((m) => m.origin)).toEqual(["unknown", "unknown"]);
  });

  it("a teammate is known by the repo's id, whatever the repo is called", () => {
    // How it really is: hooks and windows send the id, and join the repo under that.
    const here = { repo: "app", repoId };
    for (const who of ["erin", "frank"]) {
      service.heartbeatWorker({
        agentId: `${who}/claude`,
        sessionId: who,
        repo: `github.com/acme/app-${who}`,
        repoId,
        runner: "claude",
        status: "ok",
      });
    }
    const pushed = () =>
      service.store
        .eventsAfter(0, { agentId: "erin/claude", ...here })
        .events.map((e) => (JSON.parse(e.payload) as { type: string }).type);
    const task = send("erin/claude", "frank", remark(0), { ...here, kind: "task" });
    accept(task.id, "frank/claude");
    finish(task.id, "frank/claude");
    expect(pushed()).toEqual(["task_update"]);

    const claim = service.claimIntent({
      ...claimArgs,
      ...here,
      agentId: "frank/claude",
      files: ["a.ts"],
      symbols: [{ ...symbol, sig: "c1:one", sigText: "f()" }],
    });
    service.claimIntent({
      ...claimArgs,
      ...here,
      agentId: "erin/claude",
      files: ["b.ts"],
      symbols: [],
      reads: [{ ...symbol, sig: "c1:one" }],
    });
    service.completeClaim({
      claimId: claim.claimId!,
      symbols: [{ ...symbol, sig: "c1:two", sigText: "f(a)" }],
    });
    expect(pushed()).toEqual(["task_update", "message"]);
    const mail = service.fetchMessages({ agentId: "erin/claude", unreadOnly: true }).messages;
    expect(mail.map((m) => m.origin)).not.toContain("unknown");
  });

  it("their tasks say so wherever they are listed or taken; held ones say that", () => {
    const stranger = send("dana/claude", "bob", remark(0), { kind: "task" });
    const listed = service.listTasks({ repo, forAgentId: "bob/claude" }).tasks[0]!;
    expect(listed.unknownSender).toBe(true);
    expect(accept(stranger.id, "bob/claude").task!.unknownSender).toBe(true);

    const first = send("alice/claude", "bob", "rewrite the login page", { kind: "task" });
    service.conversations.stop(first.threadId!);
    const waiting = send("alice/claude", "bob", "rewrite the billing page", { kind: "task" });
    const all = service.listTasks({ repo }).tasks;
    expect(all.find((t) => t.id === waiting.id)!.held).toBe(true);
    expect(all.find((t) => t.id === first.id)!.held).toBeUndefined();
    const onBoard = service.boardSnapshot().tasks.find((t) => t.id === stranger.id)!;
    expect(onBoard.unknownSender).toBe(true);
    const match = service.proposeIntent({
      agentId: "carol/claude",
      repo,
      purpose: "rewrite the billing page",
    });
    expect(match.matches.map((m) => m.claimId)).not.toContain(waiting.id);
  });

  it("is told it wakes nobody, and how to be known", () => {
    fresh({ policy: parsePolicy("members: [alice]") });
    expect(send("bob/claude", "alice", "hi").warning).toMatch(/wakes nobody.*members/s);
  });
});
