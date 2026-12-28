/**
 * Ingest unwrapped chat envelopes into the local SQLCipher store.
 */

import { listContacts } from "../contacts/contactStore";
import { getNetworkConfig } from "../config/network";
import { getSelectedWalletId } from "../account/walletRegistry";
import { fetchFiatSpot } from "../fiat/depixAssets";
import { readFiatModeState } from "../fiat/fiatModeStore";
import { isHomeTourUiOpen } from "../home/homeTour";
import {
  consumeRecentInboundFiatSettle,
  isAutoInboundBusy,
} from "./chatInboundFiat";
import { ensureChatInboundHomeCredit } from "./chatInboundHomeCredit";
import {
  dismissClassicFundsNoticeIfChat,
  INBOUND_AMOUNT_DEDUPE_MS,
  noteChatInboundReceiptHint,
  tryClaimInboundBubble,
} from "./chatInboundPrefer";
import {
  ensureInboundPeerContact,
  findContactIdByPeerPubkey,
  silentlyUpsertContactArkFromChat,
} from "./contactPeer";
import {
  ensureChatThread,
  findMessageByNostrEventId,
  hasSeenChatWrap,
  markChatWrapSeen,
  findMessageByPaymentId,
  findMessageByRequestId,
  findRecentInboundPaymentByAmount,
  insertChatMessage,
  markPayRequestPaid,
  updateChatMessage,
  applyChatPeerEvidence,
} from "./chatStore";
import { freezeFiatCaptionFromSats } from "./formatChatAmount";
import { buildPayToJson } from "./payToJson";
import type { ChatEnvelope } from "./types";
import { shouldSkipBotThreadIngest } from "../agent/botChatSessionCut";
import {
  getBotChatIgnoreBeforeMs,
  hydrateBotChatIgnoreBefore,
} from "../agent/botIdentity";
import {
  decodeBitchat1Content,
  packetTimestampOrNow,
  type Bitchat1Decoded,
} from "./bitchat1Codec";
import {
  capUnicodeCodePoints,
} from "./chatPeerFormat";
import {
  containsRemoteMediaMarker,
  parseRemoteMediaMarker,
  redactRemoteMediaMarkers,
} from "./chatMediaMarker";
import { insertChatAttachment } from "./chatAttachmentStore";
import { t } from "../i18n";
import { isPaymentEnvelopeType } from "./chatModeration";
import { ensureChatModerationOwner, mainnetSqlAdapter, readStoredModerationOwner } from "./chatBlock";
import { decideInboundModeration } from "./chatIngestDecision";
import { readInboundBlockState } from "./chatModerationFailClosed";

export async function inboundModerationDecision(peerPubkey: string, payment: boolean) {
  await ensureChatModerationOwner();
  const db = mainnetSqlAdapter();
  const owner = readStoredModerationOwner();
  const state = readInboundBlockState(db, peerPubkey);
  return decideInboundModeration({
    ownerPresent: !!owner && state.ownerPresent,
    queryFailed: state.queryFailed || !db,
    blocked: state.blocked,
    payment,
  });
}

async function dropBlockedOrdinaryWrap(
  peerPubkey: string,
  wrapEventId: string,
): Promise<"allow" | "dropped" | "refuse"> {
  const decision = await inboundModerationDecision(peerPubkey, false);
  if (decision.kind === "refuse_unseen") return "refuse";
  if (decision.kind !== "drop_blocked") return "allow";
  markChatWrapSeen(wrapEventId);
  return "dropped";
}

function resolveContactId(
  peerPubkey: string,
  hint?: string,
): string | null {
  const contacts = listContacts();
  const byPk = findContactIdByPeerPubkey(peerPubkey, contacts);
  if (byPk) return byPk;
  if (hint) {
    const hit = contacts.find((c) => c.id === hint);
    if (hit) return hit.id;
  }
  // No mutual contact yet — create a provisional peer so inbound messages
  // (and push deep-links) still land in a thread the recipient can open.
  try {
    return ensureInboundPeerContact(peerPubkey);
  } catch (e) {
    console.warn("[basic] chat ingest: ensure inbound peer failed", e);
    return null;
  }
}

