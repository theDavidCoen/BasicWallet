/** Apply native file-transfer events. Node-safe. */

import { onMeshFileTerminalUnbound, type MeshFileOutboundPorts } from "./meshFileOutbound";
import {
  trackMeshFileTerminalSettle,
  updateMeshFileRowSerialized,
} from "./meshFileRowWrite";
import {
  meshFileRetryNoteTransfer,
  meshFileRetryOnFailure,
  meshFileRetryReset,
  type MeshFileRetryRecord,
} from "./meshFileRetry";

export type MeshFileTransferEvent = {
  transferId?: string;
  peerIdHex?: string;
  status?: string;
  messageId?: string;
  reason?: string;
};

export type MeshFileTransferApplyResult =
  | { kind: "ignored" }
  | { kind: "sent"; peerIdHex: string; messageId: string }
  | { kind: "consent"; transferId: string; peerIdHex: string; messageId: string }
  | {
      kind: "failed";
      peerIdHex: string;
      messageId: string;
      reason: string | null;
      exhausted: boolean;
      terminal: boolean;
    };

function transferTarget(
  ev: MeshFileTransferEvent,
  transfers: Map<string, { peerIdHex: string; messageId: string }>,
): { peerIdHex: string; messageId: string } | undefined {
  const transferId = ev.transferId?.trim() ?? "";
  const known = transferId ? transfers.get(transferId) : undefined;
  if (known) return known;
  const peerIdHex = (ev.peerIdHex ?? "").trim().toLowerCase();
  const messageId = (ev.messageId ?? "").trim();
  if (!peerIdHex || !messageId) return undefined;
  if (transferId) transfers.set(transferId, { peerIdHex, messageId });
  return { peerIdHex, messageId };
}

export function noteMeshFileTransferId(
  transfers: Map<string, { peerIdHex: string; messageId: string }>,
  retry: Map<string, MeshFileRetryRecord>,
  transferId: string,
  peerIdHex: string,
  messageId: string,
  retryRecord: (rowId: string) => MeshFileRetryRecord,
): void {
  const id = transferId.trim();
  const peer = peerIdHex.trim().toLowerCase();
  if (!id || !peer || !messageId) return;
  transfers.set(id, { peerIdHex: peer, messageId });
  const rowId = `${peer}:${messageId}`;
  retry.set(rowId, meshFileRetryNoteTransfer(retryRecord(rowId), id));
}

export function applyMeshFileTransferEvent(
  ev: MeshFileTransferEvent,
  transfers: Map<string, { peerIdHex: string; messageId: string }>,
  retry: Map<string, MeshFileRetryRecord>,
  retryRecord: (rowId: string) => MeshFileRetryRecord,
  now: number,
  jitterUnit: number,
): MeshFileTransferApplyResult {
  if (ev.status === "failed") {
    const transferId = ev.transferId?.trim() ?? "";
    const known = transferTarget(ev, transfers);
    const reason = ev.reason ?? "";
    if (known && (reason === "FRAGMENT_BUDGET" || reason === "FILE_CAP")) {
      const rowId = `${known.peerIdHex}:${known.messageId}`;
      retry.set(rowId, { ...meshFileRetryReset(), attempts: 6, exhausted: true, inFlight: false });
      return {
        kind: "failed",
        peerIdHex: known.peerIdHex,
        messageId: known.messageId,
        reason,
        exhausted: true,
        terminal: true,
      };
    }
    if (!known) return { kind: "ignored" };
    const rowId = `${known.peerIdHex}:${known.messageId}`;
    const result = meshFileRetryOnFailure(retryRecord(rowId), transferId, now, jitterUnit);
    if (!result.accepted) return { kind: "ignored" };
    retry.set(rowId, result.record);
    return {
      kind: "failed",
      peerIdHex: known.peerIdHex,
      messageId: known.messageId,
      reason: reason || null,
      exhausted: result.record.exhausted,
      terminal: result.record.exhausted,
    };
  }
  if (ev.status === "NEED_PLAINTEXT_CONSENT" && ev.transferId) {
    return {
      kind: "consent",
      transferId: ev.transferId,
      peerIdHex: ev.peerIdHex ?? "",
      messageId: ev.messageId ?? "",
    };
  }
  const known = transferTarget(ev, transfers);
  const peerIdHex = (ev.peerIdHex ?? known?.peerIdHex ?? "").trim().toLowerCase();
  const messageId = ev.messageId ?? known?.messageId ?? "";
  if (messageId && peerIdHex && ev.status === "sent") {
    return { kind: "sent", peerIdHex, messageId };
  }
  return { kind: "ignored" };
}

export async function settleMeshFileTransferEvent(
  ev: MeshFileTransferEvent,
  transfers: Map<string, { peerIdHex: string; messageId: string }>,
  retry: Map<string, MeshFileRetryRecord>,
  retryRecord: (rowId: string) => MeshFileRetryRecord,
  ports: MeshFileOutboundPorts,
  now: number,
  jitterUnit: number,
): Promise<MeshFileTransferApplyResult> {
  const applied = applyMeshFileTransferEvent(ev, transfers, retry, retryRecord, now, jitterUnit);
  if (applied.kind !== "failed") return applied;
  const id = `${applied.peerIdHex}:${applied.messageId}`;
  const work = (async () => {
    if (applied.terminal && (applied.reason === "FRAGMENT_BUDGET" || applied.reason === "FILE_CAP")) {
      await updateMeshFileRowSerialized(ports, id, { status: "failed", fail_reason: applied.reason });
      await onMeshFileTerminalUnbound(ports, applied.peerIdHex, applied.messageId);
      return applied;
    }
    await updateMeshFileRowSerialized(ports, id, { status: applied.exhausted ? "failed" : "pending" });
    if (applied.exhausted) {
      await onMeshFileTerminalUnbound(ports, applied.peerIdHex, applied.messageId);
    }
    return applied;
  })();
  if (applied.terminal) trackMeshFileTerminalSettle(id, work);
  return work;
}
