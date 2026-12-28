/**
 * Node-safe exclusive fence for mesh DB key wipe.
 * Production meshDbKey and host checks share this helper.
 */

export type MeshDbKeyFenceState = {
  wiping: boolean;
  epoch: number;
};

export function createMeshDbKeyFenceState(): MeshDbKeyFenceState {
  return { wiping: false, epoch: 0 };
}

export function beginMeshDbKeyWipe(state: MeshDbKeyFenceState): number {
  state.wiping = true;
  state.epoch += 1;
  return state.epoch;
}

export function endMeshDbKeyWipe(state: MeshDbKeyFenceState): void {
  state.wiping = false;
}

export function meshDbKeyOpenAllowed(state: MeshDbKeyFenceState): boolean {
  return !state.wiping;
}

export function meshDbKeyPublishAllowed(state: MeshDbKeyFenceState, startEpoch: number): boolean {
  return !state.wiping && state.epoch === startEpoch;
}

export function meshDbKeyStillPresent(value: string | null | undefined): boolean {
  return typeof value === "string" && /^[0-9a-fA-F]{64}$/.test(value);
}
