/** Bitchat favorite control parse. Node-safe. Npub is stored unbound. */

import { decode } from "nostr-tools/nip19";

export type MeshFavoriteControl = {
  favorite: boolean;
  npubHex: string | null;
};

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

export function parseMeshFavoriteNpub(candidate: string): string | null {
  const lower = candidate.trim().toLowerCase();
  if (!lower) return null;
  if (/^[0-9a-f]{64}$/.test(lower)) return lower;
  if (!lower.startsWith("npub1")) return null;
  try {
    const decoded = decode(lower);
    if (decoded.type !== "npub") return null;
    const data = decoded.data;
    if (typeof data === "string" && /^[0-9a-f]{64}$/.test(data)) return data;
    if (data && typeof data === "object" && "length" in data && (data as Uint8Array).length === 32) {
      return bytesToHex(data as Uint8Array);
    }
    return null;
  } catch {
    return null;
  }
}

export function parseMeshFavoriteControl(text: string): MeshFavoriteControl | null {
  const trimmed = text.trim();
  const favorite = trimmed.startsWith("[FAVORITED]");
  const unfavorite = trimmed.startsWith("[UNFAVORITED]");
  if (!favorite && !unfavorite) return null;
  const colon = trimmed.indexOf(":");
  const candidate = colon >= 0 ? trimmed.slice(colon + 1).trim() : "";
  return {
    favorite,
    npubHex: parseMeshFavoriteNpub(candidate),
  };
}

export function isMeshFavoriteControlText(text: string | null | undefined): boolean {
  return parseMeshFavoriteControl(text ?? "") != null;
}

export function meshFavoriteControlHidesRaw(text: string | null | undefined): boolean {
  return isMeshFavoriteControlText(text);
}

export function meshFavoriteSystemBody(favorite: boolean): "favorite:1" | "favorite:0" {
  return favorite ? "favorite:1" : "favorite:0";
}

export function meshFavoriteDisplayToken(
  body: string | null | undefined,
  kind?: string | null,
): "favorite:1" | "favorite:0" | null {
  if (kind === "system" && (body === "favorite:1" || body === "favorite:0")) return body;
  const parsed = parseMeshFavoriteControl(body ?? "");
  if (!parsed) return null;
  return meshFavoriteSystemBody(parsed.favorite);
}
