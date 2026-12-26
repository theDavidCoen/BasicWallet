/** Factory-reset wipe for mesh keys, TOFU pins, and public messages. */

import { deleteMeshDbKey, clearMeshDbKeyCache } from "./meshDbKey";
import { closeMeshDatabase, deleteMeshDatabase, waitMeshDatabaseIdle } from "./meshDb";
import { deleteMeshIdentitySecrets } from "./meshIdentityStore";
import { clearMeshRuntimeMemory, stopMeshRuntime } from "./meshRuntime";
import { setMeshEnabledFlag } from "./meshRadioMutex";

export async function wipeMeshForFactoryReset(): Promise<void> {
  try {
    await stopMeshRuntime();
  } catch {
    /* ok */
  }
  closeMeshDatabase();
  await waitMeshDatabaseIdle();
  await deleteMeshIdentitySecrets();
  await deleteMeshDbKey();
  await deleteMeshDatabase();
  clearMeshDbKeyCache();
  clearMeshRuntimeMemory();
  setMeshEnabledFlag(false);
}
