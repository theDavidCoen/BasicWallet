/**
 * WalletProvider.ready flag for the single App boot deadline.
 * WalletProvider itself stays untouched.
 */

let walletReady = false;
const listeners = new Set<() => void>();

function emit(): void {
  for (const cb of listeners) cb();
}

export function markWalletReady(): void {
  if (walletReady) return;
  walletReady = true;
  emit();
}

export function resetWalletReady(): void {
  if (!walletReady) return;
  walletReady = false;
  emit();
}

export function isWalletReady(): boolean {
  return walletReady;
}

export function subscribeWalletReady(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
