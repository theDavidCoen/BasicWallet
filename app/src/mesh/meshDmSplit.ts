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
