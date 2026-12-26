/**
 * Resolve pay destination for chat Send / Pay.
 * Prefer contact ark → request preferredReceive / reply → else error (honest).
 *
 * α75: confirm before You sent (no optimistic lie). Fast spend-drop while ASP
 * polls are paused. One NIP-17 receipt after settle. Dust/send-max via plan.
 */

import { isValidArkAddress } from "@arkade-os/sdk";
import type { ArkadeNetworkId } from "../config/network";
import { getContact } from "../contacts/contactStore";
import { requireUserPresence } from "../security/userPresence";
import {
  ASP_READ_TIMEOUT_MS,
  DEFAULT_MIN_VTXO_SATS,
  formatSendError,
  prepareDustSafeSend,
  readMinVtxoSats,
  readSpendableAvailable,
  waitForSendOrSpendDrop,
  type SendRecipient,
} from "../wallet/arkMultiSend";
import type { BasicWallet } from "../wallet/hdWallet";
import {
  notePendingSendFromThisDevice,
  recordSentFromThisDevice,
} from "../account/txMeta";
import {
  recordOptimisticArkadeSend,
  upgradeLatestPendingSendTxid,
} from "../account/activityStore";
import {
  contactArkAddress,
  contactLnPayInput,
  silentlyUpsertContactArkFromChat,
} from "./contactPeer";
import {
  insertChatMessage,
  findMessageByRequestId,
  markPayRequestPaid,
  updateChatMessage,
  getChatMessage,
} from "./chatStore";
import { publishPaymentReceipt, replyPayRequestWithAddress } from "./chatActions";
import { newChatId } from "./types";
import { findAlreadySettledOutbound } from "./reconcileOutboundChat";
import { shouldRecordChatPayOptimisticActivity } from "./chatPaySettle";
import { assertBasicJsonPeer } from "./chatActions";

/** Selected Home wallet kind for chat destination matrix. */
export type ChatPaySenderKind = "arkade" | "lightning";

export type ChatPayWalletHooks = {
  wallet: BasicWallet;
  walletId: string;
  networkId: ArkadeNetworkId;
  spendable: number | null;
  beginOutboundSend: () => void;
  endOutboundSend: () => void;
  applyLocalSpend: (sats: number) => void;
  getFreshArkAddress: () => Promise<string>;
  bumpActivity?: () => void;
  /** Optional: rematerialize history after ASP pause clears (classic Send parity). */
  refreshActivity?: () => Promise<void>;
};

