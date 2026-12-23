import { randomUUID } from "node:crypto";
import {
  normalizeRepoUrl,
  parseAddress,
  TOWER_VERSION,
  type AcceptTaskOutput,
  type DelegatedTask,
  type GetDecisionsOutput,
  type HeartbeatWorkerOutput,
  type ListTasksOutput,
  type OkOutput,
  type WorkerStatus,
} from "@tower/shared";
import { localIdentity, repoIdentityFor, type Identity, type Writer } from "./commands.js";
import { buildService, type BuildOptions } from "./lib.js";
import { isOlderServer, remoteConfig, withRemote } from "./remote.js";
import type { WorkerOptions } from "./worker.js";

/** What `tower work` says to Tower: the hosted one, or the repository's own store. */

/** One-shot startup handshake: warn (never block) when server and worker drift by
 * major.minor. Pre-0.7 servers have no version in /health — silently skipped. */
export async function checkServerVersion(
  mcpUrl: string,
  out: Writer,
  f: typeof fetch = fetch,
): Promise<void> {
  try {
    const res = await f(new URL(mcpUrl).origin + "/health");
    if (!res.ok) return;
    const version = ((await res.json()) as { version?: string }).version;
    if (!version) return;
    const mm = (v: string) => v.split(".").slice(0, 2).join(".");
    if (mm(version) !== mm(TOWER_VERSION)) {
      out(
        `⚠ version drift: server ${version} vs worker ${TOWER_VERSION} — ` +
          `upgrade the older side (npm i -g tower-mcp@latest)`,
      );
    }
  } catch {
    // best-effort probe; a worker must start even if the server is briefly down
  }
}

export interface TaskApi {
  listOpen(): Promise<DelegatedTask[]>;
  /** `again` when an earlier answer got lost, so the task may be this worker's already. */
  accept(taskId: string, again?: boolean): Promise<AcceptTaskOutput>;
  requestApproval(taskId: string): Promise<boolean>;
  /** Returns the server's warning, if it has one. */
  heartbeat(status: WorkerStatus): Promise<string | undefined>;
  /** Pinned team rules (decisions tagged "rule") — prepended to every task prompt. */
  rules(): Promise<GetDecisionsOutput["decisions"]>;
  complete(input: {
    taskId: string;
    success: boolean;
    result: string;
    commitSha?: string;
    prUrl?: string;
    filesChanged?: number;
  }): Promise<boolean>;
  /** Has Tower written down how this task of ours ended? */
  isRecorded(taskId: string): Promise<boolean>;
  /** The worker is stopping: give back what it holds, and don't offer it any more. */
  end(): Promise<void>;
}

/** Who this run of the worker is, for every call and for the stream. */
export interface WorkerSelf {
  caller: { agentId: string; sessionId: string; mode: "worker" };
  identity: Identity;
}

/**
 * One session per run, so the server can give it a lease and renew it from its heartbeats.
 * The old git name and email hash go only with this machine's own address; an `--agent`
 * naming someone else must not inherit their mail.
 */
export function workerSelf(cwd: string, opts: WorkerOptions): WorkerSelf {
  const me = localIdentity(cwd, { runner: opts.runner, sessionId: randomUUID() });
  const own = me.agentId === opts.agentId;
  const legacyId = own && me.legacyId !== opts.agentId ? me.legacyId : undefined;
  const { sessionId } = me;
  return {
    caller: { agentId: opts.agentId, sessionId, mode: "worker" },
    identity: {
      agentId: opts.agentId,
      sessionId,
      ...(legacyId ? { legacyId } : {}),
      ...(own && me.personKey ? { personKey: me.personKey } : {}),
      repo: opts.repo,
      // Without it the worker looks in a different partition from the CLI that sent the task.
      ...repoIdentityFor(cwd, opts.repo),
    },
  };
}

const hasEnded = (tasks: DelegatedTask[], taskId: string): boolean =>
  tasks.some((t) => t.id === taskId && (t.status === "done" || t.status === "failed"));

/** The first list wins: a task approved for this worker is not approved for its old name. */
const merged = (lists: DelegatedTask[][]): DelegatedTask[] =>
  lists.flat().filter((t, i, all) => all.findIndex((other) => other.id === t.id) === i);

/**
 * `wasOffered` is asked about a task on a 0.12 server that goes by another repo's name:
 * the name is whatever its sender's agent made up, but the stream client has seen the id.
 */
