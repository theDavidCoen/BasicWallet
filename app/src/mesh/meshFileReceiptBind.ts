/** D11: bind a Bitchat UUID file ACK only to the persisted awaiting row. */

export const MESH_FILE_UUID_RE =
  /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

export const MESH_FILE_GRACE_MS = 10_000;

export const MESH_FILE_TERMINAL_REASONS = ["FRAGMENT_BUDGET", "FILE_CAP", "MISSING_MEDIA"] as const;

export type MeshFileTerminalReason = (typeof MESH_FILE_TERMINAL_REASONS)[number];

export function meshFileFailReasonTerminal(reason: string | null | undefined): boolean {
  return reason === "FRAGMENT_BUDGET" || reason === "FILE_CAP" || reason === "MISSING_MEDIA";
}

export function meshFileReceiptIsUuid(id: string): boolean {
  return MESH_FILE_UUID_RE.test(id);
}

export type MeshFileReceiptBindInput = {
  receiptId: string;
  kind: string;
  matchesOutboundWireId: boolean;
  awaitingWireId: string | null;
};

export type MeshFileReceiptBindResult =
  | { action: "existing" }
  | { action: "bind"; wireId: string }
  | { action: "drop" };

export function bindMeshFileDeliveryReceipt(input: MeshFileReceiptBindInput): MeshFileReceiptBindResult {
  if (input.matchesOutboundWireId) return { action: "existing" };
  if (input.kind !== "delivered") return { action: "drop" };
  if (!meshFileReceiptIsUuid(input.receiptId)) return { action: "drop" };
  if (!input.awaitingWireId) return { action: "drop" };
  return { action: "bind", wireId: input.awaitingWireId };
}

export function meshFileAwaitingKey(peerIdHex: string): string {
  return `fileAwaiting:${peerIdHex.trim().toLowerCase()}`;
}

export function meshFileQueuedKey(peerIdHex: string): string {
  return `fileQueued:${peerIdHex.trim().toLowerCase()}`;
}

export function meshFileGraceKey(peerIdHex: string): string {
  return `fileGraceUntil:${peerIdHex.trim().toLowerCase()}`;
}
