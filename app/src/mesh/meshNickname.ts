/** Dedicated mesh nickname. Never wallet label, npub, or device name. */

const OLD_DEFAULT = /^mesh-([0-9a-f]{4})$/i;

export function migrateExactMeshNickname(saved: string | null | undefined): string | null {
  const value = saved?.trim() ?? "";
  const match = OLD_DEFAULT.exec(value);
  if (!match) return null;
  return `mesh_${match[1]}`;
}

export function defaultMeshNickname(
  saved: string | null | undefined,
  displayName: string | null | undefined,
  peerIdHex: string,
): string {
  const persisted = saved?.trim() ?? "";
  if (persisted) return migrateExactMeshNickname(persisted) ?? persisted;
  const nostr = displayName?.trim() ?? "";
  if (nostr) return nostr;
  const short = (peerIdHex || "0000").slice(0, 4).toLowerCase();
  return `mesh_${short}`;
}

export function nicknameByteLength(nickname: string): number {
  return new TextEncoder().encode(nickname).length;
}
