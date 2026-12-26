/**
 * Pure push-tap target decision. No Expo or store imports.
 */

export type PushResolveInput = {
  eventId: string;
  senderPubkey: string | null;
  senderBlocked: boolean;
  messageContactId: string | null;
  messageContactBlocked: boolean;
  unreadContactIds: string[];
};

export type PushResolveTarget =
  | { kind: "blocked_senders" }
  | { kind: "thread"; contactId: string }
  | { kind: "hub" };

export function resolvePushTarget(input: PushResolveInput): PushResolveTarget {
  if (input.senderBlocked) {
    return { kind: "blocked_senders" };
  }
  if (input.messageContactId && input.messageContactBlocked) {
    return { kind: "blocked_senders" };
  }
  if (input.messageContactId) {
    return { kind: "thread", contactId: input.messageContactId };
  }
  // Single-unread fallback only when the sender cannot be resolved.
  if (!input.senderPubkey && input.unreadContactIds.length === 1) {
    const contactId = input.unreadContactIds[0];
    if (contactId) return { kind: "thread", contactId };
  }
  return { kind: "hub" };
}
