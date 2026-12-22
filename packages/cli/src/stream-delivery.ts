import { TowerEvent } from "@tower/shared";
import { errorText, type OnEvent } from "./stream-context.js";

/** How many keys are remembered, to drop what arrives a second time. */
const REMEMBERED = 1_000;

export interface Delivery {
  /** Hand on these events after all earlier ones, then remember `id` as the position. */
  accept(events: unknown[], id?: string): Promise<void>;
  /** Where to carry on: everything up to here has been handled. */
  position(): string | undefined;
  /** Resolves once everything accepted so far has been handled. */
  idle(): Promise<void>;
}

/** One queue for every way an event can come in, so each arrives once and in order. */
export function createDelivery(
  onEvent: OnEvent,
  log: (line: string) => void,
  closed: AbortSignal,
): Delivery {
  const seen = new Set<string>();
  let position: string | undefined;
  let tail: Promise<void> = Promise.resolve();

  /** Moving a key to the end keeps what is still being offered from being forgotten. */
  const isNew = (key: string): boolean => {
    const known = seen.delete(key);
    seen.add(key);
    if (seen.size > REMEMBERED) seen.delete(seen.values().next().value!);
    return !known;
  };

  const deliver = async (raw: unknown): Promise<void> => {
    if (closed.aborted) return;
    const parsed = TowerEvent.safeParse(raw);
    if (!parsed.success) {
      const where = parsed.error.issues.map((i) => i.path.join(".") || i.message).join(", ");
      return log(`could not read an event, skipped it (${where})`);
    }
    if (!isNew(parsed.data.key)) return;
    try {
      await onEvent(parsed.data);
    } catch (err) {
      log(`handling an event failed, carrying on — ${errorText(err)}`);
    }
  };

  return {
    accept(events, id) {
      tail = tail
        .then(async () => {
          for (const event of events) await deliver(event);
          // Only now: if this process dies in between, the event comes again.
          if (id && !closed.aborted) position = id;
        })
        .catch((err: unknown) => log(`could not hand on events — ${errorText(err)}`));
      return tail;
    },
    position: () => position,
    idle: () => tail,
  };
}
