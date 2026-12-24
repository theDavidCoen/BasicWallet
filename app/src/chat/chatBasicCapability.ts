/**
 * Kind 0 Basic Pay in Chat capability marker. No relay I/O.
 */

export const BASIC_WALLET_CAPABILITY_KEY = "basic_wallet";
export const BASIC_WALLET_CAPABILITY_VALUE = "pay-in-chat-v1";

export function profileHasBasicPayCapability(content: string): boolean {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    return parsed[BASIC_WALLET_CAPABILITY_KEY] === BASIC_WALLET_CAPABILITY_VALUE;
  } catch {
    return false;
  }
}

export function kind0EventPinsBasicPeer(
  event: {
    kind: number;
    pubkey: string;
    content: string;
    signatureOk: boolean;
  },
  peerPubkey: string,
): boolean {
  if (event.kind !== 0) return false;
  if (event.signatureOk !== true) return false;
  if (event.pubkey.trim().toLowerCase() !== peerPubkey.trim().toLowerCase()) {
    return false;
  }
  return profileHasBasicPayCapability(event.content);
}
