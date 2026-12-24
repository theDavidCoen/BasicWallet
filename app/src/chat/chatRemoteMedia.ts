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
  const deadline = Date.now() + FETCH_TIMEOUT_MS;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    let current = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (Date.now() >= deadline || ctrl.signal.aborted) return null;
      let res: Response;
      try {
        res = await fetch(current.toString(), {
          redirect: "manual",
          credentials: "omit",
          signal: ctrl.signal,
        });
      } catch {
        return null;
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
      // Fail closed when the body cannot be streamed. An unbounded arrayBuffer
      // read would ignore maxBytes until the whole response is already in memory.
      if (!reader) return null;
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        if (ctrl.signal.aborted || Date.now() >= deadline) {
          try {
            await reader.cancel();
          } catch {
            /* */
          }
          return null;
        }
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
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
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
