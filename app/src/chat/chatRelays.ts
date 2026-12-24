/**
 * Kind 10050 publish, resolve, and cache. Chat relay set uses public-host validation.
 */

import AsyncStorage from "@react-native-async-storage/async-storage";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { SimplePool } from "nostr-tools/pool";
import { finalizeEvent, verifyEvent, type Event } from "nostr-tools/pure";
import { getAccountDb } from "../account/accountDb";
import type { ArkadeNetworkId } from "../config/network";
import { HOME_RELAY_HINT } from "../notifications/config";
import { readBackupMeta } from "../nostr/backupPackage";
import {
  hasNostrIdentity,
  loadNostrKeyPairForCrypto,
} from "../nostr/identityStore";
import {
  BITCHAT_OVERLAP_RELAYS,
  CHAT_10050_RECIPIENT_CAP,
  buildAdvertisedDmRelays,
  buildChatRelaySet,
  mergeSendRelays,
  normalizePublicRelayUrl,
} from "./chatRelayUrl";

const CHAT_NETWORK: ArkadeNetworkId = "mainnet";
const DIGEST_KEY = "basic.chat.dmRelayList.digest.v1";
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const LOOKUP_MAX_WAIT_MS = 1500;
const LOOKUP_BUDGET_MS = 2000;
const MAX_LOOKUPS_IN_FLIGHT = 4;

let lookupsInFlight = 0;
let lastChatRelayFingerprint = "";

function db() {
  return getAccountDb(CHAT_NETWORK);
}

export async function resolveChatRelaySet(): Promise<string[]> {
  const meta = await readBackupMeta();
  return buildChatRelaySet({
    home: HOME_RELAY_HINT,
    userRelays: meta?.relays ?? [],
    overlap: BITCHAT_OVERLAP_RELAYS,
  });
}

export function chatRelaySetFingerprint(urls: string[]): string {
  return urls.join(",");
}

export function noteChatRelaySet(urls: string[]): boolean {
  const next = chatRelaySetFingerprint(urls);
  const changed = lastChatRelayFingerprint !== "" && lastChatRelayFingerprint !== next;
  lastChatRelayFingerprint = next;
  return changed;
}

function digestFor(pubkey: string, urls: string[]): string {
  return bytesToHex(sha256(utf8ToBytes(pubkey + "|" + urls.join(","))));
}

export async function publishChatDmRelayList(): Promise<void> {
  try {
    if (!(await hasNostrIdentity())) return;
    const pair = await loadNostrKeyPairForCrypto();
    if (!pair) return;
    const chatSet = await resolveChatRelaySet();
    const advertised = buildAdvertisedDmRelays({
      home: HOME_RELAY_HINT,
      userRelays: chatSet,
    });
    const digest = digestFor(pair.pubkey, advertised);
    const prev = await AsyncStorage.getItem(DIGEST_KEY);
    if (prev === digest) return;

    const event = finalizeEvent(
      {
        kind: 10050,
        created_at: Math.floor(Date.now() / 1000),
        tags: advertised.map((url) => ["relay", url]),
        content: "",
      },
      pair.sk,
    );

    const home = normalizePublicRelayUrl(HOME_RELAY_HINT) ?? HOME_RELAY_HINT;
    const publicRelays = chatSet.filter((u) => u !== home);
    const pool = new SimplePool();
    let publicOk = 0;
    try {
      if (publicRelays.length) {
        const settled = await Promise.allSettled(pool.publish(publicRelays, event));
        publicOk = settled.filter((r) => r.status === "fulfilled").length;
      }
      try {
        await Promise.allSettled(pool.publish([home], event));
      } catch (e) {
        console.warn(
          "[basic] kind 10050 home publish ignored",
          e instanceof Error ? e.message : "home rejected",
        );
      }
    } finally {
      pool.close([...publicRelays, home]);
    }
    if (publicOk > 0) {
      await AsyncStorage.setItem(DIGEST_KEY, digest);
    }
  } catch (e) {
    console.warn(
      "[basic] kind 10050 publish failed",
      e instanceof Error ? e.message : "error",
    );
  }
}