export function taskApi(
  cwd: string,
  opts: WorkerOptions,
  { caller, identity }: WorkerSelf,
  wasOffered: (taskId: string) => boolean = () => false,
  build?: BuildOptions,
): TaskApi {
  const remote = remoteConfig();
  const { legacyId, personKey, repo, repoId, projectId } = identity;
  const scope = { repo, ...(repoId ? { repoId } : {}), ...(projectId ? { projectId } : {}) };
  const beat = {
    ...caller,
    ...scope,
    runner: opts.runner,
    ...(opts.maxConcurrent ? { maxConcurrent: opts.maxConcurrent } : {}),
    ...(legacyId ? { legacyId } : {}),
    ...(personKey ? { personKey } : {}),
  };
  const goodbye = { ...beat, status: "ok" as const, ended: true };
  const ours = (status?: "accepted") => ({
    assigneeAgentId: caller.agentId,
    ...(status ? { status } : {}),
  });
  const query = (forAgentId: string) => ({ status: "open" as const, forAgentId, ...scope });

  if (remote) {
    /** Accepted, and not finished: a 0.12 server takes nothing back by itself. */
    const holding = new Set<string>();
    const send = async <T>(tool: string, args: Record<string, unknown>): Promise<T> =>
      (await withRemote(remote, (call) => call(tool, args))) as T;

    /** It matches names exactly, so each is asked for, and files a task under the repo's
     * name alone, so an id along with it would find nothing. */
    const listOlder = async (call: (tool: string, args: object) => Promise<unknown>) => {
      const person = parseAddress(caller.agentId)?.person;
      const names = [caller.agentId, legacyId, person].filter((n): n is string => !!n);
      const lists: DelegatedTask[][] = [];
      for (const forAgentId of new Set(names)) {
        const open = { status: "open", forAgentId };
        lists.push(((await call("list_tasks", open)) as ListTasksOutput).tasks);
      }
      const here = normalizeRepoUrl(repo);
      return merged(lists).filter((t) => normalizeRepoUrl(t.repo) === here || wasOffered(t.id));
    };
    return {
      listOpen: () =>
        withRemote(remote, async (call, version) => {
          if (isOlderServer(version)) return listOlder((tool, a) => call(tool, { ...a }));
          // It knows the old name and the bare person from the heartbeat.
          return ((await call("list_tasks", query(caller.agentId))) as ListTasksOutput).tasks;
        }),
      accept: (taskId, again = false) =>
        withRemote(remote, async (call, version) => {
          const given = { taskId, ...caller };
          let answer = (await call("accept_task", given)) as AcceptTaskOutput;
          // A newer server says yes again to whoever holds it.
          if (!answer.ok && again && isOlderServer(version)) {
            const { tasks } = (await call("list_tasks", ours("accepted"))) as ListTasksOutput;
            const task = tasks.find((t) => t.id === taskId);
            if (task) answer = { ok: true, task };
          }
          if (answer.ok) holding.add(taskId);
          return answer;
        }),
      async isRecorded(taskId) {
        const { tasks } = await send<ListTasksOutput>("list_tasks", ours());
        return hasEnded(tasks, taskId);
      },
      requestApproval: async (taskId) =>
        (await send<OkOutput>("request_approval", { taskId, ...caller })).ok,
      heartbeat: async (status) =>
        (await send<HeartbeatWorkerOutput>("heartbeat_worker", { ...beat, status })).warning,
      rules: () =>
        withRemote(remote, async (call, version) => {
          // 0.12 finds one filed by name only by name, so there it takes them all, as it did.
          const where = isOlderServer(version) ? {} : scope;
          const answer = await call("get_decisions", { tags: ["rule"], ...where });
          return (answer as GetDecisionsOutput).decisions;
        }),
      async complete(input) {
        const { ok } = await send<OkOutput>("complete_task", { ...input, ...caller });
        holding.delete(input.taskId);
        return ok;
      },
      end: () =>
        withRemote(remote, async (call, version) => {
          if (!isOlderServer(version)) return void (await call("heartbeat_worker", goodbye));
          for (const taskId of holding) {
            const result = "the worker was stopped before this was finished";
            await call("complete_task", { taskId, success: false, result, ...caller });
          }
        }),
    };
  }
  const local = <T>(fn: (svc: ReturnType<typeof buildService>) => T): T => {
    const svc = buildService(cwd, build);
    try {
      return fn(svc);
    } finally {
      svc.store.close();
    }
  };
  const names = [caller.agentId, ...(legacyId ? [legacyId] : [])];
  return {
    listOpen: async () => local((svc) => merged(names.map((n) => svc.listTasks(query(n)).tasks))),
    accept: async (taskId) => local((svc) => svc.acceptTask({ taskId, ...caller })),
    requestApproval: async (taskId) =>
      local((svc) => svc.requestApproval({ taskId, ...caller })).ok,
    heartbeat: async (status) => local((svc) => svc.heartbeatWorker({ ...beat, status })).warning,
    rules: async () => local((svc) => svc.getDecisions({ tags: ["rule"], ...scope })).decisions,
    isRecorded: async (taskId) => local((svc) => hasEnded(svc.listTasks(ours()).tasks, taskId)),
    complete: async (input) => local((svc) => svc.completeTask({ ...input, ...caller })).ok,
    end: async () => void local((svc) => svc.heartbeatWorker(goodbye)),
  };
}
