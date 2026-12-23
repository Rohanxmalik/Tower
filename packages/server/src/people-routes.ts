import type { Express, Request, Response } from "express";
import {
  HumanMessageInput,
  ThreadInput,
  ThreadLimitInput,
  TurnSettingInput,
  turnWarning,
} from "@tower/shared";
import type { z } from "zod";
import type { Access } from "./access.js";
import type { Caller } from "./auth.js";
import type { TowerService } from "./service.js";

/** Above this a person has to say they mean it. */
const TURNS_UNCONFIRMED = 15;

export interface RouteGate {
  /** Answers the request itself and returns `null` when it must not go on. */
  authorize: (req: Request, res: Response) => Caller | null;
  limitWrites: (req: Request, res: Response) => boolean;
  accessFor: (caller: Caller) => Access;
}

/** Signed in with your own token, the board speaks as you rather than as "board". */
export const signedBy = (caller: Caller, name: string): string =>
  caller.person && name === "board" ? caller.person : name;

const refuse = (res: Response, error: string, extra: object = {}): void => {
  res.status(400).json({ error, ...extra });
};

type Run<T> = (input: T, res: Response, caller: Caller) => void;

/** A `POST` for a person: a token, the write limit, and a body that fits `schema`. */
function route<T>(
  app: Express,
  gate: RouteGate,
  path: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  needs: string,
  run: Run<T>,
): void {
  app.post(path, (req, res) => {
    const caller = gate.authorize(req, res);
    if (!caller || !gate.limitWrites(req, res)) return;
    const parsed = schema.safeParse(req.body);
    if (parsed.success) return run(parsed.data, res, caller);
    const named = parsed.error.issues.find((i) => i.path[0] === "turns");
    const unsure = parsed.error.issues.some((i) => i.path[0] === "confirmed");
    refuse(res, named?.message ?? (unsure ? "confirmed must be true or false." : `${needs}.`));
  });
}

const unconfirmed = (input: { turns: number; confirmed?: boolean | undefined }): boolean =>
  input.turns > TURNS_UNCONFIRMED && !input.confirmed;

const askFirst = (res: Response, turns: number): void =>
  refuse(res, turnWarning(turns), { confirm: true });

const missing = (res: Response): void => {
  res.status(404).json({ error: "There is no such thread." });
};

/** Change one thread, named by its id or the start of it. */
function changeThread(
  service: TowerService,
  res: Response,
  threadId: string,
  change: (id: string) => boolean,
): void {
  const id = service.conversations.resolve(threadId);
  if (id && change(id)) res.json({ ok: true });
  else missing(res);
}

function messageRoute(app: Express, service: TowerService, gate: RouteGate): void {
  const needs = "repo, toAgentId and body are required";
  route(app, gate, "/api/message", HumanMessageInput, needs, (input, res, caller) => {
    const { threadId, ...message } = input;
    const thread = threadId ? service.conversations.resolve(threadId) : undefined;
    if (threadId && !thread) return missing(res);
    const fromAgentId = signedBy(caller, message.fromAgentId);
    const refused = gate.accessFor(caller).speakAs(fromAgentId);
    if (refused) return void res.status(403).json({ error: refused });
    // Nobody walks up to an agent to be ignored. To all of them it is an announcement.
    const expectsReply = message.toAgentId !== "*";
    const sent = { ...message, fromAgentId, kind: "message" as const, expectsReply };
    res.json(service.sendMessage(sent, { human: true }, thread));
  });
}

function limitRoutes(app: Express, service: TowerService, gate: RouteGate): void {
  const repoNeeds = "repo and turns are required";
  route(app, gate, "/api/settings/turns", TurnSettingInput, repoNeeds, (input, res, caller) => {
    if (unconfirmed(input)) return askFirst(res, input.turns);
    service.conversations.setRepoTurns(input, input.turns, caller.person);
    res.json({ ok: true });
  });
  const threadNeeds = "threadId and turns are required";
  route(app, gate, "/api/thread/limit", ThreadLimitInput, threadNeeds, (input, res, caller) => {
    if (unconfirmed(input)) return askFirst(res, input.turns);
    changeThread(service, res, input.threadId, (id) =>
      service.conversations.setThreadLimit(id, input.turns, caller.person),
    );
  });
}

function buttonRoutes(app: Express, service: TowerService, gate: RouteGate): void {
  const needs = "threadId is required";
  route(app, gate, "/api/thread/continue", ThreadInput, needs, ({ threadId }, res, caller) => {
    changeThread(service, res, threadId, (id) => service.conversations.resume(id, caller.person));
  });
  route(app, gate, "/api/thread/stop", ThreadInput, needs, ({ threadId }, res) => {
    changeThread(service, res, threadId, (id) => service.conversations.stop(id));
  });
}

/**
 * What only people do: write to an agent, set how long agents may go on unwatched, and
 * continue or stop a conversation. HTTP only. There is no MCP tool for any of it, so an
 * agent can't lift its own limits through Tower.
 */
export function registerPeopleRoutes(app: Express, service: TowerService, gate: RouteGate): void {
  messageRoute(app, service, gate);
  limitRoutes(app, service, gate);
  buttonRoutes(app, service, gate);
}
