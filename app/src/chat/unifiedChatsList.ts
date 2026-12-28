/** Sort and filter helpers for the unified Nostr + Mesh Chats list. */

export type UnifiedChatFilter = "all" | "direct" | "groups" | "mesh";
export type UnifiedChatTransport = "nostr" | "mesh";

export function sortUnifiedChats<T extends { id: string; activityAt: number }>(
  rows: readonly T[],
): T[] {
  return [...rows].sort((a, b) => {
    if (b.activityAt !== a.activityAt) return b.activityAt - a.activityAt;
    return a.id.localeCompare(b.id);
  });
}

export function filterUnifiedChats<T extends { transport: UnifiedChatTransport }>(
  rows: readonly T[],
  filter: UnifiedChatFilter,
): T[] {
  if (filter === "groups") return [];
  if (filter === "mesh") return rows.filter((row) => row.transport === "mesh");
  return [...rows];
}

export function visibleMeshInboxRows<T extends { peer_id_hex: string }>(
  rows: readonly T[],
  blockedIds: ReadonlySet<string>,
  loadState: "loading" | "ready" | "error",
): T[] {
  if (loadState !== "ready") return [];
  return rows.filter((row) => !blockedIds.has(row.peer_id_hex.trim().toLowerCase()));
}
