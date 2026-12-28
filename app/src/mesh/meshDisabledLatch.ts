/**
 * Node-safe disabled latch for mesh radio start.
 * A failed persist of enabled=0 must not let startMeshRuntime turn the radio back on.
 */

export const MESH_DISABLED_OVERRIDE_SLOT = "mesh.enabled.disabled_override.v1";

export function meshDisabledOverridePresent(value: string | null | undefined): boolean {
  return value === "1";
}

export function meshRadioMayStart(opts: {
  disabledLatch: boolean;
  storedEnabled: boolean;
  overridePresent?: boolean;
  overrideReadFailed?: boolean;
}): boolean {
  if (opts.overrideReadFailed) return false;
  if (opts.overridePresent) return false;
  if (opts.disabledLatch) return false;
  return opts.storedEnabled;
}

export function meshDisabledLatchAfterDisable(persistOk: boolean): boolean {
  return !persistOk;
}

export function meshDisablePersistOutcome(opts: {
  overrideOk: boolean;
  sqliteOk: boolean;
}): {
  clearOverride: boolean;
  latch: boolean;
  throwError: boolean;
  coldStartOff: boolean;
} {
  const persistOk = opts.overrideOk && opts.sqliteOk;
  return {
    clearOverride: opts.sqliteOk,
    latch: !persistOk,
    throwError: !persistOk,
    coldStartOff: opts.overrideOk || opts.sqliteOk,
  };
}
