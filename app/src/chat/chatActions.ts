/**
 * Outgoing chat actions: text, pay request, decline, reply, receipt.
 * Queues to outbox on relay failure (honest pending_out).
 */

import * as Crypto from "expo-crypto";
import {
  enqueueOwnerBotText,
  localBotTurnId,
} from "../agent/botRunner";
import { isCursorBotContact } from "../agent/botContact";
import { matchBotSlashCommand } from "../agent/botSlashCommands";
import { getContact } from "../contacts/contactStore";
import { hasNostrIdentity } from "../nostr/identityStore";
import { contactDisplayName } from "../contacts/types";
import { encodeBitchat1PrivateMessage } from "./bitchat1Codec";
import { maybeUpgradePeerFromKind0 } from "./chatBasicPeer";
import { publishChatEnvelope, publishChatRumor } from "./chatNostr";
import {
  canSendPayJson,
  capUnicodeCodePoints,
  outboundFormatForPeer,
} from "./chatPeerFormat";
import { resolveContactPeerPubkey, contactHasNostrId } from "./contactPeer";
import {
  enqueueChatOutbox,
  ensureChatThread,
  insertChatMessage,
  listDueChatOutbox,
  removeChatOutbox,
  bumpChatOutboxFailure,
  updateChatMessage,
  findMessageByRequestId,
  getChatThread,
  countChatOutboxForMessage,
} from "./chatStore";
import { isContactBlocked, isNostrPeerBlocked } from "./chatBlock";
import { classifyOutboxPayload } from "./chatModeration";
import { t } from "../i18n";
import {
  CHAT_TEXT_MAX_LEN,
  PAY_REQUEST_TTL_MS,
  type ChatAsset,
  type ChatEnvelope,
  type ChatTextEnvelope,
  type PayDeclineEnvelope,
  type PayRequestEnvelope,
  type PayRequestReplyEnvelope,
  type PaymentReceiptEnvelope,
  newChatId,
} from "./types";

/** Relays can hang forever; never block the UI spinner on publish. */
const PUBLISH_TIMEOUT_MS = 12_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    promise.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

export function assertBasicJsonPeer(contactId: string): void {
  const format = getChatThread(contactId)?.peerFormat ?? "unknown";
  if (!canSendPayJson(format)) {
    throw new Error("Pay in Chat is only available with Basic contacts.");
  }
}

type TaggedOutbox = {
  v: 1;
  format: "basic_json" | "bitchat1" | "plaintext";
  content: string;
};

function taggedPayload(
  format: TaggedOutbox["format"],
  content: string,
): string {
  return JSON.stringify({ v: 1, format, content } satisfies TaggedOutbox);
}

async function publishContentOrQueue(opts: {
  contactId: string;
  recipientPubkey: string;
  content: string;
  format: TaggedOutbox["format"];
  localMessageId: string;
}): Promise<"sent" | "pending_out"> {
  try {
    const pub = await withTimeout(
      publishChatRumor(opts.recipientPubkey, opts.content),
      PUBLISH_TIMEOUT_MS,
      "Chat publish",
    );
    updateChatMessage(opts.localMessageId, {
      status: "sent",
      nostrEventId: pub.eventId,
    });
    return "sent";
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    enqueueChatOutbox({
      payloadJson: taggedPayload(opts.format, opts.content),
      recipientPubkey: opts.recipientPubkey,
      contactId: opts.contactId,
      localMessageId: opts.localMessageId,
    });
    updateChatMessage(opts.localMessageId, { status: "pending_out" });
    console.warn("[basic] chat publish queued", msg);
    return "pending_out";
  }
}

async function publishOrQueue(opts: {
  contactId: string;
  recipientPubkey: string;
  envelope: ChatEnvelope;
  localMessageId: string;
}): Promise<"sent" | "pending_out"> {
  return publishContentOrQueue({
    contactId: opts.contactId,
    recipientPubkey: opts.recipientPubkey,
    content: JSON.stringify(opts.envelope),
    format: "basic_json",
    localMessageId: opts.localMessageId,
  });
}

