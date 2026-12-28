/**
 * Node-safe disabled latch for mesh radio start.
 * A failed persist of enabled=0 must not let startMeshRuntime turn the radio back on.
 */

export function meshRadioMayStart(opts: {
  disabledLatch: boolean;
  storedEnabled: boolean;
}): boolean {
  if (opts.disabledLatch) return false;
  return opts.storedEnabled;
}

export function meshDisabledLatchAfterDisable(persistOk: boolean): boolean {
  return !persistOk;
}
