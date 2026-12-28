/**
 * Union of mesh-blocked peer ids and mesh peers whose linked npub is Nostr-blocked.
 * Node-safe helper stays free of Expo imports. The push path loads stores lazily.
 */

export type MeshNpubLinkRef = {
  peerIdHex: string;
  npubHex: string;
};

export function unionMeshAndNostrBlocks(
  meshPeerIds: readonly string[],
  links: readonly MeshNpubLinkRef[],
  nostrBlocked: (npubHex: string) => boolean,
): string[] {
  const ids = new Set<string>();
  for (const raw of meshPeerIds) {
    const id = raw.trim().toLowerCase();
    if (/^[0-9a-f]{16}$/.test(id)) ids.add(id);
  }
  for (const link of links) {
    const peer = link.peerIdHex.trim().toLowerCase();
    const npub = link.npubHex.trim().toLowerCase();
    if (!/^[0-9a-f]{16}$/.test(peer)) continue;
    if (!/^[0-9a-f]{64}$/.test(npub)) continue;
    if (nostrBlocked(npub)) ids.add(peer);
  }
  return [...ids].sort();
}

export async function pushMeshBlockUnion(): Promise<boolean> {
  const { meshNativeModule } = await import("./meshNative");
  const mod = meshNativeModule();
  try {
    const { listBlockedMeshPeers } = await import("./meshStore");
    const { listMeshNpubLinks } = await import("./meshDmStore");
    const { isNostrPeerBlocked } = await import("../chat/chatBlockRead");
    const mesh = await listBlockedMeshPeers();
    const links = await listMeshNpubLinks();
    const ids = unionMeshAndNostrBlocks(
      mesh.map((row) => row.peer_id_hex),
      links.map((row) => ({ peerIdHex: row.peer_id_hex, npubHex: row.npub_hex })),
      (npub) => isNostrPeerBlocked(npub),
    );
    if (mod?.setBlockedPeers) await mod.setBlockedPeers(JSON.stringify(ids));
    if (mod?.setBlockListLoaded) await mod.setBlockListLoaded(true);
    return true;
  } catch {
    try {
      if (mod?.setBlockListLoaded) await mod.setBlockListLoaded(false);
    } catch {
      /* fail closed */
    }
    return false;
  }
}
