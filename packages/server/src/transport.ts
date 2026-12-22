import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import type { Server } from "node:http";
import {
  CreateTaskInput,
  LogDecisionInput,
  PushSubscriptionInput,
  ResolveApprovalInput,
  TOWER_VERSION,
  type ListClaimsOutput,
} from "@tower/shared";
import { Access } from "./access.js";
import {
  AUTH_WINDOW_MS,
  AuthThrottle,
  MAX_TRACKED_IPS,
  createAuthorizer,
  type Caller,
  type Member,
} from "./auth.js";
import { buildMcpServer } from "./mcp.js";
import { compatOutput } from "./compat.js";
import { createStreamHub, type StreamOptions } from "./stream.js";
import { BOARD_HTML, BOARD_SW_JS } from "./board.js";
import { registerPeopleRoutes } from "./people-routes.js";
import { ensureVapidKeys, sendApprovalPush, sendNeedsHumanPush, sendTaskDonePush } from "./push.js";
import { TowerService } from "./service.js";
import { startUpkeep } from "./upkeep.js";

/** Per-IP cap on authenticated writes (task/rule creation, push subscribe) — a token
 * holder can't flood the DB or spam workers by scripting the board endpoints. */
const MAX_WRITES_PER_WINDOW = 30;

class WriteLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  allow(ip: string): boolean {
    const now = Date.now();
    const e = this.hits.get(ip);
    if (!e || e.resetAt <= now) {
      this.hits.set(ip, { count: 1, resetAt: now + AUTH_WINDOW_MS });
      return true;
    }
    this.hits.set(ip, { count: e.count + 1, resetAt: e.resetAt });
    return e.count + 1 <= MAX_WRITES_PER_WINDOW;
  }

  sweep(): void {
    const now = Date.now();
    for (const [ip, e] of this.hits) if (e.resetAt <= now) this.hits.delete(ip);
    if (this.hits.size > MAX_TRACKED_IPS) this.hits.clear();
  }
}

/** Connect a Tower MCP server to stdio (local single-machine use). */
export async function startStdio(service: TowerService): Promise<void> {
  await connectStdio(buildMcpServer(service));
  startUpkeep(service); // until the editor closes this process
}

/** Connect an already-built MCP server to stdio — used by the remote proxy. */
export async function connectStdio(server: McpServer): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

export interface HttpOptions extends StreamOptions {
  port: number;
  /** Optional bearer token; when set, requests must send `Authorization: Bearer <token>`. */
  token?: string;
  /** People with a token of their own. Only that token can act as them. */
  members?: Member[];
  host?: string;
  /** How often to look for agents that went quiet. Tests shorten it. */
  sweepMs?: number;
}

/**
 * Serve Tower over Streamable HTTP so a whole team can share one instance. Uses the
 * SDK's stateless pattern (a fresh MCP server per request) over a shared TowerService,
 * so all clients see the same claims.
 */
