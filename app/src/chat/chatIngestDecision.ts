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
 * Unverified block checks refuse ingest without marking the wrap seen.
 * Mark seen only after a confirmed, error-free, owner-scoped blocked read.
 */
export function decideInboundModeration(input: {
  ownerPresent: boolean;
  queryFailed: boolean;
  blocked: boolean;
  payment: boolean;
}): InboundModerationAction {
  const unverified = !input.ownerPresent || input.queryFailed;
  if (unverified) return { kind: "refuse_unseen" };
  if (input.blocked) {
    if (input.payment) return { kind: "store_payment_silent" };
    return { kind: "drop_blocked" };
  }
  return { kind: "allow", bumpUnread: true };
}
