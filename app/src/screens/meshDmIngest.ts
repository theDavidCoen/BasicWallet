/** Classify inbound mesh DM text. Envelope parse stays outside app/src/mesh. */

import { isChatEnvelopeJson, parseChatEnvelope } from "../chat/chatEnvelope";
import { DEFAULT_MIN_VTXO_SATS, readMinVtxoSats } from "../wallet/arkMultiSend";
import { getOpenWallet } from "../wallet/hdWallet";
import {
  findMeshDmByRequestId,
  listMeshDmMessages,
  updateMeshDmMessage,
} from "../mesh/meshDmStore";
import { checkInboundPayEnvelope, payRequestExpired } from "./meshPayChecks";
import { evaluateMeshPayGate } from "./meshPayEligibility";
import { getMeshRuntimeSnapshot } from "../mesh/meshRuntime";

async function inboundDustSats(): Promise<number> {
  const wallet = getOpenWallet();
  if (!wallet) return DEFAULT_MIN_VTXO_SATS;
  try {
    return await readMinVtxoSats(wallet);
  } catch {
    return DEFAULT_MIN_VTXO_SATS;
  }
}

export async function classifyInboundMeshDmText(
  peerIdHex: string,
  messageId: string,
  text: string,
): Promise<void> {
  if (!isChatEnvelopeJson(text)) return;
  const parsed = parseChatEnvelope(text);
  if (!parsed) return;
  const snap = getMeshRuntimeSnapshot();
  const peer = snap.peers.find((row) => row.peerIdHex.toLowerCase() === peerIdHex.toLowerCase());
  const gate = await evaluateMeshPayGate(peerIdHex, peer?.npubHex ?? null);
  if (!gate.eligible) return;
  const rows = await listMeshDmMessages(peerIdHex);
  const localRequestIds = rows
    .filter((row) => row.kind === "pay" && row.request_id)
    .map((row) => row.request_id as string);
  const relatedId =
    parsed.type === "basic.wallet.chat.payment_receipt"
      ? parsed.relatedRequestId
      : "requestId" in parsed
        ? parsed.requestId
        : undefined;
  const requestRow = relatedId ? await findMeshDmByRequestId(peerIdHex, relatedId) : null;
  const checked = checkInboundPayEnvelope({
    type: parsed.type,
    requestId: "requestId" in parsed ? parsed.requestId : undefined,
    relatedRequestId: parsed.type === "basic.wallet.chat.payment_receipt" ? parsed.relatedRequestId : undefined,
    expiresAt: parsed.type === "basic.wallet.chat.pay_request" ? parsed.expiresAt : undefined,
    amountSats: "amountSats" in parsed ? parsed.amountSats : undefined,
    rail: parsed.type === "basic.wallet.chat.payment_receipt" ? parsed.rail : undefined,
    nowMs: Date.now(),
    localRequestIds,
    requestAmountSats: requestRow?.amount_sats ?? undefined,
    dust: await inboundDustSats(),
  });
  if (!checked.ok) return;
  const id = `${peerIdHex}:${messageId}`;
  if (parsed.type === "basic.wallet.chat.pay_request") {
    const expired = payRequestExpired(parsed.expiresAt, Date.now());
    await updateMeshDmMessage(id, {
      kind: "pay",
      status: expired ? "expired" : "pending",
      request_id: parsed.requestId,
      amount_sats: parsed.amountSats,
      asset: parsed.asset,
      pay_to_json: parsed.preferredReceive
        ? JSON.stringify({
            ...parsed.preferredReceive,
            ...(parsed.lightningInvoice ? { lightningInvoice: parsed.lightningInvoice } : {}),
          })
        : parsed.lightningInvoice
          ? JSON.stringify({ kind: "bolt11", value: parsed.lightningInvoice })
          : null,
    });
    return;
  }
  if (parsed.type === "basic.wallet.chat.pay_request_reply") {
    await updateMeshDmMessage(id, {
      kind: "pay",
      status: "reply",
      request_id: parsed.requestId,
      pay_to_json: JSON.stringify(parsed.payTo),
    });
    return;
  }
  if (parsed.type === "basic.wallet.chat.pay_decline" && requestRow) {
    await updateMeshDmMessage(requestRow.id, { status: "declined" });
    await updateMeshDmMessage(id, { kind: "pay", status: "declined", request_id: parsed.requestId });
    return;
  }
  if (parsed.type === "basic.wallet.chat.payment_receipt" && requestRow) {
    await updateMeshDmMessage(requestRow.id, {
      status: "paid",
      payment_id: parsed.paymentId,
      rail: parsed.rail,
    });
    await updateMeshDmMessage(id, {
      kind: "pay",
      status: "paid",
      request_id: parsed.relatedRequestId ?? null,
      payment_id: parsed.paymentId,
      amount_sats: parsed.amountSats,
      rail: parsed.rail,
    });
  }
}
