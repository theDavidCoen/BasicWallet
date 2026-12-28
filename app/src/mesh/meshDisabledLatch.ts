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