function readCache(peer: string): { relays: string[]; fetchedAt: number } | null {
  const row = db().getFirstSync<{
    relays_json: string;
    fetched_at: number;
  }>(`SELECT relays_json, fetched_at FROM chat_dm_relay_cache WHERE peer_pubkey = ?`, [
    peer,
  ]);
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.relays_json) as unknown;
    const relays = Array.isArray(parsed)
      ? parsed.filter((u): u is string => typeof u === "string")
      : [];
    return { relays, fetchedAt: row.fetched_at };
  } catch {
    return { relays: [], fetchedAt: row.fetched_at };
  }
}

function writeCache(peer: string, relays: string[], createdAt: number): void {
  db().runSync(
    `INSERT OR REPLACE INTO chat_dm_relay_cache (peer_pubkey, relays_json, event_created_at, fetched_at)
     VALUES (?, ?, ?, ?)`,
    [peer, JSON.stringify(relays), createdAt, Date.now()],
  );
}

function parseRelayTags(event: Event): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tag of event.tags ?? []) {
    if (tag[0] !== "relay" || typeof tag[1] !== "string") continue;
    const n = normalizePublicRelayUrl(tag[1]);
    if (!n) continue;
    const key = n.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(n);
    if (out.length >= CHAT_10050_RECIPIENT_CAP) break;
  }
  return out;
}

export async function resolveRecipientDmRelays(peerPubkey: string): Promise<string[]> {
  const peer = peerPubkey.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(peer)) return [];
  const cached = readCache(peer);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.relays;
  }
  if (lookupsInFlight >= MAX_LOOKUPS_IN_FLIGHT) {
    return cached?.relays ?? [];
  }
  lookupsInFlight += 1;
  let chatRelays: string[] = [];
  const pool = new SimplePool();
  const started = Date.now();
  try {
    chatRelays = await resolveChatRelaySet();
    const filter = { kinds: [10050], authors: [peer], limit: 1 };
    let sawEose = false;
    const batches = await Promise.all(
      chatRelays.map(async (url) => {
        const remaining = LOOKUP_BUDGET_MS - (Date.now() - started);
        if (remaining <= 0) return [] as Event[];
        const result = await queryRelayUntilEose(
          pool,
          url,
          filter,
          Math.min(LOOKUP_MAX_WAIT_MS, remaining),
        );
        if (result.eose) sawEose = true;
        return result.events;
      }),
    );
    let best: Event | null = null;
    for (const events of batches) {
      for (const ev of events) {
        if (ev.kind !== 10050) continue;
        if ((ev.pubkey || "").toLowerCase() !== peer) continue;
        if (!verifyEvent(ev)) continue;
        if (!best || ev.created_at > best.created_at) best = ev;
      }
    }
    const relays = best ? parseRelayTags(best) : [];
    // Cache a found list, or an empty list only after a real EOSE.
    // querySync resolves [] on maxWait timeout, which must not hide a later list.
    if (best || sawEose) {
      writeCache(peer, relays, best?.created_at ?? 0);
    }
    return relays;
  } catch {
    return cached?.relays ?? [];
  } finally {
    pool.close(chatRelays);
    lookupsInFlight = Math.max(0, lookupsInFlight - 1);
  }
}

function queryRelayUntilEose(
  pool: SimplePool,
  url: string,
  filter: { kinds: number[]; authors: string[]; limit: number },
  maxWait: number,
): Promise<{ events: Event[]; eose: boolean }> {
  return new Promise((resolve) => {
    const events: Event[] = [];
    let settled = false;
    let eose = false;
    let closer: { close: (reason?: string) => void } | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        closer?.close("dm-relay-lookup");
      } catch {
        /* */
      }
      resolve({ events, eose });
    };
    const timer = setTimeout(finish, Math.max(1, maxWait));
    try {
      closer = pool.subscribeMany([url], filter, {
        onevent: (ev) => {
          events.push(ev);
        },
        oneose: () => {
          eose = true;
          finish();
        },
      });
      if (settled) {
        try {
          closer.close("dm-relay-lookup");
        } catch {
          /* */
        }
      }
    } catch {
      finish();
    }
  });
}

export async function resolveSendRelaySet(recipientPubkey: string): Promise<string[]> {
  const chatRelays = await resolveChatRelaySet();
  let inbox: string[] = [];
  try {
    inbox = await resolveRecipientDmRelays(recipientPubkey);
  } catch {
    inbox = [];
  }
  return mergeSendRelays({
    home: HOME_RELAY_HINT,
    chatRelays,
    recipientInbox: inbox,
  });
}
