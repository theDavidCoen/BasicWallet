/** Flush send for a persisted mesh file. Node-safe. */

import {
  awaitMeshFileSettleOrFail,
  onMeshFileTerminalUnbound,
  type MeshFileOutboundPorts,
} from "./meshFileOutbound";
import { logMeshFileFail } from "./meshFileLog";
import { meshFileRetryReset } from "./meshFileRetry";
import {
  updateMeshFileRowSerialized,
  writeMeshFileRowPendingUnlessTerminal,
} from "./meshFileRowWrite";
import { meshFileFailReasonTerminal } from "./meshFileReceiptBind";

export async function handleMeshFlushFileSendFailure(
  ports: MeshFileOutboundPorts,
  input: {
    peerIdHex: string;
    wireId: string;
    error: unknown;
    noteSendFailed: (peerIdHex: string, wireId: string) => boolean;
  },
): Promise<void> {
  const peer = input.peerIdHex.trim().toLowerCase();
  const id = `${peer}:${input.wireId}`;
  if (!(await awaitMeshFileSettleOrFail(ports, peer, input.wireId))) return;
  const row = await ports.getRow(peer, input.wireId);
  if (row?.status === "failed" || row?.status === "delivered" || meshFileFailReasonTerminal(row?.fail_reason)) {
    return;
  }
  const code =
    input.error && typeof input.error === "object" && "code" in input.error
      ? String((input.error as { code?: unknown }).code ?? "")
      : "";
  if (code === "FRAGMENT_BUDGET" || code === "FILE_CAP") {
    ports.setRetryRecord(id, { ...meshFileRetryReset(), attempts: 6, exhausted: true, inFlight: false });
    await updateMeshFileRowSerialized(ports, id, { status: "failed", fail_reason: code });
    logMeshFileFail(code === "FILE_CAP" ? "cap" : "fragment_budget");
    await onMeshFileTerminalUnbound(ports, peer, input.wireId);
    return;
  }
  const exhausted = input.noteSendFailed(peer, input.wireId);
  if (exhausted) {
    await updateMeshFileRowSerialized(ports, id, { status: "failed" });
    logMeshFileFail("retry_exhausted");
    await onMeshFileTerminalUnbound(ports, peer, input.wireId);
    return;
  }
  await writeMeshFileRowPendingUnlessTerminal(ports, peer, input.wireId);
  logMeshFileFail("retry");
}

export async function sendMeshFlushPrivateFile(
  sendPrivateFile: (
    peerIdHex: string,
    messageId: string,
    path: string,
    fileName: string,
    mime: string,
    plaintextConsent: boolean,
    basicPeer: boolean,
  ) => Promise<{ transferId: string }>,
  input: {
    peerIdHex: string;
    messageId: string;
    path: string;
    fileName: string;
    mime: string;
    plaintextConsent: boolean;
  },
): Promise<{ transferId: string }> {
  return sendPrivateFile(
    input.peerIdHex,
    input.messageId,
    input.path,
    input.fileName,
    input.mime,
    input.plaintextConsent,
    false,
  );
}
