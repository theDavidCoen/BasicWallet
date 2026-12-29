/** Session-drop handling for in-flight mesh file retries. Node-safe. */

import { meshFileRetryOnFailure, type MeshFileRetryRecord } from "./meshFileRetry";
import {
  onMeshFileTerminalUnbound,
  type MeshFileOutboundPorts,
} from "./meshFileOutbound";
import {
  awaitMeshFileTerminalSettle,
  trackMeshFileTerminalSettle,
  updateMeshFileRowSerialized,
  writeMeshFileRowPendingUnlessTerminal,
} from "./meshFileRowWrite";

export type MeshFileSessionDropResult = {
  rowId: string;
  peerIdHex: string;
  messageId: string;
  exhausted: boolean;
};

export function applyMeshFileSessionDrop(
  peerIdHex: string,
  retry: Map<string, MeshFileRetryRecord>,
  now: number,
  jitterUnit: number,
): MeshFileSessionDropResult[] {
  const peer = peerIdHex.trim().toLowerCase();
  const out: MeshFileSessionDropResult[] = [];
  for (const [rowId, record] of retry) {
    if (!rowId.startsWith(`${peer}:`) || !record.inFlight) continue;
    const holdId = record.transferId ?? `hold:${rowId}:${record.startedAt}`;
    const failed = meshFileRetryOnFailure(record, holdId, now, jitterUnit);
    if (!failed.accepted) continue;
    retry.set(rowId, failed.record);
    const splitAt = rowId.indexOf(":");
    if (splitAt <= 0) continue;
    out.push({
      rowId,
      peerIdHex: rowId.slice(0, splitAt),
      messageId: rowId.slice(splitAt + 1),
      exhausted: failed.record.exhausted,
    });
  }
  return out;
}

export async function settleMeshFileSessionDrop(
  peerIdHex: string,
  retry: Map<string, MeshFileRetryRecord>,
  ports: MeshFileOutboundPorts,
  now: number,
  jitterUnit: number,
): Promise<MeshFileSessionDropResult[]> {
  const dropped = applyMeshFileSessionDrop(peerIdHex, retry, now, jitterUnit);
  for (const failed of dropped) {
    const work = (async () => {
      if (failed.exhausted) {
        await updateMeshFileRowSerialized(ports, failed.rowId, { status: "failed" });
      } else {
        await awaitMeshFileTerminalSettle(failed.peerIdHex, failed.messageId);
        await writeMeshFileRowPendingUnlessTerminal(ports, failed.peerIdHex, failed.messageId);
      }
      if (failed.exhausted) {
        await onMeshFileTerminalUnbound(ports, failed.peerIdHex, failed.messageId);
      }
    })();
    if (failed.exhausted) trackMeshFileTerminalSettle(failed.rowId, work);
    await work;
  }
  return dropped;
}
