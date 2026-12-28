/** One-time plaintext 0x22 consent prompts keyed by transfer id. */

type ConsentNote = { transferId: string; peerIdHex: string; messageId: string };

const pending: ConsentNote[] = [];
const listeners = new Set<() => void>();

export function noteMeshPlaintextConsent(transferId: string, peerIdHex: string, messageId: string): void {
  pending.push({ transferId, peerIdHex, messageId });
  for (const cb of listeners) cb();
}

export function takeMeshPlaintextConsent(): ConsentNote | null {
  return pending.shift() ?? null;
}

export function subscribeMeshPlaintextConsent(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
