/** Public mesh chat open. Node-safe. */

let publicChatOpenHandler: (() => void) | null = null;

export function setMeshPublicChatOpenHandler(handler: (() => void) | null): void {
  publicChatOpenHandler = handler;
}

export async function consumePendingMeshPublicChat(
  readPending: () => Promise<boolean>,
): Promise<void> {
  try {
    const open = await readPending();
    if (open && publicChatOpenHandler) publicChatOpenHandler();
  } catch {
    /* tap path is best effort */
  }
}

export function meshPublicChatOnAppState(next: string, consume: () => void): void {
  if (next === "active") consume();
}
