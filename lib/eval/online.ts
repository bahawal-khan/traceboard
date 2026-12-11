import { createHash } from "node:crypto";

/**
 * Deterministic sampling for online evaluation: a target is in the sample of a rule or not, by a hash of (rule, target id),
 * so repeated sweeps agree and a target is never scored twice by chance. rate 1 selects everything.
 */
export function inSample(ruleId: string, targetId: string, rate: number): boolean {
  if (rate >= 1) return true;
  if (!(rate > 0)) return false;
  const h = createHash("sha256").update(`${ruleId}|${targetId}`).digest();
  return h.readUInt32BE(0) / 0x1_0000_0000 < rate;
}

export const ONLINE = { idleS: 60, lookbackH: 6, candidates: 300, perSweep: 50, perChunk: 10, sweepEveryS: 300 } as const;

/** `_` and `%` in a user's text are literal in an ILIKE pattern. */
export const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);
