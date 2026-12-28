/**
 * Mesh Pay-in-Chat settlement. Calls live wallet exports.
 * Settlement uses the live wallet exports directly.
 */

import { isValidArkAddress } from "@arkade-os/sdk";
import { recordOptimisticArkadeSend, upgradeLatestPendingSendTxid } from "../account/activityStore";
import { upsertLightningPayments } from "../account/lightningActivity";
import { notePendingSendFromThisDevice, recordSentFromThisDevice } from "../account/txMeta";
import { ensureChatPayWallet } from "../chat/ensureChatPayWallet";
import { ensureSatsForPay } from "../chat/ensureSatsForPay";
import { CHAT_ENVELOPE_V, newChatId, type PaymentReceiptEnvelope } from "../chat/types";
import { getNetworkConfig } from "../config/network";
import { recordArkadeLnCorridorPay } from "../lightning/arkadeLnActivity";
import { payArkadeLightning } from "../lightning/arkadeLnSwap";
import { loadLndRestCredentials } from "../lightning/lndCredentials";
import { lndhubPayInvoice, looksLikeBolt11, normalizeBolt11, parseBolt11AmountSats } from "../lightning/lndhub";
import { loadLndHubCredentials } from "../lightning/lndhubCredentials";
import { resolveLightningPay } from "../lightning/lnPayResolve";
import { lndPayInvoice } from "../lightning/lndRest";
import { meshLockLatch } from "../mesh/meshLockLatch";
import { findMeshDmByRequestId, updateMeshDmMessage } from "../mesh/meshDmStore";
import { requireUserPresence } from "../security/userPresence";
import {
  ASP_READ_TIMEOUT_MS,
  DEFAULT_MIN_VTXO_SATS,
  prepareDustSafeSend,
  readMinVtxoSats,
  readSpendableAvailable,
  waitForSendOrSpendDrop,
} from "../wallet/arkMultiSend";
import type { BasicWallet } from "../wallet/hdWallet";
import type { WalletRecord } from "../account/walletRegistry";
import { bolt11AmountMatchesRequest, secondSettleRefused } from "./meshPayChecks";
import { buildMeshPayEnvelope } from "./meshPayEnvelope";
import { evaluateMeshPayGate } from "./meshPayEligibility";
import { sendMeshDmText } from "./meshDmSend";

export type MeshPayWalletHooks = {
  wallet: BasicWallet | null;
  selectedWallet: WalletRecord | null;
  balance: { available?: number } | null;
  balanceSats: number | null;
  beginOutboundSend: () => void;
  endOutboundSend: () => void;
  applyLocalSpend: (amountSats: number) => void;
  bumpActivity: () => void;
  fiatMode: boolean;
  depixDisplay: number | null;
  holdAutoInboundForPay: (ms?: number) => void;
  convertDepixToSatsForPay: (satsNeeded: number, opts?: { quiet?: boolean }) => Promise<number>;
};

async function meshInternetAvailable(): Promise<boolean> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    const res = await fetch("https://arkade.computer", { method: "HEAD", signal: ctrl.signal });
    clearTimeout(timer);
    return res.status > 0;
  } catch {
    return false;
  }
}

function destinationFromRow(
  payToJson: string | null,
): { kind: "ark" | "bolt11" | "lnurl"; value: string; lightningInvoice?: string } | null {
  if (!payToJson) return null;
  try {
    const parsed = JSON.parse(payToJson) as {
      kind?: string;
      value?: string;
      lightningInvoice?: string;
    };
    if ((parsed.kind === "ark" || parsed.kind === "bolt11" || parsed.kind === "lnurl") && parsed.value) {
      return {
        kind: parsed.kind,
        value: parsed.value,
        lightningInvoice: parsed.lightningInvoice,
      };
    }
    if (parsed.lightningInvoice) {
      return { kind: "bolt11", value: parsed.lightningInvoice, lightningInvoice: parsed.lightningInvoice };
    }
  } catch {
    return null;
  }
  return null;
}

async function proveSpendDropped(
  wallet: BasicWallet,
  prevAvailable: number | null,
  payAmount: number,
): Promise<boolean> {
  if (prevAvailable == null || !(prevAvailable > 0)) return false;
  for (const ms of [ASP_READ_TIMEOUT_MS, ASP_READ_TIMEOUT_MS]) {
    const avail = await readSpendableAvailable(wallet, { timeoutMs: ms });
    if (avail == null) continue;
    if (avail <= prevAvailable - payAmount + 1) return true;
  }
  return false;
}

