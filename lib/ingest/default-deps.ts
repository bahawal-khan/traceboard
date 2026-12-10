import { after } from "next/server";
import { createAlertNotifier } from "@/lib/guard/notify";
import { sendAlertEmail, emailEnabled } from "@/lib/guard/email";
import { VerdictMemory } from "@/lib/guard/memory";
import { decryptWebhookSecret } from "@/lib/guard/secret";
import { deliverWebhook } from "@/lib/guard/webhook";
import { logger } from "@/lib/logger";
import { raiseAlerts, recordDelivery } from "@/lib/repo/alerts";
import { PgEventStore } from "@/lib/events/pg-store";
import { authenticateApiKeyRequest } from "@/lib/http/api-key-request";
import { QUOTAS } from "@/lib/quotas";
import { touchApiKey } from "@/lib/repo/api-keys";
import { loadModelPrices } from "@/lib/repo/prices";
import { readUsageToday } from "@/lib/repo/usage";
import { PriceBook } from "./cost";
import type { IngestDeps } from "./handler";
import { UsageGate } from "./quota";

let deps: IngestDeps | undefined;

/** Production wiring, built once per instance (the caches live in it). */
export function defaultIngestDeps(): IngestDeps {
  deps ??= {
    authenticate: (request) => authenticateApiKeyRequest(request, "ingest"),
    quota: new UsageGate(readUsageToday, { eventsPerDay: QUOTAS.eventsPerDayPerProject, requestsPerDay: QUOTAS.ingestRequestsPerDayPerProject }),
    prices: new PriceBook(loadModelPrices),
    store: new PgEventStore(),
    touchKey: touchApiKey,
    verdictMemory: new VerdictMemory(),
    notify: createAlertNotifier({
      raise: raiseAlerts,
      record: recordDelivery,
      decryptSecret: decryptWebhookSecret,
      sendWebhook: deliverWebhook,
      sendEmail: emailEnabled() ? (to, draft) => sendAlertEmail(to, null, draft) : null,
      log: logger.child({ route: "ingest-alerts" }),
    }),
    afterResponse: (work) => after(work),
  };
  return deps;
}
