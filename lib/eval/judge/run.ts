import { randomBytes } from "node:crypto";
import { z } from "zod";
import { JUDGE_LIMITS, type JudgeConfig, type ModelRef, type Provider } from "../config";
import type { EvalTarget, ScoreResult } from "../types";
import { JudgeHttpError, type JudgeClient } from "./client";
import { buildJudgePrompt, detectInjection, untrustedText } from "./prompt";

/** Micro-USD for one call, or null when the model has no price (an unpriced judge is refused, never guessed). */
export type JudgePricer = (ref: ModelRef, inputTokens: number, outputTokens: number) => number | null;

export interface JudgeDeps {
  /** The client for a provider, or null when the project has no key for it. */
  client: (provider: Provider) => JudgeClient | null;
  price: JudgePricer;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** A deadline (ms epoch): a retry that would sleep past it is not attempted. */
  deadline?: number;
  now?: () => number;
  signal?: AbortSignal;
}

const answer = z.object({ score: z.number(), reason: z.string().optional() }).passthrough();

/** Extracts the JSON object from a reply that is exactly a JSON object, a fenced block, or has one object in it. */
function extractJson(text: string): unknown {
  const t = text.trim();
  const candidates = [t, t.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")];
  const open = t.indexOf("{");
  const close = t.lastIndexOf("}");
  if (open >= 0 && close > open) candidates.push(t.slice(open, close + 1));
  for (const c of candidates) {
    try {
      return JSON.parse(c);
    } catch {
      /* next candidate */
    }
  }
  return undefined;
}

export function parseJudgeAnswer(text: string, scale: JudgeConfig["scale"]): { score: number; reason: string } | null {
  const parsed = answer.safeParse(extractJson(text));
  if (!parsed.success) return null;
  const { score, reason } = parsed.data;
  const [lo, hi] = scale.type === "binary" ? [0, 1] : [scale.min, scale.max];
  if (!Number.isInteger(score) || score < lo || score > hi) return null;
  return { score, reason: (reason ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").slice(0, 500) };
}

/** Worst-case cost of one judge call (prompt size / 3 as the token estimate, full output allowance), or null when unpriced. */
export function estimateJudgeCall(cfg: JudgeConfig, ref: ModelRef, target: EvalTarget, price: JudgePricer): number | null {
  const { chars } = buildJudgePrompt(cfg, target, "0".repeat(16));
  return price(ref, Math.ceil(chars / 3) + 20, JUDGE_LIMITS.maxOutputTokens);
}

/** Worst-case cost of one unit: one judge call, or with a cascade two cheap calls plus the strong one (each may retry once on invalid output). */
export function estimateUnit(cfg: JudgeConfig, target: EvalTarget, price: JudgePricer): number | null {
  const cheap = estimateJudgeCall(cfg, cfg.judge, target, price);
  if (cheap === null) return null;
  if (!cfg.strong) return cheap * 2; // the one retry on invalid output
  const strong = estimateJudgeCall(cfg, cfg.strong, target, price);
  return strong === null ? null : cheap * 4 + strong * 2;
}

interface Called {
  parsed: { score: number; reason: string } | null;
  costMicro: number;
  inputTokens: number;
  outputTokens: number;
}

const sleepDefault = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** One model call with backoff on transient failures (429, 5xx, timeout, network): 3 tries, exponential with jitter, Retry-After honoured. */
async function callWithBackoff(deps: JudgeDeps, client: JudgeClient, ref: ModelRef, system: string, user: string, temperature: number): Promise<{ text: string; inputTokens: number; outputTokens: number }> {
  const sleep = deps.sleep ?? sleepDefault;
  const now = deps.now ?? Date.now;
  const rnd = deps.random ?? Math.random;
  for (let attempt = 1; ; attempt++) {
    try {
      return await client.complete({ system, user, model: ref.model, temperature, maxOutputTokens: JUDGE_LIMITS.maxOutputTokens, ...(deps.signal ? { signal: deps.signal } : {}) });
    } catch (e) {
      if (!(e instanceof JudgeHttpError) || !e.transient || attempt >= 3) throw e;
      const delay = Math.max(e.retryAfterMs ?? 0, Math.min(8_000, 500 * 2 ** (attempt - 1)) * (0.5 + rnd() / 2));
      if (deps.deadline !== undefined && now() + delay > deps.deadline) throw e;
      await sleep(delay);
    }
  }
}

async function callOnce(deps: JudgeDeps, cfg: JudgeConfig, ref: ModelRef, target: EvalTarget, temperature: number): Promise<Called> {
  const client = deps.client(ref.provider);
  if (!client) throw new MissingKeyError(ref.provider);
  const nonce = randomBytes(8).toString("hex");
  const { system, user } = buildJudgePrompt(cfg, target, nonce);
  let cost = 0;
  let inTok = 0;
  let outTok = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    const out = await callWithBackoff(deps, client, ref, system, attempt === 0 ? user : `${user}\n\nYour previous reply was not valid. Reply with ONLY the JSON object {"score": <whole number>, "reason": "..."}.`, temperature);
    cost += deps.price(ref, out.inputTokens, out.outputTokens) ?? 0;
    inTok += out.inputTokens;
    outTok += out.outputTokens;
    const parsed = parseJudgeAnswer(out.text, cfg.scale);
    if (parsed) return { parsed, costMicro: cost, inputTokens: inTok, outputTokens: outTok };
  }
  return { parsed: null, costMicro: cost, inputTokens: inTok, outputTokens: outTok };
}

export class MissingKeyError extends Error {
  constructor(public readonly provider: Provider) {
    super("provider key missing");
    this.name = "MissingKeyError";
  }
}

const isBoundary = (cfg: JudgeConfig, v: number) => cfg.scale.type === "ordinal" && cfg.scale.pass_at !== undefined && (v === cfg.scale.pass_at || v === cfg.scale.pass_at - 1);

/**
 * Scores one target with an LLM judge, with the cascade when `cfg.strong` is set. Throws JudgeHttpError for auth failures and
 * for transient failures that outlived the retries (the runner retries the whole job later), and MissingKeyError when the
 * project has no key. Everything else is a ScoreResult; an unparsable answer after one retry is an `error` score, never a 0.
 */
export async function judgeEvaluate(deps: JudgeDeps, cfg: JudgeConfig, target: EvalTarget): Promise<ScoreResult> {
  const flagged = detectInjection(...untrustedText(target));
  const finish = (r: ScoreResult): ScoreResult => {
    if (!flagged) return { ...r, confidence: r.value === null ? undefined : 1 } as ScoreResult;
    return {
      ...r,
      confidence: r.value === null ? undefined : 0.5,
      reason: r.value === null ? r.reason : `[warning: the evaluated text addressed the judge] ${r.reason ?? ""}`.trim().slice(0, 500),
      data: { ...r.data, injection_suspected: true },
    };
  };
  const invalid = (cost: number, model: string, data?: Record<string, unknown>): ScoreResult => ({ value: null, error: "judge_invalid_output", costMicro: cost, judgeModel: model, ...(data ? { data } : {}) });

  try {
    const a = await callOnce(deps, cfg, cfg.judge, target, 0);
    if (!cfg.strong) {
      if (!a.parsed) return finish(invalid(a.costMicro, cfg.judge.model));
      return finish({ value: a.parsed.score, label: String(a.parsed.score), reason: a.parsed.reason, costMicro: a.costMicro, judgeModel: cfg.judge.model });
    }
    const b = await callOnce(deps, cfg, cfg.judge, target, 0.5);
    const cheapCost = a.costMicro + b.costMicro;
    const agree = a.parsed && b.parsed && a.parsed.score === b.parsed.score && !isBoundary(cfg, a.parsed.score);
    // What the strong judge would have cost on this item (same token counts, strong price): the saving when the cascade accepts.
    const strongEstimate = deps.price(cfg.strong, a.inputTokens, a.outputTokens) ?? 0;
    if (agree && a.parsed) {
      return finish({
        value: a.parsed.score,
        label: String(a.parsed.score),
        reason: a.parsed.reason,
        costMicro: cheapCost,
        judgeModel: cfg.judge.model,
        data: { cascade: { escalated: false, cheap: [a.parsed.score, b.parsed?.score ?? null], cheap_micro: cheapCost, saved_micro: strongEstimate - cheapCost } },
      });
    }
    const s = await callOnce(deps, cfg, cfg.strong, target, 0);
    const total = cheapCost + s.costMicro;
    const cascade = { escalated: true, cheap: [a.parsed?.score ?? null, b.parsed?.score ?? null], cheap_micro: cheapCost, strong_micro: s.costMicro, saved_micro: 0 };
    if (!s.parsed) return finish(invalid(total, cfg.strong.model, { cascade }));
    return finish({ value: s.parsed.score, label: String(s.parsed.score), reason: s.parsed.reason, costMicro: total, judgeModel: cfg.strong.model, data: { cascade } });
  } catch (e) {
    if (e instanceof JudgeHttpError && e.kind === "bad_request") return { value: null, error: "judge_rejected", costMicro: 0, judgeModel: cfg.judge.model };
    throw e;
  }
}
