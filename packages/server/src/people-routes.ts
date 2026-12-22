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

const refuse = (res: Response, error: string, extra: object = {}): void => {
  res.status(400).json({ error, ...extra });
};

type Run<T> = (input: T, res: Response, caller: Caller) => void;

/** A `POST` for a person: a token, the write limit, and a body that fits `schema`. */
function route<T>(
  app: Express,
  gate: RouteGate,
  path: string,
  schema: z.ZodType<T>,
  needs: string,
  run: Run<T>,
): void {
  app.post(path, (req, res) => {
    const caller = gate.authorize(req, res);
    if (!caller || !gate.limitWrites(req, res)) return;
    const parsed = schema.safeParse(req.body);
    if (parsed.success) return run(parsed.data, res, caller);
    const turns = parsed.error.issues.find((i) => i.path[0] === "turns");
    refuse(res, turns?.message ?? `${needs}.`);
  });
}

const unconfirmed = (input: { turns: number; confirmed?: boolean | undefined }): boolean =>
  input.turns > TURNS_UNCONFIRMED && !input.confirmed;

const askFirst = (res: Response, turns: number): void =>
  refuse(res, turnWarning(turns), { confirm: true });

/** Answer for a change to one thread, which may not exist. */
const changed = (res: Response, found: boolean): void => {
  if (found) res.json({ ok: true });
  else refuse(res, "There is no such thread.");
};

function messageRoute(app: Express, service: TowerService, gate: RouteGate): void {
  const needs = "repo, toAgentId and body are required";
  route(app, gate, "/api/message", HumanMessageInput, needs, (input, res, caller) => {
    const { threadId, ...message } = input;
    if (threadId && !service.conversations.has(threadId)) return changed(res, false);
    const fromAgentId = caller.person ?? "board";
    const refused = gate.accessFor(caller).speakAs(fromAgentId);
    if (refused) return void res.status(403).json({ error: refused });
    const sent = { ...message, fromAgentId, kind: "message" as const };
    res.json(service.sendMessage(sent, { human: true }, threadId));
  });
}

function limitRoutes(app: Express, service: TowerService, gate: RouteGate): void {
  const repoNeeds = "repo and turns are required";
  route(app, gate, "/api/settings/turns", TurnSettingInput, repoNeeds, (input, res) => {
    if (unconfirmed(input)) return askFirst(res, input.turns);
    service.conversations.setRepoTurns(input, input.turns);
    res.json({ ok: true });
  });
  const threadNeeds = "threadId and turns are required";
  route(app, gate, "/api/thread/limit", ThreadLimitInput, threadNeeds, (input, res) => {
    if (unconfirmed(input)) return askFirst(res, input.turns);
    changed(res, service.conversations.setThreadLimit(input.threadId, input.turns));
  });
}

function buttonRoutes(app: Express, service: TowerService, gate: RouteGate): void {
  const needs = "threadId is required";
  route(app, gate, "/api/thread/continue", ThreadInput, needs, ({ threadId }, res) => {
    changed(res, service.conversations.resume(threadId));
  });
  route(app, gate, "/api/thread/stop", ThreadInput, needs, ({ threadId }, res) => {
    changed(res, service.conversations.stop(threadId));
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
