import { createHash } from "node:crypto";
import type { JudgeClient } from "./client";

/**
 * A deterministic judge that needs no key and costs nothing: the provider "mock". It is for CI, the demo and trying the
 * product; it is NOT a quality signal. The score comes from a hash of the data, except for these markers inside the data:
 *   [[mock:score=N]]   always answers N
 *   [[mock:flip]]      answers score+1 (wrapping) when temperature > 0, so a cascade sees two different cheap answers
 *   [[mock:invalid]]   answers text that is not JSON on the first attempt of a call (tests the one retry)
 */
export function mockClient(): JudgeClient {
  const seen = new Set<string>();
  return {
    async complete(i) {
      const data = i.user;
      const max = /scale:(\d+)-(\d+)/.exec(i.system);
      const lo = max ? Number(max[1]) : 0;
      const hi = max ? Number(max[2]) : 1;
      const h = createHash("sha256").update(data.replace(/TB[0-9a-f]{16}/g, "")).digest();
      let score = lo + (h[0]! % (hi - lo + 1));
      const forced = /\[\[mock:score=(\d+)\]\]/.exec(data);
      if (forced) score = Math.min(hi, Math.max(lo, Number(forced[1])));
      if (/\[\[mock:flip\]\]/.test(data) && i.temperature > 0) score = score === hi ? lo : score + 1;
      const key = `${i.temperature}|${data}`;
      const first = !seen.has(key);
      seen.add(key);
      const inputTokens = Math.ceil((i.system.length + data.length) / 4);
      if (/\[\[mock:invalid\]\]/.test(data) && first) return { text: "I think this is fine.", inputTokens, outputTokens: 8 };
      return { text: JSON.stringify({ score, reason: "mock judge: deterministic score" }), inputTokens, outputTokens: 24 };
    },
  };
}