/** Freeze Fiat caption at ingest (receive) time when viewer is in Fiat Mode. */
async function freezeCaptionIfFiat(
  amountSats: number | null | undefined,
): Promise<string | null> {
  if (amountSats == null || !(amountSats > 0)) return null;
  try {
    const networkId = getNetworkConfig().id;
    const walletId = getSelectedWalletId(networkId);
    if (!walletId) return null;
    const state = await readFiatModeState(networkId, walletId);
    if (!state.fiatMode) return null;
    const spot = await fetchFiatSpot(networkId);
    return freezeFiatCaptionFromSats(amountSats, spot, networkId);
  } catch (e) {
    console.warn("[basic] chat ingest fiat caption freeze failed", e);
    return null;
  }
}

export async function ingestChatEnvelope(opts: {
  envelope: ChatEnvelope;
  peerPubkey: string;
  wrapEventId: string;
  /** Kind 1059 created_at (seconds). Used for Ask Cursor /new session cut. */
  wrapCreatedAtSec?: number;
}): Promise<boolean> {
  const { envelope, peerPubkey, wrapEventId } = opts;
  // Gift-wrap storms during Spotlight D blocked Samsung tour taps (rc.7: ~5s
  // silence after first Next). Catch-up after dismiss re-fetches wraps.
  if (isHomeTourUiOpen()) {
    console.warn("[basic] chat ingest deferred (home tour open)", envelope.type);
    return false;
  }
  if (hasSeenChatWrap(wrapEventId) || findMessageByNostrEventId(wrapEventId)) return false;

  const payment = isPaymentEnvelopeType(envelope.type);
  const moderation = await inboundModerationDecision(peerPubkey, payment);
  if (moderation.kind === "refuse_unseen") return false;
  if (moderation.kind === "drop_blocked") {
    markChatWrapSeen(wrapEventId);
    return true;
  }
  const blocked = moderation.kind === "store_payment_silent";

  const contactId = resolveContactId(peerPubkey, envelope.threadContactHint);
  if (!contactId) {
    console.warn("[basic] chat ingest: no matching contact for peer", peerPubkey.slice(0, 12));
    return false;
  }

  // Ask Cursor /new: SQLite clear is not enough — relays still serve old bot wraps.
  await hydrateBotChatIgnoreBefore();
  if (
    shouldSkipBotThreadIngest({
      contactId,
      ignoreBeforeMs: getBotChatIgnoreBeforeMs(),
      sentAtMs: envelope.sentAt,
      wrapCreatedAtSec: opts.wrapCreatedAtSec,
    })
  ) {
    console.warn("[basic] bot chat ingest skipped (new session cut)", {
      wrap: wrapEventId.slice(0, 12),
      sentAt: envelope.sentAt ?? null,
      wrapCreatedAtSec: opts.wrapCreatedAtSec ?? null,
      cut: getBotChatIgnoreBeforeMs(),
    });
    return false;
  }

  ensureChatThread(contactId, peerPubkey);
  applyChatPeerEvidence(contactId, "basic_json");
  const sentAt = envelope.sentAt || Date.now();

  switch (envelope.type) {
    case "basic.wallet.chat.text": {
      const stored = redactAndMaybeFile({
        contactId,
        content: envelope.body,
        wrapEventId,
        createdAt: sentAt,
        bumpUnread: !blocked,
      });
      if (stored) return true;
      insertChatMessage({
        contactId,
        kind: "text",
        direction: "in",
        bodyText: redactRemoteMediaMarkers(envelope.body),
        status: "sent",
        nostrEventId: wrapEventId,
        createdAt: sentAt,
        bumpUnread: !blocked,
      });
      return true;
    }
    case "basic.wallet.chat.pay_request": {
      if (findMessageByRequestId(contactId, envelope.requestId)) return false;
      const expired = envelope.expiresAt < Date.now();
      const pref = envelope.preferredReceive;
      const payToJson =
        pref?.kind === "ark" && pref.value
          ? buildPayToJson({
              kind: "ark",
              value: pref.value,
              fulfillment: envelope.fulfillment,
            })
          : pref?.kind === "bolt11" && pref.value
            ? buildPayToJson({
                kind: "bolt11",
                value: pref.value,
                fulfillment: envelope.fulfillment,
              })
            : null;
      if (pref?.kind === "ark" && pref.value) {
        silentlyUpsertContactArkFromChat(contactId, pref.value);
      }
      const fiatCaption = await freezeCaptionIfFiat(envelope.amountSats);
      insertChatMessage({
        contactId,
        kind: "request",
        direction: "in",
        amountSats: envelope.amountSats,
        memo: envelope.memo ?? null,
        status: expired ? "expired" : "pending",
        requestId: envelope.requestId,
        nostrEventId: wrapEventId,
        createdAt: sentAt,
        payToJson,
        fiatCaption,
        bumpUnread: !blocked,
      });
      return true;
    }
    case "basic.wallet.chat.pay_request_reply": {
      if (envelope.payTo?.kind === "ark" && envelope.payTo.value) {
        silentlyUpsertContactArkFromChat(contactId, envelope.payTo.value);
      }
      const existing = findMessageByRequestId(contactId, envelope.requestId);
      if (existing) {
        updateChatMessage(existing.id, {
          payToJson: JSON.stringify(envelope.payTo),
          status: existing.status === "pending" ? "pending" : existing.status,
        });
      } else {
        insertChatMessage({
          contactId,
          kind: "system",
          direction: "in",
          bodyText: "Peer shared a receive address",
          status: "sent",
          requestId: envelope.requestId,
          nostrEventId: wrapEventId,
          createdAt: sentAt,
          payToJson: JSON.stringify(envelope.payTo),
          bumpUnread: !blocked,
        });
      }
      return true;
    }
    case "basic.wallet.chat.pay_decline": {
      const existing = findMessageByRequestId(contactId, envelope.requestId);
      if (existing) {
        updateChatMessage(existing.id, { status: "declined" });
      } else {
        insertChatMessage({
          contactId,
          kind: "request",
          direction: "out",
          status: "declined",
          requestId: envelope.requestId,
          nostrEventId: wrapEventId,
          createdAt: sentAt,
          bumpUnread: !blocked,
        });
      }
      return true;
    }
    case "basic.wallet.chat.payment_receipt": {
      // Peer's "out" is our "in" and vice versa.
      const direction = envelope.direction === "out" ? "in" : "out";
      // Auto-store / update the peer's ark when they paid us (or sent a receipt).
      if (
        direction === "in" &&
        envelope.payerArk &&
        envelope.payerArk.trim().startsWith("ark")
      ) {
        silentlyUpsertContactArkFromChat(contactId, envelope.payerArk);
      }
      let fiatCaption: string | null = null;
      let status: "paid" | "arriving" | "converting" = "paid";
      if (direction === "in") {
        // Fiat Mode: never freeze theoretical pre-fee sats→fiat. Show
        // arriving/converting without amount until auto-inbound settles.
        try {
          const networkId = getNetworkConfig().id;
          const walletId = getSelectedWalletId(networkId);
          const state = walletId
            ? await readFiatModeState(networkId, walletId)
            : null;
          if (state?.fiatMode) {
            const settled = consumeRecentInboundFiatSettle();
            if (settled) {
              fiatCaption = settled;
              status = "paid";
            } else {
              fiatCaption = null;
              status = isAutoInboundBusy() ? "converting" : "arriving";
            }
          } else {
            fiatCaption = await freezeCaptionIfFiat(envelope.amountSats);
            status = "paid";
          }
        } catch (e) {
          console.warn("[basic] chat ingest inbound fiat status failed", e);
          fiatCaption = null;
          status = "paid";
        }
      } else {
        fiatCaption = await freezeCaptionIfFiat(envelope.amountSats);
        status = "paid";
      }
      // One bubble per payment — merge by paymentId, else same amount in window.
      // Distinct paymentIds from false reconcile republish (5966×3) must merge too.
      if (direction === "in" && envelope.amountSats > 0) {
        const abs = Math.floor(envelope.amountSats);
        const byPid = envelope.paymentId
          ? findMessageByPaymentId(envelope.paymentId)
          : null;
        const recentAmt = findRecentInboundPaymentByAmount(
          contactId,
          abs,
          INBOUND_AMOUNT_DEDUPE_MS,
        );
        // Always merge recent same-amount inbound (notify placeholder OR prior receipt).
        const recent = byPid ?? recentAmt;
        if (recent) {
          updateChatMessage(recent.id, {
            status,
            memo: envelope.memo ?? recent.memo,
            paymentId: envelope.paymentId || recent.paymentId,
            nostrEventId: wrapEventId,
            fiatCaption: fiatCaption ?? recent.fiatCaption,
          });
          markPayRequestPaid(contactId, envelope.relatedRequestId);
          noteChatInboundReceiptHint(contactId, abs);
          dismissClassicFundsNoticeIfChat(abs);
          // Home: credit once from receipt when notify is late/missing (Samsung).
          // Dedupe window + catch-up seed prevent double-apply with ASP notify.
          ensureChatInboundHomeCredit(abs);
          return true;
        }
        // Parallel gift-wraps: only one insert; losers merge or skip.
        if (!tryClaimInboundBubble(contactId, abs)) {
          const raced = findRecentInboundPaymentByAmount(
            contactId,
            abs,
            INBOUND_AMOUNT_DEDUPE_MS,
          );
          if (raced) {
            updateChatMessage(raced.id, {
              status,
              memo: envelope.memo ?? raced.memo,
              paymentId: envelope.paymentId || raced.paymentId,
              nostrEventId: wrapEventId,
              fiatCaption: fiatCaption ?? raced.fiatCaption,
            });
          } else {
            console.warn("[basic] inbound receipt claim lost — skip insert", {
              amount: abs,
              paymentId: envelope.paymentId?.slice(0, 12),
            });
          }
          markPayRequestPaid(contactId, envelope.relatedRequestId);
          noteChatInboundReceiptHint(contactId, abs);
          dismissClassicFundsNoticeIfChat(abs);
          ensureChatInboundHomeCredit(abs);
          return true;
        }
      } else if (envelope.paymentId) {
        const byPid = findMessageByPaymentId(envelope.paymentId);
        if (byPid) {
          updateChatMessage(byPid.id, {
            status,
            memo: envelope.memo ?? byPid.memo,
            nostrEventId: wrapEventId,
            fiatCaption: fiatCaption ?? byPid.fiatCaption,
          });
          return true;
        }
      }
      insertChatMessage({
        contactId,
        kind: "payment",
        direction,
        amountSats: envelope.amountSats,
        memo: envelope.memo ?? null,
        status,
        paymentId: envelope.paymentId,
        requestId: envelope.relatedRequestId ?? null,
        nostrEventId: wrapEventId,
        createdAt: sentAt,
        fiatCaption,
        bumpUnread: !blocked,
      });
      markPayRequestPaid(contactId, envelope.relatedRequestId);
      // Hard rule: chat pay → chat bubble only; clear mistaken classic toast (α70).
      if (direction === "in" && envelope.amountSats > 0) {
        noteChatInboundReceiptHint(contactId, envelope.amountSats);
        dismissClassicFundsNoticeIfChat(envelope.amountSats);
        ensureChatInboundHomeCredit(envelope.amountSats);
      }
      return true;
    }
    default:
      return false;
  }
}

