import { clientIp } from "@/lib/http/ip";
import { authenticateApiKeyRequest } from "@/lib/http/api-key-request";
import { errorResponse, json } from "@/lib/http/api";
import { logger, type Logger } from "@/lib/logger";
import { requestIdFrom } from "@/lib/request-id";
import type { ApiKeyScope } from "@/lib/api-key";
import type { ApiKeyCtx } from "@/lib/repo/tenant";

export interface ApiKeyRouteArgs<P> {
  request: Request;
  ctx: ApiKeyCtx;
  /** The ONE project of the key. Never taken from the URL or the body. */
  project: string;
  params: P;
  ip: string | null;
  log: Logger;
  requestId: string;
}

/**
 * Wrapper for routes called with an API key (the CLI/SDK): per-IP and per-key limits, bearer authentication, the required scope,
 * and the same generic error bodies as the dashboard routes. There is no session and no Origin check (these are not browser
 * calls); the project is the key's own, so a key can never reach another project.
 */
export function apiKeyRoute<P = Record<string, never>>(name: string, scope: ApiKeyScope, handler: (args: ApiKeyRouteArgs<P>) => Promise<Response>) {
  return async (request: Request, routeCtx?: { params: Promise<P> }): Promise<Response> => {
    const requestId = requestIdFrom(request.headers);
    const log = logger.child({ requestId, route: name });
    try {
      const auth = await authenticateApiKeyRequest(request, scope);
      if (!auth.ok) {
        const headers: Record<string, string> = {};
        if (auth.retryAfterSec) headers["Retry-After"] = String(auth.retryAfterSec);
        if (auth.status === 401) headers["WWW-Authenticate"] = "Bearer";
        return json({ error: auth.error, requestId }, auth.status, requestId, headers);
      }
      const params = (routeCtx ? await routeCtx.params : {}) as P;
      return await handler({ request, ctx: auth.ctx, project: auth.ctx.projectIds[0]!, params, ip: clientIp(request), log, requestId });
    } catch (err) {
      return errorResponse(err, log, requestId);
    }
  };
}
