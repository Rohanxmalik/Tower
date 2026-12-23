import { beforeEach, describe, expect, it, vi } from "vitest";
import { turnWarning } from "@tower/shared";
import { openBoard, type Board } from "./board.test-helpers.js";
import {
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
beforeEach(() => void fresh());
/** What the server really sends, at the time the test is at. */
const snapshot = () =>
  ({ ...service.boardSnapshot(), now: clock.t }) as unknown as Record<string, unknown>;
const text = (board: Board, id: string) => board.byId[id]!.textContent;
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("conversations on the board", () => {
  it("are listed by who is talking, and unfold to the last lines", () => {
    chat(3);
    const board = openBoard(snapshot());
    expect(text(board, "threads")).toContain("alice/claude ↔ bob/claude");
    expect(text(board, "threads")).toContain("3 of 6 turns");
    expect(text(board, "threads")).not.toContain(remark(2));
    board.find("threads", "button", "alice/claude").fire("click");
    expect(text(board, "threads")).toContain(remark(2));
    expect(text(board, "needs")).toBe("");
  });

  it("one that ran into its limit comes first, unfolded, says why, and can be let go", async () => {
    chat(7);
    send("carol/claude", "bob", "unrelated");
    const board = openBoard(snapshot());
    expect(text(board, "needs")).toContain("A conversation needs you: alice/claude ↔ bob/claude");
    expect(board.byId.threads!.children[0]!.textContent).toMatch(
      /needs human.*1 held.*as much as agents may.*held/s,
    );
    board.find("threads", "button", "Let them go on").fire("click");
    const { threadId } = board.posted[0]!.body as { threadId: string };
    expect(board.posted).toEqual([{ path: "api/thread/continue", body: { threadId } }]);
    service.conversations.resume(threadId, "bob");
    board.render(snapshot());
    expect(text(board, "needs")).toBe("");
    expect(text(board, "threads")).toContain("bob let them go on 0s ago"); // still unfolded
    await settle();
  });

  it("can be stopped, and says so", () => {
    const { threadId } = chat(2)[0]!;
    const board = openBoard(snapshot());
    board.find("threads", "button", "alice/claude").fire("click");
    board.find("threads", "button", "Stop").fire("click");
    expect(board.posted[0]).toEqual({ path: "api/thread/stop", body: { threadId } });
    service.conversations.stop(threadId!);
    board.render(snapshot());
    expect(text(board, "threads")).toContain("A person stopped this");
    expect(text(board, "needs")).toBe(""); // nobody has to be told about their own doing
    expect(() => board.find("threads", "button", "Stop")).toThrow();
  });

  it("a reply goes to whoever spoke last, and is kept while the board goes on", async () => {
    const { threadId } = chat(7)[0]!;
    const board = openBoard(snapshot());
    const input = () => board.find("threads", "input", "write to them");
    input().value = "try the other way";
    input().fire("input");
    chat(1, 20);
    board.render(snapshot());
    expect(input().value).toBe("try the other way");
    board.find("threads", "form", "Send").fire("submit");
    expect(board.posted).toEqual([
      {
        path: "api/message",
        body: { repo, toAgentId: "alice/claude", body: "try the other way", threadId },
      },
    ]);
    await settle();
    expect(input().value).toBe("");
  });

  it("nothing is rebuilt under somebody's hands", () => {
    chat(7);
    const board = openBoard(snapshot());
    const input = board.find("threads", "input", "write to them");
    board.focus(input);
    chat(1, 30);
    board.render(snapshot());
    expect(board.find("threads", "input", "write to them")).toBe(input);
    board.focus(null);
    board.render(snapshot());
    expect(board.find("threads", "input", "write to them")).not.toBe(input);
  });
});

describe("tapping", () => {
  it("twice sends once", async () => {
    chat(7);
    const board = openBoard(snapshot());
    const input = board.find("threads", "input", "write to them");
    input.value = "go on";
    input.fire("input");
    board.focus(input);
    const form = board.find("threads", "form", "Send");
    form.fire("submit");
    form.fire("submit");
    expect(board.find("threads", "button", "Send").disabled).toBe(true);
    board.find("threads", "button", "Stop").fire("click");
    await settle();
    expect(board.posted.map((p) => p.path)).toEqual(["api/message"]);
    expect(board.find("threads", "button", "Send").disabled).toBe(false);
  });

  it("without an answer it says so, and keeps what was written", async () => {
    chat(7);
    const board = openBoard(snapshot(), () => {
      throw new Error("connection lost");
    });
    const input = () => board.find("threads", "input", "write to them");
    input().value = "go on";
    input().fire("input");
    board.find("threads", "form", "Send").fire("submit");
    await settle();
    expect(text(board, "threads")).toContain("may or may not have arrived");
    expect(input().value).toBe("go on");
  });

  it("leaves the keyboard where it was, or at that conversation", async () => {
    chat(7);
    const board = openBoard(snapshot());
    const head = () => board.find("threads", "button", "alice/claude");
    board.focus(head());
    head().fire("click");
    expect(board.focused()).toBe(head());
    chat(1, 50);
    board.render(snapshot());
    expect(board.focused()).toBe(head());
    head().fire("click");
    const go = board.find("threads", "button", "Let them go on");
    board.focus(go);
    go.fire("click");
    await settle();
    expect(board.focused()).toBe(head());
  });

  it("doesn't take the cursor from somebody who is writing elsewhere", async () => {
    chat(7);
    send("carol/claude", "bob", "unrelated");
    let answer = (): void => {};
    const waiting = new Promise<void>((resolve) => (answer = resolve));
    const board = openBoard(snapshot(), async () => {
      await waiting;
      return { status: 400, body: { error: "Up to 50 replies", confirm: true } };
    });
    board.find("threads", "button", "carol/claude").fire("click");
    const select = board.find("turns", "select", "Agents on");
    select.value = "50";
    select.fire("change");
    const set = board.find("turns", "button", "Set");
    board.focus(set);
    set.fire("click");
    const input = board.find("threads", "input", "write to them");
    board.focus(input);
    answer();
    await settle();
    expect(board.focused()).toBe(input);
    board.focus(null);
    board.render(snapshot());
    expect(text(board, "turns")).toContain("Up to 50 replies");
  });

  it("finds Send again after a redraw", () => {
    chat(7);
    const board = openBoard(snapshot());
    const send = () => board.find("threads", "button", "Send");
    board.focus(send());
    board.render(snapshot());
    expect(board.focused()).toBe(send());
  });

  it("sign out takes everything off the screen", () => {
    const board = openBoard(snapshot());
    board.byId.forget!.fire("click");
    expect(board.reloads()).toBe(1);
  });
});

describe("the turn limit on the board", () => {
  const picked = (board: Board, host: string, turns: number) => {
    const select = board.find(host, "select", host === "turns" ? "Agents on" : "Here they may");
    select.value = String(turns);
    select.fire("change");
    board.find(host, "button", "Set").fire("click");
  };

  it("for a conversation: up to 15 at once, above that only after a yes to the warning", async () => {
    const { threadId } = chat(7)[0]!;
    const warning = turnWarning(50);
    const board = openBoard(snapshot(), ({ body }) =>
      Number(body.turns) > 15 && !body.confirmed
        ? { status: 400, body: { error: warning, confirm: true } }
        : { status: 200, body: { ok: true } },
    );
    picked(board, "threads", 15);
    await settle();
    picked(board, "threads", 50);
    await settle();
    expect(text(board, "threads")).toContain(warning);
    // The next poll doesn't take the question away.
    chat(1, 40);
    board.render(snapshot());
    board.find("threads", "button", "Yes, up to 50 turns").fire("click");
    expect(board.posted.map((p) => p.body)).toEqual([
      { turns: 15, threadId },
      { turns: 50, threadId },
      { turns: 50, threadId, confirmed: true },
    ]);
    await settle();
    expect(text(board, "threads")).not.toContain(warning);
  });

  it("no is an answer too", async () => {
    chat(2);
    const board = openBoard(snapshot(), () => ({
      status: 400,
      body: { error: "Up to 25 replies", confirm: true },
    }));
    picked(board, "turns", 25);
    await settle();
    expect(board.find("turns", "select", "Agents on").value).toBe("25");
    board.find("turns", "button", "Keep 6").fire("click");
    expect(board.posted).toEqual([{ path: "api/settings/turns", body: { turns: 25, repo } }]);
    expect(board.find("turns", "select", "Agents on").value).toBe("6");
  });

  it("choosing one changes nothing until it is set, and survives a redraw", () => {
    chat(2);
    const board = openBoard(snapshot());
    const set = () => board.find("turns", "button", "Set");
    expect(set().disabled).toBe(true);
    const select = board.find("turns", "select", "Agents on");
    for (const turns of ["10", "15"]) {
      select.value = turns; // the arrow keys on a closed list
      select.fire("change");
    }
    expect(board.posted).toEqual([]);
    board.render(snapshot());
    expect(board.find("turns", "select", "Agents on").value).toBe("15");
    set().fire("click");
    expect(board.posted).toEqual([{ path: "api/settings/turns", body: { turns: 15, repo } }]);
  });

  it("the warning is read out, and the keyboard lands on the way back", async () => {
    chat(2);
    const refused = { status: 400, body: { error: "Up to 50 replies", confirm: true } };
    const board = openBoard(snapshot(), () => refused);
    picked(board, "turns", 50);
    await settle();
    expect(text(board, "say")).toBe("Up to 50 replies");
    expect(board.focused()!.textContent).toBe("Keep 6");
    // Choosing another takes the question back.
    const select = board.find("turns", "select", "Agents on");
    select.value = "10";
    select.fire("change");
    board.render(snapshot());
    expect(text(board, "turns")).not.toContain("Up to 50 replies");
  });

  it("one that was refused goes back to what is set, and says why right there", async () => {
    chat(7);
    const error = "That belongs to bob.";
    const board = openBoard(snapshot(), () => ({ status: 403, body: { error } }));
    picked(board, "threads", 10);
    await settle();
    expect(board.find("threads", "select", "Here they may").value).toBe("6");
    expect(text(board, "threads")).toContain(`Not done: ${error}`);
    expect(text(board, "say")).toContain(error);
  });

  it("for the team shows what is set, for each repo", () => {
    const running = (agentId: string, name: string) =>
      service.heartbeatWorker({ agentId, repo: name, runner: "claude", status: "ok" });
    running("alice/claude", repo);
    running("bob/claude", "github.com/acme/site");
    send("alice/claude", "bob", "hi", { repo: "whatever a model calls it" });
    running("alice/claude", "https://github.com/Acme/App.git"); // the same one
    service.conversations.setRepoTurns({ repo }, 10);
    const board = openBoard(snapshot());
    expect(board.find("turns", "select", repo).value).toBe("10");
    expect(text(board, "roster").match(/alice\/claude/g)).toHaveLength(1);
    expect(board.find("turns", "select", "acme/site").value).toBe("6");
    expect(board.byId.turns!.children.filter((c) => c.className === "limit")).toHaveLength(2);
  });
});

describe("who can be reached", () => {
  const beat = (agentId: string, sessionId: string, mode: "listening" | "interactive" | "worker") =>
    service.heartbeatWorker({ agentId, sessionId, mode, repo, runner: "claude", status: "ok" });

  it("shows windows Tower wakes, others and workers, and no session id", () => {
    beat("bob/claude", "secret-1", "listening");
    beat("bob/claude", "secret-2", "worker");
    beat("carol/claude", "secret-3", "interactive");
    const data = snapshot();
    expect(JSON.stringify(data.sessions)).not.toContain("secret");
    const roster = text(openBoard(data), "roster");
    expect(roster).toContain("claude · listening, worker");
    expect(roster).toContain("claude · panel");
  });

  it("a window that took a task and went still may be waiting for its person", () => {
    beat("bob/claude", "b1", "listening");
    const { id } = send("alice/claude", "bob", "fix login", { kind: "task" });
    service.acceptTask({ taskId: id, agentId: "bob/claude", sessionId: "b1" });
    for (let i = 0; i < 9; i++) {
      clock.t += MINUTE;
      beat("bob/claude", "b1", "listening");
    }
    beat("bob/claude", "b1", "listening");
    expect(text(openBoard(snapshot()), "roster")).not.toContain("waiting for bob");
    clock.t += 1.5 * MINUTE;
    beat("bob/claude", "b1", "listening");
    expect(text(openBoard(snapshot()), "roster")).toContain("may be waiting for bob");
    service.listTasks({ repo });
    service.pending({ agentId: "bob/claude", sessionId: "b1", repo }); // it moves again
    expect(text(openBoard(snapshot()), "roster")).not.toContain("waiting for bob");
  });
});

describe("names", () => {
  it("a person who writes under their own name isn't who the next reply is for", () => {
    const { threadId } = chat(6)[0]!;
    human("alice/claude", "go on", {}, threadId, "dana");
    human("alice/claude", "and hurry", {}, threadId, "dana");
    const board = openBoard(snapshot());
    board.find("threads", "button", "alice/claude").fire("click");
    const to = board.find("threads", "select", "who to write to");
    expect(to.value).toBe("bob/claude"); // the last agent that said something
    expect(to.textContent).not.toContain("dana");
    expect(text(board, "threads")).toContain("dana: and hurry");
  });

  it("an agent may be called anything", () => {
    for (const name of ["constructor", "__proto__", "toString"]) {
      service.store.sessions.join({ repo }, name);
      service.heartbeatWorker({
        agentId: name,
        sessionId: name,
        mode: "worker",
        repo,
        runner: "claude",
        status: "ok",
      });
      send(name, "bob", `hi from ${name}`);
      send(name, "bob", "do it", { kind: "task" });
      const board = openBoard(snapshot());
      expect(text(board, "roster")).toContain(name);
      expect(text(board, "map")).toContain(name);
    }
  });
});

describe("a reply from the board", () => {
  it("reaches an agent that looks under the repo's id, whatever the repo was called", () => {
    const repoId = "a".repeat(40);
    for (const who of ["alice", "bob"]) service.store.sessions.join({ repo: "app", repoId }, who);
    const first = send("alice/claude", "bob", "hi", { repo: "app", repoId });
    const events = vi.fn(() =>
      service.store
        .eventsAfter(0, { agentId: "alice/claude", repo: "github.com/acme/app", repoId })
        .events.map((e) => (JSON.parse(e.payload) as { body: string }).body),
    );
    human("alice/claude", "from the board", { repo: "app" }, first.threadId);
    expect(events()).toEqual(["from the board"]);
  });

  it("goes to the repo its reader has moved on to, not to the one they started in", () => {
    const site = "github.com/acme/site";
    for (const who of ["alice", "bob"]) service.store.sessions.join({ repo: site }, who);
    const { threadId } = send("alice/claude", "bob", "hi");
    send("bob/claude", "alice", "over here now", { repo: site });
    human("bob/claude", "go on", { repo }, threadId);
    const got = (where: string) =>
      service.store
        .eventsAfter(0, { agentId: "bob/claude", repo: where })
        .events.map((e) => JSON.parse(e.payload) as { body: string; repo: string })
        .filter((e) => e.body === "go on");
    expect(got(site)).toMatchObject([{ repo: site }]);
    expect(got(repo)).toEqual([]);
    // Who hasn't said anything yet is where the conversation is.
    human("alice/claude", "you too", { repo: site }, threadId);
    expect(eventsFor("alice/claude").map((e) => e.body)).toContain("you too");
  });
});

describe("tasks on the board", () => {
  it("say when nobody was told about them", () => {
    send("mallory/claude", "bob", "free money", { kind: "task" });
    const { threadId } = send("alice/claude", "bob", "one", { kind: "task" });
    service.conversations.stop(threadId!);
    send("alice/claude", "bob", "two", { kind: "task" });
    const board = openBoard(snapshot());
    expect(text(board, "tasks")).toContain("unknown sender — wakes nobody");
    expect(text(board, "tasks")).toContain("held — see conversations");
  });
});
