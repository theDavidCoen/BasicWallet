/** Split-DM receipt helpers. No React Native imports so host checks can load this module. */

export function meshSplitReceiptComplete(
  parts: readonly { wire_id: string; part_index: number }[],
  receipts: readonly { message_id: string; kind: string }[],
  kind: string,
): boolean {
  if (parts.length === 0) return false;
  const ordered = parts.slice().sort((a, b) => a.part_index - b.part_index);
  const contiguous =
    ordered.every((part, idx) => part.part_index === idx + 1) &&
    new Set(ordered.map((part) => part.part_index)).size === ordered.length;
  if (!contiguous) {
    return receipts.some((receipt) => receipt.message_id === ordered[0]?.wire_id && receipt.kind === kind);
  }
  return ordered.every((part) =>
    receipts.some((receipt) => receipt.message_id === part.wire_id && receipt.kind === kind),
  );
}

export const MESH_LEGACY_CONTENT_BYTES = 255;

export function meshLegacySplitPartCount(text: string): number {
  const maxBytes = MESH_LEGACY_CONTENT_BYTES;
  const bytes = new TextEncoder().encode(text);
  if (bytes.length === 0) return 1;
  let parts = 0;
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(start + maxBytes, bytes.length);
    while (end > start && (bytes[end] & 0xc0) === 0x80) end -= 1;
    if (end === start) end = Math.min(start + maxBytes, bytes.length);
    parts += 1;
    start = end;
  }
  return Math.max(1, parts);
}

export function meshSplitWireIds(baseId: string, partCount: number): string[] {
  const count = Math.max(1, Math.floor(partCount) || 1);
  const ids = [baseId];
  for (let i = 2; i <= count; i += 1) ids.push(`${baseId}#${i}`);
  return ids;
}

export function meshOutboundSplitReceiptComplete(
  baseId: string,
  partCount: number,
  receipts: readonly { message_id: string; kind: string }[],
  kind: string,
): boolean {
  return meshSplitWireIds(baseId, partCount).every((wireId) =>
    receipts.some((receipt) => receipt.message_id === wireId && receipt.kind === kind),
  );
}

export function meshOutboundSplitDelivered(
  baseId: string,
  partCount: number,
  receipts: readonly { message_id: string; kind: string }[],
): boolean {
  return meshOutboundSplitReceiptComplete(baseId, partCount, receipts, "delivered");
}
