/** Decline an inbound mesh Pay-in-Chat request and mark the local row. */

import { updateMeshDmMessage, findMeshDmByRequestId } from "../mesh/meshDmStore";
import { notifyMeshDm } from "../mesh/meshDmRuntime";
import { meshLockLatch } from "../mesh/meshLockLatch";
import { getMeshRuntimeSnapshot } from "../mesh/meshRuntime";
import { buildMeshPayEnvelope } from "./meshPayEnvelope";
import { sendMeshDmText } from "./meshDmSend";
import { evaluateMeshPayGate } from "./meshPayEligibility";

export async function declineMeshPayRequest(opts: {
  peerIdHex: string;
  requestId: string;
  npubHex?: string | null;
}): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!meshLockLatch.isUnlocked()) return { ok: false, message: "Unlock the app to continue." };
  const peerIdHex = opts.peerIdHex.trim().toLowerCase();
  const snap = getMeshRuntimeSnapshot();
  const peer = snap.peers.find((row) => row.peerIdHex.toLowerCase() === peerIdHex);
  const gate = await evaluateMeshPayGate(peerIdHex, opts.npubHex ?? peer?.npubHex ?? null);
  if (!gate.eligible) return { ok: false, message: "Pay in Chat works with Basic contacts only." };
  const row = await findMeshDmByRequestId(peerIdHex, opts.requestId);
  if (!row) return { ok: false, message: "Payment request is missing." };
  if (row.status === "paid" || row.status === "declined" || row.status === "expired") {
    return { ok: false, message: "This request cannot be declined." };
  }
  const wire = buildMeshPayEnvelope({
    v: 1,
    type: "basic.wallet.chat.pay_decline",
    requestId: opts.requestId,
    sentAt: Date.now(),
  });
  const sent = await sendMeshDmText(peerIdHex, wire, "pay", opts.npubHex ?? peer?.npubHex ?? null);
  if (!sent.ok) return sent;
  await updateMeshDmMessage(row.id, { status: "declined" });
  await updateMeshDmMessage(`${peerIdHex}:${sent.messageId}`, {
    kind: "pay",
    status: "declined",
    request_id: opts.requestId,
  });
  notifyMeshDm();
  return { ok: true };
}
