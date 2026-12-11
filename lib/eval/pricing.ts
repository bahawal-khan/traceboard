import type { PriceBook } from "@/lib/ingest/cost";
import type { JudgePricer } from "./judge/run";

/**
 * Judge prices: the global price list for real providers (an unlisted model has no price and is refused, never guessed); the
 * mock provider has a fixed made-up price so budgets, caps and cost accounting can be tested without any money. The mock
 * price is NOT a real price and never leaves the evaluation tables.
 */
export const MOCK_PRICE = { inPerMTok: 100_000, outPerMTok: 400_000 } as const; // micro-USD per million tokens = $0.10 / $0.40

/** A mock model whose name contains "strong" costs ten times as much, so a cascade of mock models has a cheap and a strong tier. */
export function mockCost(inputTokens: number, outputTokens: number, model = "mock"): number {
  const tier = model.includes("strong") ? 10 : 1;
  return Math.ceil((tier * (inputTokens * MOCK_PRICE.inPerMTok + outputTokens * MOCK_PRICE.outPerMTok)) / 1_000_000);
}

export function judgePricer(book: Pick<PriceBook, "cost">): JudgePricer {
  return (ref, input, output) => (ref.provider === "mock" ? mockCost(input, output, ref.model) : book.cost(ref.model, input, output));
}
