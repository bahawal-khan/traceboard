import type { ModelRef, Provider } from "../config";

/** The provider seam. One method; implementations are the only code that talks to a model provider. */
export interface JudgeCallInput {
  system: string;
  user: string;
  model: string;
  temperature: number;
  maxOutputTokens: number;
  signal?: AbortSignal;
}
export interface JudgeCallOutput {
  text: string;
  inputTokens: number;
  outputTokens: number;
}
export interface JudgeClient {
  complete(input: JudgeCallInput): Promise<JudgeCallOutput>;
}

export type JudgeErrorKind = "auth" | "rate" | "server" | "bad_request" | "timeout" | "network";

/**
 * A provider failure. The message is generic ON PURPOSE: the response body, headers and the key are never part of an error,
 * so nothing a provider says can reach a log or a response.
 */
export class JudgeHttpError extends Error {
  constructor(
    public readonly kind: JudgeErrorKind,
    public readonly retryAfterMs?: number,
  ) {
    super(`judge call failed: ${kind}`);
    this.name = "JudgeHttpError";
  }
  /** Worth retrying later (rate limit, provider outage, timeout, network). Auth and bad requests are not. */
  get transient(): boolean {
    return this.kind === "rate" || this.kind === "server" || this.kind === "timeout" || this.kind === "network";
  }
}

export const JUDGE_TIMEOUT_MS = 30_000;

export function kindFromStatus(status: number): JudgeErrorKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate";
  if (status >= 500) return "server";
  return "bad_request";
}

export function retryAfterMs(headers: Pick<Headers, "get">): number | undefined {
  const v = headers.get("retry-after");
  if (!v) return undefined;
  const s = Number(v);
  return Number.isFinite(s) && s >= 0 ? Math.min(s, 120) * 1000 : undefined;
}

/** Shared HTTP plumbing: fixed https endpoint, no redirects, hard timeout, generic errors. */
export async function postJson(fetchImpl: typeof fetch, url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(JUDGE_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      redirect: "manual",
      cache: "no-store",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (e) {
    const name = (e as { name?: string }).name;
    throw new JudgeHttpError(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network");
  }
  if (!res.ok) throw new JudgeHttpError(kindFromStatus(res.status), retryAfterMs(res.headers));
  try {
    return await res.json();
  } catch {
    throw new JudgeHttpError("server");
  }
}

export type ClientFactory = (provider: Provider, apiKey: string | null) => JudgeClient;
export type { ModelRef };