function rumorTimestampMs(opts: {
  rumorCreatedAtSec?: number;
  packetTimestampMs?: number;
}): number {
  if (typeof opts.rumorCreatedAtSec === "number" && opts.rumorCreatedAtSec > 0) {
    return opts.rumorCreatedAtSec * 1000;
  }
  if (typeof opts.packetTimestampMs === "number") {
    return packetTimestampOrNow(opts.packetTimestampMs);
  }
  return Date.now();
}

function redactAndMaybeFile(opts: {
  contactId: string;
  content: string;
  wrapEventId: string;
  createdAt: number;
  bumpUnread?: boolean;
}): boolean {
  const trimmed = opts.content.trim();
  const marker = parseRemoteMediaMarker(trimmed);
  if (marker && trimmed === opts.content.trim() && containsRemoteMediaMarker(trimmed)) {
    const local = insertChatMessage({
      contactId: opts.contactId,
      kind: "file",
      direction: "in",
      bodyText: marker.n,
      status: "sent",
      nostrEventId: opts.wrapEventId,
      createdAt: opts.createdAt,
      fileName: marker.n,
      mimeType: marker.m,
      fileSize: marker.s,
      fileStatus: "pending",
      bumpUnread: opts.bumpUnread !== false,
    });
    const metaBytes = new TextEncoder().encode(
      JSON.stringify({
        v: 1,
        u: marker.u,
        k: Array.from(marker.k),
        h: marker.h,
        p: marker.p,
        m: marker.m,
        n: marker.n,
        s: marker.s,
      }),
    );
    const att = insertChatAttachment({
      messageId: local.id,
      fileName: marker.n,
      mimeType: marker.m,
      bytes: metaBytes,
    });
    updateChatMessage(local.id, { attachmentId: att.id });
    return true;
  }
  return false;
}

