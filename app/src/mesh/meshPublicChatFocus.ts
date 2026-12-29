/** Public mesh chat focus. Only MeshBluetoothChatScreen sets this. */

let focused = false;

export function setMeshPublicChatFocused(next: boolean): void {
  focused = next;
}

export function meshPublicChatFocused(): boolean {
  return focused;
}
