import { json } from "@/lib/http/respond";
import { logger, type Logger } from "@/lib/logger";
import { requestIdFrom } from "@/lib/request-id";
import { isCronAuthorized } from "./cron-auth";
import { drain, type DrainDeps, type DrainResult } from "./drain";
import { kickDrain, kickOrigin, NonceCache, verifyKick } from "./kick";

export interface DrainRouteDeps {
  cronSecret: () => string | undefined;
  hmacSecret: () => string | undefined;
  build: () => Omit<DrainDeps, "kick" | "log" | "budgetMs">;
  budgetMs: number;
  run?: (deps: DrainDeps) => Promise<DrainResult>;
  nonces?: NonceCache;
  log?: Logger;
  fetchImpl?: typeof fetch;
}

/**
 * /api/jobs/drain. GET is the cron (CRON_SECRET bearer); POST is a self-kick (HMAC signature, 60 s window, one use per nonce,
 * bounded chain depth). Anything else gets a bare 401 before the database is touched. The drain runs inside the request, within
 * `budgetMs`; if work is left it kicks the next run itself.
 */
export function createDrainHandlers(deps: DrainRouteDeps) {
  const nonces = deps.nonces ?? new NonceCache();
  const exec = async (request: Request, depth: number): Promise<Response> => {
    const requestId = requestIdFrom(request.headers);
    const log = (deps.log ?? logger).child({ requestId, route: "jobs/drain" });
    try {
      const origin = kickOrigin(request.url);
      const result = await (deps.run ?? drain)({
        ...deps.build(),
        budgetMs: deps.budgetMs,
        log,
        kick: async () => {
          await kickDrain(origin, deps.hmacSecret(), depth, deps.fetchImpl);
        },
      });
      return json({ ok: true, ...result }, 200, requestId);
    } catch (err) {
      log.error("drain crashed", { err });
      return json({ ok: false, error: "drain_failed" }, 500, requestId);
    }
  };
  return {
    GET: async (request: Request): Promise<Response> => {
      if (!isCronAuthorized(request.headers, deps.cronSecret())) return json({ error: "unauthorized" }, 401, requestIdFrom(request.headers));
      return exec(request, 0);
    },
    POST: async (request: Request): Promise<Response> => {
      const v = verifyKick(request.headers, deps.hmacSecret(), nonces);
      if (!v.ok) return json({ error: "unauthorized" }, 401, requestIdFrom(request.headers));
      return exec(request, v.depth);
    },
  };
}
