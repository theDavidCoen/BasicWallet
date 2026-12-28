/** Build mesh Pay-in-Chat envelopes and round-trip them through the frozen parser. */

import { parseChatEnvelope } from "../chat/chatEnvelope";
import {
  CHAT_ENVELOPE_V,
  PAY_REQUEST_TTL_MS,
  newChatId,
  type ChatAsset,
  type ChatEnvelope,
  type PayRequestEnvelope,
} from "../chat/types";

export function buildMeshPayEnvelope(envelope: ChatEnvelope): string {
  const raw = JSON.stringify(envelope);
  const parsed = parseChatEnvelope(raw);
  if (!parsed) throw new Error("Mesh pay envelope did not round-trip.");
  return JSON.stringify(parsed);
}

export function buildMeshPayRequest(opts: {
  amountSats: number;
  asset: ChatAsset;
  memo?: string;
  preferredReceive?: string | null;
  lightningInvoice?: string | null;
  nowMs?: number;
}): { envelope: PayRequestEnvelope; wire: string } {
  const now = opts.nowMs ?? Date.now();
  const envelope: PayRequestEnvelope = {
    v: CHAT_ENVELOPE_V,
    type: "basic.wallet.chat.pay_request",
    requestId: newChatId("req"),
    amountSats: opts.amountSats,
    asset: opts.asset,
    expiresAt: now + PAY_REQUEST_TTL_MS,
    sentAt: now,
    ...(opts.memo ? { memo: opts.memo } : {}),
    ...(opts.preferredReceive
      ? { preferredReceive: { kind: "ark" as const, value: opts.preferredReceive } }
      : {}),
    ...(opts.lightningInvoice ? { lightningInvoice: opts.lightningInvoice } : {}),
  };
  return { envelope, wire: buildMeshPayEnvelope(envelope) };
}
