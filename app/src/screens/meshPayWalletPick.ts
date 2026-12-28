/** Choose an Arkade wallet for mesh Pay without editing frozen wallet files. */

export type MeshPayWalletLike = {
  id: string;
  kind: string;
  label: string;
};

export type MeshArkadeWalletChoice =
  | { kind: "ready" }
  | { kind: "auto"; walletId: string }
  | { kind: "pick"; wallets: MeshPayWalletLike[] }
  | { kind: "none" };

export function meshArkadeWalletChoice(
  wallets: readonly MeshPayWalletLike[],
  selected: MeshPayWalletLike | null | undefined,
): MeshArkadeWalletChoice {
  if (selected?.kind === "arkade") return { kind: "ready" };
  const arkade = wallets.filter((wallet) => wallet.kind === "arkade");
  if (arkade.length === 0) return { kind: "none" };
  if (arkade.length === 1) return { kind: "auto", walletId: arkade[0]!.id };
  return { kind: "pick", wallets: arkade };
}

export type MeshArkadeWalletLive = {
  selectedId: string | null;
  openWalletId: string | null;
  walletOpen: boolean;
};

export function meshArkadeWalletBound(opts: {
  chosenId: string;
  selectedId: string | null;
  openWalletId: string | null;
  walletOpen: boolean;
}): boolean {
  return (
    !!opts.chosenId &&
    opts.selectedId === opts.chosenId &&
    opts.openWalletId === opts.chosenId &&
    opts.walletOpen
  );
}

export async function waitForMeshArkadeWalletBound(
  chosenId: string,
  readLive: () => MeshArkadeWalletLive,
  opts?: {
    timeoutMs?: number;
    intervalMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<boolean> {
  const timeoutMs = opts?.timeoutMs ?? 15_000;
  const intervalMs = opts?.intervalMs ?? 50;
  const now = opts?.now ?? Date.now;
  const sleep = opts?.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + timeoutMs;
  while (now() <= deadline) {
    if (meshArkadeWalletBound({ chosenId, ...readLive() })) return true;
    if (now() >= deadline) break;
    await sleep(intervalMs);
  }
  return meshArkadeWalletBound({ chosenId, ...readLive() });
}
