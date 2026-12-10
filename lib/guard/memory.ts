import { TtlCache } from "@/lib/ttl-cache";
import { GUARD, type GuardResponse } from "./verdict";

/**
 * Keeps the last BUDGET block of each project for a short time (per instance).
 *
 * Why: a budget verdict is computed from the budgets a write TOUCHED (cost above zero). A batch of duplicates, or of events
 * without cost (the SDK's own "guard.stopped" events, tool spans), touches none, so it would answer "ok" for a project that is
 * over budget, and an SDK that trusted that answer would unblock itself the moment it reported being blocked. So while a budget
 * block is remembered, an "ok" or "alert" answer is replaced by it. The kill switch is NOT remembered: it is read from the
 * database on every request, so lifting it takes effect on the next one.
 * Limit (documented): the memory is per instance, so a cold instance that has not seen the block yet answers from what the
 * write touched; the SDK's own cache and the next costly event close that gap.
 */
export class VerdictMemory {
  private readonly blocks: TtlCache<GuardResponse>;

  constructor(private readonly now: () => number = Date.now, ttlMs: number = GUARD.verdictTtlS * 1_000, maxProjects = 500) {
    this.blocks = new TtlCache<GuardResponse>(maxProjects, ttlMs, now);
  }

  /** The verdict to answer with, and remembers it when it is a budget block. */
  merge(projectId: string, fresh: GuardResponse): GuardResponse {
    if (fresh.status === "block" && fresh.reason === "budget") {
      this.blocks.set(projectId, fresh);
      return fresh;
    }
    if (fresh.status === "block") return fresh; // kill switch
    const kept = this.blocks.get(projectId);
    if (!kept) return fresh;
    // A remembered block that has ended (its period is over) is dropped instead of repeated.
    if (kept.until && Date.parse(kept.until) <= this.now()) {
      this.blocks.delete(projectId);
      return fresh;
    }
    return kept;
  }

  /** The owner changed the budgets (deleted or edited one): forget what this instance remembered. */
  forget(projectId: string): void {
    this.blocks.delete(projectId);
  }
}