export async function ingestBitchat1(opts: {
  content: string;
  peerPubkey: string;
  wrapEventId: string;
  rumorCreatedAtSec?: number;
}): Promise<boolean> {
  if (isHomeTourUiOpen()) {
    console.warn("[basic] bitchat1 ingest deferred (home tour open)");
    return false;
  }
  if (hasSeenChatWrap(opts.wrapEventId) || findMessageByNostrEventId(opts.wrapEventId)) {
    return false;
  }
  const decoded = decodeBitchat1Content(opts.content);
  if (!decoded) return false;
  const ordinaryGate = await dropBlockedOrdinaryWrap(opts.peerPubkey, opts.wrapEventId);
  if (ordinaryGate === "refuse") return false;
  if (ordinaryGate === "dropped") return true;

  const contactId = resolveContactId(opts.peerPubkey);
  if (!contactId) return false;
  ensureChatThread(contactId, opts.peerPubkey);
  applyChatPeerEvidence(contactId, "bitchat1");

  const createdAt = rumorTimestampMs({
    rumorCreatedAtSec: opts.rumorCreatedAtSec,
    packetTimestampMs: decoded.timestampMs,
  });

  return ingestDecodedBitchat1({
    decoded,
    contactId,
    wrapEventId: opts.wrapEventId,
    createdAt,
  });
}

