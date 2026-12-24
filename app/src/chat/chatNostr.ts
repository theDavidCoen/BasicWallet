/**
 * Publish Pay in Chat payloads as NIP-17 gift wraps (kind 1059).
 */

import { SimplePool } from "nostr-tools/pool";
import { wrapEvent } from "nostr-tools/nip17";
import { getPublicKey } from "nostr-tools/pure";
import { HOME_RELAY_HINT } from "../notifications/config";
import {
  hasNostrIdentity,
  loadNostrKeyPairForCrypto,
} from "../nostr/identityStore";
import { parseChatEnvelope } from "./chatEnvelope";
import { canSendPayJson } from "./chatPeerFormat";
import { resolveSendRelaySet } from "./chatRelays";
import { getChatThread } from "./chatStore";
import { findContactIdByPeerPubkey } from "./contactPeer";
import { listContacts } from "../contacts/contactStore";
import type { ChatEnvelope } from "./types";

export const CHAT_GIFT_WRAP_KIND = 1059;

export type PublishChatResult = {
  okRelays: string[];
  failedRelays: { url: string; error: string }[];
  eventId: string;
};

function isPayEnvelopeType(type: string): boolean {
  return (
    type === "basic.wallet.chat.pay_request" ||
    type === "basic.wallet.chat.pay_request_reply" ||
    type === "basic.wallet.chat.pay_decline" ||
    type === "basic.wallet.chat.payment_receipt"
  );
}

function peerFormatForRecipient(recipientPubkeyHex: string) {
  const contactId = findContactIdByPeerPubkey(
    recipientPubkeyHex.toLowerCase(),
    listContacts(),
  );
  if (!contactId) return "unknown" as const;
  return getChatThread(contactId)?.peerFormat ?? "unknown";
}

/**
 * Publish arbitrary rumor content as a recipient-only NIP-17 gift wrap.
 * Home relay must succeed first (closed-app push watches home only).
 */
export async function publishChatRumor(
  recipientPubkeyHex: string,
  rumorContent: string,
  opts?: { relays?: string[]; senderPubkeyHex?: string; sk?: Uint8Array },
): Promise<PublishChatResult> {
  // Bot publishes with an explicit sk and must keep sending Basic JSON.
  if (!opts?.sk) {
    const parsed = parseChatEnvelope(rumorContent);
    if (parsed && (isPayEnvelopeType(parsed.type) || parsed.type === "basic.wallet.chat.text")) {
      const format = peerFormatForRecipient(recipientPubkeyHex);
      if (isPayEnvelopeType(parsed.type) && !canSendPayJson(format)) {
        throw new Error("Pay in Chat is only available with Basic contacts.");
      }
      if (parsed.type === "basic.wallet.chat.text" && format !== "basic_json") {
        throw new Error("Basic JSON text is only available with Basic contacts.");
      }
    }
  }

  let sk = opts?.sk;
  let senderPubkey = opts?.senderPubkeyHex;
  if (!sk) {
    if (!(await hasNostrIdentity())) {
      throw new Error("Create a Nostr identity before using Chat & Pay.");
    }
    const pair = await loadNostrKeyPairForCrypto();
    if (!pair) throw new Error("No Nostr identity");
    sk = pair.sk;
    senderPubkey = pair.pubkey;
  }
  senderPubkey = (senderPubkey ?? getPublicKey(sk)).toLowerCase();
  const recipient = recipientPubkeyHex.toLowerCase();
  if (recipient === senderPubkey) {
    throw new Error("Cannot message yourself.");
  }

  const wrap = wrapEvent(sk, { publicKey: recipient }, rumorContent);
  const urls = opts?.relays?.length
    ? opts.relays
    : await resolveSendRelaySet(recipient);
  const homeUrl =
    urls.find((u) => u.toLowerCase().includes("relay.davidcoen.it")) ?? HOME_RELAY_HINT;
  const pool = new SimplePool();
  const okRelays: string[] = [];
  const failedRelays: { url: string; error: string }[] = [];

  try {
    const homePubs = pool.publish([homeUrl], wrap);
    const homeSettled = await Promise.allSettled(homePubs);
    const homeOk = homeSettled.some((r) => r.status === "fulfilled");
    if (homeOk) {
      okRelays.push(homeUrl);
    } else {
      const err = homeSettled.find((r) => r.status === "rejected") as
        | PromiseRejectedResult
        | undefined;
      failedRelays.push({
        url: homeUrl,
        error:
          err?.reason instanceof Error
            ? err.reason.message
            : String(err?.reason ?? "home rejected"),
      });
      throw new Error(
        `Publish failed on home relay (${homeUrl}): ${failedRelays[0]?.error ?? "unknown"}`,
      );
    }

    const rest = urls.filter((u) => u !== homeUrl);
    if (rest.length) {
      const restPubs = pool.publish(rest, wrap);
      const restSettled = await Promise.allSettled(restPubs);
      restSettled.forEach((r, i) => {
        const url = rest[i]!;
        if (r.status === "fulfilled") {
          if (!okRelays.includes(url)) okRelays.push(url);
        } else {
          failedRelays.push({
            url,
            error: r.reason instanceof Error ? r.reason.message : String(r.reason),
          });
        }
      });
    }
  } finally {
    pool.close(urls.includes(homeUrl) ? urls : [homeUrl, ...urls]);
  }

  console.warn("[basic] chat publish ok", {
    eventId: wrap.id.slice(0, 16),
    okRelays,
    failedRelays: failedRelays.map((f) => f.url),
  });

  return { okRelays, failedRelays, eventId: wrap.id };
}

/**
 * Publish a chat envelope signed with an explicit secret key (user or bot).
 */
export async function publishChatEnvelopeWithSk(
  sk: Uint8Array,
  recipientPubkeyHex: string,
  envelope: ChatEnvelope,
  opts?: { relays?: string[]; senderPubkeyHex?: string },
): Promise<PublishChatResult> {
  return publishChatRumor(recipientPubkeyHex, JSON.stringify(envelope), {
    relays: opts?.relays,
    senderPubkeyHex: opts?.senderPubkeyHex,
    sk,
  });
}

export async function publishChatEnvelope(
  recipientPubkeyHex: string,
  envelope: ChatEnvelope,
  opts?: { relays?: string[] },
): Promise<PublishChatResult> {
  return publishChatRumor(recipientPubkeyHex, JSON.stringify(envelope), opts);
}
