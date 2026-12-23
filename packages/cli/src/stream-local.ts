import { readPage, startUpkeep, type TowerService } from "@tower/server";
import { buildService } from "./lib.js";
import { errorText, type Context, type Source } from "./stream-context.js";
import { beatArgs, createHeartbeat } from "./stream-heartbeat.js";

/** No server: watch the `.tower/tower.db` that other processes on this machine write to. */
export function runLocal(ctx: Context): Source {
  const { identity, cwd } = ctx.opts;
  const { agentId, sessionId, repo, repoId, projectId } = identity;
  const audience = {
    agentId,
    sessionId,
    repo,
    ...(repoId ? { repoId } : {}),
    ...(projectId ? { projectId } : {}),
  };
  let service: TowerService | undefined = ctx.opts.service;
  let stopUpkeep: (() => void) | undefined;
  let seen: number | undefined;
  let looking = false;
  let failing = false;

  /** Opened on first use, so a database that is busy just then is tried again. */
  const open = (): TowerService => {
    if (service) return service;
    service = buildService(cwd);
    stopUpkeep = startUpkeep(service);
    return service;
  };

  const heartbeat = createHeartbeat(ctx, () => open().heartbeatWorker(beatArgs(ctx)));

  const look = async (): Promise<void> => {
    if (looking || ctx.closed.aborted) return;
    looking = true;
    try {
      const tower = open();
      const latest = tower.store.events.latest();
      if (latest === seen) return;
      let more = true;
      while (more && !ctx.closed.aborted) {
        const page = readPage(tower, audience, ctx.delivery.position());
        await ctx.delivery.accept(page.events, page.id);
        more = page.more === true;
      }
      seen = latest;
      failing = false;
    } catch (err) {
      if (!failing) ctx.log(`could not read the database, will keep trying — ${errorText(err)}`);
      failing = true;
    } finally {
      looking = false;
    }
  };

  let timer: NodeJS.Timeout | undefined;
  void heartbeat.beat().then(() => {
    if (ctx.closed.aborted) return;
    heartbeat.start();
    if (ctx.beatOnly) return;
    timer = setInterval(() => void look(), ctx.timing.localMs);
    timer.unref();
    return look();
  });

  return {
    stop() {
      clearInterval(timer);
      heartbeat.stop();
    },
    release() {
      if (ctx.opts.service) return;
      stopUpkeep?.();
      service?.store.close();
    },
  };
}