export async function sendChatText(
  contactId: string,
  bodyRaw: string,
): Promise<{ messageId: string; status: "sent" | "pending_out" }> {
  const trimmed = bodyRaw.trim();
  if (!trimmed) throw new Error("Message is empty.");
  const body = capUnicodeCodePoints(trimmed, CHAT_TEXT_MAX_LEN);
  if (!body) throw new Error("Message is empty.");
  if (!(await hasNostrIdentity())) {
    throw new Error("Create a Nostr identity before chatting.");
  }
  const contact = getContact(contactId);
  if (!contact) throw new Error("Contact not found.");
  if (!contactHasNostrId(contact)) {
    throw new Error("Add an npub or NIP-05 to this contact to chat.");
  }
  const peer = await resolveContactPeerPubkey(contact);
  if (!peer.ok) throw new Error(peer.message);
  if (!isCursorBotContact(contact) && (isContactBlocked(contactId) || isNostrPeerBlocked(peer.pubkeyHex))) {
    throw new Error(t("chat.outboundBlocked"));
  }

  ensureChatThread(contactId, peer.pubkeyHex);
  if (isCursorBotContact(contact)) {
    pinBotIfNeeded(contactId);
  } else {
    const formatNow = getChatThread(contactId)?.peerFormat ?? "unknown";
    if (formatNow === "unknown" || formatNow === "bitchat1") {
      await maybeUpgradePeerFromKind0(contactId, peer.pubkeyHex);
    }
  }

  const format = isCursorBotContact(contact)
    ? "basic_json"
    : outboundFormatForPeer(getChatThread(contactId)?.peerFormat ?? "unknown");

  const local = insertChatMessage({
    contactId,
    kind: "text",
    direction: "out",
    bodyText: body,
    status: "pending",
  });

  if (isCursorBotContact(contact) && !matchBotSlashCommand(body)) {
    enqueueOwnerBotText({
      body,
      wrapEventId: localBotTurnId(local.id),
      localMessageId: local.id,
    });
  }

  if (format === "basic_json") {
    const envelope: ChatTextEnvelope = {
      v: 1,
      type: "basic.wallet.chat.text",
      body,
      sentAt: Date.now(),
      threadContactHint: contactId,
    };
    const status = await publishOrQueue({
      contactId,
      recipientPubkey: peer.pubkeyHex,
      envelope,
      localMessageId: local.id,
    });
    return { messageId: local.id, status };
  }

  if (format === "plaintext") {
    const content = capUnicodeCodePoints(body, 2000);
    const status = await publishContentOrQueue({
      contactId,
      recipientPubkey: peer.pubkeyHex,
      content,
      format: "plaintext",
      localMessageId: local.id,
    });
    return { messageId: local.id, status };
  }

  const senderId = Crypto.getRandomBytes(8);
  const rumors = encodeBitchat1PrivateMessage({
    messageId: local.id,
    content: body,
    timestampMs: Date.now(),
    senderId,
  });
  let anyFail = false;
  let lastEventId: string | undefined;
  for (const rumor of rumors) {
    try {
      const pub = await withTimeout(
        publishChatRumor(peer.pubkeyHex, rumor),
        PUBLISH_TIMEOUT_MS,
        "Chat publish",
      );
      lastEventId = pub.eventId;
    } catch (e) {
      anyFail = true;
      enqueueChatOutbox({
        payloadJson: taggedPayload("bitchat1", rumor),
        recipientPubkey: peer.pubkeyHex,
        contactId,
        localMessageId: local.id,
      });
      console.warn(
        "[basic] chat bitchat1 fragment queued",
        e instanceof Error ? e.message : String(e),
      );
    }
  }
  if (anyFail) {
    updateChatMessage(local.id, { status: "pending_out" });
    return { messageId: local.id, status: "pending_out" };
  }
  updateChatMessage(local.id, {
    status: "sent",
    nostrEventId: lastEventId ?? null,
  });
  return { messageId: local.id, status: "sent" };
}

