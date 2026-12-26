/** Identify the local mesh device by peer ID and keys. */

export type MeshSelfIdentity = {
  peerIdHex?: string | null;
  noisePubHex?: string | null;
  signingPubHex?: string | null;
};

function norm(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

export function isLocalMeshPeer(
  candidate: MeshSelfIdentity,
  local: MeshSelfIdentity,
): boolean {
  const peerId = norm(candidate.peerIdHex);
  const localPeerId = norm(local.peerIdHex);
  if (peerId && localPeerId && peerId === localPeerId) return true;

  const noise = norm(candidate.noisePubHex);
  const localNoise = norm(local.noisePubHex);
  if (noise && localNoise && noise === localNoise) return true;

  const signing = norm(candidate.signingPubHex);
  const localSigning = norm(local.signingPubHex);
  if (signing && localSigning && signing === localSigning) return true;

  return false;
}
