/** Deterministic radar placement from peer id and RSSI. */

export const MESH_RSSI_NEAR_DBM = -45;
export const MESH_RSSI_FAR_DBM = -95;

export function rssiToRadius(rssi: number | null | undefined, maxRadius: number): number {
  const outer = Math.max(16, maxRadius);
  const inner = Math.max(8, outer * 0.18);
  const value = typeof rssi === "number" && Number.isFinite(rssi) ? rssi : -80;
  const clamped = Math.min(MESH_RSSI_NEAR_DBM, Math.max(MESH_RSSI_FAR_DBM, value));
  const t = (MESH_RSSI_NEAR_DBM - clamped) / (MESH_RSSI_NEAR_DBM - MESH_RSSI_FAR_DBM);
  return inner + t * (outer - inner);
}

export function peerAngle(peerIdHex: string): number {
  const hex = peerIdHex.trim().toLowerCase();
  let hash = 2166136261;
  for (let i = 0; i < hex.length; i += 1) {
    hash ^= hex.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % 360;
}

export function separatePeerAngles(
  nodes: readonly { id: string; angle: number }[],
  minSep = 14,
): { id: string; angle: number }[] {
  const ordered = nodes
    .map((node) => ({ id: node.id, angle: ((node.angle % 360) + 360) % 360 }))
    .sort((a, b) => a.angle - b.angle || a.id.localeCompare(b.id));
  for (let pass = 0; pass < 4; pass += 1) {
    for (let i = 0; i < ordered.length; i += 1) {
      const cur = ordered[i]!;
      const next = ordered[(i + 1) % ordered.length]!;
      const gap = i === ordered.length - 1 ? next.angle + 360 - cur.angle : next.angle - cur.angle;
      if (ordered.length > 1 && gap < minSep) {
        const push = (minSep - gap) / 2;
        cur.angle = (cur.angle - push + 360) % 360;
        next.angle = (next.angle + push) % 360;
      }
    }
  }
  return ordered;
}

export function rssiBars(rssi: number | null | undefined): number {
  if (typeof rssi !== "number" || !Number.isFinite(rssi)) return 1;
  if (rssi >= -55) return 4;
  if (rssi >= -67) return 3;
  if (rssi >= -80) return 2;
  return 1;
}

export function polarToPoint(
  angleDeg: number,
  radius: number,
  cx: number,
  cy: number,
): { x: number; y: number } {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return { x: cx + radius * Math.cos(rad), y: cy + radius * Math.sin(rad) };
}
