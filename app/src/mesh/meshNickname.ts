/** Dedicated mesh nickname. Never wallet label, npub, or device name. */

export function defaultMeshNickname(
  saved: string | null | undefined,
  displayName: string | null | undefined,
  peerIdHex: string,
): string {
  const persisted = saved?.trim() ?? "";
  if (persisted) return persisted;
  const nostr = displayName?.trim() ?? "";
  if (nostr) return nostr;
  const short = (peerIdHex || "0000").slice(0, 4).toLowerCase();
  return `mesh-${short}`;
}

export function nicknameByteLength(nickname: string): number {
  return new TextEncoder().encode(nickname).length;
}
