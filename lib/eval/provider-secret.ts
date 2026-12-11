import { decryptString, encryptString, type KeyRing } from "@/lib/crypto";
import { getEnv } from "@/lib/env";

/**
 * Provider (BYOK) keys: AES-256-GCM with the master key, bound to project and provider by the AAD, so a ciphertext copied to
 * another project or provider fails to decrypt. The plaintext exists in memory only: it is never logged, never returned by an
 * API (only the last four characters are), and never part of an error.
 */
export const PROVIDER_KEY_VERSION = 1;
export const providerKeyAad = (projectId: string, provider: string): string => `providerkey|${projectId}|${provider}`;
const master = (): Buffer => Buffer.from(getEnv().PROVIDER_KEY_MASTER_KEY, "base64");

export function encryptProviderKey(apiKey: string, projectId: string, provider: string, key: Buffer = master()): string {
  return encryptString(key, PROVIDER_KEY_VERSION, apiKey, providerKeyAad(projectId, provider));
}

export function decryptProviderKey(payload: string, projectId: string, provider: string, key: Buffer = master()): string {
  const ring: KeyRing = new Map([[PROVIDER_KEY_VERSION, key]]);
  return decryptString(ring, payload, providerKeyAad(projectId, provider));
}

export const last4 = (apiKey: string): string => apiKey.slice(-4);
