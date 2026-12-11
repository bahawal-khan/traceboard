import { judgePricer } from "@/lib/eval/pricing";
import type { JudgePricer } from "@/lib/eval/judge/run";
import { PriceBook } from "@/lib/ingest/cost";
import { loadModelPrices } from "./prices";

let book: PriceBook | undefined;

/** The judge price function, backed by the shared per-instance price list (refreshed every 10 minutes, last good list kept on failure). */
export async function evalPricer(): Promise<JudgePricer> {
  book ??= new PriceBook(loadModelPrices);
  await book.ready();
  return judgePricer(book);
}
