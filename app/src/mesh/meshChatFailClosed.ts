/**
 * Fail-closed helpers for nearby public chat.
 * Node-safe: no expo-sqlite or SecureStore imports.
 */

export type MeshBlockedPeerLoadState = "loading" | "ready" | "error";

export type MeshChatMessageLike = {
  peer_id_hex: string;
  message_key: string;
};

/** Keep already loaded rows. Never append an inbound row that failed DB verify. */
export function keepMeshMessagesAfterInboundPersistFailure<T>(current: readonly T[]): T[] {
  return [...current];
}

export function meshChatMessagesReadyToRender(loadState: MeshBlockedPeerLoadState): boolean {
  return loadState === "ready";
}

export function filterMeshChatMessagesForDisplay<T extends MeshChatMessageLike>(
  messages: readonly T[],
  blockedIds: ReadonlySet<string>,
  loadState: MeshBlockedPeerLoadState,
): T[] {
  if (!meshChatMessagesReadyToRender(loadState)) return [];
  return messages.filter((item) => {
    const id = item.peer_id_hex.trim().toLowerCase();
    if (!id || id === "local") return true;
    return !blockedIds.has(id);
  });
}

export function latestMeshPreviewMessage<T extends MeshChatMessageLike>(
  messages: readonly T[],
  blockedIds: ReadonlySet<string>,
  loadState: MeshBlockedPeerLoadState,
): T | null {
  const visible = filterMeshChatMessagesForDisplay(messages, blockedIds, loadState);
  return visible.length > 0 ? (visible[visible.length - 1] ?? null) : null;
}

export function blockedSendersEmptyStateVisible(opts: {
  nostrReady: boolean;
  meshLoad: MeshBlockedPeerLoadState;
  nostrCount: number;
  meshCount: number;
}): boolean {
  return (
    opts.nostrReady &&
    opts.meshLoad === "ready" &&
    opts.nostrCount === 0 &&
    opts.meshCount === 0
  );
}
