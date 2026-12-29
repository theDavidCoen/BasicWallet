/** Native mesh file and public-chat event names. Node-safe. */

export function bindMeshFileRuntimeEvents(
  addListener: (event: string, handler: (ev?: unknown) => void) => void,
  handlers: {
    onTransfer: (ev: {
      transferId?: string;
      peerIdHex?: string;
      status?: string;
      messageId?: string;
      reason?: string;
    }) => void;
    onSession: (ev: { peerIdHex?: string; up?: boolean; type?: string }) => void;
    onPublicChatOpen: () => void;
  },
): void {
  addListener("BasicBitchatMesh_onTransfer", (ev) => {
    handlers.onTransfer((ev ?? {}) as {
      transferId?: string;
      peerIdHex?: string;
      status?: string;
      messageId?: string;
      reason?: string;
    });
  });
  addListener("BasicBitchatMesh_onSession", (ev) => {
    handlers.onSession((ev ?? {}) as { peerIdHex?: string; up?: boolean; type?: string });
  });
  addListener("BasicBitchatMesh_onMeshPublicChatOpen", () => {
    handlers.onPublicChatOpen();
  });
}
