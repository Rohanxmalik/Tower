/**
 * Run as a process of its own by the tests, with the server's address: it subscribes,
 * closes on the first event and then does nothing, so it only exits if the client left
 * nothing behind.
 */
import { subscribe } from "./stream-client.js";

const url = process.argv[2]!;
const repo = "github.com/acme/app";
const repoId = "a".repeat(40);

// The client's own timers hold nothing open, so this does until the event is in.
const hold = setInterval(() => {}, 1_000);
const sub = subscribe(
  {
    remote: { url },
    cwd: process.cwd(),
    identity: { agentId: "bob/claude", sessionId: "b1", repo, repoId },
    mode: "listening",
    runner: "claude",
  },
  (event) => {
    process.stdout.write(`got ${event.body}\n`);
    setImmediate(() => {
      void sub.close().then(() => {
        clearInterval(hold);
        process.stdout.write("closed\n");
      });
    });
  },
);