function pinBotIfNeeded(contactId: string): void {
  ensureChatThread(contactId);
}

export async function sendPayRequest(opts: {
  contactId: string;
  amountSats: number;
  memo?: string;
  asset: ChatAsset;
  preferredReceive?: { kind: "ark" | "bolt11" | "lnurl"; value?: string };
  lightningInvoice?: string;
  fiatCaption?: string | null;
}): Promise<{ messageId: string; requestId: string; status: "sent" | "pending_out" }> {
  assertBasicJsonPeer(opts.contactId);
  if (!(opts.amountSats > 0)) throw new Error("Enter a positive amount.");
  if (!(await hasNostrIdentity())) {
    throw new Error("Create a Nostr identity before requesting.");
  }
  const contact = getContact(opts.contactId);
  if (!contact) throw new Error("Contact not found.");
  if (!contactHasNostrId(contact)) {
    throw new Error("Add an npub or NIP-05 to this contact to request.");
  }
  const peer = await resolveContactPeerPubkey(contact);
  if (!peer.ok) throw new Error(peer.message);
  if (isContactBlocked(opts.contactId) || isNostrPeerBlocked(peer.pubkeyHex)) {
    throw new Error(t("chat.outboundBlocked"));
  }

  const requestId = newChatId("req");
  const envelope: PayRequestEnvelope = {
    v: 1,
    type: "basic.wallet.chat.pay_request",
    requestId,
    amountSats: Math.floor(opts.amountSats),
    memo: opts.memo?.trim() || undefined,
    asset: opts.asset,
    expiresAt: Date.now() + PAY_REQUEST_TTL_MS,
    preferredReceive: opts.preferredReceive,
    lightningInvoice: opts.lightningInvoice?.trim() || undefined,
    sentAt: Date.now(),
    threadContactHint: opts.contactId,
  };
  ensureChatThread(opts.contactId, peer.pubkeyHex);
  const local = insertChatMessage({
    contactId: opts.contactId,
    kind: "request",
    direction: "out",
    amountSats: envelope.amountSats,
    memo: envelope.memo ?? null,
    status: "pending",
    requestId,
    fiatCaption: opts.fiatCaption ?? null,
    payToJson: opts.preferredReceive?.value
      ? JSON.stringify({
          kind: opts.preferredReceive.kind,
          value: opts.preferredReceive.value,
        })
      : null,
  });
  const status = await publishOrQueue({
    contactId: opts.contactId,
    recipientPubkey: peer.pubkeyHex,
    envelope,
    localMessageId: local.id,
  });
  return { messageId: local.id, requestId, status };
}

export async function declinePayRequest(opts: {
  contactId: string;
  requestId: string;
}): Promise<void> {
  assertBasicJsonPeer(opts.contactId);
  if (!(await hasNostrIdentity())) {
    throw new Error("Create a Nostr identity before declining.");
  }
  const contact = getContact(opts.contactId);
  if (!contact) throw new Error("Contact not found.");
  const peer = await resolveContactPeerPubkey(contact);
  if (!peer.ok) throw new Error(peer.message);
  if (isContactBlocked(opts.contactId) || isNostrPeerBlocked(peer.pubkeyHex)) {
    throw new Error(t("chat.outboundBlocked"));
  }

  const envelope: PayDeclineEnvelope = {
    v: 1,
    type: "basic.wallet.chat.pay_decline",
    requestId: opts.requestId,
    sentAt: Date.now(),
    threadContactHint: opts.contactId,
  };
  const existing = findMessageByRequestId(opts.contactId, opts.requestId);
  if (existing) {
    updateChatMessage(existing.id, { status: "declined" });
    try {
      const pub = await publishChatEnvelope(peer.pubkeyHex, envelope);
      updateChatMessage(existing.id, { nostrEventId: pub.eventId });
    } catch (e) {
      enqueueChatOutbox({
        payloadJson: taggedPayload("basic_json", JSON.stringify(envelope)),
        recipientPubkey: peer.pubkeyHex,
        contactId: opts.contactId,
        localMessageId: existing.id,
      });
    }
  } else {
    const local = insertChatMessage({
      contactId: opts.contactId,
      kind: "request",
      direction: "in",
      status: "declined",
      requestId: opts.requestId,
    });
    await publishOrQueue({
      contactId: opts.contactId,
      recipientPubkey: peer.pubkeyHex,
      envelope,
      localMessageId: local.id,
    });
  }
}

