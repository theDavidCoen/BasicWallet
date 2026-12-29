/** Bounded mesh file retry. One in-flight transfer per message. */

export const MESH_FILE_RETRY_MAX = 6;
export const MESH_FILE_RETRY_BASE_MS = 2_000;
export const MESH_FILE_RETRY_CAP_MS = 16_000;
export const MESH_FILE_TRANSFER_HOLD_MS = 60_000;

export type MeshFileRetryRecord = {
  attempts: number;
  nextAt: number;
  inFlight: boolean;
  startedAt: number;
  transferId: string | null;
  handledFailureIds: string[];
  exhausted: boolean;
};

export type MeshFileRetryBlock = "in_flight" | "backoff" | "exhausted" | "disconnected";

export function createMeshFileRetryRecord(): MeshFileRetryRecord {
  return {
    attempts: 0,
    nextAt: 0,
    inFlight: false,
    startedAt: 0,
    transferId: null,
    handledFailureIds: [],
    exhausted: false,
  };
}

export function meshFileRetryDelayMs(attempts: number, jitterUnit: number): number {
  const step = Math.max(0, Math.min(Math.floor(attempts), 3));
  const base = Math.min(MESH_FILE_RETRY_CAP_MS, MESH_FILE_RETRY_BASE_MS * 2 ** step);
  const unit = Number.isFinite(jitterUnit) ? Math.min(1, Math.max(0, jitterUnit)) : 0;
  const jitter = Math.floor(base * 0.25 * unit);
  return Math.min(MESH_FILE_RETRY_CAP_MS, base + jitter);
}

export function meshFileRetryCanStart(
  record: MeshFileRetryRecord,
  now: number,
  peerConnected: boolean,
): { ok: true } | { ok: false; reason: MeshFileRetryBlock } {
  if (!peerConnected) return { ok: false, reason: "disconnected" };
  if (record.exhausted || record.attempts >= MESH_FILE_RETRY_MAX) return { ok: false, reason: "exhausted" };
  if (record.inFlight) return { ok: false, reason: "in_flight" };
  if (now < record.nextAt) return { ok: false, reason: "backoff" };
  return { ok: true };
}

export function meshFileRetryBegin(record: MeshFileRetryRecord, now: number): MeshFileRetryRecord {
  return {
    ...record,
    attempts: record.attempts + 1,
    inFlight: true,
    startedAt: now,
    transferId: null,
    nextAt: 0,
  };
}

export function meshFileRetryNoteTransfer(record: MeshFileRetryRecord, transferId: string): MeshFileRetryRecord {
  const id = transferId.trim();
  if (!id || !record.inFlight) return record;
  return { ...record, transferId: id };
}

export function meshFileRetryOnFailure(
  record: MeshFileRetryRecord,
  transferId: string,
  now: number,
  jitterUnit: number,
): { record: MeshFileRetryRecord; accepted: boolean; log: boolean } {
  const id = transferId.trim();
  if (!id) return { record, accepted: false, log: false };
  if (record.handledFailureIds.includes(id)) return { record, accepted: false, log: false };
  if (!record.inFlight) return { record, accepted: false, log: false };
  if (record.transferId && record.transferId !== id) return { record, accepted: false, log: false };
  const handledFailureIds = [...record.handledFailureIds, id].slice(-8);
  const exhausted = record.attempts >= MESH_FILE_RETRY_MAX;
  return {
    accepted: true,
    log: true,
    record: {
      ...record,
      inFlight: false,
      transferId: id,
      handledFailureIds,
      exhausted,
      nextAt: exhausted ? 0 : now + meshFileRetryDelayMs(Math.max(0, record.attempts - 1), jitterUnit),
    },
  };
}

export function meshFileRetryHoldExpired(record: MeshFileRetryRecord, now: number): boolean {
  return record.inFlight && record.startedAt > 0 && now - record.startedAt >= MESH_FILE_TRANSFER_HOLD_MS;
}

export function meshFileRetryReset(): MeshFileRetryRecord {
  return createMeshFileRetryRecord();
}
