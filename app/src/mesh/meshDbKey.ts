/** Mesh SQLCipher key slot. Isolated from the account DB key. */

import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { MESH_SECURE_OPTIONS } from "./meshIdentityStore";

export const MESH_DB_KEY_SLOT = "basic.mesh.db.key.v1";

let cachedKeyHex: string | null = null;
let ensuring: Promise<string> | null = null;
let keyEpoch = 0;

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function assertKeyEpoch(epoch: number): void {
  if (epoch !== keyEpoch) {
    throw new Error("Mesh DB key init was cancelled");
  }
}

async function ensureMeshDbKeyOnce(epoch: number): Promise<string> {
  if (cachedKeyHex) return cachedKeyHex;
  const existing = await SecureStore.getItemAsync(MESH_DB_KEY_SLOT, MESH_SECURE_OPTIONS);
  assertKeyEpoch(epoch);
  if (existing && /^[0-9a-fA-F]{64}$/.test(existing)) {
    cachedKeyHex = existing.toLowerCase();
    return cachedKeyHex;
  }
  const bytes = await Crypto.getRandomBytesAsync(32);
  const hex = bytesToHex(bytes);
  bytes.fill(0);
  assertKeyEpoch(epoch);
  await SecureStore.setItemAsync(MESH_DB_KEY_SLOT, hex, MESH_SECURE_OPTIONS);
  assertKeyEpoch(epoch);
  cachedKeyHex = hex;
  return hex;
}

export async function ensureMeshDbKey(): Promise<string> {
  if (cachedKeyHex) return cachedKeyHex;
  if (ensuring) return ensuring;
  const epoch = keyEpoch;
  const pending = ensureMeshDbKeyOnce(epoch).finally(() => {
    if (ensuring === pending) ensuring = null;
  });
  ensuring = pending;
  return pending;
}

export function requireMeshDbKeyHex(): string {
  if (!cachedKeyHex) {
    throw new Error("Mesh DB key not initialized");
  }
  return cachedKeyHex;
}

export async function deleteMeshDbKey(): Promise<void> {
  keyEpoch += 1;
  cachedKeyHex = null;
  ensuring = null;
  try {
    await SecureStore.deleteItemAsync(MESH_DB_KEY_SLOT, MESH_SECURE_OPTIONS);
  } catch {
    /* ok */
  }
}

export function clearMeshDbKeyCache(): void {
  cachedKeyHex = null;
}