export async function replyPayRequestWithAddress(opts: {
  contactId: string;
  requestId: string;
  arkAddress: string;
}): Promise<void> {
  assertBasicJsonPeer(opts.contactId);
  if (!(await hasNostrIdentity())) {
    throw new Error("Create a Nostr identity first.");
  }
  const contact = getContact(opts.contactId);
  if (!contact) throw new Error("Contact not found.");
  const peer = await resolveContactPeerPubkey(contact);
  if (!peer.ok) throw new Error(peer.message);
  if (isContactBlocked(opts.contactId) || isNostrPeerBlocked(peer.pubkeyHex)) {
    throw new Error(t("chat.outboundBlocked"));
  }

  const envelope: PayRequestReplyEnvelope = {
    v: 1,
    type: "basic.wallet.chat.pay_request_reply",
    requestId: opts.requestId,
    status: "address",
    payTo: { kind: "ark", value: opts.arkAddress },
    sentAt: Date.now(),
    threadContactHint: opts.contactId,
  };
  await publishChatEnvelope(peer.pubkeyHex, envelope);
}

export async function publishPaymentReceipt(opts: {
  contactId: string;
  paymentId: string;
  amountSats: number;
  memo?: string;
  txid?: string;
  rail: "arkade" | "lightning" | "onchain";
  relatedRequestId?: string;
  payerArk?: string;
}): Promise<void> {
  const format = getChatThread(opts.contactId)?.peerFormat ?? "unknown";
  if (!canSendPayJson(format)) {
    return;
  }
  const contact = getContact(opts.contactId);
  if (!contact || !contactHasNostrId(contact)) return;
  if (!(await hasNostrIdentity())) return;
  const peer = await resolveContactPeerPubkey(contact);
  if (!peer.ok) return;

  const payerArk =
    typeof opts.payerArk === "string" && opts.payerArk.trim().startsWith("ark")
      ? opts.payerArk.trim()
      : undefined;

  const envelope: PaymentReceiptEnvelope = {
    v: 1,
    type: "basic.wallet.chat.payment_receipt",
    paymentId: opts.paymentId,
    direction: "out",
    amountSats: opts.amountSats,
    memo: opts.memo,
    txid: opts.txid,
    rail: opts.rail,
    relatedRequestId: opts.relatedRequestId,
    payerArk,
    sentAt: Date.now(),
    threadContactHint: opts.contactId,
  };
  try {
    await publishChatEnvelope(peer.pubkeyHex, envelope);
  } catch (e) {
    enqueueChatOutbox({
      payloadJson: taggedPayload("basic_json", JSON.stringify(envelope)),
      recipientPubkey: peer.pubkeyHex,
      contactId: opts.contactId,
    });
    console.warn("[basic] payment receipt queued", e);
  }
}

let flushInFlight: Promise<void> | null = null;

function parseTagged(raw: string): TaggedOutbox | null {
  try {
    const p = JSON.parse(raw) as Partial<TaggedOutbox>;
    if (p.v === 1 && typeof p.content === "string" && typeof p.format === "string") {
      if (p.format === "basic_json" || p.format === "bitchat1" || p.format === "plaintext") {
        return { v: 1, format: p.format, content: p.content };
      }
    }
  } catch {
    /* legacy */
  }
  return null;
}

