/** Nickname for a mesh peer, with a short id fallback. */

export function meshPeerLabel(
  peerIdHex: string,
  liveNickname?: string | null,
  storedNickname?: string | null,
): string {
  const live = liveNickname?.trim() ?? "";
  if (live) return live;
  const stored = storedNickname?.trim() ?? "";
  if (stored) return stored;
  const id = peerIdHex.trim().toLowerCase();
  return id ? id.slice(0, 8) : "peer";
}
