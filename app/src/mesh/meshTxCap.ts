/** UI-side originate cap: maximum min(mtu, 512) - 3 among TX-ready links. */

export type MeshLinkCap = {
  mtu: number;
  ready: boolean;
};

export function linkFrameCap(mtu: number): number {
  return Math.min(mtu, 512) - 3;
}

export function originateCapBytes(links: MeshLinkCap[]): number | null {
  const ready = links.filter((l) => l.ready);
  if (ready.length === 0) return null;
  return Math.max(...ready.map((l) => linkFrameCap(l.mtu)));
}

export function classifySendCap(
  frameBytes: number,
  cap: number | null,
): "ok" | "NO_READY_LINK" | "FRAME_TOO_LARGE" {
  if (cap == null) return "NO_READY_LINK";
  if (frameBytes > cap) return "FRAME_TOO_LARGE";
  return "ok";
}
