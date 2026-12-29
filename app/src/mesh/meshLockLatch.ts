/**
 * Mesh-local unlock latch. Security files stay frozen.
 * Fail closed until the single privacy snapshot from the first start.
 */

import { AppState, type AppStateStatus } from "react-native";
import { subscribeAppUnlocked } from "../security/appLockEvents";
import { isOsShareSheetActive } from "../security/osShareSheet";
import { readOsPickerLatchView } from "../security/osPickerLatch";
import { readPrivacySettings } from "../security/privacySettings";

let latchStarted = false;
let locked = true;
let snapshotReady = false;
let mountLockEnabled = true;
let backgroundDuringWait = false;
const unlockListeners = new Set<() => void>();

function markUnlocked(): void {
  const wasLocked = locked;
  locked = false;
  if (!wasLocked) return;
  for (const cb of unlockListeners) cb();
}

export function subscribeMeshLockUnlock(cb: () => void): () => void {
  unlockListeners.add(cb);
  return () => {
    unlockListeners.delete(cb);
  };
}

export function startMeshLockLatch(): void {
  if (latchStarted) return;
  latchStarted = true;
  locked = true;
  snapshotReady = false;
  backgroundDuringWait = AppState.currentState === "background";
  AppState.addEventListener("change", (next: AppStateStatus) => {
    if (next === "background") {
      if (!snapshotReady) backgroundDuringWait = true;
      if (isOsShareSheetActive()) {
        return;
      }
      const view = readOsPickerLatchView(Date.now());
      if (view.backgroundDecision === "exempt") {
        return;
      }
      if (snapshotReady && mountLockEnabled === true) {
        locked = true;
      }
      return;
    }
    if (next === "active") {
      const view = readOsPickerLatchView(Date.now());
      if (view.activeDecision === "lock" && mountLockEnabled) {
        locked = true;
      }
    }
  });
  subscribeAppUnlocked(() => {
    if (!snapshotReady) return;
    markUnlocked();
  });
  void (async () => {
    try {
      const privacy = await readPrivacySettings();
      mountLockEnabled = privacy.biometricsLock;
      snapshotReady = true;
      if (mountLockEnabled === false) {
        markUnlocked();
        return;
      }
      if (AppState.currentState === "background" || backgroundDuringWait) {
        locked = true;
        return;
      }
      markUnlocked();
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
