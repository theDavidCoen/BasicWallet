/** File-path peer class. No verifiable mesh/npub binding exists today. */

export type MeshFilePeerClass = "basic" | "non_basic";

export type MeshFilePeerClassInput = {
  peerIdHex: string;
  liveNpubHex?: string | null;
  basicProof?: boolean;
  lookupThrew?: boolean;
  bindingVerified?: boolean;
  boundNpubHex?: string | null;
};

/**
 * Returns "basic" only when a verifiable binding exists and the live proof holds.
 * Today bindingVerified is never true, so every peer is non-Basic.
 */
export function classifyMeshFilePeer(input: MeshFilePeerClassInput | string): MeshFilePeerClass {
  const row = typeof input === "string" ? { peerIdHex: input } : input;
  if (row.bindingVerified !== true) return "non_basic";
  const live = (row.liveNpubHex ?? "").trim().toLowerCase();
  const bound = (row.boundNpubHex ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(live) || live !== bound) return "non_basic";
  if (row.lookupThrew === true) return "non_basic";
  if (row.basicProof !== true) return "non_basic";
  return "basic";
}

export function meshFilePeerIsBasic(peerClass: MeshFilePeerClass): boolean {
  return peerClass === "basic";
}
