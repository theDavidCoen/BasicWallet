/**
 * Parse and redact bitchat remote-media markers. No network I/O.
 * The marker carries the file key, so failed parses never keep raw content.
 */

import { canonicalizePublicHostname } from "./chatRelayUrl";

export const REMOTE_MEDIA_PREFIX = "[bitchat-media:v1:";
export const REMOTE_MEDIA_MAX_BYTES = 2 * 1024 * 1024;

export type RemoteMediaMarker = {
  v: 1;
  u: string;
  k: Uint8Array;
  h: string;
  p: string;
  m: string;
  n: string;
  s: number;
};

const B64URL_RE = /^[A-Za-z0-9\-_]+$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

export function containsRemoteMediaMarker(text: string): boolean {
  return text.includes(REMOTE_MEDIA_PREFIX);
}

function decodeBase64UrlExact(encoded: string, expectedLen: number): Uint8Array | null {
  if (!B64URL_RE.test(encoded)) return null;
  if (encoded.length % 4 === 1) return null;
  const pad = encoded.length % 4 === 0 ? 0 : 4 - (encoded.length % 4);
  const std = encoded.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(pad);
  try {
    const bin = atob(std);
    if (bin.length !== expectedLen) return null;
    const out = new Uint8Array(expectedLen);
    for (let i = 0; i < expectedLen; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function sanitizeChatFileName(raw: string): string {
  let name = raw.replace(/\\/g, "/");
  const slash = name.lastIndexOf("/");
  if (slash >= 0) name = name.slice(slash + 1);
  name = name.replace(/[\u0000-\u001f\u007f]/g, "");
  name = name.replace(/[^A-Za-z0-9._ -]/g, "");
  name = name.trim();
  if (!name || name === "." || name === "..") return "file.bin";
  const dot = name.lastIndexOf(".");
  let stem = dot > 0 ? name.slice(0, dot) : name;
  let ext = dot > 0 ? name.slice(dot) : "";
  if (stem.length > 64) stem = stem.slice(0, 64);
  let full = stem + ext;
  if (full.length > 80) full = full.slice(0, 80);
  if (!full || full === "." || full === "..") return "file.bin";
  return full;
}

export function sanitizeChatMime(raw: string): string {
  let mime = raw.trim().toLowerCase();
  const semi = mime.indexOf(";");
  if (semi >= 0) mime = mime.slice(0, semi).trim();
  if (mime.length > 127) mime = mime.slice(0, 127);
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime)) {
    return "application/octet-stream";
  }
  return mime;
}

function isLiteralBlockedHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  return canonicalizePublicHostname(h) == null;
}

function parseHttpsMediaUrl(raw: string): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1024) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  const host = url.hostname;
  if (!host) return null;
  if (isLiteralBlockedHost(host)) return null;
  if (canonicalizePublicHostname(host) == null) return null;
  return url.toString();
}

export function parseRemoteMediaMarker(text: string): RemoteMediaMarker | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(REMOTE_MEDIA_PREFIX) || !trimmed.endsWith("]")) return null;
  const encoded = trimmed.slice(REMOTE_MEDIA_PREFIX.length, -1);
  if (!encoded || encoded.includes("]") || encoded.includes("[")) return null;
  if (!B64URL_RE.test(encoded) || encoded.length % 4 === 1) return null;
  const pad = encoded.length % 4 === 0 ? 0 : 4 - (encoded.length % 4);
  const std = encoded.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(pad);
  let jsonText: string;
  try {
    jsonText = atob(std);
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const o = parsed as Record<string, unknown>;
  if (o.v !== 1) return null;
  if (typeof o.u !== "string") return null;
  const url = parseHttpsMediaUrl(o.u);
  if (!url) return null;
  if (typeof o.k !== "string") return null;
  const key = decodeBase64UrlExact(o.k, 32);
  if (!key) return null;
  if (typeof o.h !== "string" || !HEX64_RE.test(o.h)) return null;
  if (typeof o.p !== "string" || !HEX64_RE.test(o.p)) return null;
  if (typeof o.m !== "string") return null;
  if (typeof o.n !== "string") return null;
  if (typeof o.s !== "number" || !Number.isInteger(o.s)) return null;
  if (o.s < 1 || o.s > REMOTE_MEDIA_MAX_BYTES) return null;
  return {
    v: 1,
    u: url,
    k: key,
    h: o.h,
    p: o.p,
    m: sanitizeChatMime(o.m),
    n: sanitizeChatFileName(o.n),
    s: o.s,
  };
}

/**
 * Replace every marker-shaped span, including truncated prefixes, with `[file]`.
 * Repeats until no prefix remains.
 */
export function redactRemoteMediaMarkers(text: string): string {
  let out = text;
  while (true) {
    const start = out.indexOf(REMOTE_MEDIA_PREFIX);
    if (start < 0) break;
    const close = out.indexOf("]", start + REMOTE_MEDIA_PREFIX.length);
    const end = close >= 0 ? close + 1 : out.length;
    out = out.slice(0, start) + "[file]" + out.slice(end);
  }
  return out;
}