export async function flushChatOutbox(): Promise<void> {
  if (flushInFlight) return flushInFlight;
  flushInFlight = (async () => {
    try {
      if (!(await hasNostrIdentity())) return;
      const due = listDueChatOutbox();
      for (const item of due) {
        try {
          if (
            isNostrPeerBlocked(item.recipientPubkey) &&
            classifyOutboxPayload(item.payloadJson) === "text_or_file"
          ) {
            removeChatOutbox(item.id);
            if (item.localMessageId) {
              updateChatMessage(item.localMessageId, { status: "failed" });
            }
            continue;
          }
          const tagged = parseTagged(item.payloadJson);
          if (tagged) {
            const parsed = (() => {
              try {
                return JSON.parse(tagged.content) as ChatEnvelope;
              } catch {
                return null;
              }
            })();
            if (
              parsed &&
              typeof parsed === "object" &&
              "type" in parsed &&
              typeof parsed.type === "string" &&
              (parsed.type === "basic.wallet.chat.pay_request" ||
                parsed.type === "basic.wallet.chat.pay_request_reply" ||
                parsed.type === "basic.wallet.chat.pay_decline" ||
                parsed.type === "basic.wallet.chat.payment_receipt")
            ) {
              const fmt = item.contactId
                ? (getChatThread(item.contactId)?.peerFormat ?? "unknown")
                : "unknown";
              if (!item.contactId || !canSendPayJson(fmt)) {
                removeChatOutbox(item.id);
                if (item.localMessageId) {
                  updateChatMessage(item.localMessageId, { status: "failed" });
                }
                continue;
              }
            }
            if (tagged.format === "basic_json" && item.contactId) {
              const fmt = getChatThread(item.contactId)?.peerFormat ?? "unknown";
              if (fmt !== "basic_json") {
                removeChatOutbox(item.id);
                if (item.localMessageId) {
                  updateChatMessage(item.localMessageId, { status: "failed" });
                }
                continue;
              }
            }
            const pub = await publishChatRumor(item.recipientPubkey, tagged.content);
            removeChatOutbox(item.id);
            if (item.localMessageId && countChatOutboxForMessage(item.localMessageId) === 0) {
              updateChatMessage(item.localMessageId, {
                status: "sent",
                nostrEventId: pub.eventId,
              });
            }
            continue;
          }

          const envelope = JSON.parse(item.payloadJson) as ChatEnvelope;
          const contactId = item.contactId;
          const fmt = contactId
            ? (getChatThread(contactId)?.peerFormat ?? "unknown")
            : "unknown";
          const isPay =
            envelope.type === "basic.wallet.chat.pay_request" ||
            envelope.type === "basic.wallet.chat.pay_request_reply" ||
            envelope.type === "basic.wallet.chat.pay_decline" ||
            envelope.type === "basic.wallet.chat.payment_receipt";
          if (isPay) {
            if (!contactId || !canSendPayJson(fmt)) {
              removeChatOutbox(item.id);
              if (item.localMessageId) {
                updateChatMessage(item.localMessageId, { status: "failed" });
              }
              continue;
            }
            assertBasicJsonPeer(contactId);
          } else if (fmt !== "basic_json") {
            removeChatOutbox(item.id);
            if (item.localMessageId) {
              updateChatMessage(item.localMessageId, { status: "failed" });
            }
            continue;
          }
          const pub = await publishChatEnvelope(item.recipientPubkey, envelope);
          removeChatOutbox(item.id);
          if (item.localMessageId) {
            updateChatMessage(item.localMessageId, {
              status: "sent",
              nostrEventId: pub.eventId,
            });
          }
        } catch (e) {
          bumpChatOutboxFailure(
            item.id,
            e instanceof Error ? e.message : String(e),
          );
        }
      }
    } finally {
      flushInFlight = null;
    }
  })();
  return flushInFlight;
}

export function chatGateMessage(contactId: string): string | null {
  const contact = getContact(contactId);
  if (!contact) return "Contact not found.";
  if (!contactHasNostrId(contact)) {
    return `Add an npub or NIP-05 for ${contactDisplayName(contact)} to use Request and text chat.`;
  }
  return null;
}
