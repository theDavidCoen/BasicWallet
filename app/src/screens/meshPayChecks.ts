/** Mesh-local Pay-in-Chat authorization. Parser success is not payment authorization. */

const DEFAULT_MIN_VTXO_SATS = 330;

export type MeshPayCheckResult = { ok: true } | { ok: false; reason: string };

export function duplicateInboundRequest(
  existingRequestIds: readonly string[],
  requestId: string,
): boolean {
  return existingRequestIds.includes(requestId);
}

export function payRequestExpired(expiresAt: number, nowMs: number): boolean {
  return expiresAt < nowMs;
}

export function relatedRequestPresent(
  localRequestIds: readonly string[],
  requestId: string | undefined,
): boolean {
  return !!requestId && localRequestIds.includes(requestId);
}

export function lightningReceiptAmountMatches(requestAmount: number, receiptAmount: number): boolean {
  return receiptAmount === requestAmount;
}

export function arkadeReceiptMarksPaid(
  requestAmount: number,
  receiptAmount: number,
  dust: number = DEFAULT_MIN_VTXO_SATS,
): boolean {
  if (!(receiptAmount >= requestAmount)) return false;
  return receiptAmount <= requestAmount + dust - 1;
}

export function bolt11AmountMatchesRequest(
  invoiceAmt: number | null,
  requestAmount: number,
): boolean {
  if (invoiceAmt == null) return true;
  return invoiceAmt === requestAmount;
}

export function secondSettleRefused(existingPaymentId: string | null | undefined): boolean {
  return !!existingPaymentId;
}

export type MeshPayDest = {
  kind?: string;
  value?: string;
  lightningInvoice?: string;
} | null;

export function meshPayDestinationFromJson(payToJson: string | null | undefined): MeshPayDest {
  if (!payToJson) return null;
  try {
    const parsed = JSON.parse(payToJson) as {
      kind?: string;
      value?: string;
      lightningInvoice?: string;
    };
    if ((parsed.kind === "ark" || parsed.kind === "bolt11" || parsed.kind === "lnurl") && parsed.value) {
      return {
        kind: parsed.kind,
        value: parsed.value,
        lightningInvoice: parsed.lightningInvoice,
      };
    }
    if (parsed.lightningInvoice) {
      return { kind: "bolt11", value: parsed.lightningInvoice, lightningInvoice: parsed.lightningInvoice };
    }
  } catch {
    return null;
  }
  return null;
}

/** Ark preferredReceive stays the pay path whenever a usable ark address is present. */
export function meshPayUsesLightningRail(dest: MeshPayDest | undefined): boolean {
  if (!dest) return false;
  const arkAddress = dest.kind === "ark" && typeof dest.value === "string" && dest.value.trim().length > 0;
  if (arkAddress) return false;
  if (dest.kind === "bolt11" || dest.kind === "lnurl") return true;
  return typeof dest.lightningInvoice === "string" && dest.lightningInvoice.trim().length > 0;
}

export function meshOverCapTempMayDelete(opts: { reason: string; compressReading: boolean }): boolean {
  if (opts.compressReading) return false;
  return (
    opts.reason === "cancel" ||
    opts.reason === "compress_success" ||
    opts.reason === "new_pick" ||
    opts.reason === "unmount"
  );
}

export function checkInboundPayEnvelope(opts: {
  type: string;
  requestId?: string;
  relatedRequestId?: string;
  expiresAt?: number;
  amountSats?: number;
  rail?: string;
  nowMs: number;
  localRequestIds: readonly string[];
  requestAmountSats?: number;
  dust?: number;
}): MeshPayCheckResult {
  if (opts.type === "basic.wallet.chat.pay_request") {
    if (!opts.requestId) return { ok: false, reason: "missing_request" };
    if (duplicateInboundRequest(opts.localRequestIds, opts.requestId)) {
      return { ok: false, reason: "duplicate" };
    }
    return { ok: true };
  }
  const related = opts.relatedRequestId ?? opts.requestId;
  if (
    opts.type === "basic.wallet.chat.pay_request_reply" ||
    opts.type === "basic.wallet.chat.pay_decline" ||
    opts.type === "basic.wallet.chat.payment_receipt"
  ) {
    if (!relatedRequestPresent(opts.localRequestIds, related)) {
      return { ok: false, reason: "unmatched" };
    }
  }
  if (opts.type === "basic.wallet.chat.payment_receipt") {
    const requestAmount = opts.requestAmountSats ?? 0;
    const receiptAmount = opts.amountSats ?? 0;
    if (opts.rail === "lightning") {
      if (!lightningReceiptAmountMatches(requestAmount, receiptAmount)) {
        return { ok: false, reason: "ln_amount" };
      }
    } else if (!arkadeReceiptMarksPaid(requestAmount, receiptAmount, opts.dust ?? DEFAULT_MIN_VTXO_SATS)) {
      return { ok: false, reason: "ark_amount" };
    }
  }
  return { ok: true };
}
