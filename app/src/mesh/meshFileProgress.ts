/** Mesh file send progress. Counts written fragments, never a timer. */

export const MESH_FILE_PROGRESS_MIN_MS = 100;

export type MeshFileProgressPhase = "idle" | "sending" | "waiting" | "failed" | "done";

export type MeshFileProgressState = {
  transferId: string | null;
  sent: number;
  total: number;
  phase: MeshFileProgressPhase;
  lastAcceptedAt: number;
  sawProgress: boolean;
};

export type MeshFileProgressEvent =
  | { type: "start"; now: number }
  | { type: "progress"; transferId: string; sent: number; total: number; now: number }
  | { type: "waiting" }
  | { type: "failed" }
  | { type: "done" };

const IDLE_PROGRESS: MeshFileProgressState = {
  transferId: null,
  sent: 0,
  total: 0,
  phase: "idle",
  lastAcceptedAt: 0,
  sawProgress: false,
};

export function createMeshFileProgressState(): MeshFileProgressState {
  return { ...IDLE_PROGRESS };
}

export function meshFileProgressPercent(state: MeshFileProgressState): number {
  if (state.total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((state.sent / state.total) * 100)));
}

export function reduceMeshFileProgress(
  state: MeshFileProgressState,
  event: MeshFileProgressEvent,
): MeshFileProgressState {
  if (event.type === "start") {
    return {
      transferId: null,
      sent: 0,
      total: 0,
      phase: "sending",
      lastAcceptedAt: event.now,
      sawProgress: false,
    };
  }
  if (event.type === "waiting") {
    if (state.phase === "done" || state.phase === "failed") return state;
    return { ...state, phase: "waiting" };
  }
  if (event.type === "failed") return { ...state, phase: "failed" };
  if (event.type === "done") return { ...state, phase: "done", sent: state.total > 0 ? state.total : state.sent };
  const transferId = event.transferId.trim();
  const total = Math.floor(event.total);
  const sent = Math.floor(event.sent);
  if (!transferId || total <= 0 || sent < 0) return state;
  if (state.phase === "done" || state.phase === "failed") return state;
  if (state.transferId && state.transferId !== transferId) return state;
  const capped = Math.min(sent, total);
  if (state.sawProgress && capped < state.sent) return state;
  const complete = capped >= total;
  if (
    state.sawProgress &&
    !complete &&
    event.now - state.lastAcceptedAt < MESH_FILE_PROGRESS_MIN_MS
  ) {
    return state;
  }
  return {
    transferId,
    sent: capped,
    total,
    phase: complete ? "done" : "sending",
    lastAcceptedAt: event.now,
    sawProgress: true,
  };
}

type ProgressListener = () => void;

const progressByRow = new Map<string, MeshFileProgressState>();
const listenersByRow = new Map<string, Set<ProgressListener>>();

function rowKey(peerIdHex: string, messageId: string): string {
  return `${peerIdHex.trim().toLowerCase()}:${messageId}`;
}

function emitRow(key: string): void {
  const listeners = listenersByRow.get(key);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

export function readMeshFileProgress(peerIdHex: string, messageId: string): MeshFileProgressState {
  return progressByRow.get(rowKey(peerIdHex, messageId)) ?? IDLE_PROGRESS;
}

export function subscribeMeshFileProgress(
  peerIdHex: string,
  messageId: string,
  listener: ProgressListener,
): () => void {
  const key = rowKey(peerIdHex, messageId);
  const listeners = listenersByRow.get(key) ?? new Set<ProgressListener>();
  listeners.add(listener);
  listenersByRow.set(key, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) listenersByRow.delete(key);
  };
}

export function applyMeshFileProgress(
  peerIdHex: string,
  messageId: string,
  event: MeshFileProgressEvent,
): void {
  const key = rowKey(peerIdHex, messageId);
  const next = reduceMeshFileProgress(readMeshFileProgress(peerIdHex, messageId), event);
  progressByRow.set(key, next);
  emitRow(key);
}

export function clearMeshFileProgress(peerIdHex: string, messageId: string): void {
  const key = rowKey(peerIdHex, messageId);
  progressByRow.delete(key);
  emitRow(key);
}