function parsePayToArk(json: string | null | undefined): string | null {
  if (!json) return null;
  try {
    const payTo = JSON.parse(json) as { kind?: string; value?: string };
    if (payTo.kind === "ark" && payTo.value && isValidArkAddress(payTo.value)) {
      return payTo.value;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function parsePayToBolt11(json: string | null | undefined): string | null {
  if (!json) return null;
  try {
    const payTo = JSON.parse(json) as { kind?: string; value?: string };
    if (payTo.kind === "bolt11" && typeof payTo.value === "string") {
      const v = payTo.value.trim();
      if (v.length > 0) return v;
    }
  } catch {
    /* ignore */
  }
  return null;
}

export type ChatPayTarget =
  | { kind: "ark"; address: string; source: "contact" | "request" }
  | { kind: "bolt11"; invoice: string; source: "request" }
  | { kind: "ln-resolve"; input: string; source: "contact" };

/**
 * Resolve pay destination for chat Send / Pay.
 *
 * Matrix (David):
 * - Request bolt11 always wins (bot Bitrefill + peer invoices).
 * - Arkade sender + contact/request ark → Ark (never LN when ark exists).
 * - Arkade sender + no ark but LNURL / LN address / BIP353 → LN resolve.
 * - LNDhub sender + LN* → LN (even if contact also has ark).
 * - LNDhub + ark-only request/contact → honest refuse (cannot pay ark from LNDhub).
 */
export function resolveChatPayTarget(opts: {
  contactId: string;
  requestId?: string | null;
  senderKind?: ChatPaySenderKind;
}): ChatPayTarget {
  const contact = getContact(opts.contactId);
  if (!contact) throw new Error("Contact not found.");
  const senderKind: ChatPaySenderKind = opts.senderKind ?? "arkade";
  const lnInput = contactLnPayInput(contact);

  if (opts.requestId) {
    const msg = findMessageByRequestId(opts.contactId, opts.requestId);
    const bolt11 = parsePayToBolt11(msg?.payToJson);
    if (bolt11) {
      return { kind: "bolt11", invoice: bolt11, source: "request" };
    }
    const fromReq = parsePayToArk(msg?.payToJson);
    if (fromReq) {
      if (senderKind === "lightning") {
        throw new Error(
          "This request asks for Ark. Switch to an Arkade wallet to pay, or ask them for a Lightning invoice.",
        );
      }
      silentlyUpsertContactArkFromChat(opts.contactId, fromReq);
      return { kind: "ark", address: fromReq, source: "request" };
    }
  }

  const stored = contactArkAddress(contact);
  if (senderKind === "arkade") {
    if (stored && isValidArkAddress(stored)) {
      return { kind: "ark", address: stored, source: "contact" };
    }
    if (lnInput) {
      return { kind: "ln-resolve", input: lnInput, source: "contact" };
    }
    throw new Error(
      "No ark address or Lightning destination for this contact. Add an ark… address, Lightning Address, LNURL, or BIP353, or wait for a request with a pay destination.",
    );
  }

  // LNDhub: prefer contact LN*; cannot settle ark from this wallet.
  if (lnInput) {
    return { kind: "ln-resolve", input: lnInput, source: "contact" };
  }
  if (stored && isValidArkAddress(stored)) {
    throw new Error(
      "This contact only has an ark address. Switch to an Arkade wallet, or add a Lightning Address / LNURL / BIP353 on the contact.",
    );
  }
  throw new Error(
    "No Lightning destination for this contact. Add a Lightning Address, LNURL, or BIP353.",
  );
}

export function resolveChatPayDestination(opts: {
  contactId: string;
  requestId?: string | null;
  senderKind?: ChatPaySenderKind;
}): { address: string; source: "contact" | "request" } {
  const target = resolveChatPayTarget(opts);
  if (target.kind !== "ark") {
    throw new Error(
      "This request is a Lightning invoice. Pay it from the request card.",
    );
  }
  return { address: target.address, source: target.source };
}

export async function shareFreshArkForRequest(opts: {
  contactId: string;
  requestId: string;
  getFreshArkAddress: () => Promise<string>;
}): Promise<string> {
  const addr = await opts.getFreshArkAddress();
  if (!isValidArkAddress(addr)) throw new Error("Could not get a receive address.");
  await replyPayRequestWithAddress({
    contactId: opts.contactId,
    requestId: opts.requestId,
    arkAddress: addr,
  });
  const existing = findMessageByRequestId(opts.contactId, opts.requestId);
  if (existing) {
    updateChatMessage(existing.id, {
      payToJson: JSON.stringify({ kind: "ark", value: addr }),
    });
  }
  return addr;
}

function finalizeChatPayPaid(opts: {
  contactId: string;
  amountSats: number;
  memo?: string;
  requestId?: string | null;
  fiatCaption?: string | null;
  localMessageId?: string | null;
  paymentId: string;
  txid: string;
  address?: string;
  applyLocalSpend?: (sats: number) => void;
  bumpActivity?: () => void;
  networkId: ArkadeNetworkId;
  walletId: string;
  skipLocalSpend?: boolean;
  skipReceipt?: boolean;
  /** Resolved in background so receipt publish can attach payer ark. */
  payerArkPromise?: Promise<string | null>;
}): void {
  if (!opts.skipLocalSpend) {
    opts.applyLocalSpend?.(opts.amountSats);
  }
  if (opts.txid && !opts.txid.startsWith("pending:")) {
    recordSentFromThisDevice(opts.networkId, opts.walletId, opts.txid);
  }

  // Classic SendScreen parity: instant wallet-scoped Activity row after a real
  // spend. skipLocalSpend gates already-settled / prior-bubble hang recovery.
  if (
    shouldRecordChatPayOptimisticActivity({
      skipLocalSpend: opts.skipLocalSpend,
    })
  ) {
    try {
      const activityId = recordOptimisticArkadeSend(
        opts.networkId,
        opts.walletId,
        {
          amountSats: opts.amountSats,
          txid: opts.txid,
          address: opts.address,
          recipients: opts.address
            ? [{ address: opts.address, amount: opts.amountSats }]
            : undefined,
        },
      );
      if (
        (activityId.startsWith("pending:") ||
          activityId.startsWith("local-send:")) &&
        /^[0-9a-fA-F]{64}$/.test(opts.txid)
      ) {
        upgradeLatestPendingSendTxid(
          opts.networkId,
          opts.walletId,
          opts.txid,
        );
      }
    } catch (e) {
      console.warn("[basic] chat optimistic send activity failed", e);
    }
  }

  if (opts.localMessageId) {
    updateChatMessage(opts.localMessageId, {
      amountSats: opts.amountSats,
      memo: opts.memo?.trim() || null,
      status: "paid",
      paymentId: opts.paymentId,
      fiatCaption: opts.fiatCaption ?? null,
    });
  } else {
    insertChatMessage({
      contactId: opts.contactId,
      kind: "payment",
      direction: "out",
      amountSats: opts.amountSats,
      memo: opts.memo?.trim() || null,
      status: "paid",
      paymentId: opts.paymentId,
      requestId: opts.requestId ?? null,
      fiatCaption: opts.fiatCaption ?? null,
    });
  }

  markPayRequestPaid(opts.contactId, opts.requestId);

  if (!opts.skipReceipt) {
    void (async () => {
      let payerArk: string | undefined;
      try {
        const a = opts.payerArkPromise ? await opts.payerArkPromise : null;
        if (a && isValidArkAddress(a)) payerArk = a.trim();
      } catch {
        /* optional */
      }
      await publishPaymentReceipt({
        contactId: opts.contactId,
        paymentId: opts.paymentId,
        amountSats: opts.amountSats,
        memo: opts.memo,
        txid: opts.txid.startsWith("pending:") ? undefined : opts.txid,
        rail: "arkade",
        relatedRequestId: opts.requestId ?? undefined,
        payerArk,
      });
    })();
  }

  opts.bumpActivity?.();
}

async function proveSpendDropped(
  wallet: BasicWallet,
  prevAvailable: number | null,
  payAmount: number,
): Promise<boolean> {
  if (prevAvailable == null || !(prevAvailable > 0)) return false;
  // Xiaomi often times out short vtxo reads during ASP pause — retry (α77).
  // Align with ASP_READ_TIMEOUT_MS (AirVPN Max-send was dying at 8s).
  for (const ms of [ASP_READ_TIMEOUT_MS, ASP_READ_TIMEOUT_MS]) {
    const avail = await readSpendableAvailable(wallet, { timeoutMs: ms });
    if (avail == null) continue;
    if (avail <= prevAvailable - payAmount + 1) return true;
  }
  return false;
}

export async function executeChatPay(opts: {
  contactId: string;
  amountSats: number;
  memo?: string;
  requestId?: string | null;
  hooks: ChatPayWalletHooks;
  skipPresence?: boolean;
  fiatCaption?: string | null;
  localMessageId?: string | null;
  paymentId?: string | null;
}): Promise<{ txid: string; paymentId: string; address: string }> {
  assertBasicJsonPeer(opts.contactId);
  const { isContactBlocked } = await import("./chatBlock");
  const { t } = await import("../i18n");
  if (isContactBlocked(opts.contactId)) {
    throw new Error(t("chat.outboundBlocked"));
  }
  const amount = Math.floor(opts.amountSats);
  if (!(amount > 0)) throw new Error("Enter a positive amount.");

  const destTarget = resolveChatPayTarget({
    contactId: opts.contactId,
    requestId: opts.requestId,
  });
  if (destTarget.kind !== "ark") {
    throw new Error(
      "This request is a Lightning invoice. Use the Lightning pay path.",
    );
  }
  const dest = {
    address: destTarget.address,
    source: destTarget.source,
  };

  const { wallet, walletId, networkId } = opts.hooks;

  if (!opts.skipPresence) {
    const auth = await requireUserPresence("Confirm send");
    if (!auth.ok) {
      throw new Error(auth.reason || "Authentication required");
    }
  }

  const paymentId = opts.paymentId?.trim() || newChatId("pay");

  // Warm payer ark in parallel with the spend so the receipt can auto-store it
  // on the peer's contact (recipient learns the payer's current ark…).
  const payerArkPromise = opts.hooks
    .getFreshArkAddress()
    .then((a) => (a && isValidArkAddress(a) ? a.trim() : null))
    .catch(() => null);

  // Exclude the brand-new bubble — historical −amount Activity must not
  // false-skip a deliberate send (Xiaomi α92: chat paid, Home/Activity not).
  const already = findAlreadySettledOutbound({
    networkId,
    walletId,
    contactId: opts.contactId,
    amountSats: amount,
    excludeMessageId: opts.localMessageId,
  });
  if (already) {
    console.warn("[basic] chat pay skip (already settled)", {
      amount,
      messageId: already.messageId.slice(0, 12),
      txid: already.txid.slice(0, 16),
    });
    if (opts.localMessageId && opts.localMessageId !== already.messageId) {
      updateChatMessage(opts.localMessageId, { status: "paid" });
    }
    finalizeChatPayPaid({
      contactId: opts.contactId,
      amountSats: amount,
      memo: opts.memo,
      requestId: opts.requestId,
      fiatCaption: opts.fiatCaption,
      localMessageId: opts.localMessageId ?? already.messageId,
      paymentId: already.paymentId ?? paymentId,
      txid: already.txid,
      address: dest.address,
      applyLocalSpend: opts.hooks.applyLocalSpend,
      bumpActivity: opts.hooks.bumpActivity,
      networkId,
      walletId,
      skipLocalSpend: true,
      payerArkPromise,
    });
    return {
      txid: already.txid,
      paymentId: already.paymentId ?? paymentId,
      address: dest.address,
    };
  }

  if (opts.localMessageId) {
    updateChatMessage(opts.localMessageId, { status: "sending" });
  }

  opts.hooks.beginOutboundSend();
  let payAmount = amount;
  let prevAvailable: number | null = opts.hooks.spendable;
  let sendStarted = false;
  let settledTxid: string | null = null;
  let recordedOptimistic = false;
  try {
    // Warm ASP getInfo after bio unlock / VPN stall so wallet.send does not
    // fail on the first cold /v1/info (Xiaomi rc.11: Ark getInfo unavailable).
    try {
      const anyW = wallet as BasicWallet & {
        arkProvider?: { getInfo?: () => Promise<unknown> };
      };
      if (typeof anyW.arkProvider?.getInfo === "function") {
        await anyW.arkProvider.getInfo();
      }
    } catch (e) {
      console.warn("[basic] chat pay getInfo warm failed", e);
      // Continue — prepare/send may still use cached arkInfoSnapshot.
    }

    const dust = await readMinVtxoSats(wallet);
    if (amount < dust) {
      throw new Error(`Minimum send is ${dust} sats (ASP dust / min vtxo).`);
    }
    if (opts.hooks.spendable != null && amount > opts.hooks.spendable) {
      throw new Error("Insufficient balance.");
    }

    // Must have vtxo plan — never blind-send (Xiaomi dust errors after success).
    // ASP_READ_TIMEOUT_MS (20s)×2 — old 5s→8s ladder failed Max-send under AirVPN.
    const plan = await prepareDustSafeSend(wallet, amount, dust, {
      timeoutMs: ASP_READ_TIMEOUT_MS,
      requireVtxos: true,
    });
    payAmount = plan.amount;
    prevAvailable =
      plan.totalAvailable != null && plan.totalAvailable > 0
        ? plan.totalAvailable
        : opts.hooks.spendable;

    if (plan.amountBumped && opts.localMessageId) {
      updateChatMessage(opts.localMessageId, { amountSats: payAmount });
      console.warn("[basic] chat pay amount bumped for dust-safe change", {
        from: plan.originalAmount,
        to: payAmount,
      });
    }

    const recipients: SendRecipient[] = [
      { address: dest.address, amount: payAmount },
    ];
    notePendingSendFromThisDevice(
      networkId,
      walletId,
      payAmount,
      dest.address,
      recipients,
    );

    sendStarted = true;
    const markPaid = (txid: string, skipReceipt?: boolean) => {
      if (settledTxid) {
        if (txid && !txid.startsWith("pending:") && txid !== settledTxid) {
          recordSentFromThisDevice(networkId, walletId, txid);
          if (
            settledTxid.startsWith("pending:") ||
            settledTxid.startsWith("local-send:")
          ) {
            const upgraded = upgradeLatestPendingSendTxid(
              networkId,
              walletId,
              txid,
            );
            if (upgraded) {
              settledTxid = upgraded;
              opts.hooks.bumpActivity?.();
            }
          }
        }
        return;
      }
      settledTxid = txid;
      recordedOptimistic = shouldRecordChatPayOptimisticActivity({});
      finalizeChatPayPaid({
        contactId: opts.contactId,
        amountSats: payAmount,
        memo: opts.memo,
        requestId: opts.requestId,
        fiatCaption: opts.fiatCaption,
        localMessageId: opts.localMessageId,
        paymentId,
        txid,
        address: dest.address,
        applyLocalSpend: opts.hooks.applyLocalSpend,
        bumpActivity: opts.hooks.bumpActivity,
        networkId,
        walletId,
        skipReceipt,
        payerArkPromise,
      });
    };

    const { txid } = await waitForSendOrSpendDrop(wallet, {
      recipients,
      selectedVtxos: plan.selectedVtxos,
      prevAvailable,
      timeoutMs: 90_000,
      spendDropStartMs: 0,
      spendPollMs: 600,
      spendHitsRequired: 1,
      txidGraceMs: 400,
      spendReadTimeoutMs: ASP_READ_TIMEOUT_MS,
      onRealTxid: (real) => {
        if (!real || real.startsWith("pending:")) return;
        recordSentFromThisDevice(networkId, walletId, real);
        const upgraded = upgradeLatestPendingSendTxid(
          networkId,
          walletId,
          real,
        );
        if (upgraded) {
          settledTxid = settledTxid?.startsWith("pending:")
            ? upgraded
            : settledTxid ?? upgraded;
          opts.hooks.bumpActivity?.();
        }
      },
      onLateSuccess: (r) => {
        const msg = opts.localMessageId
          ? getChatMessage(opts.localMessageId)
          : null;
        if (msg?.status === "paid") return;
        markPaid(r.txid);
      },
    });

    markPaid(txid);
    return { txid: settledTxid ?? txid, paymentId, address: dest.address };
  } catch (e) {
    if (opts.localMessageId) {
      const already = getChatMessage(opts.localMessageId);
      // Only trust paid if THIS attempt settled. α69/α77 reconcile used to flip
      // Sending→paid from pendingSend stamp alone (pre-send) while wallet.send
      // still failed — returning here skipped applyLocalSpend and lied You sent.
      if (already?.status === "paid" && settledTxid) {
        return {
          txid: settledTxid,
          paymentId,
          address: dest.address,
        };
      }
      if (already?.status === "paid" && !settledTxid) {
        console.warn(
          "[basic] chat pay paid without settle — treating as still open",
          { amount: payAmount },
        );
        updateChatMessage(opts.localMessageId, { status: "sending" });
      }
    }

    const recovered = findAlreadySettledOutbound({
      networkId,
      walletId,
      contactId: opts.contactId,
      amountSats: payAmount,
      preferMessageId: opts.localMessageId,
    });
    if (recovered) {
      console.warn("[basic] chat pay recovered after error", {
        amount: payAmount,
        txid: recovered.txid.slice(0, 16),
      });
      // This attempt's bubble: apply spend (hang often skipped it). A prior
      // bubble match: spend was probably already applied — do not double.
      const thisBubble =
        !!opts.localMessageId && recovered.messageId === opts.localMessageId;
      recordedOptimistic = shouldRecordChatPayOptimisticActivity({
        skipLocalSpend: !thisBubble,
      });
      finalizeChatPayPaid({
        contactId: opts.contactId,
        amountSats: payAmount,
        memo: opts.memo,
        requestId: opts.requestId,
        fiatCaption: opts.fiatCaption,
        localMessageId: opts.localMessageId ?? recovered.messageId,
        paymentId: recovered.paymentId ?? paymentId,
        txid: recovered.txid,
        address: dest.address,
        applyLocalSpend: opts.hooks.applyLocalSpend,
        bumpActivity: opts.hooks.bumpActivity,
        networkId,
        walletId,
        skipLocalSpend: !thisBubble,
        payerArkPromise,
      });
      settledTxid = recovered.txid;
      return {
        txid: recovered.txid,
        paymentId: recovered.paymentId ?? paymentId,
        address: dest.address,
      };
    }

    // ASP may have succeeded while SDK threw dust/timeout — prove via spend-drop.
    if (sendStarted && (await proveSpendDropped(wallet, prevAvailable, payAmount))) {
      const txid = `pending:${Date.now()}`;
      console.warn("[basic] chat pay confirmed via spend after error", {
        amount: payAmount,
        err: e instanceof Error ? e.message : String(e),
      });
      recordedOptimistic = true;
      finalizeChatPayPaid({
        contactId: opts.contactId,
        amountSats: payAmount,
        memo: opts.memo,
        requestId: opts.requestId,
        fiatCaption: opts.fiatCaption,
        localMessageId: opts.localMessageId,
        paymentId,
        txid,
        address: dest.address,
        applyLocalSpend: opts.hooks.applyLocalSpend,
        bumpActivity: opts.hooks.bumpActivity,
        networkId,
        walletId,
        payerArkPromise,
      });
      settledTxid = txid;
      return { txid, paymentId, address: dest.address };
    }

    if (opts.localMessageId) {
      const cur = getChatMessage(opts.localMessageId);
      if (cur?.status !== "paid") {
        updateChatMessage(opts.localMessageId, { status: "failed" });
      }
    }
    throw new Error(formatSendError(e, DEFAULT_MIN_VTXO_SATS));
  } finally {
    opts.hooks.endOutboundSend();
    // ChatThread/ChatAmount may still hold the outer ASP pause; delay past it.
    // α93 Xiaomi: chat send waited ~2m for merge upsert because history never
    // rematerialized immediately after Pay in Chat.
    if (recordedOptimistic && opts.hooks.refreshActivity) {
      const refresh = opts.hooks.refreshActivity;
      setTimeout(() => {
        void refresh().catch(() => {});
      }, 300);
    }
  }
}
