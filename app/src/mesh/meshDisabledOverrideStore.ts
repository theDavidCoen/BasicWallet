/** Durable mesh disable override. Survives cold start when enabled=0 persist fails. */

import * as SecureStore from "expo-secure-store";
import { MESH_SECURE_OPTIONS } from "./meshIdentityStore";
import {
  MESH_DISABLED_OVERRIDE_SLOT,
  meshDisabledOverridePresent,
} from "./meshDisabledLatch";

export async function readMeshDisabledOverride(): Promise<boolean> {
  const value = await SecureStore.getItemAsync(MESH_DISABLED_OVERRIDE_SLOT, MESH_SECURE_OPTIONS);
  return meshDisabledOverridePresent(value);
}

export async function persistMeshDisabledOverride(): Promise<void> {
  await SecureStore.setItemAsync(MESH_DISABLED_OVERRIDE_SLOT, "1", MESH_SECURE_OPTIONS);
  const leftover = await SecureStore.getItemAsync(MESH_DISABLED_OVERRIDE_SLOT, MESH_SECURE_OPTIONS);
  if (!meshDisabledOverridePresent(leftover)) {
    throw new Error("Could not save the mesh setting.");
  }
}

export async function clearMeshDisabledOverride(): Promise<void> {
  await SecureStore.deleteItemAsync(MESH_DISABLED_OVERRIDE_SLOT, MESH_SECURE_OPTIONS);
  const leftover = await SecureStore.getItemAsync(MESH_DISABLED_OVERRIDE_SLOT, MESH_SECURE_OPTIONS);
  if (meshDisabledOverridePresent(leftover) || leftover) {
    throw new Error("Could not save the mesh setting.");
  }
}
