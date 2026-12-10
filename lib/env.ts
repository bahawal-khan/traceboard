import { z } from "zod";

/**
 * Environment validation (zod). Parsed at build/boot so a missing secret
 * fails fast. Values are never logged; errors list variable names only.
 */
const base64Key32 = z.string().refine(
  (v) => {
    try {
      return Buffer.from(v, "base64").length === 32;
    } catch {
      return false;
    }
  },
  { message: "must be 32 bytes, base64 encoded" },
);

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v === "" ? undefined : v));

export const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  MIGRATION_DATABASE_URL: optionalString, // CI only, never in the Vercel runtime
  /** app_job connection (pooled host): the daily job only. Optional here; lib/db/job-client.ts requires it when the job runs. */
  JOB_DATABASE_URL: optionalString,
  CLERK_SECRET_KEY: z.string().min(1),
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: z.string().min(1),
  CRON_SECRET: z.string().min(16),
  JOB_HMAC_SECRET: z.string().min(32),
  PROVIDER_KEY_MASTER_KEY: base64Key32,
  /**
   * Encrypts opt-in event content at rest (lib/ingest/content.ts). Separate from the provider-key master
   * key. Optional: without it content capture is unavailable and no content is ever stored (fail closed).
   */
  CONTENT_ENCRYPTION_KEY: z
    .string()
    .optional()
    .transform((v) => (v === "" ? undefined : v))
    .pipe(base64Key32.optional()),
  /**
   * OTLP route: keep only GenAI / OpenInference / OpenLLMetry spans and their ancestors (default true). Set to "false" to
   * store every span (HTTP, database, ... spans from auto-instrumentation then count against the daily event quota).
   */
  OTLP_GENAI_ONLY: z.enum(["true", "false"]).default("true"),
  MAX_USERS: z.coerce.number().int().positive().default(10),
  DEMO_SOURCE: z.enum(["static", "db"]).default("static"),
  NEON_API_KEY: optionalString,
  PORTFOLIO_ORIGIN: optionalString,
  RESEND_API_KEY: optionalString, // optional; alert emails are off unless it is set (lib/guard/email.ts)
  /** From address for alert emails, `Name <a@b.c>` or `a@b.c`; Resend's test sender when unset. */
  ALERT_EMAIL_FROM: optionalString,
});

export type Env = z.infer<typeof envSchema>;

export class EnvError extends Error {
  constructor(public readonly variables: string[]) {
    super(`Invalid environment variables: ${variables.join(", ")}`);
    this.name = "EnvError";
  }
}

/** Pure parser (testable). Throws EnvError naming the bad variables only. */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const names = [...new Set(result.error.issues.map((i) => String(i.path[0])))];
    throw new EnvError(names);
  }
  // Key separation (kept out of the schema so `envSchema.pick(...)` still works): one leaked or rotated
  // key must not expose or break the other data class.
  if (result.data.CONTENT_ENCRYPTION_KEY && result.data.CONTENT_ENCRYPTION_KEY === result.data.PROVIDER_KEY_MASTER_KEY) {
    throw new EnvError(["CONTENT_ENCRYPTION_KEY"]);
  }
  return result.data;
}

let cached: Env | undefined;

/** Lazy validated env for runtime code. */
export function getEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}
