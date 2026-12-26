/** Factory-reset wipe for mesh keys, TOFU pins, and public messages. */

import { deleteMeshDbKey, clearMeshDbKeyCache } from "./meshDbKey";
import { deleteMeshDatabase } from "./meshDb";
import { deleteMeshIdentitySecrets } from "./meshIdentityStore";
import { clearMeshRuntimeMemory, stopMeshRuntime } from "./meshRuntime";
import { setMeshEnabledFlag } from "./meshRadioMutex";

export async function wipeMeshForFactoryReset(): Promise<void> {
  try {
    await stopMeshRuntime();
  } catch {
    /* ok */
  }
  await deleteMeshIdentitySecrets();
  await deleteMeshDbKey();
  deleteMeshDatabase();
  clearMeshDbKeyCache();
  clearMeshRuntimeMemory();
  setMeshEnabledFlag(false);
}
