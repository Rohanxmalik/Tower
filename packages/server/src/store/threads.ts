import type { DatabaseSync } from "node:sqlite";
import { normalizeRepoUrl, personOf } from "@tower/shared";
import type { TurnState } from "../engine/conversation.js";

export interface Thread extends TurnState {
  id: string;
  /** Who the two are: see `pairKey` in engine/conversation.ts. */
  pairKey: string;
  /** The repo the conversation started in, whose turn limit applies. */
  repoKey: string;
  repo: string;
  /** This thread's own limit, which beats the repo's. */
  turnLimit: number | null;
  /** When an agent or a person last said something in it. */
  activeAt: number;
  /** The person whose agents have sent too much in all, when only that paused it. */
  tooMuchBy: string | null;
}

/** A line of a conversation, short enough to be sent to every board every two seconds. */
export interface Line {
  from: string;
  to: string;
  kind: string;
  body: string;
  at: number;
  held?: true;
  /** A person wrote it. */
  human?: true;
}

/** Who last let it go on, and when. An agent with a shell can reach that button too, so
 * people should see it being pressed. */
export interface SteppedIn {
  who: string;
  at: number;
}

/** A thread as the board shows it, still without its limit worked out. */
export interface ThreadRow extends Thread {
  participants: string[];
  /** Those of them who are persons at the board, and not agents one could write to. */
  people: string[];
  held: number;
  updatedAt: number;
  steppedIn?: SteppedIn;
  recent: Line[];
}

/** So many that hold something for a person to release are shown, whatever has been said
 * elsewhere since. */
const MAX_PAUSED = 50;
const LINES = 4;
const LINE_CHARS = 280;

const TURNS = "turns";
const COLUMNS = `id, pairKey, repoKey, repo, turns, turnLimit, lastSpeaker, needsHuman, activeAt, tooMuchBy`;

/** `bob` adds nothing beside `bob/claude`. */
function parties(ids: string[]): string[] {
  const all = [...new Set(ids.filter((id) => id !== "*"))];
  const full = new Set(all.filter((id) => id.includes("/")).map(personOf));
  return all.filter((id) => id.includes("/") || !full.has(id.toLowerCase())).sort();
}

