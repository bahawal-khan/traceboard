import { createHash, createHmac } from "node:crypto";

/**
 * Hashing of prompts, tool arguments and user ids: the TypeScript twin of sdk/python/llm_monitor/_hashing.py.
 *
 * The platform only ever sees SHA-256 digests of these, and a digest is only useful if every writer (the Python SDK today,
 * server-side jobs and a JS SDK later) produces the same digest for the same value. The shared contract is the committed
 * fixture sdk/python/tests/fixtures/hash_cases.json, generated from hand-written expectations (hash_inputs.py); both
 * languages test against it.
 *
 * NORMALISATION of text: lone surrogates become U+FFFD, then Unicode NFC, then every run of ASCII whitespace (space, tab,
 * newline, carriage return, form feed, vertical tab) becomes one space, then leading and trailing spaces are removed. Case,
 * punctuation and non-ASCII whitespace (for example U+00A0) are kept. The digest is lowercase hex.
 *
 * Structured values are hashed as canonical JSON: object keys sorted by Unicode CODE POINT (not by UTF-16 unit, which orders
 * astral characters before U+E000..U+FFFF), no spaces, UTF-8, no NaN or Infinity. Cross-language equality is guaranteed for
 * strings, integers up to 2^53 - 1, booleans, null, arrays, plain objects and simple binary fractions such as 0.5. Other
 * floats (and 1.0, which JavaScript cannot tell from 1) may format differently in Python.
 *
 * Anything JSON cannot represent throws, so the caller can drop the hash rather than send a wrong one: TypeError for types
 * (undefined, functions, symbols, Date, Map, class instances, a non-integer user id), RangeError for values (NaN, Infinity,
 * integers beyond 2^53 - 1 as numbers, an empty user id, nesting deeper than MAX_DEPTH, circular references).
 *
 * Server-side only (node:crypto). Never log inputs or digests together with the raw value.
 */

/** Nesting limit for canonical JSON: deep enough for any chat or tool payload, shallow enough to never overflow the stack. */
export const MAX_DEPTH = 200;

const ASCII_WHITESPACE = /[ \t\n\r\f\v]+/g;
const LEADING_OR_TRAILING_SPACES = /^ +| +$/g;
// With the `u` flag a surrogate pair is one code point, so only LONE surrogates match: exactly one U+FFFD each.
const LONE_SURROGATE = /[\ud800-\udfff]/gu;

function clean(text: string): string {
  return text.replace(LONE_SURROGATE, "�");
}

function digest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The exact text that is hashed: see the module comment for the rules. */
export function normalizeText(text: string): string {
  if (typeof text !== "string") throw new TypeError("normalizeText expects a string");
  return clean(text).normalize("NFC").replace(ASCII_WHITESPACE, " ").replace(LEADING_OR_TRAILING_SPACES, "");
}

/** SHA-256 (lowercase hex) of the normalised text. */
export function hashText(text: string): string {
  return digest(normalizeText(text));
}

/** Code point order, like Python's sort. A lone surrogate counts as its own (surrogate range) code point. */
function compareCodePoints(a: string, b: string): number {
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const x = ia.next();
    const y = ib.next();
    if (x.done || y.done) return x.done === y.done ? 0 : x.done ? -1 : 1;
    const cx = x.value.codePointAt(0)!;
    const cy = y.value.codePointAt(0)!;
    if (cx !== cy) return cx < cy ? -1 : 1;
  }
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function encode(value: unknown, depth: number, ancestors: Set<object>): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      // Cleaned first: JSON.stringify would otherwise write a lone surrogate as the text "\ud800", which is not what Python hashes.
      return JSON.stringify(clean(value));
    case "number":
      if (!Number.isFinite(value)) throw new RangeError("NaN and Infinity cannot be hashed");
      if (Number.isInteger(value) && !Number.isSafeInteger(value)) throw new RangeError("integers beyond 2^53 - 1 are not portable; pass a bigint");
      return JSON.stringify(value);
    case "bigint":
      return value.toString();
    case "object":
      break;
    default:
      throw new TypeError(`cannot hash a value of type ${typeof value}`);
  }
  const obj = value as object;
  if (depth >= MAX_DEPTH) throw new RangeError("value is nested too deeply to hash");
  if (ancestors.has(obj)) throw new RangeError("circular reference cannot be hashed");
  ancestors.add(obj);
  try {
    if (Array.isArray(obj)) {
      const parts: string[] = [];
      for (let i = 0; i < obj.length; i++) {
        if (!(i in obj)) throw new TypeError("sparse arrays cannot be hashed");
        parts.push(encode(obj[i] as unknown, depth + 1, ancestors));
      }
      return `[${parts.join(",")}]`;
    }
    if (!isPlainObject(obj)) throw new TypeError("only plain objects and arrays can be hashed");
    const record = obj as Record<string, unknown>;
    const parts = Object.keys(record)
      .sort(compareCodePoints)
      .map((k) => `${JSON.stringify(clean(k))}:${encode(record[k], depth + 1, ancestors)}`);
    return `{${parts.join(",")}}`;
  } finally {
    ancestors.delete(obj);
  }
}

/** Deterministic JSON of a structured value (see the module comment). Lone surrogates are already U+FFFD in the result. */
export function canonicalJson(value: unknown): string {
  return encode(value, 0, new Set());
}

/** SHA-256 (lowercase hex) of the canonical JSON of a structured value. */
export function hashValue(value: unknown): string {
  return digest(clean(canonicalJson(value)));
}

/** A prompt is usually text (normalised) but may be a list of chat messages (canonical JSON). */
export function hashPrompt(prompt: unknown): string {
  return typeof prompt === "string" ? hashText(prompt) : hashValue(prompt);
}

/**
 * User ids are identifiers: a string, a safe integer or a bigint. With a non-empty salt the digest is an HMAC-SHA-256 keyed
 * by it, so someone who knows the ids cannot reproduce the hashes without the salt. Anything else throws.
 */
export function hashUserId(userId: string | number | bigint, salt?: Uint8Array): string {
  const kind = typeof userId;
  if (kind === "number") {
    if (!Number.isSafeInteger(userId)) throw new TypeError("a numeric user_id must be a safe integer");
  } else if (kind !== "string" && kind !== "bigint") {
    throw new TypeError("user_id must be a string, an integer or a bigint");
  }
  if (salt !== undefined && !(salt instanceof Uint8Array)) throw new TypeError("salt must be bytes");
  const text = normalizeText(String(userId));
  if (text === "") throw new RangeError("empty user_id");
  if (salt && salt.length > 0) return createHmac("sha256", salt).update(text, "utf8").digest("hex");
  return digest(text);
}
