/** Factory-reset wipe for mesh keys, TOFU pins, and public messages. */

import {
  beginMeshDbWipeFence,
  clearMeshDbKeyCache,
  deleteMeshDbKey,
  endMeshDbWipeFence,
} from "./meshDbKey";
import { closeMeshDatabase, deleteMeshDatabase, waitMeshDatabaseIdle } from "./meshDb";
import { deleteMeshIdentitySecrets } from "./meshIdentityStore";
import { clearMeshRuntimeMemory, stopMeshRuntime } from "./meshRuntime";
import { setMeshEnabledFlag } from "./meshRadioMutex";
import { clearMeshDisabledOverride } from "./meshDisabledOverrideStore";

export async function wipeMeshForFactoryReset(): Promise<void> {
  await beginMeshDbWipeFence();
  try {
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
    try {
      const { deleteMeshMediaTree } = await import("./meshMediaStore");
      await deleteMeshMediaTree();
    } catch {
      /* media dir cleanup is best effort after the DB wipe */
    }
    clearMeshDbKeyCache();
    clearMeshRuntimeMemory();
    setMeshEnabledFlag(false);
    await clearMeshDisabledOverride();
  } finally {
    endMeshDbWipeFence();
  }
}
