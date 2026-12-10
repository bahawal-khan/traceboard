import { decryptString, encryptString, type KeyRing } from "@/lib/crypto";
import { getEnv } from "@/lib/env";

/**
 * The per-project webhook signing secret is stored encrypted (AES-256-GCM, the provider-key master key), bound to its project
 * by the AAD, and shown to the owner once. A ciphertext copied to another project fails to decrypt.
 */
export const WEBHOOK_SECRET_KEY_VERSION = 1;

export const webhookSecretAad = (projectId: string): string => `webhook|${projectId}`;

const masterKey = (): Buffer => Buffer.from(getEnv().PROVIDER_KEY_MASTER_KEY, "base64");

export function encryptWebhookSecret(secret: string, projectId: string, key: Buffer = masterKey()): string {
  return encryptString(key, WEBHOOK_SECRET_KEY_VERSION, secret, webhookSecretAad(projectId));
}

export function decryptWebhookSecret(payload: string, projectId: string, key: Buffer = masterKey()): string {
  const ring: KeyRing = new Map([[WEBHOOK_SECRET_KEY_VERSION, key]]);
  return decryptString(ring, payload, webhookSecretAad(projectId));
}