async function sendReceipt(
  peerIdHex: string,
  requestId: string,
  paymentId: string,
  amountSats: number,
  rail: "arkade" | "lightning",
): Promise<void> {
  const envelope: PaymentReceiptEnvelope = {
    v: CHAT_ENVELOPE_V,
    type: "basic.wallet.chat.payment_receipt",
    paymentId,
    direction: "out",
    amountSats,
    rail,
    relatedRequestId: requestId,
    sentAt: Date.now(),
  };
  await sendMeshDmText(peerIdHex, buildMeshPayEnvelope(envelope), "pay");
}

export async function settleMeshArkadePay(opts: {
  peerIdHex: string;
  npubHex: string | null;
  requestId: string;
  hooks: MeshPayWalletHooks;
}): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!meshLockLatch.isUnlocked()) return { ok: false, message: "Unlock the app to pay." };
  if (!(await meshInternetAvailable())) return { ok: false, message: "Internet is required to settle this payment." };
  const gate = await evaluateMeshPayGate(opts.peerIdHex, opts.npubHex);
  if (!gate.eligible) return { ok: false, message: "Pay in Chat works with Basic contacts only." };
  const row = await findMeshDmByRequestId(opts.peerIdHex, opts.requestId);
  if (!row || row.amount_sats == null) return { ok: false, message: "Payment request is missing." };
  if (row.status === "expired" || row.status === "declined") return { ok: false, message: "This request cannot be paid." };
  if (secondSettleRefused(row.payment_id)) return { ok: false, message: "This request is already being paid." };
  let dest = destinationFromRow(row.pay_to_json);
  if (!dest || dest.kind !== "ark") {
    const { listMeshDmMessages } = await import("../mesh/meshDmStore");
    const rows = await listMeshDmMessages(opts.peerIdHex);
    const reply = rows.find((item) => item.request_id === opts.requestId && item.status === "reply");
    dest = destinationFromRow(reply?.pay_to_json ?? null);
  }
  const address = dest?.kind === "ark" ? dest.value : "";
  if (!address || !isValidArkAddress(address)) return { ok: false, message: "Receive address is not a valid Arkade address." };

  const payWallet = await ensureChatPayWallet({
    wallet: opts.hooks.wallet,
    selectedWallet: opts.hooks.selectedWallet,
  });
  if (!payWallet.ok || payWallet.kind !== "arkade") {
    return { ok: false, message: payWallet.ok ? "Select an Arkade wallet to send." : payWallet.message };
  }
  const auth = await requireUserPresence("Confirm send");
  if (!auth.ok) return { ok: false, message: "Send was not confirmed." };

  const amount = row.amount_sats;
  const { balance, balanceSats } = opts.hooks;
  const spendable = balance?.available ?? balanceSats;
  const networkId = getNetworkConfig().id;
  const walletId = payWallet.walletId;
  if (opts.hooks.fiatMode) opts.hooks.holdAutoInboundForPay(180_000);
  const ensured = await ensureSatsForPay({
    satsNeeded: amount,
    spendable,
    fiatMode: opts.hooks.fiatMode,
    depixDisplay: opts.hooks.depixDisplay,
    networkId,
    convertDepixToSatsForPay: opts.hooks.convertDepixToSatsForPay,
    quiet: true,
    readLiveSpendableSats: async () => {
      const raw = await payWallet.wallet.getBalance();
      if (raw && typeof raw === "object" && typeof (raw as { available?: unknown }).available === "number") {
        return Math.floor((raw as { available: number }).available);
      }
      return null;
    },
  });
  if (opts.hooks.fiatMode) opts.hooks.holdAutoInboundForPay(180_000);

  let paymentId: string | null = null;
  let sendStarted = false;
  let settledPaid = false;
  let payAmount = amount;
  let prevAvailable: number | null = ensured.spendable;
  const markPaid = async (txid: string): Promise<void> => {
    if (settledPaid || !paymentId) return;
    settledPaid = true;
    opts.hooks.applyLocalSpend(payAmount);
    recordSentFromThisDevice(networkId, walletId, txid);
    const recipients = [{ address, amount: payAmount }];
    const activityId = recordOptimisticArkadeSend(networkId, walletId, {
      amountSats: payAmount,
      txid,
      address,
      recipients,
    });
    if (
      (activityId.startsWith("pending:") || activityId.startsWith("local-send:")) &&
      /^[0-9a-fA-F]{64}$/.test(txid)
    ) {
      upgradeLatestPendingSendTxid(networkId, walletId, txid);
    }
    opts.hooks.bumpActivity();
    await updateMeshDmMessage(row.id, { status: "paid", payment_id: paymentId, rail: "arkade" });
    await sendReceipt(opts.peerIdHex, opts.requestId, paymentId, payAmount, "arkade");
  };
  try {
    const dust = await readMinVtxoSats(payWallet.wallet);
    if (amount < dust) return { ok: false, message: "Amount is below the minimum send." };
    if (ensured.spendable != null && amount > ensured.spendable) {
      return { ok: false, message: "Insufficient balance." };
    }
    const plan = await prepareDustSafeSend(payWallet.wallet, amount, dust, {
      timeoutMs: ASP_READ_TIMEOUT_MS,
      requireVtxos: true,
    });
    payAmount = plan.amount;
    if (plan.amountBumped) {
      await updateMeshDmMessage(row.id, { amount_sats: payAmount });
    }
    paymentId = newChatId("pay");
    await updateMeshDmMessage(row.id, { payment_id: paymentId, status: "sending" });
    opts.hooks.beginOutboundSend();
    prevAvailable =
      plan.totalAvailable != null && plan.totalAvailable > 0 ? plan.totalAvailable : ensured.spendable;
    const recipients = [{ address, amount: payAmount }];
    notePendingSendFromThisDevice(networkId, walletId, payAmount, address, recipients);
    sendStarted = true;
    const sent = await waitForSendOrSpendDrop(payWallet.wallet, {
      recipients,
      selectedVtxos: plan.selectedVtxos,
      prevAvailable,
      timeoutMs: 90_000,
      spendDropStartMs: 0,
      spendPollMs: 600,
      spendHitsRequired: 1,
      txidGraceMs: 400,
      spendReadTimeoutMs: ASP_READ_TIMEOUT_MS,
      onLateSuccess: (late) => {
        void markPaid(late.txid);
      },
    });
    if (!paymentId) return { ok: false, message: "Payment failed." };
    await markPaid(sent.txid);
    return { ok: true };
  } catch (e) {
    if (settledPaid) return { ok: true };
    if (sendStarted && paymentId) {
      if (await proveSpendDropped(payWallet.wallet, prevAvailable, payAmount)) {
        await markPaid(`pending:${Date.now()}`);
        return { ok: true };
      }
      await updateMeshDmMessage(row.id, { status: "sending", payment_id: paymentId });
      return { ok: false, message: e instanceof Error ? e.message : "Payment failed." };
    }
    if (paymentId) {
      await updateMeshDmMessage(row.id, { status: "pending", payment_id: null });
    }
    return { ok: false, message: e instanceof Error ? e.message : "Payment failed." };
  } finally {
    if (paymentId) opts.hooks.endOutboundSend();
  }
}

