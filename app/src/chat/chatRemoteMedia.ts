/**
 * HTTPS remote-media fetch with manual redirects, AES-256-GCM decrypt, and hash checks.
 * Never logs keys, URLs with secrets, or plaintext bytes.
 */

import { gcm } from "@noble/ciphers/aes.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { canonicalizePublicHostname } from "./chatRelayUrl";
import type { RemoteMediaMarker } from "./chatMediaMarker";

const FETCH_TIMEOUT_MS = 20_000;
const MAX_IN_FLIGHT = 2;
const MAX_REDIRECTS = 3;

let inFlight = 0;

function validateMediaUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (canonicalizePublicHostname(url.hostname) == null) return null;
  return url;
}

async function fetchManual(start: URL, maxBytes: number): Promise<Uint8Array | null> {
  let current = start;
  const deadline = Date.now() + FETCH_TIMEOUT_MS;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), remaining);
    let res: Response;
    try {
      res = await fetch(current.toString(), {
        redirect: "manual",
        signal: ctrl.signal,
      });
    } catch {
      clearTimeout(timer);
      return null;
    } finally {
      clearTimeout(timer);
    }
    if (
      res.status === 301 ||
      res.status === 302 ||
      res.status === 303 ||
      res.status === 307 ||
      res.status === 308
    ) {
      if (hop === MAX_REDIRECTS) return null;
      const loc = res.headers.get("Location");
      if (!loc) return null;
      let next: URL;
      try {
        next = new URL(loc, current);
      } catch {
        return null;
      }
      const checked = validateMediaUrl(next.toString());
      if (!checked) return null;
      current = checked;
      continue;
    }
    if (!res.ok) return null;
    const reader = res.body?.getReader();
    if (!reader) {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.length > maxBytes) return null;
      return buf;
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.length;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          /* */
        }
        return null;
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  }
  return null;
}

export async function downloadRemoteMedia(
  marker: RemoteMediaMarker,
): Promise<Uint8Array | null> {
  if (inFlight >= MAX_IN_FLIGHT) return null;
  const url = validateMediaUrl(marker.u);
  if (!url) return null;
  inFlight += 1;
  try {
    const uploaded = await fetchManual(url, marker.s + 28);
    if (!uploaded) return null;
    if (bytesToHex(sha256(uploaded)) !== marker.h) return null;
    if (uploaded.length < 12 + 16) return null;
    const nonce = uploaded.subarray(0, 12);
    const ciphertext = uploaded.subarray(12);
    let plain: Uint8Array;
    try {
      plain = gcm(marker.k, nonce).decrypt(ciphertext);
    } catch {
      return null;
    }
    if (plain.length !== marker.s) return null;
    if (bytesToHex(sha256(plain)) !== marker.p) return null;
    return plain;
  } finally {
    inFlight -= 1;
  }
}
