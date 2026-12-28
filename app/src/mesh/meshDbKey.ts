/** Mesh SQLCipher key slot. Isolated from the account DB key. */

import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { MESH_SECURE_OPTIONS } from "./meshIdentityStore";
import {
  beginMeshDbKeyWipe,
  createMeshDbKeyFenceState,
  endMeshDbKeyWipe,
  meshDbKeyOpenAllowed,
  meshDbKeyPublishAllowed,
  meshDbKeyStillPresent,
} from "./meshDbKeyFence";

export const MESH_DB_KEY_SLOT = "basic.mesh.db.key.v1";

let cachedKeyHex: string | null = null;
let ensuring: Promise<string> | null = null;
const fence = createMeshDbKeyFenceState();

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function assertKeyEpoch(epoch: number): void {
  if (!meshDbKeyPublishAllowed(fence, epoch)) {
    throw new Error("Mesh DB key init was cancelled");
  }
}

function assertOpenAllowed(): void {
  if (!meshDbKeyOpenAllowed(fence)) {
    throw new Error("Mesh database wipe is in progress");
  }
}

async function ensureMeshDbKeyOnce(epoch: number): Promise<string> {
  assertOpenAllowed();
  assertKeyEpoch(epoch);
  if (cachedKeyHex) return cachedKeyHex;
  const existing = await SecureStore.getItemAsync(MESH_DB_KEY_SLOT, MESH_SECURE_OPTIONS);
  assertKeyEpoch(epoch);
  if (existing && /^[0-9a-fA-F]{64}$/.test(existing)) {
    assertKeyEpoch(epoch);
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
  assertOpenAllowed();
  if (cachedKeyHex) return cachedKeyHex;
  if (ensuring) return ensuring;
  const epoch = fence.epoch;
  const pending = ensureMeshDbKeyOnce(epoch).finally(() => {
    if (ensuring === pending) ensuring = null;
  });
  ensuring = pending;
  return pending;
}

export function requireMeshDbKeyHex(): string {
  assertOpenAllowed();
  if (!cachedKeyHex) {
    throw new Error("Mesh DB key not initialized");
  }
  return cachedKeyHex;
}

export function isMeshDbWipeInProgress(): boolean {
  return fence.wiping;
}

export async function beginMeshDbWipeFence(): Promise<void> {
  beginMeshDbKeyWipe(fence);
  cachedKeyHex = null;
  const inflight = ensuring;
  ensuring = null;
  if (inflight) {
    try {
      await inflight;
    } catch {
      /* in-flight key init is cancelled by the epoch bump */
    }
  }
}

export function endMeshDbWipeFence(): void {
  endMeshDbKeyWipe(fence);
}

export async function deleteMeshDbKey(): Promise<void> {
  const startedHere = !fence.wiping;
  if (startedHere) await beginMeshDbWipeFence();
  else {
    cachedKeyHex = null;
    const inflight = ensuring;
    ensuring = null;
    if (inflight) {
      try {
        await inflight;
      } catch {
        /* cancelled */
      }
    }
  }
  try {
    await SecureStore.deleteItemAsync(MESH_DB_KEY_SLOT, MESH_SECURE_OPTIONS);
  } catch (e) {
    const leftover = await SecureStore.getItemAsync(MESH_DB_KEY_SLOT, MESH_SECURE_OPTIONS);
    if (meshDbKeyStillPresent(leftover)) {
      throw new Error("Mesh DB key is still stored.");
    }
    throw e instanceof Error ? e : new Error("Mesh DB key delete failed.");
  }
  const leftover = await SecureStore.getItemAsync(MESH_DB_KEY_SLOT, MESH_SECURE_OPTIONS);
  if (meshDbKeyStillPresent(leftover)) {
    throw new Error("Mesh DB key is still stored.");
  }
}

export function clearMeshDbKeyCache(): void {
  cachedKeyHex = null;
}
