/**
 * JS expo-secure-store owns mesh secrets. Kotlin and Rust never persist them.
 * One-shot handoff: read, pass to native, then zero JS copies.
 */

import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";

export const MESH_NOISE_SLOT = "basic.mesh.noise.sk.v1";
export const MESH_ED25519_SLOT = "basic.mesh.ed25519.seed.v1";

export const MESH_SECURE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function ensureSlot(slot: string): Promise<string> {
  const existing = await SecureStore.getItemAsync(slot, MESH_SECURE_OPTIONS);
  if (existing && /^[0-9a-fA-F]{64}$/.test(existing)) return existing.toLowerCase();
  const bytes = await Crypto.getRandomBytesAsync(32);
  const hex = bytesToHex(bytes);
  await SecureStore.setItemAsync(slot, hex, MESH_SECURE_OPTIONS);
  bytes.fill(0);
  return hex;
}

export async function ensureMeshIdentitySecrets(): Promise<void> {
  await ensureSlot(MESH_NOISE_SLOT);
  await ensureSlot(MESH_ED25519_SLOT);
}

export type MeshSecretHandoff = {
  noiseSecretHex: string;
  ed25519SeedHex: string;
  noiseBytes: Uint8Array;
  seedBytes: Uint8Array;
  zeroize: () => void;
};

/** Read secrets for nativeInit. Caller must zeroize immediately after the native call. */
export async function readMeshSecretsForHandoff(): Promise<MeshSecretHandoff> {
  await ensureMeshIdentitySecrets();
  let noiseSecretHex = (await SecureStore.getItemAsync(MESH_NOISE_SLOT, MESH_SECURE_OPTIONS)) ?? "";
  let ed25519SeedHex = (await SecureStore.getItemAsync(MESH_ED25519_SLOT, MESH_SECURE_OPTIONS)) ?? "";
  const noiseBytes = hexToBytes(noiseSecretHex);
  const seedBytes = hexToBytes(ed25519SeedHex);
  // Convert to bytes first, then rebuild hex for the RN bridge. Native copies bytes.
  noiseSecretHex = bytesToHex(noiseBytes);
  ed25519SeedHex = bytesToHex(seedBytes);
  const handoff: MeshSecretHandoff = {
    noiseSecretHex,
    ed25519SeedHex,
    noiseBytes,
    seedBytes,
    zeroize: () => {
      noiseBytes.fill(0);
      seedBytes.fill(0);
      handoff.noiseSecretHex = "";
      handoff.ed25519SeedHex = "";
    },
  };
  return handoff;
}

export async function deleteMeshIdentitySecrets(): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(MESH_NOISE_SLOT, MESH_SECURE_OPTIONS);
  } catch {
    /* ok */
  }
  try {
    await SecureStore.deleteItemAsync(MESH_ED25519_SLOT, MESH_SECURE_OPTIONS);
  } catch {
    /* ok */
  }
}
