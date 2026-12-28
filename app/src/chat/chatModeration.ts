/**
 * Pure chat-moderation helpers. No Expo, sqlite, or store imports.
 */

export const HEX64_RE = /^[0-9a-f]{64}$/;

export type PaymentRecordFields = {
  kind?: string | null;
  requestId?: string | null;
  paymentId?: string | null;
  payToJson?: string | null;
  request_id?: string | null;
  payment_id?: string | null;
  pay_to_json?: string | null;
};

function nonEmpty(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/** Q17: payment, request, or any row that carries request/payment/pay-to ids. */
export function isPaymentRecord(row: PaymentRecordFields): boolean {
  const kind = row.kind ?? "";
  if (kind === "payment" || kind === "request") return true;
  if (nonEmpty(row.requestId) || nonEmpty(row.request_id)) return true;
  if (nonEmpty(row.paymentId) || nonEmpty(row.payment_id)) return true;
  if (nonEmpty(row.payToJson) || nonEmpty(row.pay_to_json)) return true;
  return false;
}

/** Single-message delete is allowed only for text, file, and ordinary system rows. */
export function isDeletableChatMessage(row: PaymentRecordFields): boolean {
  const kind = row.kind ?? "";
  if (kind !== "text" && kind !== "file" && kind !== "system") return false;
  return !isPaymentRecord(row);
}

export function normalizePubkeyHex(value: string | null | undefined): string | null {
  const hex = (value ?? "").trim().toLowerCase();
  return HEX64_RE.test(hex) ? hex : null;
}

export function isBlockableMeshPeerId(
  peerIdHex: string | null | undefined,
  localPeerIdHex?: string | null,
): boolean {
  const id = (peerIdHex ?? "").trim().toLowerCase();
  if (!id) return false;
  if (id === "local") return false;
  const local = (localPeerIdHex ?? "").trim().toLowerCase();
  if (local && id === local) return false;
  return true;
}

export function shortMeshPeerId(peerIdHex: string): string {
  const id = peerIdHex.trim().toLowerCase();
  if (id.length <= 12) return id;
  return `${id.slice(0, 6)}…${id.slice(-4)}`;
}

const PAYMENT_ENVELOPE_TYPES = new Set([
  "basic.wallet.chat.pay_request",
  "basic.wallet.chat.pay_request_reply",
  "basic.wallet.chat.pay_decline",
  "basic.wallet.chat.payment_receipt",
]);

export type OutboxPayloadClass = "text_or_file" | "payment" | "unknown";

function envelopeTypeFromContent(content: string): string | null {
  const trimmed = content.trim();
  if (!trimmed.startsWith("{")) return "text";
  try {
    const parsed = JSON.parse(trimmed) as { type?: unknown };
    return typeof parsed.type === "string" ? parsed.type : "text";
  } catch {
    return "text";
  }
}

/** Classify a chat_outbox payload as text/file versus a payment envelope. */
export function classifyOutboxPayload(payloadJson: string): OutboxPayloadClass {
  try {
    const parsed = JSON.parse(payloadJson) as {
      v?: unknown;
      format?: unknown;
      content?: unknown;
      type?: unknown;
    };
    if (parsed && parsed.v === 1 && typeof parsed.content === "string") {
      if (parsed.format === "bitchat1" || parsed.format === "plaintext") {
        return "text_or_file";
      }
      const type = envelopeTypeFromContent(parsed.content);
      if (type && PAYMENT_ENVELOPE_TYPES.has(type)) return "payment";
      return "text_or_file";
    }
    if (typeof parsed?.type === "string") {
      if (PAYMENT_ENVELOPE_TYPES.has(parsed.type)) return "payment";
      if (parsed.type === "basic.wallet.chat.text") return "text_or_file";
    }
  } catch {
    return "unknown";
  }
  return "unknown";
}

export function isPaymentEnvelopeType(type: string | null | undefined): boolean {
  return typeof type === "string" && PAYMENT_ENVELOPE_TYPES.has(type);
}

/** Hide payment, request, reply, and decline cards while a sender is blocked. */
export function isHiddenWhileBlocked(row: PaymentRecordFields): boolean {
  return isPaymentRecord(row);
}

export function filterBlockedThreadMessages<T extends PaymentRecordFields>(
  rows: T[],
  blocked: boolean,
): T[] {
  if (!blocked) return rows;
  return rows.filter((row) => !isHiddenWhileBlocked(row));
}

export function shouldOfferMessageDelete(row: PaymentRecordFields): boolean {
  return isDeletableChatMessage(row);
}

export type ContactShareOfferLike = {
  id: string;
  fromPubkey: string;
  rumorPubkey?: string | null;
};

/**
 * Confirmed Block dismiss rules.
 * New offers match rumor pubkey only. Legacy rows without rumorPubkey match fromPubkey.
 */
export function shouldDismissContactShareOffer(
  offer: ContactShareOfferLike,
  blockedPubkey: string,
): boolean {
  const blocked = normalizePubkeyHex(blockedPubkey);
  if (!blocked) return false;
  const rumor = normalizePubkeyHex(offer.rumorPubkey ?? null);
  if (rumor) return rumor === blocked;
  const from = normalizePubkeyHex(offer.fromPubkey);
  return from === blocked;
}

/** isOffer-compatible: rumorPubkey is optional so update-install rows still load. */
export function isContactShareOfferShape(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const x = value as {
    id?: unknown;
    receivedAt?: unknown;
    fromPubkey?: unknown;
    fromNpub?: unknown;
    contact?: unknown;
    rumorPubkey?: unknown;
  };
  if (typeof x.id !== "string") return false;
  if (typeof x.receivedAt !== "number") return false;
  if (typeof x.fromPubkey !== "string") return false;
  if (typeof x.fromNpub !== "string") return false;
  if (!x.contact || typeof x.contact !== "object") return false;
  if (typeof (x.contact as { name?: unknown }).name !== "string") return false;
  if (x.rumorPubkey != null && typeof x.rumorPubkey !== "string") return false;
  return true;
}
