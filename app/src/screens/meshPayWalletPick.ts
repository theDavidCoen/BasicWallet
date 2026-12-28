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
