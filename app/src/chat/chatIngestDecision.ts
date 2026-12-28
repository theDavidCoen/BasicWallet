/**
 * Node-safe inbound moderation decisions.
 * Production ingest and host checks share this helper.
 */

export type InboundModerationAction =
  | { kind: "allow"; bumpUnread: true }
  | { kind: "drop_blocked" }
  | { kind: "store_payment_silent" }
  | { kind: "refuse_unseen" };

export type InboundBlockState = {
  ownerPresent: boolean;
  queryFailed: boolean;
  blocked: boolean;
};

/**
 * Fail closed when the owner key is missing or the block query fails.
 * Ordinary wraps drop as blocked. Payment wraps refuse ingest without marking seen
 * when payment state cannot be stored safely.
 */
export function decideInboundModeration(input: {
  ownerPresent: boolean;
  queryFailed: boolean;
  blocked: boolean;
  payment: boolean;
}): InboundModerationAction {
  const unverified = !input.ownerPresent || input.queryFailed;
  if (unverified) {
    if (input.payment) return { kind: "refuse_unseen" };
    return { kind: "drop_blocked" };
  }
  if (input.blocked) {
    if (input.payment) return { kind: "store_payment_silent" };
    return { kind: "drop_blocked" };
  }
  return { kind: "allow", bumpUnread: true };
}
