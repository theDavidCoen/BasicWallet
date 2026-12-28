/** Human-readable Pay-in-Chat lines. Raw envelope JSON never belongs in a bubble. */

export type MeshPayEnvelopeLike = {
  type?: string;
  amountSats?: number;
};

export type MeshPayEnvelopeLabels = {
  request: string;
  declined: string;
  sent: string;
  payment?: string;
};

export function meshPayEnvelopeDisplay(
  parsed: MeshPayEnvelopeLike | null | undefined,
  labels: MeshPayEnvelopeLabels & { payment: string },
): string {
  if (!parsed) return labels.payment;
  return meshPayEnvelopeLine(parsed, labels);
}

export function meshPayEnvelopeLine(
  parsed: MeshPayEnvelopeLike | null | undefined,
  labels: MeshPayEnvelopeLabels,
): string {
  const type = parsed?.type ?? "";
  if (type === "basic.wallet.chat.pay_decline") return labels.declined;
  if (type === "basic.wallet.chat.payment_receipt" || type === "basic.wallet.chat.pay_request_reply") {
    const sats = typeof parsed?.amountSats === "number" ? parsed.amountSats : null;
    return sats != null ? `${labels.sent} · ${sats} sats` : labels.sent;
  }
  if (type === "basic.wallet.chat.pay_request") {
    const sats = typeof parsed?.amountSats === "number" ? parsed.amountSats : null;
    return sats != null ? `${labels.request} · ${sats} sats` : labels.request;
  }
  return labels.sent;
}
