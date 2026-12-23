import { createInterface } from "node:readline";
import type { Mode } from "./user-config.js";

/** How much Claude may do while nobody is there: the one question `tower start` asks. */

/** Asks at the terminal. `undefined` means they gave up with Ctrl+C. Aborting takes the
 * question back. */
export type AskMode = (question: string, signal?: AbortSignal) => Promise<string | undefined>;

const QUESTION = [
  "How much may Claude do here when nobody is watching?",
  "  1. Manual        stops at the first edit (default)",
  "  2. Accept edits  edits files, but stops at most commands",
  "  3. Auto          does nearly everything, with a safety check on each action. Best for unattended work",
  "  4. Bypass        does nearly everything, with no checks. Only for containers and virtual machines",
  "Choose 1-4: ",
].join("\n");

export const BYPASS_MEANS =
  "Bypass: Claude does nearly everything here with no checks. Only for containers and virtual machines.";

const CHOICES: Record<string, Mode> = { 2: "accept-edits", 3: "auto", 4: "bypass" };

export async function askMode(ask: AskMode): Promise<Mode | undefined> {
  const answer = await ask(QUESTION);
  if (answer === undefined) return undefined;
  const mode = CHOICES[answer.trim()] ?? "manual";
  if (mode !== "bypass") return mode;
  const word = await ask("Bypass runs with no checks at all. Type the word bypass to choose it: ");
  if (word === undefined) return undefined;
  return word.trim() === "bypass" ? "bypass" : "manual";
}

export function terminalAsk(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): AskMode {
  return (question, signal) =>
    new Promise((done) => {
      const rl = createInterface({ input, output });
      const answer = (value: string | undefined): void => {
        done(value);
        rl.close();
      };
      rl.on("SIGINT", () => answer(undefined));
      // Ctrl+D: an empty answer, not a wait that never ends.
      rl.on("close", () => done(""));
      signal?.addEventListener("abort", () => answer(""), { once: true });
      rl.question(question, answer);
    });
}