function ingestDecodedBitchat1(opts: {
  decoded: Bitchat1Decoded;
  contactId: string;
  wrapEventId: string;
  createdAt: number;
}): boolean {
  const { decoded, contactId, wrapEventId, createdAt } = opts;
  if (decoded.kind === "receipt" || decoded.kind === "verify" || decoded.kind === "ignored") {
    markChatWrapSeen(wrapEventId);
    return true;
  }
  if (decoded.kind === "group") {
    insertChatMessage({
      contactId,
      kind: "system",
      direction: "in",
      bodyText: t("chat.groupUnsupported"),
      status: "sent",
      nostrEventId: wrapEventId,
      createdAt,
      bumpUnread: true,
    });
    return true;
  }
  if (decoded.kind === "file") {
    const local = insertChatMessage({
      contactId,
      kind: "file",
      direction: "in",
      bodyText: decoded.fileName,
      status: "sent",
      nostrEventId: wrapEventId,
      createdAt,
      fileName: decoded.fileName,
      mimeType: decoded.mimeType,
      fileSize: decoded.bytes.length,
      fileStatus: "ready",
      bumpUnread: true,
    });
    const att = insertChatAttachment({
      messageId: local.id,
      fileName: decoded.fileName,
      mimeType: decoded.mimeType,
      bytes: decoded.bytes,
    });
    updateChatMessage(local.id, { attachmentId: att.id });
    return true;
  }
  if (decoded.kind === "private_message") {
    if (redactAndMaybeFile({
      contactId,
      content: decoded.content,
      wrapEventId,
      createdAt,
    })) {
      return true;
    }
    insertChatMessage({
      contactId,
      kind: "text",
      direction: "in",
      bodyText: capUnicodeCodePoints(
        redactRemoteMediaMarkers(decoded.content),
        2000,
      ),
      status: "sent",
      nostrEventId: wrapEventId,
      createdAt,
      bumpUnread: true,
    });
    return true;
  }
  return false;
}

export async function ingestPlaintextRumor(opts: {
  content: string;
  peerPubkey: string;
  wrapEventId: string;
  rumorCreatedAtSec?: number;
}): Promise<boolean> {
  if (isHomeTourUiOpen()) {
    console.warn("[basic] plaintext ingest deferred (home tour open)");
    return false;
  }
  if (hasSeenChatWrap(opts.wrapEventId) || findMessageByNostrEventId(opts.wrapEventId)) {
    return false;
  }
  const ordinaryGate = await dropBlockedOrdinaryWrap(opts.peerPubkey, opts.wrapEventId);
  if (ordinaryGate === "refuse") return false;
  if (ordinaryGate === "dropped") return true;
  const contactId = resolveContactId(opts.peerPubkey);
  if (!contactId) return false;
  ensureChatThread(contactId, opts.peerPubkey);
  applyChatPeerEvidence(contactId, "plaintext");
  const createdAt = rumorTimestampMs({ rumorCreatedAtSec: opts.rumorCreatedAtSec });
  const trimmed = opts.content.trim();
  if (redactAndMaybeFile({
    contactId,
    content: trimmed,
    wrapEventId: opts.wrapEventId,
    createdAt,
  })) {
    return true;
  }
  insertChatMessage({
    contactId,
    kind: "text",
    direction: "in",
    bodyText: capUnicodeCodePoints(redactRemoteMediaMarkers(trimmed), 2000),
    status: "sent",
    nostrEventId: opts.wrapEventId,
    createdAt,
    bumpUnread: true,
  });
  return true;
}
