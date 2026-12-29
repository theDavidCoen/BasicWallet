/**
 * Log redaction tables and scrubber. No React Native import.
 * Fast table is used at ingest. Full table is used on export and persisted reload.
 * Credential patterns are listed in both tables; the full table does not rely on a spread.
 */

const REDACTED = "[redacted]";

/** Fast patterns for the hot path (every console call). */
export const FAST_SECRET_PATTERNS: RegExp[] = [
  /\bn(?:sec|pub|profile|event|addr|ote|relay|cryptsec)1[a-z0-9]{20,}\b/gi,
  /\b[xyztuv](?:pub|prv)[1-9A-HJ-NP-Za-km-z]{50,}\b/gi,
  /\bxpriv[a-zA-Z0-9]+\b/gi,
  /\b[5KL][1-9A-HJ-NP-Za-km-z]{50,52}\b/g,
  /\bmacaroon\s*[:=]\s*["']?[0-9a-fA-F]{16,}["']?/gi,
  /Grpc-Metadata-macaroon\s*:\s*\S+/gi,
  /"?macaroonHex"?\s*[:=]\s*["']?[0-9a-fA-F]{16,}["']?/gi,
  /"?adminMacaroon"?\s*[:=]\s*["']?[0-9a-fA-F]{16,}["']?/gi,
  /"?apiKey"?\s*[:=]\s*["']?[^"'\\\s,}]+["']?/gi,
  /X-Api-Key\s*:\s*\S+/gi,
  /Authorization\s*:\s*(?:(?:Bearer|Basic)\s+)?\S+/gi,
  /lndhub:\/\/(?:admin|invoice):[^@\s]+@/gi,
  /"password"\s*:\s*"[^"]*"/gi,
  /"token"\s*:\s*"[^"]*"/gi,
  /\bBearer\s+\S+/gi,
  /X-Basic-Notifier-Key\s*:\s*\S+/gi,
  /https:\/\/[^/\s]+@/gi,
];

/** Full patterns applied on export and persisted reload. Credential patterns are listed here too. */
export const FULL_SECRET_PATTERNS: RegExp[] = [
  /\bn(?:sec|pub|profile|event|addr|ote|relay|cryptsec)1[a-z0-9]{20,}\b/gi,
  /\b[xyztuv](?:pub|prv)[1-9A-HJ-NP-Za-km-z]{50,}\b/gi,
  /\bxpriv[a-zA-Z0-9]+\b/gi,
  /\b[5KL][1-9A-HJ-NP-Za-km-z]{50,52}\b/g,
  /\bmacaroon\s*[:=]\s*["']?[0-9a-fA-F]{16,}["']?/gi,
  /Grpc-Metadata-macaroon\s*:\s*\S+/gi,
  /"?macaroonHex"?\s*[:=]\s*["']?[0-9a-fA-F]{16,}["']?/gi,
  /"?adminMacaroon"?\s*[:=]\s*["']?[0-9a-fA-F]{16,}["']?/gi,
  /"?apiKey"?\s*[:=]\s*["']?[^"'\\\s,}]+["']?/gi,
  /X-Api-Key\s*:\s*\S+/gi,
  /Authorization\s*:\s*(?:(?:Bearer|Basic)\s+)?\S+/gi,
  /lndhub:\/\/(?:admin|invoice):[^@\s]+@/gi,
  /"password"\s*:\s*"[^"]*"/gi,
  /"token"\s*:\s*"[^"]*"/gi,
  /\bBearer\s+\S+/gi,
  /X-Basic-Notifier-Key\s*:\s*\S+/gi,
  /https:\/\/[^/\s]+@/gi,
  /(?:private[_ -]?key|priv[_ -]?key|secret[_ -]?key|signing[_ -]?key|master[_ -]?key|sk|entropy)\s*[:=]\s*["']?[0-9a-fA-F]{64}["']?/gi,
  /(?:mnemonic|seed(?:\s*phrase)?|recovery\s*phrase)\s*[:=]\s*["']?[^"'\\\n]{8,}/gi,
  /\b(?:[a-z]{3,8}(?:\s+[a-z]{3,8}){11}(?:(?:\s+[a-z]{3,8}){3}){0,4})\b/g,
];

export const SENSITIVE_KEY_RE =
  /^(mnemonic|seed(?:Phrase|phrase)?|recovery[_-]?phrase|nsec|npub|nprofile|ncryptsec|xpub|ypub|zpub|vpub|upub|tpub|xprv|yprv|zprv|vprv|tprv|xpriv|private[_-]?key|priv[_-]?key|secret[_-]?key|signing[_-]?key|master[_-]?key|prf(?:Output|Key)?|passphrase|password|pin|app[_-]?pin|macaroon|macaroonHex|adminMacaroon|admin[_-]?macaroon|invoice[_-]?macaroon|lndhub[_-]?password|apiKey|api[_-]?key|Authorization|token|notifierKey|entropy|root[_-]?key)$/i;

function applyPatterns(text: string, patterns: RegExp[]): string {
  let out = text;
  for (const re of patterns) {
    re.lastIndex = 0;
    out = out.replace(re, REDACTED);
  }
  return out;
}

/** Hot-path redact (ingest). */
export function redactSecretsFast(text: string): string {
  return applyPatterns(text, FAST_SECRET_PATTERNS);
}

/** Full redact (export). */
export function redactSecrets(text: string): string {
  return applyPatterns(text, FULL_SECRET_PATTERNS);
}

export function scrubSensitiveKeysDeep(value: unknown, depth = 0): unknown {
  if (depth > 6) return REDACTED;
  if (value == null) return value;
  if (typeof value === "string") return redactSecrets(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value.map((v) => scrubSensitiveKeysDeep(v, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? REDACTED : scrubSensitiveKeysDeep(v, depth + 1);
    }
    return out;
  }
  return redactSecrets(String(value));
}

/** Full redact, then key-scrub JSON messages for export and history commit. */
export function redactExportMessage(message: string): string {
  const redacted = redactSecrets(message);
  const trimmed = redacted.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.stringify(scrubSensitiveKeysDeep(JSON.parse(trimmed)));
    } catch {
      return redacted;
    }
  }
  return redacted;
}
