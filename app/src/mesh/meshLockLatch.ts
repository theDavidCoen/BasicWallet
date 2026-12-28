/**
 * Mesh-local unlock latch. Security files stay frozen.
 * Fail closed until the single privacy snapshot from the first start.
 */

import { AppState, type AppStateStatus } from "react-native";
import { subscribeAppUnlocked } from "../security/appLockEvents";
import { isOsShareSheetActive } from "../security/osShareSheet";
import { readPrivacySettings } from "../security/privacySettings";

let latchStarted = false;
let locked = true;
let snapshotReady = false;
let mountLockEnabled = true;
let backgroundDuringWait = false;

export function startMeshLockLatch(): void {
  if (latchStarted) return;
  latchStarted = true;
  locked = true;
  snapshotReady = false;
  backgroundDuringWait = AppState.currentState === "background";
  AppState.addEventListener("change", (next: AppStateStatus) => {
    if (next === "background") {
      if (!snapshotReady) backgroundDuringWait = true;
      if (snapshotReady && mountLockEnabled === true && !isOsShareSheetActive()) {
        locked = true;
      }
    }
  });
  subscribeAppUnlocked(() => {
    if (!snapshotReady) return;
    locked = false;
  });
  void (async () => {
    try {
      const privacy = await readPrivacySettings();
      mountLockEnabled = privacy.biometricsLock;
      snapshotReady = true;
      if (mountLockEnabled === false) {
        locked = false;
        return;
      }
      if (AppState.currentState === "background" || backgroundDuringWait) {
        locked = true;
        return;
      }
      locked = false;
    } catch {
      locked = true;
      snapshotReady = false;
    }
  })();
}

export function isMeshLockUnlocked(): boolean {
  return snapshotReady && locked === false;
}

export const meshLockLatch = {
  isUnlocked(): boolean {
    return isMeshLockUnlocked();
  },
};

export function meshLockLatchStarted(): boolean {
  return latchStarted;
}