export async function settleMeshLightningPay(opts: {
  peerIdHex: string;
  npubHex: string | null;
  requestId: string;
  hooks: MeshPayWalletHooks;
}): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!meshLockLatch.isUnlocked()) return { ok: false, message: "Unlock the app to pay." };
  if (!(await meshInternetAvailable())) return { ok: false, message: "Internet is required to settle this payment." };
  const gate = await evaluateMeshPayGate(opts.peerIdHex, opts.npubHex);
  if (!gate.eligible) return { ok: false, message: "Pay in Chat works with Basic contacts only." };
  const row = await findMeshDmByRequestId(opts.peerIdHex, opts.requestId);
  if (!row || row.amount_sats == null) return { ok: false, message: "Payment request is missing." };
  if (secondSettleRefused(row.payment_id)) return { ok: false, message: "This request is already being paid." };
  let dest = destinationFromRow(row.pay_to_json);
  if (!dest || (dest.kind !== "bolt11" && dest.kind !== "lnurl")) {
    const { listMeshDmMessages } = await import("../mesh/meshDmStore");
    const rows = await listMeshDmMessages(opts.peerIdHex);
    const reply = rows.find((item) => item.request_id === opts.requestId && item.status === "reply");
    dest = destinationFromRow(reply?.pay_to_json ?? null);
  }
  if (!dest || (dest.kind !== "bolt11" && dest.kind !== "lnurl")) {
    return { ok: false, message: "Lightning destination is missing." };
  }

  const payWallet = await ensureChatPayWallet({
    wallet: opts.hooks.wallet,
    selectedWallet: opts.hooks.selectedWallet,
  });
  if (!payWallet.ok) return { ok: false, message: payWallet.message };
  const auth = await requireUserPresence("Confirm send");
  if (!auth.ok) return { ok: false, message: "Send was not confirmed." };

  const amount = row.amount_sats;
  if (
    opts.hooks.fiatMode &&
    payWallet.kind === "arkade" &&
    (dest.kind === "bolt11" || dest.kind === "lnurl" || dest.value.includes("@"))
  ) {
    return { ok: false, message: "Turn off Fiat Mode to send Lightning in chat, or pay via classic Send." };
  }

  let invoice = dest.value;
  if (dest.kind === "lnurl" || dest.value.includes("@") || !looksLikeBolt11(dest.value)) {
    const resolved = await resolveLightningPay(dest.value, amount);
    invoice = resolved.bolt11;
  }
  invoice = normalizeBolt11(invoice);
  const invoiceAmt = parseBolt11AmountSats(invoice);
  if (!bolt11AmountMatchesRequest(invoiceAmt, amount)) {
    return { ok: false, message: "Invoice amount does not match the request." };
  }

  const paymentId = newChatId("pay");
  await updateMeshDmMessage(row.id, { payment_id: paymentId, status: "sending" });
  const networkId = getNetworkConfig().id;
  opts.hooks.beginOutboundSend();
  let sendStarted = false;
  try {
    notePendingSendFromThisDevice(networkId, payWallet.walletId, amount, invoice);
    let spendSats = amount;
    if (payWallet.kind === "lightning") {
      const hub = await loadLndHubCredentials(payWallet.walletId);
      const rest = hub ? null : await loadLndRestCredentials(payWallet.walletId);
      if (!hub && !rest) throw new Error("Lightning node not connected for this wallet");
      const amtOpt = invoiceAmt == null ? amount : undefined;
      sendStarted = true;
      const result = hub
        ? await lndhubPayInvoice(hub, invoice, { amountSats: amtOpt })
        : await lndPayInvoice(
            {
              restUrl: rest!.restUrl,
              macaroonHex: rest!.macaroonHex,
              certThumbprint: rest!.certThumbprint,
              allowInsecure: rest!.allowInsecure,
              source: rest!.source,
            },
            invoice,
            { amountSats: amtOpt },
          );
      const paymentHash = result.paymentHash.toLowerCase();
      const activityId = `ln-out-${paymentHash}`;
      upsertLightningPayments(networkId, payWallet.walletId, [
        {
          id: activityId,
          amountSats: amount,
          direction: "out",
          createdAt: Date.now(),
          settled: true,
          paymentHash,
          preimage: result.preimage,
          feeSats: result.feeSats,
        },
      ]);
      recordSentFromThisDevice(networkId, payWallet.walletId, activityId);
      spendSats = amount + (result.feeSats ?? 0);
    } else {
      sendStarted = true;
      const paid = await payArkadeLightning({
        wallet: payWallet.wallet,
        networkId,
        walletId: payWallet.walletId,
        bolt11: invoice,
      });
      recordArkadeLnCorridorPay({
        networkId,
        walletId: payWallet.walletId,
        swapId: paid.swapId,
        invoiceSats: paid.invoiceSats || amount,
        feeSats: paid.feeSats,
        paymentHash: paid.paymentHash,
        preimage: paid.preimage,
      });
      spendSats = paid.fundSats > 0 ? paid.fundSats : amount;
    }
    opts.hooks.applyLocalSpend(spendSats);
    opts.hooks.bumpActivity();
    await updateMeshDmMessage(row.id, { status: "paid", payment_id: paymentId, rail: "lightning" });
    await sendReceipt(opts.peerIdHex, opts.requestId, paymentId, amount, "lightning");
    return { ok: true };
  } catch (e) {
    if (sendStarted) {
      await updateMeshDmMessage(row.id, { status: "sending", payment_id: paymentId });
      return { ok: false, message: e instanceof Error ? e.message : "Payment failed." };
    }
    await updateMeshDmMessage(row.id, { status: "pending", payment_id: null });
    return { ok: false, message: e instanceof Error ? e.message : "Payment failed." };
  } finally {
    opts.hooks.endOutboundSend();
  }
}

void DEFAULT_MIN_VTXO_SATS;
