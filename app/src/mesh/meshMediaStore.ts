/** App-private mesh media jail. Canonical paths, no symlink follow, no traversal ids. */

import * as FileSystem from "expo-file-system/legacy";
import {
  meshMessageIdOk,
  meshPeerIdOk,
  sanitizeChatFileName,
  sanitizeChatMime,
} from "./meshFileSanitize";
import { meshNativeModule } from "./meshNative";

export const MESH_PICKER_MAX_BYTES = 30 * 1024 * 1024;
export const MESH_NOISE_FILE_CAP = 1_048_576;
export const MESH_LEGACY_FILE_CAP = 112_640;

function rootDir(): string {
  const doc = FileSystem.documentDirectory;
  if (!doc) throw new Error("Mesh media directory is unavailable.");
  return doc.endsWith("/") ? `${doc}mesh-media/` : `${doc}/mesh-media/`;
}

function cacheInboxDir(): string {
  const cache = FileSystem.cacheDirectory;
  if (!cache) throw new Error("Mesh inbox directory is unavailable.");
  return cache.endsWith("/") ? `${cache}mesh-inbox/` : `${cache}/mesh-inbox/`;
}

export function meshMediaRootUri(): string {
  return rootDir();
}

export function toNativePath(uri: string): string {
  return uri.startsWith("file://") ? uri.slice("file://".length) : uri;
}

function textualJail(uri: string, root: string): void {
  const path = toNativePath(uri);
  const base = toNativePath(root);
  if (path.includes("..") || path.includes("\\") || path.includes("\0")) {
    throw new Error("PATH_JAIL");
  }
  if (path !== base.replace(/\/$/, "") && !path.startsWith(base)) {
    throw new Error("PATH_JAIL");
  }
}

async function canonicalizePath(path: string): Promise<{ canonical: string; symlink: boolean }> {
  const mod = meshNativeModule();
  if (!mod?.canonicalizeMeshPath) throw new Error("PATH_JAIL");
  const result = await mod.canonicalizeMeshPath(toNativePath(path));
  if (!result.canonical) throw new Error("PATH_JAIL");
  return result;
}

async function assertCanonicalInside(uri: string, root: string): Promise<string> {
  textualJail(uri, root);
  const rootInfo = await canonicalizePath(root);
  const pathInfo = await canonicalizePath(uri);
  if (rootInfo.symlink || pathInfo.symlink) throw new Error("PATH_JAIL");
  const base = rootInfo.canonical.replace(/\/$/, "");
  if (pathInfo.canonical !== base && !pathInfo.canonical.startsWith(`${base}/`)) {
    throw new Error("PATH_JAIL");
  }
  return pathInfo.canonical;
}

async function refuseSourceSymlink(sourceUri: string): Promise<void> {
  if (sourceUri.startsWith("content://")) return;
  const info = await canonicalizePath(sourceUri);
  if (info.symlink) throw new Error("PATH_JAIL");
}

export async function ensureMeshMediaDir(): Promise<void> {
  const root = rootDir();
  const info = await FileSystem.getInfoAsync(root);
  if (!info.exists) await FileSystem.makeDirectoryAsync(root, { intermediates: true });
}

export async function copyPickerIntoMeshMedia(
  sourceUri: string,
  peerIdHex: string,
  messageId: string,
  fileName: string,
): Promise<{ uri: string; path: string; size: number; fileName: string }> {
  if (!meshPeerIdOk(peerIdHex) || !meshMessageIdOk(messageId)) {
    throw new Error("PATH_JAIL");
  }
  await refuseSourceSymlink(sourceUri);
  await ensureMeshMediaDir();
  const safeName = sanitizeChatFileName(fileName);
  const dir = `${rootDir()}${peerIdHex.toLowerCase()}/`;
  const dirInfo = await FileSystem.getInfoAsync(dir);
  if (!dirInfo.exists) await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  const dest = `${dir}${messageId}-${safeName}`;
  await assertCanonicalInside(dest, rootDir());
  await FileSystem.copyAsync({ from: sourceUri, to: dest });
  await assertCanonicalInside(dest, rootDir());
  const info = await FileSystem.getInfoAsync(dest);
  const size = info.exists && "size" in info && typeof info.size === "number" ? info.size : 0;
  return { uri: dest, path: toNativePath(dest), size, fileName: safeName };
}

export async function copyInboundMeshFile(opts: {
  cachePath: string;
  peerIdHex: string;
  messageId: string;
  fileName: string;
  mime: string;
}): Promise<{ uri: string; path: string; fileName: string; mime: string }> {
  if (!meshPeerIdOk(opts.peerIdHex) || !meshMessageIdOk(opts.messageId)) {
    throw new Error("PATH_JAIL");
  }
  const source = opts.cachePath.startsWith("file://") ? opts.cachePath : `file://${opts.cachePath}`;
  await assertCanonicalInside(source, cacheInboxDir());
  await ensureMeshMediaDir();
  const safeName = sanitizeChatFileName(opts.fileName);
  const mime = sanitizeChatMime(opts.mime);
  const dir = `${rootDir()}${opts.peerIdHex.toLowerCase()}/`;
  const dirInfo = await FileSystem.getInfoAsync(dir);
  if (!dirInfo.exists) await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  const dest = `${dir}${opts.messageId}`;
  await assertCanonicalInside(dest, rootDir());
  const destInfo = await FileSystem.getInfoAsync(dest);
  if (!destInfo.exists) {
    try {
      await FileSystem.copyAsync({ from: source, to: dest });
      await assertCanonicalInside(dest, rootDir());
    } catch (error) {
      try {
        await FileSystem.deleteAsync(source, { idempotent: true });
      } catch {
        /* cache cleanup */
      }
      throw error;
    }
  }
  try {
    await FileSystem.deleteAsync(source, { idempotent: true });
  } catch {
    /* cache cleanup */
  }
  return { uri: dest, path: toNativePath(dest), fileName: safeName, mime };
}

export async function deleteInboundCacheFile(path: string): Promise<void> {
  const uri = path.startsWith("file://") ? path : `file://${path}`;
  await assertCanonicalInside(uri, cacheInboxDir());
  await FileSystem.deleteAsync(uri, { idempotent: true });
}

export async function deleteMeshMediaFile(path: string): Promise<void> {
  const uri = path.startsWith("file://") ? path : `file://${path}`;
  await assertCanonicalInside(uri, rootDir());
  await FileSystem.deleteAsync(uri, { idempotent: true });
}

export async function deleteMeshMediaTree(): Promise<void> {
  const root = rootDir();
  const info = await canonicalizePath(root);
  if (info.symlink) throw new Error("PATH_JAIL");
  await FileSystem.deleteAsync(root, { idempotent: true });
}

export async function pickerFileSize(uri: string): Promise<number> {
  const info = await FileSystem.getInfoAsync(uri);
  if (!info.exists || !("size" in info) || typeof info.size !== "number") return 0;
  return info.size;
}

export async function deleteCompressTemp(path: string): Promise<void> {
  const cache = FileSystem.cacheDirectory;
  if (!cache) return;
  const uri = path.startsWith("file://") ? path : `file://${path}`;
  const compressRoot = cache.endsWith("/") ? `${cache}mesh-compress/` : `${cache}/mesh-compress/`;
  await assertCanonicalInside(uri, compressRoot);
  await FileSystem.deleteAsync(uri, { idempotent: true });
}
