import { afterEach, describe, expect, it, vi } from "vitest";

// `next build` loads app/api/ingest/route.ts, which builds the production dependencies while the module loads. The build
// (CI sets SKIP_ENV_VALIDATION) has no secrets, so wiring must not read or validate the environment.
describe("ingest production wiring", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("builds without any environment variable set", async () => {
    for (const name of ["DATABASE_URL", "CLERK_SECRET_KEY", "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "CRON_SECRET", "JOB_HMAC_SECRET", "PROVIDER_KEY_MASTER_KEY", "RESEND_API_KEY"]) vi.stubEnv(name, "");
    vi.resetModules();
    const { defaultIngestDeps } = await import("@/lib/ingest/default-deps");
    expect(() => defaultIngestDeps()).not.toThrow();
  });
});