/** Where each conversation stands, and the limits people have set. */
export class ThreadStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number,
  ) {}

  get(id: string): Thread | undefined {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM threads WHERE id = ?`).get(id);
    return row ? { ...(row as unknown as Thread) } : undefined;
  }

  /** The conversation two are having now, if they ever had one: the newest. */
  current(pairKey: string): Thread | undefined {
    const row = this.db
      .prepare(`SELECT ${COLUMNS} FROM threads WHERE pairKey = ? ORDER BY rowid DESC LIMIT 1`)
      .get(pairKey);
    return row ? { ...(row as unknown as Thread) } : undefined;
  }

  /** The current conversation of every pair that has said something since `since`. */
  currentSince(since: number): Thread[] {
    return this.db
      .prepare(
        `SELECT ${COLUMNS} FROM threads t
         WHERE (activeAt >= ? OR needsHuman = 'stopped')
           AND rowid = (SELECT MAX(rowid) FROM threads WHERE pairKey = t.pairKey)`,
      )
      .all(since) as unknown as Thread[];
  }

  /** The conversations that wait only because of what this person's agents sent in all. */
  pausedByTotalOf(person: string): Thread[] {
    return this.db
      .prepare(`SELECT ${COLUMNS} FROM threads WHERE needsHuman = 'limit' AND tooMuchBy = ?`)
      .all(person) as unknown as Thread[];
  }

  /** The conversations of a repo that wait at a limit which goes by the repo's: not at one of
   * their own. */
  atLimitOf(repoKeys: string[]): Thread[] {
    return this.db
      .prepare(
        `SELECT ${COLUMNS} FROM threads WHERE needsHuman = 'limit'
           AND (turnLimit IS NULL OR tooMuchBy IS NOT NULL)
           AND repoKey IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(repoKeys)) as unknown as Thread[];
  }

  /** The full id of the one thread that starts like this. */
  resolveId(idOrPrefix: string): string | undefined {
    if (this.get(idOrPrefix)) return idOrPrefix;
    const matches = this.db
      .prepare(`SELECT id FROM threads WHERE substr(id, 1, length(?)) = ? LIMIT 2`)
      .all(idOrPrefix, idOrPrefix);
    return matches.length === 1 ? String(matches[0]!.id) : undefined;
  }

  save(thread: Thread): void {
    this.db
      .prepare(
        `INSERT INTO threads (${COLUMNS},stoppedAt,updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET turns=excluded.turns, turnLimit=excluded.turnLimit,
           lastSpeaker=excluded.lastSpeaker, needsHuman=excluded.needsHuman,
           activeAt=excluded.activeAt, tooMuchBy=excluded.tooMuchBy,
           stoppedAt=CASE WHEN excluded.stoppedAt IS NULL THEN NULL
             ELSE COALESCE(stoppedAt, excluded.stoppedAt) END,
           updatedAt=excluded.updatedAt`,
      )
      .run(
        thread.id,
        thread.pairKey,
        thread.repoKey,
        thread.repo,
        thread.turns,
        thread.turnLimit,
        thread.lastSpeaker,
        thread.needsHuman,
        thread.activeAt,
        thread.tooMuchBy,
        thread.needsHuman === "stopped" ? this.now() : null,
        this.now(),
      );
  }

  stepIn(id: string, who: string): void {
    this.db
      .prepare(`UPDATE threads SET steppedInBy = ?, steppedInAt = ? WHERE id = ?`)
      .run(who, this.now(), id);
  }

  /** The newest threads and those that need a person, or the one asked for. */
  list(limit: number, id?: string): ThreadRow[] {
    const rows = this.db
      .prepare(
        `SELECT ${COLUMNS}, updatedAt, steppedInBy, steppedInAt FROM threads
         WHERE CASE WHEN ? IS NOT NULL THEN id = ? ELSE rowid IN (
             SELECT rowid FROM (
               SELECT rowid FROM threads ORDER BY updatedAt DESC, rowid DESC LIMIT ?)
             UNION SELECT rowid FROM (
               SELECT rowid FROM threads WHERE needsHuman IS NOT NULL AND EXISTS (
                 SELECT 1 FROM messages m WHERE m.threadId = threads.id AND m.heldAt IS NOT NULL)
               ORDER BY updatedAt DESC, rowid DESC LIMIT ?)) END
         ORDER BY updatedAt DESC, rowid DESC`,
      )
      .all(id ?? null, id ?? null, limit, MAX_PAUSED) as unknown as (Omit<
      ThreadRow,
      "steppedIn"
    > & {
      steppedInBy: string | null;
      steppedInAt: number | null;
    })[];
    const messages = this.db.prepare(
      `SELECT fromAgentId, toAgentId, heldAt, kind, origin, substr(body, 1, ${LINE_CHARS + 1}) AS body,
              createdAt
       FROM messages
       WHERE threadId = ? AND COALESCE(origin, 'agent') IN ('agent', 'human')
       ORDER BY createdAt, rowid`,
    );
    return rows.map(({ steppedInBy, steppedInAt, ...row }) => {
      const said = messages.all(row.id) as unknown as {
        fromAgentId: string;
        toAgentId: string;
        heldAt: number | null;
        kind: string;
        origin: string | null;
        body: string;
        createdAt: number;
      }[];
      const agents = new Set(said.filter((m) => m.origin !== "human").map((m) => m.fromAgentId));
      const people = said.filter((m) => m.origin === "human").map((m) => m.fromAgentId);
      return {
        ...row,
        participants: parties(said.flatMap((m) => [m.fromAgentId, m.toAgentId])),
        people: [...new Set(people)].filter((name) => !agents.has(name)),
        held: said.filter((m) => m.heldAt !== null).length,
        ...(steppedInAt ? { steppedIn: { who: steppedInBy ?? "board", at: steppedInAt } } : {}),
        recent: said.slice(-LINES).map((m) => ({
          from: m.fromAgentId,
          to: m.toAgentId,
          kind: m.kind,
          body: m.body.length > LINE_CHARS ? `${m.body.slice(0, LINE_CHARS)}…` : m.body,
          at: m.createdAt,
          ...(m.heldAt !== null ? { held: true as const } : {}),
          ...(m.origin === "human" ? { human: true as const } : {}),
        })),
      };
    });
  }

  /** Who carried this name before 0.13, if a session has said it did. */
  personBehind(legacyId: string): string | undefined {
    const row = this.db
      .prepare(
        `SELECT person FROM sessions WHERE legacyId = ? AND person IS NOT NULL
         ORDER BY lastSeen DESC LIMIT 1`,
      )
      .get(legacyId);
    return row && String(row.person);
  }

  /** The turn limit set for a repo's key. One set by the repo's name also covers a key
   * that had not been heard of then; a project is only what it is called. */
  repoTurns(repoKey: string, repo: string): number | undefined {
    const read = this.db.prepare(`SELECT value FROM settings WHERE repoKey = ? AND key = ?`);
    const names = repoKey.startsWith("project:") ? [] : [normalizeRepoUrl(repo)];
    for (const key of [repoKey, ...names]) {
      const row = read.get(key, TURNS);
      if (row) return Number(row.value);
    }
    return undefined;
  }

  setRepoTurns(keys: string[], repo: string, turns: number): void {
    const write = this.db.prepare(
      `INSERT OR REPLACE INTO settings (repoKey, key, value, repo) VALUES (?,?,?,?)`,
    );
    for (const key of keys) write.run(key, TURNS, String(turns), normalizeRepoUrl(repo));
  }

  /** Every key anything about a repo of this name has been filed under. */
  keysNamed(repo: string): string[] {
    const name = normalizeRepoUrl(repo);
    const filed = ["messages", "tasks", "claims", "workers", "threads"]
      .map((t) => `SELECT repoKey FROM ${t} WHERE norm_repo(repo) = ?`)
      .concat(`SELECT repoKey FROM sessions WHERE repoLabel = ?`)
      .concat(`SELECT repoKey FROM settings WHERE repo = ?`);
    const rows = this.db.prepare(filed.join(" UNION ")).all(...filed.map(() => name));
    return [
      ...new Set([
        name,
        ...rows
          .map((r) => r.repoKey)
          .filter(Boolean)
          .map(String),
      ]),
    ];
  }

  allRepoTurns(): { repoKey: string; repo?: string; turns: number }[] {
    return this.db
      .prepare(`SELECT repoKey, repo, value FROM settings WHERE key = ? ORDER BY repoKey`)
      .all(TURNS)
      .map((r) => ({
        repoKey: String(r.repoKey),
        ...(r.repo ? { repo: String(r.repo) } : {}),
        turns: Number(r.value),
      }));
  }
}
