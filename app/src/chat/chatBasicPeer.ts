/**
 * Kind 0 Basic capability lookup, peer_format pins, and boot republish.
 */

import { SimplePool } from "nostr-tools/pool";
import { verifyEvent, type Event } from "nostr-tools/pure";
import { CURSOR_BOT_CONTACT_ID } from "../agent/botConstants";
import {
  hasNostrIdentity,
} from "../nostr/identityStore";
import { publishNostrProfile } from "../nostr/profileMetadata";
import { readNostrProfile } from "../nostr/identityStore";
import { kind0EventPinsBasicPeer } from "./chatBasicCapability";
import { resolveChatRelaySet } from "./chatRelays";
import {
  applyChatPeerEvidence,
  ensureChatThread,
  getChatThread,
  pinChatPeerBasicJson,
} from "./chatStore";

const NEGATIVE_TTL_MS = 5 * 60 * 1000;
const KIND0_MAX_WAIT_MS = 1500;
const KIND0_BUDGET_MS = 2000;

const negativeCache = new Map<string, number>();

export function hasFreshKind0NegativeCache(pubkey: string): boolean {
  const key = pubkey.trim().toLowerCase();
  const at = negativeCache.get(key);
  if (at == null) return false;
  if (Date.now() - at > NEGATIVE_TTL_MS) {
    negativeCache.delete(key);
    return false;
  }
  return true;
}

export async function fetchVerifiedKind0BasicMarker(
  pubkey: string,
  relays: string[],
): Promise<boolean> {
  const pk = pubkey.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(pk)) return false;
  const urls = relays.length ? relays : await resolveChatRelaySet();
  const pool = new SimplePool();
  const started = Date.now();
  try {
    const filter = { kinds: [0], authors: [pk], limit: 5 };
    const batches = await Promise.all(
      urls.map(async (url) => {
        const remaining = KIND0_BUDGET_MS - (Date.now() - started);
        if (remaining <= 0) return [] as Event[];
        try {
          return await pool.querySync([url], filter, {
            maxWait: Math.min(KIND0_MAX_WAIT_MS, remaining),
          });
        } catch {
          return [] as Event[];
        }
      }),
    );
    const candidates: Event[] = [];
    const seen = new Set<string>();
    for (const events of batches) {
      for (const ev of events) {
        if (ev.kind !== 0) continue;
        if ((ev.pubkey || "").toLowerCase() !== pk) continue;
        if (!ev.id || seen.has(ev.id)) continue;
        seen.add(ev.id);
        candidates.push(ev);
      }
    }
    candidates.sort((a, b) => b.created_at - a.created_at);
    let best: Event | null = null;
    for (const ev of candidates) {
      // A failed verify drops that event. The next newest verified event remains.
      if (!verifyEvent(ev)) continue;
      best = ev;
      break;
    }
    if (!best) {
      negativeCache.set(pk, Date.now());
      return false;
    }
    const pins = kind0EventPinsBasicPeer(
      {
        content: best.content,
        signatureOk: true,
        kind: best.kind,
        pubkey: best.pubkey,
      },
      pk,
    );
    if (!pins) {
      negativeCache.set(pk, Date.now());
      return false;
    }
    negativeCache.delete(pk);
    return true;
  } catch {
    negativeCache.set(pk, Date.now());
    return false;
  } finally {
    pool.close(urls);
  }
}

export async function maybeUpgradePeerFromKind0(
  contactId: string,
  peerPubkey: string,
): Promise<boolean> {
  const thread = ensureChatThread(contactId, peerPubkey);
  if (thread.peerFormat === "basic_json") return true;
  if (thread.peerFormat !== "unknown" && thread.peerFormat !== "bitchat1") {
    if (thread.peerFormat === "plaintext") {
      // Kind 0 may still upgrade plaintext.
    } else {
      return false;
    }
  }
  if (hasFreshKind0NegativeCache(peerPubkey)) return false;
  const relays = await resolveChatRelaySet();
  const ok = await fetchVerifiedKind0BasicMarker(peerPubkey, relays);
  if (ok) {
    applyChatPeerEvidence(contactId, "kind0_basic_marker");
    return true;
  }
  return false;
}

export function pinBasicJsonForContact(contactId: string): void {
  pinChatPeerBasicJson(contactId);
}

export function pinBotContactBasic(): void {
  pinChatPeerBasicJson(CURSOR_BOT_CONTACT_ID);
}

export async function republishKind0BasicMarker(): Promise<void> {
  try {
    if (!(await hasNostrIdentity())) return;
    const profile = await readNostrProfile();
    await publishNostrProfile(profile);
  } catch (e) {
    console.warn(
      "[basic] kind 0 Basic marker republish failed",
      e instanceof Error ? e.message : "error",
    );
  }
}

export function currentPeerFormat(contactId: string) {
  return getChatThread(contactId)?.peerFormat ?? "unknown";
}
