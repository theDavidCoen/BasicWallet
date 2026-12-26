/**
 * Runtime BLE radio mutex between Basic pair and bitchat mesh.
 * Acquire/release are idempotent and reason-set based.
 */

export type PairMutexReason = "pair-scan" | "pair-gatt-server";

export type MeshRadioMutexHooks = {
  pauseForPair: () => Promise<void>;
  resumeAfterPair: () => Promise<void>;
  isMeshEnabled: () => boolean;
  isNativePresent: () => boolean;
  isMeshStarting?: () => boolean;
};

const reasons = new Set<PairMutexReason>();
let device1ClientId: string | null = null;
let device1Connected = false;

function loadNativeMesh():
  | { pauseForPair?: () => Promise<boolean>; resumeAfterPair?: () => Promise<boolean> }
  | null {
  try {
    // Lazy require keeps this module importable from node contract tests.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require("react-native") as {
      NativeModules?: { BasicBitchatMesh?: { pauseForPair?: () => Promise<boolean>; resumeAfterPair?: () => Promise<boolean> } };
    };
    return rn.NativeModules?.BasicBitchatMesh ?? null;
  } catch {
    return null;
  }
}

function nativePresent(): boolean {
  return loadNativeMesh() != null;
}

async function defaultPause(): Promise<void> {
  const mod = loadNativeMesh();
  if (!mod?.pauseForPair) return;
  await mod.pauseForPair();
}

async function defaultResume(): Promise<void> {
  const mod = loadNativeMesh();
  if (mod?.resumeAfterPair) {
    try {
      await mod.resumeAfterPair();
    } catch {
      /* resume never throws to pair callers */
    }
  }
  if (!pairReleaseHandler) return;
  try {
    await pairReleaseHandler();
  } catch {
    /* deferred mesh start must not throw to pair callers */
  }
}

export function setMeshPairReleaseHandler(handler: (() => Promise<void>) | null): void {
  pairReleaseHandler = handler;
}

let hooks: MeshRadioMutexHooks = {
  pauseForPair: defaultPause,
  resumeAfterPair: defaultResume,
  isMeshEnabled: () => meshEnabledFlag,
  isNativePresent: nativePresent,
  isMeshStarting: () => meshStartingFlag,
};

let meshEnabledFlag = false;
let meshStartingFlag = false;
let pairReleaseHandler: (() => Promise<void>) | null = null;

export function setMeshEnabledFlag(enabled: boolean): void {
  meshEnabledFlag = enabled;
}

export function setMeshStartingFlag(starting: boolean): void {
  meshStartingFlag = starting;
}

export async function waitForMeshStartSettled(timeoutMs = 15_000): Promise<void> {
  const startedAt = Date.now();
  while ((hooks.isMeshStarting?.() ?? meshStartingFlag) && Date.now() - startedAt < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  if (hooks.isMeshStarting?.() ?? meshStartingFlag) {
    throw new Error("Mesh start did not settle before pair pause");
  }
}

export function setMeshRadioMutexHooks(next: MeshRadioMutexHooks): void {
  hooks = next;
}

export function resetMeshRadioMutexForTests(): void {
  reasons.clear();
  device1ClientId = null;
  device1Connected = false;
  meshEnabledFlag = false;
  meshStartingFlag = false;
  pairReleaseHandler = null;
  hooks = {
    pauseForPair: defaultPause,
    resumeAfterPair: defaultResume,
    isMeshEnabled: () => meshEnabledFlag,
    isNativePresent: nativePresent,
    isMeshStarting: () => meshStartingFlag,
  };
}

export function heldPairReasons(): PairMutexReason[] {
  return [...reasons];
}

export function trackDevice1GattClient(deviceId: string): void {
  device1ClientId = deviceId;
  device1Connected = true;
}

export function markDevice1GattDisconnected(): void {
  device1Connected = false;
}

export function clearDevice1GattClient(): void {
  device1ClientId = null;
  device1Connected = false;
}

export function hasOpenDevice1GattClient(): boolean {
  return device1ClientId != null && device1Connected;
}

export function device1GattClientId(): string | null {
  return device1ClientId;
}

export async function acquirePairReason(reason: PairMutexReason): Promise<void> {
  if (reasons.has(reason)) return;
  reasons.add(reason);
  const meshOn = hooks.isMeshEnabled() && hooks.isNativePresent();
  if (!meshOn) return;
  try {
    await waitForMeshStartSettled();
    await hooks.pauseForPair();
  } catch (e) {
    reasons.delete(reason);
    try {
      await hooks.resumeAfterPair();
    } catch {
      /* ignore */
    }
    throw e instanceof Error ? e : new Error("Mesh pause failed");
  }
}

export async function releasePairReason(reason: PairMutexReason): Promise<void> {
  if (!reasons.has(reason)) return;
  reasons.delete(reason);
  if (reasons.size > 0) return;
  if (reason === "pair-scan" && hasOpenDevice1GattClient()) {
    reasons.add(reason);
    return;
  }
  try {
    await hooks.resumeAfterPair();
  } catch {
    /* never throw */
  }
}

export async function releasePairScanIfClientGone(): Promise<void> {
  if (hasOpenDevice1GattClient()) return;
  await releasePairReason("pair-scan");
}