export function startHttp(service: TowerService, opts: HttpOptions): Promise<Server> {
  const app = express();
  // Behind Render/nginx/Cloudflare the socket address is the proxy's — without this,
  // every client shares one brute-force bucket and 10 bad tokens lock out the world.
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "256kb" }));

  app.get("/health", (_req, res) => {
    // version lets workers detect major.minor drift against the server (handshake).
    res.json({ ok: true, service: "tower", version: TOWER_VERSION });
  });

  const throttle = new AuthThrottle();
  const writes = new WriteLimiter();

  // Web push: parked-for-approval tasks buzz every subscribed phone, no open tab
  // needed — and finished work buzzes too, closing the loop.
  const vapidKeys = ensureVapidKeys(service.store);
  service.onApprovalRequested = (task) => {
    void sendApprovalPush(service.store, vapidKeys, task);
  };
  service.onTaskCompleted = (task) => {
    void sendTaskDonePush(service.store, vapidKeys, task);
  };
  service.onThreadPaused = (thread) => {
    void sendNeedsHumanPush(service.store, vapidKeys, thread);
  };

  const clientIp = (req: express.Request): string =>
    req.ip ?? req.socket.remoteAddress ?? "unknown";

  /** 429s write bursts from one IP; call after authorize() on mutating routes. */
  const limitWrites = (req: express.Request, res: express.Response): boolean => {
    if (writes.allow(clientIp(req))) return true;
    res.status(429).json({ error: "rate limited — slow down" });
    return false;
  };

  const authorize = createAuthorizer(opts, throttle);
  const listed = new Set(opts.members?.map((m) => m.person));
  if (listed.size > 0) service.store.sessions.ignoreOldNames();
  const accessFor = (caller: Caller): Access => new Access(service, caller, listed);
  /** Signed in with your own token, the board speaks as you rather than as "board". */
  const signedBy = (caller: Caller, name: string): string =>
    caller.person && name === "board" ? caller.person : name;
  const forbid = (res: express.Response, why: string): void => {
    res.status(403).json({ error: why });
  };

  // The live radar board. The page itself carries no data (safe to serve unauthenticated);
  // it polls /api/board with the token the operator enters. The bare domain is what
  // people paste around, so send it to the board instead of "Cannot GET /".
  app.get("/", (_req, res) => {
    res.redirect("/board");
  });
  app.get("/board", (_req, res) => {
    // The board holds the token in localStorage and has one-tap Approve buttons —
    // refuse to be framed so another site can't overlay and clickjack them.
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
    res.type("html").send(BOARD_HTML);
  });

  // The board's service worker (push notifications). Must be same-origin and is
  // fetched by the browser without headers, so it is served unauthenticated — it
  // contains only static notification-display code, no data.
  app.get("/board-sw.js", (_req, res) => {
    res.type("application/javascript").send(BOARD_SW_JS);
  });

  app.get("/api/board", (req, res) => {
    const caller = authorize(req, res);
    if (!caller) return;
    const board = service.boardSnapshot();
    res.json({ ...board, claims: accessFor(caller).claims(board.claims) });
  });

  const streams = createStreamHub(service, opts);
  app.get("/api/stream", (req, res) => {
    const caller = authorize(req, res);
    if (!caller) return;
    // Anything but text (`agent[x]=y` parses to an object) is for the hub to turn down.
    const { agent } = req.query;
    const refused = typeof agent === "string" ? accessFor(caller).speakAs(agent) : undefined;
    if (refused) forbid(res, refused);
    else streams.handle(req, res);
  });

  // Create a delegated task from the board (incl. mobile) — a worker picks it up.
  app.post("/api/task", (req, res) => {
    const caller = authorize(req, res);
    if (!caller) return;
    if (!limitWrites(req, res)) return;
    const parsed = CreateTaskInput.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "repo and body are required" });
      return;
    }
    const fromAgentId = signedBy(caller, parsed.data.fromAgentId);
    const refused = accessFor(caller).speakAs(fromAgentId);
    if (refused) return forbid(res, refused);
    res.json(service.createTask({ ...parsed.data, fromAgentId }));
  });

  registerPeopleRoutes(app, service, { authorize, limitWrites, accessFor });

  // Pin a team rule (or any decision) from the board — tagged "rule" entries are
  // prepended to every delegated task prompt by the workers.
  app.post("/api/decision", (req, res) => {
    const caller = authorize(req, res);
    if (!caller) return;
    if (!limitWrites(req, res)) return;
    const parsed = LogDecisionInput.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "title and author are required" });
      return;
    }
    const author = signedBy(caller, parsed.data.author);
    const refused = accessFor(caller).speakAs(author);
    if (refused) return forbid(res, refused);
    res.json(service.logDecision({ ...parsed.data, author }));
  });

  // Web push opt-in: the board fetches the public key, subscribes, and posts the
  // subscription here so parked tasks can buzz the phone.
  app.get("/api/push-key", (req, res) => {
    if (!authorize(req, res)) return;
    res.json({ key: vapidKeys.publicKey });
  });

  app.post("/api/push-subscribe", (req, res) => {
    if (!authorize(req, res)) return;
    if (!limitWrites(req, res)) return;
    const parsed = PushSubscriptionInput.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "endpoint and keys are required" });
      return;
    }
    service.store.addPushSub(parsed.data.endpoint, JSON.stringify(parsed.data));
    res.json({ ok: true });
  });

  // Approve or reject a parked task (the phone taps ✓/✗).
  app.post("/api/approve", (req, res) => {
    const caller = authorize(req, res);
    if (!caller) return;
    const parsed = ResolveApprovalInput.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "taskId and approved are required" });
      return;
    }
    const refused = accessFor(caller).approve(parsed.data.taskId);
    if (refused) return forbid(res, refused);
    res.json(service.resolveApproval(parsed.data));
  });

  app.post("/mcp", async (req, res) => {
    const caller = authorize(req, res);
    if (!caller) return;
    const version = req.header("x-tower-client");
    const access = accessFor(caller);
    const server = buildMcpServer(service, {
      proven: access.proven(),
      refuse: (tool, args) => access.useTool(tool, args),
      redact: (tool, result) =>
        tool === "list_claims"
          ? { claims: access.claims((result as ListClaimsOutput).claims) }
          : result,
      legacyOutput: (tool, result) => compatOutput(tool, result, version),
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  // Stateless server: no session GET/DELETE stream.
  const methodNotAllowed = (_req: express.Request, res: express.Response) =>
    res.status(405).json({ error: "method not allowed" });
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);

  // Terminal error handler: without it Express's default page leaks stack traces and
  // absolute paths (e.g. on malformed JSON, which fails before auth) unless NODE_ENV
  // happens to be "production". Always answer with a generic JSON error instead.
  const onError: express.ErrorRequestHandler = (err, _req, res, _next) => {
    const raw = (err as { status?: number; statusCode?: number } | null) ?? {};
    const status = raw.status ?? raw.statusCode ?? 500;
    res
      .status(typeof status === "number" && status >= 400 && status < 600 ? status : 500)
      .json({ error: status >= 500 ? "internal error" : "bad request" });
  };
  app.use(onError);

  return new Promise((resolve) => {
    const httpServer = app.listen(opts.port, opts.host ?? "127.0.0.1", () => resolve(httpServer));
    // Bound throttle/limiter memory on long-lived servers; unref'd so it never
    // holds the process open, cleared on close so tests shut down cleanly.
    const sweeper = setInterval(() => {
      throttle.sweep();
      writes.sweep();
    }, 5 * 60_000);
    sweeper.unref();
    const stopUpkeep = startUpkeep(service, opts.sweepMs);
    httpServer.on("close", () => clearInterval(sweeper));
    // close() waits for every connection to end, and a stream only ends when told to.
    const close = httpServer.close.bind(httpServer);
    httpServer.close = (done) => {
      stopUpkeep();
      streams.closeAll();
      return close(done);
    };
  });
}
