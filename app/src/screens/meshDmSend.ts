/** Outbound mesh DM text and files. Payment JSON is sent only after the Basic gate. */

import { meshNativeModule } from "../mesh/meshNative";
import { markMeshFileSendStarted, noteMeshFileSendFailed, noteMeshFileTransfer, notifyMeshDm } from "../mesh/meshDmRuntime";
import { logMeshFileFail, meshFileFailCode } from "../mesh/meshFileLog";
import {
  insertMeshDmMessage,
  insertMeshMedia,
  meshDmBaseId,
  meshDmPartIndex,
  updateMeshDmMessage,
} from "../mesh/meshDmStore";
import { meshMessageIdOk, meshPeerIdOk, sanitizeChatFileName, sanitizeChatMime } from "../mesh/meshFileSanitize";
import { meshLegacySplitPartCount } from "../mesh/meshDmSplit";
import { getMeshRuntimeSnapshot } from "../mesh/meshRuntime";
import { evaluateMeshPayGate } from "./meshPayEligibility";
import { isChatEnvelopeJson } from "../chat/chatEnvelope";

function meshPeerSendsExtendedDm(peerIdHex: string, npubHex: string | null): boolean {
  if ((npubHex ?? "").trim()) return true;
  const peer = getMeshRuntimeSnapshot().peers.find((row) => row.peerIdHex === peerIdHex);
  return !!peer && (peer.badge === "sonar" || !!(peer.npubHex ?? "").trim());
}

export function newMeshMessageId(): string {
  return `m${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
}

export async function sendMeshDmText(
  peerIdHex: string,
  text: string,
  kind: "text" | "pay" = "text",
  npubHex: string | null = null,
): Promise<{ ok: true; messageId: string } | { ok: false; message: string }> {
  const peer = peerIdHex.trim().toLowerCase();
  if (!meshPeerIdOk(peer)) return { ok: false, message: "Invalid peer." };
  if ([...text].length > 2000 && kind === "text") return { ok: false, message: "too_long" };
  if (kind === "pay" || isChatEnvelopeJson(text)) {
    const gate = await evaluateMeshPayGate(peer, npubHex);
    if (!gate.eligible) return { ok: false, message: "Pay in Chat works with Basic contacts only." };
  }
  const messageId = newMeshMessageId();
  if (!meshMessageIdOk(messageId)) return { ok: false, message: "Invalid message id." };
  await insertMeshDmMessage({
    id: `${peer}:${messageId}`,
    peer_id_hex: peer,
    wire_id: messageId,
    base_id: meshDmBaseId(messageId),
    part_index: meshDmPartIndex(messageId),
    kind,
    direction: "out",
    body: text,
    status: "pending",
    timestamp_ms: Date.now(),
    request_id: null,
    payment_id: null,
    amount_sats: null,
    asset: null,
    pay_to_json: null,
    rail: null,
    split_part_count: meshPeerSendsExtendedDm(peer, npubHex) ? 1 : meshLegacySplitPartCount(text),
  });
  notifyMeshDm();
  const mod = meshNativeModule();
  if (!mod?.sendPrivateText) {
    return { ok: false, message: "Mesh native module is unavailable." };
  }
  try {
    const result = await mod.sendPrivateText(peer, messageId, text, 0);
    await updateMeshDmMessage(`${peer}:${messageId}`, {
      status: result.status === "sent" ? "sent" : "pending",
    });
    notifyMeshDm();
    return { ok: true, messageId };
  } catch (e) {
    await updateMeshDmMessage(`${peer}:${messageId}`, { status: "pending" });
    notifyMeshDm();
    return { ok: false, message: e instanceof Error ? e.message : "Send failed." };
  }
}

export async function sendMeshDmFile(opts: {
  peerIdHex: string;
  messageId: string;
  path: string;
  fileName: string;
  mime: string;
  size: number;
  plaintextConsent: boolean;
}): Promise<{ ok: true; transferId: string; messageId: string } | { ok: false; message: string }> {
  const peer = opts.peerIdHex.trim().toLowerCase();
  const messageId = opts.messageId;
  if (!meshPeerIdOk(peer) || !meshMessageIdOk(messageId)) {
    logMeshFileFail("bad_id");
    return { ok: false, message: "Invalid message id." };
  }
  const fileName = sanitizeChatFileName(opts.fileName);
  const mime = sanitizeChatMime(opts.mime);
  const mod = meshNativeModule();
  if (!mod?.sendPrivateFile) {
    logMeshFileFail("unavailable");
    return { ok: false, message: "Mesh native module is unavailable." };
  }
  await insertMeshDmMessage({
    id: `${peer}:${messageId}`,
    peer_id_hex: peer,
    wire_id: messageId,
    base_id: messageId,
    part_index: 1,
    kind: "file",
    direction: "out",
    body: fileName,
    status: "sending",
    timestamp_ms: Date.now(),
    request_id: null,
    payment_id: null,
    amount_sats: null,
    asset: null,
    pay_to_json: null,
    rail: null,
    split_part_count: 1,
  });
  await insertMeshMedia({
    message_id: messageId,
    peer_id_hex: peer,
    path: opts.path,
    file_name: fileName,
    mime,
    size: opts.size,
    sha256_hex: null,
    direction: "out",
  });
  notifyMeshDm();
  markMeshFileSendStarted(peer, messageId);
  try {
    const basicPeer = false;
    const result = await mod.sendPrivateFile(
      peer,
      messageId,
      opts.path,
      fileName,
      mime,
      opts.plaintextConsent,
      basicPeer,
    );
    if (result.transferId) noteMeshFileTransfer(result.transferId, peer, messageId);
    return { ok: true, transferId: result.transferId, messageId };
  } catch (e) {
    const code = meshFileFailCode(e);
    const raw =
      e && typeof e === "object" && "code" in e ? String((e as { code?: unknown }).code ?? "") : "";
    if (raw === "FRAGMENT_BUDGET" || raw === "FILE_CAP") {
      await updateMeshDmMessage(`${peer}:${messageId}`, { status: "failed", fail_reason: raw });
      logMeshFileFail(raw === "FILE_CAP" ? "cap" : "fragment_budget");
      notifyMeshDm();
      return { ok: false, message: raw };
    }
    const exhausted = noteMeshFileSendFailed(peer, messageId);
    await updateMeshDmMessage(`${peer}:${messageId}`, { status: exhausted ? "failed" : "pending" });
    logMeshFileFail(code);
    notifyMeshDm();
    return { ok: false, message: e instanceof Error ? e.message : "File send failed." };
  }
}
