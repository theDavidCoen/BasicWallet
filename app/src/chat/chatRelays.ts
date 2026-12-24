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
  const started = Date.now();
  try {
    chatRelays = await resolveChatRelaySet();
    const filter = { kinds: [10050], authors: [peer], limit: 1 };
    const batches = await Promise.all(
      chatRelays.map(async (url) => {
        const remaining = LOOKUP_BUDGET_MS - (Date.now() - started);
        if (remaining <= 0) return { events: [] as Event[], eose: false };
        return queryRelayUntilEose(
          url,
          filter,
          Math.min(LOOKUP_MAX_WAIT_MS, remaining),
        );
      }),
    );
    let best: Event | null = null;
    for (const batch of batches) {
      for (const ev of batch.events) {
        if (ev.kind !== 10050) continue;
        if ((ev.pubkey || "").toLowerCase() !== peer) continue;
        if (!verifyEvent(ev)) continue;
        if (!best || ev.created_at > best.created_at) best = ev;
      }
    }
    const relays = best ? parseRelayTags(best) : [];
    // Cache a found list always. Cache an empty list only when every queried
    // relay returned a real EOSE and no valid kind 10050 event was found.
    // Connection failures, early closes, and timeouts must not hide a later list.
    const allRelaysEose =
      chatRelays.length > 0 && batches.every((batch) => batch.eose);
    if (best) {
      writeCache(peer, relays, best.created_at);
    } else if (allRelaysEose) {
      writeCache(peer, [], 0);
    }
    return relays;
  } catch {
    return cached?.relays ?? [];
  } finally {
    lookupsInFlight = Math.max(0, lookupsInFlight - 1);
  }
}

function isMinimalNostrEvent(value: unknown): value is Event {
  if (!value || typeof value !== "object") return false;
  const ev = value as Record<string, unknown>;
  return (
    typeof ev.id === "string" &&
    typeof ev.pubkey === "string" &&
    typeof ev.sig === "string" &&
    typeof ev.content === "string" &&
    typeof ev.kind === "number" &&
    typeof ev.created_at === "number" &&
    Array.isArray(ev.tags)
  );
}

function closeLookupSocket(ws: WebSocket): void {
  try {
    const maybeTerminate = (ws as WebSocket & { terminate?: () => void }).terminate;
    if (typeof maybeTerminate === "function") {
      maybeTerminate.call(ws);
      return;
    }
  } catch {
    /* fall through to close() */
  }
  try {
    if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) {
      ws.close();
    }
  } catch {
    /* */
  }
}

type NodeSocketHandle = {
  constructor?: { name?: string };
  connecting?: boolean;
  destroyed?: boolean;
  destroy?: () => void;
};

function snapshotConnectingSockets(): Set<object> | null {
  const proc = (
    globalThis as typeof globalThis & {
      process?: { _getActiveHandles?: () => object[] };
    }
  ).process;
  if (!proc || typeof proc._getActiveHandles !== "function") return null;
  try {
    return new Set(
      proc._getActiveHandles().filter((handle) => {
        const sock = handle as NodeSocketHandle;
        return sock?.constructor?.name === "Socket" && sock.connecting === true;
      }),
    );
  } catch {
    return null;
  }
}

function captureOwnedConnectingSockets(before: Set<object> | null): object[] {
  if (!before) return [];
  const after = snapshotConnectingSockets();
  if (!after) return [];
  return [...after].filter((sock) => !before.has(sock));
}

function destroyOwnedSockets(owned: object[]): void {
  for (const handle of owned) {
    try {
      const sock = handle as NodeSocketHandle;
      if (!sock.destroyed && typeof sock.destroy === "function") {
        sock.destroy();
      }
    } catch {
      /* Node blackhole connects can ignore close() until the TCP timeout */
    }
  }
}

export async function queryRelayUntilEose(
  url: string,
  filter: { kinds: number[]; authors: string[]; limit: number },
  maxWait: number,
): Promise<{ events: Event[]; eose: boolean }> {
  const events: Event[] = [];
  const waitMs = Math.max(1, maxWait);
  const subId = `dm10050-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  return new Promise((resolve) => {
    let settled = false;
    let ws: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ownedSockets: object[] = [];

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        closeLookupSocket(ws);
      }
      destroyOwnedSockets(ownedSockets);
      ownedSockets = [];
    };

    const settle = (eose: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ events, eose });
    };

    timer = setTimeout(() => {
      settle(false);
    }, waitMs);

    try {
      const before = snapshotConnectingSockets();
      ws = new WebSocket(url);
      ownedSockets = captureOwnedConnectingSockets(before);
    } catch {
      settle(false);
      return;
    }

    ws.onopen = () => {
      if (settled || !ws) return;
      try {
        ws.send(JSON.stringify(["REQ", subId, filter]));
      } catch {
        settle(false);
      }
    };

    ws.onmessage = (ev) => {
      if (settled) return;
      let parsed: unknown;
      try {
        const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      if (!Array.isArray(parsed) || parsed.length < 2) return;
      const type = parsed[0];
      const id = parsed[1];
      if (id !== subId) return;
      if (type === "EVENT") {
        if (isMinimalNostrEvent(parsed[2])) events.push(parsed[2]);
        return;
      }
      if (type === "EOSE") {
        try {
          ws?.send(JSON.stringify(["CLOSE", subId]));
        } catch {
          /* best-effort CLOSE */
        }
        settle(true);
        return;
      }
      if (type === "CLOSED") {
        settle(false);
      }
    };

    ws.onerror = () => {
      settle(false);
    };

    ws.onclose = () => {
      settle(false);
    };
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
