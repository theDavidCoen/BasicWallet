/** Human-readable mesh DM previews. Pay-in-Chat JSON never leaks into the inbox. */

import { meshFavoriteDisplayToken } from "./meshFavoriteControl";

export type MeshDmPreviewLabels = {
  payRequest: string;
  payDecline: string;
  payment: string;
  file: string;
  favoriteAdded?: string;
  favoriteRemoved?: string;
  favoriteName?: string;
};

const DEFAULT_LABELS: MeshDmPreviewLabels = {
  payRequest: "Payment request",
  payDecline: "Payment declined",
  payment: "Payment",
  file: "File",
};

function envelopeType(raw: string): string | null {
  const text = raw.trimStart();
  if (!text.startsWith("{") || !text.includes("basic.wallet.chat.")) return null;
  if (text.includes("basic.wallet.chat.pay_request") && !text.includes("pay_request_reply")) {
    return "pay_request";
  }
  if (text.includes("basic.wallet.chat.pay_decline")) return "pay_decline";
  if (text.includes("basic.wallet.chat.payment_receipt")) return "payment_receipt";
  if (text.includes("basic.wallet.chat.pay_request_reply")) return "pay_reply";
  return "envelope";
}

export function meshDmPreviewText(
  body: string | null | undefined,
  labels: MeshDmPreviewLabels = DEFAULT_LABELS,
  kind?: string | null,
): string {
  const raw = body ?? "";
  const favorite = meshFavoriteDisplayToken(raw, kind);
  if (favorite === "favorite:1") {
    return (labels.favoriteAdded ?? "%{name} added you to favorites").replace("%{name}", labels.favoriteName ?? "");
  }
  if (favorite === "favorite:0") {
    return (labels.favoriteRemoved ?? "%{name} removed you from favorites").replace("%{name}", labels.favoriteName ?? "");
  }
  if (kind === "file") return raw.trim() || labels.file;
  const type = envelopeType(raw);
  if (type === "pay_request") return labels.payRequest;
  if (type === "pay_decline") return labels.payDecline;
  if (type === "payment_receipt" || type === "pay_reply") return labels.payment;
  if (type === "envelope") return labels.payment;
  return raw;
}
