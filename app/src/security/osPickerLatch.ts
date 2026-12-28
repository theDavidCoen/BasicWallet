/**
 * Attachment-picker latch. Pure wall-clock bound of 30 000 ms.
 * Callers pass Date.now(). This module imports no React Native API and starts no timer.
 */

export const PICKER_EXEMPTION_MS = 30000;

export type OsPickerBackgroundDecision = "exempt" | "lock" | "idle";
export type OsPickerActiveDecision = "lock" | "keep" | "idle";

export type OsPickerLatchView = {
  launchOpen: boolean;
  backgroundAtMs: number | null;
  returnedActive: boolean;
  lockRequired: boolean;
  backgroundDecision: OsPickerBackgroundDecision;
  activeDecision: OsPickerActiveDecision;
};

let launchOpen = false;
let backgroundAtMs: number | null = null;
let returnedActive = false;
let exemptionUsed = false;
let lockRequired = false;

function boundExceeded(nowMs: number): boolean {
  if (backgroundAtMs === null) return false;
  return nowMs - backgroundAtMs > PICKER_EXEMPTION_MS || nowMs < backgroundAtMs;
}

function clearLaunchFields(): void {
  launchOpen = false;
  backgroundAtMs = null;
  returnedActive = false;
  exemptionUsed = false;
}

function endLaunch(lock: boolean): void {
  if (lock) lockRequired = true;
  clearLaunchFields();
}

export function beginOsPickerLatch(): void {
  if (launchOpen) return;
  if (lockRequired) return;
  launchOpen = true;
  backgroundAtMs = null;
  returnedActive = false;
  exemptionUsed = false;
}

export function noteOsPickerBackground(nowMs: number): OsPickerBackgroundDecision {
  if (!launchOpen) return "idle";
  if (backgroundAtMs === null) {
    backgroundAtMs = nowMs;
    exemptionUsed = true;
    return "exempt";
  }
  if (returnedActive) {
    endLaunch(true);
    return "lock";
  }
  if (nowMs - backgroundAtMs > PICKER_EXEMPTION_MS) {
    endLaunch(true);
    return "lock";
  }
  return "exempt";
}

export function noteOsPickerActive(nowMs: number): OsPickerActiveDecision {
  if (lockRequired) return "lock";
  if (!launchOpen) return "idle";
  if (backgroundAtMs === null) return "keep";
  if (nowMs - backgroundAtMs > PICKER_EXEMPTION_MS || nowMs < backgroundAtMs) {
    endLaunch(true);
    return "lock";
  }
  returnedActive = true;
  return "keep";
}

export function readOsPickerLatchView(nowMs: number): OsPickerLatchView {
  const exceeded = boundExceeded(nowMs);
  let backgroundDecision: OsPickerBackgroundDecision;
  if (lockRequired) {
    backgroundDecision = "lock";
  } else if (launchOpen && returnedActive) {
    backgroundDecision = "lock";
  } else if (launchOpen && !returnedActive && exceeded) {
    backgroundDecision = "lock";
  } else if (launchOpen && !returnedActive && !lockRequired && !exceeded) {
    backgroundDecision = "exempt";
  } else {
    backgroundDecision = "idle";
  }

  let activeDecision: OsPickerActiveDecision;
  if (lockRequired) {
    activeDecision = "lock";
  } else if (launchOpen && exceeded) {
    activeDecision = "lock";
  } else if (launchOpen && !exceeded) {
    activeDecision = "keep";
  } else {
    activeDecision = "idle";
  }

  return {
    launchOpen,
    backgroundAtMs,
    returnedActive,
    lockRequired,
    backgroundDecision,
    activeDecision,
  };
}

export function clearOsPickerLockRequired(): void {
  lockRequired = false;
}

export function isOsPickerExemptionOpen(nowMs: number): boolean {
  const view = readOsPickerLatchView(nowMs);
  return view.backgroundDecision === "exempt" && view.backgroundAtMs !== null;
}

export function endOsPickerLatch(nowMs: number): void {
  if (!launchOpen) return;
  if (backgroundAtMs !== null && (boundExceeded(nowMs) || nowMs < backgroundAtMs)) {
    lockRequired = true;
  }
  clearLaunchFields();
}
