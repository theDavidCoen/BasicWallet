/** One app-private cache temp file for a Nostr gallery preview or save. */

import * as FileSystem from "expo-file-system/legacy";

export const NOSTR_GALLERY_ATT_ID_RE = /^att_[0-9a-z]+_[0-9a-z]+$/;

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function galleryExtForMime(mime: string): ".jpg" | ".png" | ".webp" | null {
  if (mime === "image/jpeg") return ".jpg";
  if (mime === "image/png") return ".png";
  if (mime === "image/webp") return ".webp";
  return null;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += B64[(triple >> 18) & 63];
    out += B64[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? B64[(triple >> 6) & 63] : "=";
    out += i + 2 < bytes.length ? B64[triple & 63] : "=";
  }
  return out;
}

function cacheRoot(): string {
  const cache = FileSystem.cacheDirectory;
  if (!cache) throw new Error("Cache directory is unavailable.");
  return cache.endsWith("/") ? cache : `${cache}/`;
}

export function nostrGalleryTempUri(attachmentId: string, mime: string): string {
  if (!NOSTR_GALLERY_ATT_ID_RE.test(attachmentId)) {
    throw new Error("ATTACHMENT_ID");
  }
  const ext = galleryExtForMime(mime);
  if (!ext) throw new Error("MIME");
  return `${cacheRoot()}nostr-gallery-save/${attachmentId}${ext}`;
}

export async function writeNostrGalleryTemp(
  attachmentId: string,
  mime: string,
  bytes: Uint8Array,
): Promise<string> {
  const uri = nostrGalleryTempUri(attachmentId, mime);
  const dir = `${cacheRoot()}nostr-gallery-save/`;
  const info = await FileSystem.getInfoAsync(dir);
  if (!info.exists) await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  await FileSystem.writeAsStringAsync(uri, bytesToBase64(bytes), {
    encoding: FileSystem.EncodingType.Base64,
  });
  return uri;
}

export async function deleteNostrGalleryTemp(attachmentId: string, mime: string): Promise<void> {
  try {
    const uri = nostrGalleryTempUri(attachmentId, mime);
    await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch {
    /* temp cleanup */
  }
}
