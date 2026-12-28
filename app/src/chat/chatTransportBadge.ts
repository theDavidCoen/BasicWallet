/** Extensible transport badge for mixed Chats rows. */

export type ChatTransportKind = "nostr" | "mesh";

export function chatTransportBadge(kind: ChatTransportKind): {
  kind: ChatTransportKind;
  labelKey: "chat.meshTransportMesh" | "chat.transportNostrReady";
} {
  if (kind === "mesh") return { kind, labelKey: "chat.meshTransportMesh" };
  return { kind, labelKey: "chat.transportNostrReady" };
}
