/**
 * Watch Nostr relays for NIP-17 gift wraps (kind 1059) addressed to us.
 * Demux: contact share + Pay in Chat envelopes on one subscription.
 * Live WS + catch-up on boot / AppState foreground.
 * Never Promise.race a waitFor* — always stop() on teardown.
 */

import { AppState, type AppStateStatus } from "react-native";
import { SimplePool, type SubCloser } from "nostr-tools/pool";
import { unwrapEvent } from "nostr-tools/nip17";
import type { Event } from "nostr-tools/core";
import {
  CONTACT_SHARE_KIND,
  parseContactShareMessage,
} from "./contactShare";
import {
  enqueueContactShareOffer,
  markContactShareWrapSeen,
} from "./contactShareInbox";
import { markChatWrapSeen } from "../chat/chatStore";
import { ensureChatModerationOwner } from "../chat/chatBlock";
import { inboundModerationDecision } from "../chat/chatIngest";
import { parseChatEnvelope } from "../chat/chatEnvelope";
import { ingestChatEnvelope, ingestBitchat1, ingestPlaintextRumor } from "../chat/chatIngest";
import { flushChatOutbox } from "../chat/chatActions";
import { classifyChatRumor } from "../chat/chatRumor";
import { isGeohashLocationRumor, shouldDropBotThreadRumor } from "../chat/chatPeerFormat";
import { isHomeTourUiOpen } from "../home/homeTour";
import { CURSOR_BOT_CONTACT_ID } from "../agent/botConstants";
import { readBotMeta } from "../agent/botIdentity";
import { findContactIdByPeerPubkey } from "../chat/contactPeer";
import { listContacts } from "./contactStore";
import { resolveChatRelaySet, noteChatRelaySet } from "../chat/chatRelays";
import { loadNostrKeyPairForCrypto, hasNostrIdentity } from "../nostr/identityStore";

/** Debounce catch-up so resume / boot / rapid focus do not hammer relays. */
const CATCH_UP_MIN_MS = 30_000;
/** Lookback for catch-up queries (live sub still gets new events). */
const CATCH_UP_LOOKBACK_SEC = 60 * 60 * 48;
const CATCH_UP_LIMIT = 32;
/** Per-relay wait — sequential 4s×N relays froze Xiaomi (α71). */
const CATCH_UP_MAX_WAIT_MS = 1_500;

async function resolveRelays(): Promise<string[]> {
  return resolveChatRelaySet();
}

type WatchState = {
  pool: SimplePool;
  closer: SubCloser;
  urls: string[];
};

let state: WatchState | null = null;
let startInFlight: Promise<void> | null = null;
let lastCatchUpAt = 0;
let appStateBound = false;
let catchUpInFlight: Promise<void> | null = null;

async function handleWrap(ev: Event, sk: Uint8Array, ourPubkey: string): Promise<void> {
  if (ev.kind !== CONTACT_SHARE_KIND) return;
  let rumor;
  try {
    rumor = unwrapEvent(ev, sk);
  } catch {
    return;
  }
  if (!rumor?.content || typeof rumor.content !== "string") return;
  if (rumor.kind !== 14) return;
  if (isGeohashLocationRumor(rumor)) return;

  const peer =
    typeof rumor.pubkey === "string" ? rumor.pubkey.toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(peer)) return;
  if (peer === ourPubkey.toLowerCase()) return;

  if (isHomeTourUiOpen()) return;

  await ensureChatModerationOwner();

  const classification = classifyChatRumor(rumor.content);
  let botPubkey: string | null = null;
  try {
    const meta = await readBotMeta();
    botPubkey = meta?.botPubkey ?? null;
  } catch {
    botPubkey = null;
  }
  const contactId = findContactIdByPeerPubkey(peer, listContacts());
  if (
    shouldDropBotThreadRumor({
      contactId,
      senderPubkey: peer,
      botContactId: CURSOR_BOT_CONTACT_ID,
      botPubkey,
      classification,
    })
  ) {
    return;
  }

  const rumorCreatedAtSec =
    typeof rumor.created_at === "number" ? rumor.created_at : undefined;

  if (classification === "basic_json") {
    const chat = parseChatEnvelope(rumor.content.trimStart());
    if (!chat) return;
    await ingestChatEnvelope({
      envelope: chat,
      peerPubkey: peer,
      wrapEventId: ev.id,
      wrapCreatedAtSec:
        typeof ev.created_at === "number" ? ev.created_at : undefined,
    });
    return;
  }

  if (classification === "other_json") {
    const msg = parseContactShareMessage(rumor.content.trimStart());
    if (!msg) return;
    const shareModeration = await inboundModerationDecision(peer, false);
    if (shareModeration.kind === "refuse_unseen") return;
    if (shareModeration.kind === "drop_blocked") {
      await markContactShareWrapSeen(ev.id);
      markChatWrapSeen(ev.id);
      return;
    }
    await enqueueContactShareOffer(ev.id, msg, peer);
    return;
  }

  if (classification === "bitchat1") {
    await ingestBitchat1({
      content: rumor.content,
      peerPubkey: peer,
      wrapEventId: ev.id,
      rumorCreatedAtSec,
    });
    return;
  }

  if (classification === "plaintext") {
    await ingestPlaintextRumor({
      content: rumor.content.trimStart(),
      peerPubkey: peer,
      wrapEventId: ev.id,
      rumorCreatedAtSec,
    });
  }
}

/**
 * Start (or no-op if already running) a long-lived gift-wrap subscription.
 * Call stopContactShareWatch on logout / remount.
 */
export function startContactShareWatch(): void {
  if (state || startInFlight) return;
  startInFlight = (async () => {
    try {
      if (!(await hasNostrIdentity())) return;
      const pair = await loadNostrKeyPairForCrypto();
      if (!pair) return;

      const urls = await resolveRelays();
      noteChatRelaySet(urls);
      const pool = new SimplePool({ enableReconnect: true });
      const since = Math.floor(Date.now() / 1000) - 60 * 60 * 24 * 7; // 7d lookback
      const closer = pool.subscribe(
        urls,
        {
          kinds: [CONTACT_SHARE_KIND],
          "#p": [pair.pubkey],
          since,
        },
        {
          onevent: (ev) => {
            void handleWrap(ev, pair.sk, pair.pubkey);
          },
        },
      );
      state = { pool, closer, urls };
    } catch (e) {
      console.warn("[basic] gift-wrap watch failed to start", e);
    } finally {
      startInFlight = null;
    }
  })();
}

export function stopContactShareWatch(): void {
  const s = state;
  state = null;
  if (!s) return;
  try {
    s.closer.close("stop");
  } catch {
    /* ignore */
  }
  try {
    s.pool.close(s.urls);
  } catch {
    /* ignore */
  }
}

/**
 * One-shot relay query for recent gift wraps (missed while backgrounded / WS down).
 * Separate short-lived pool; always closed in finally. Debounced + capped.
 */
export async function catchUpContactShares(opts?: { force?: boolean }): Promise<void> {
  const now = Date.now();
  if (!opts?.force && now - lastCatchUpAt < CATCH_UP_MIN_MS) return;
  if (catchUpInFlight) return catchUpInFlight;

  lastCatchUpAt = now;
  catchUpInFlight = (async () => {
    try {
      if (!(await hasNostrIdentity())) return;
      const pair = await loadNostrKeyPairForCrypto();
      if (!pair) return;

      const urls = await resolveRelays();
      const pool = new SimplePool();
      const since = Math.floor(Date.now() / 1000) - CATCH_UP_LOOKBACK_SEC;
      const filter = {
        kinds: [CONTACT_SHARE_KIND],
        "#p": [pair.pubkey],
        since,
        limit: CATCH_UP_LIMIT,
      };

      try {
        const batches = await Promise.all(
          urls.map(async (url) => {
            try {
              return await pool.querySync([url], filter, {
                maxWait: CATCH_UP_MAX_WAIT_MS,
              });
            } catch (e) {
              console.warn("[basic] gift-wrap catch-up relay failed", url, e);
              return [] as Event[];
            }
          }),
        );
        const seen = new Set<string>();
        for (const events of batches) {
          for (const ev of events) {
            if (!ev?.id || seen.has(ev.id)) continue;
            seen.add(ev.id);
            await handleWrap(ev, pair.sk, pair.pubkey);
          }
        }
      } finally {
        pool.close(urls);
      }
      void flushChatOutbox();
    } catch (e) {
      console.warn("[basic] gift-wrap catch-up failed", e);
    } finally {
      catchUpInFlight = null;
    }
  })();

  return catchUpInFlight;
}

/**
 * Fetch + ingest one gift-wrap by id (push deep-link). Always closes the pool.
 */
export async function catchUpGiftWrapByEventId(eventId: string): Promise<void> {
  const id = eventId.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(id)) return;
  try {
    if (!(await hasNostrIdentity())) return;
    const pair = await loadNostrKeyPairForCrypto();
    if (!pair) return;
    const urls = await resolveChatRelaySet();
    const pool = new SimplePool();
    try {
      const batches = await Promise.all(
        urls.map(async (url) => {
          try {
            return await pool.querySync([url], { ids: [id] }, { maxWait: 1_500 });
          } catch {
            return [] as Event[];
          }
        }),
      );
      for (const events of batches) {
        for (const ev of events) {
          if (ev?.id === id) await handleWrap(ev, pair.sk, pair.pubkey);
        }
      }
    } finally {
      pool.close(urls);
    }
  } catch (e) {
    console.warn("[basic] gift-wrap by-id catch-up failed", e);
  }
}

/**
 * Unwrap one gift wrap by id and return the rumor sender pubkey.
 * Same by-id query and wait bound as catchUpGiftWrapByEventId. Does not store a chat row.
 */
export async function resolveGiftWrapSenderPubkey(
  eventId: string,
): Promise<string | null> {
  const id = eventId.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(id)) return null;
  try {
    if (!(await hasNostrIdentity())) return null;
    const pair = await loadNostrKeyPairForCrypto();
    if (!pair) return null;
    const urls = await resolveChatRelaySet();
    const pool = new SimplePool();
    try {
      const batches = await Promise.all(
        urls.map(async (url) => {
          try {
            return await pool.querySync([url], { ids: [id] }, { maxWait: 1_500 });
          } catch {
            return [] as Event[];
          }
        }),
      );
      for (const events of batches) {
        for (const ev of events) {
          if (ev?.id !== id) continue;
          try {
            const rumor = unwrapEvent(ev, pair.sk);
            const peer =
              typeof rumor?.pubkey === "string" ? rumor.pubkey.toLowerCase() : "";
            if (/^[0-9a-f]{64}$/.test(peer)) return peer;
          } catch {
            return null;
          }
        }
      }
      return null;
    } finally {
      pool.close(urls);
    }
  } catch (e) {
    console.warn("[basic] gift-wrap sender resolve failed", e);
    return null;
  }
}

/** Foreground / boot: refresh live sub + debounced catch-up. */
export function resumeContactShareWatch(): void {
  stopContactShareWatch();
  startContactShareWatch();
  void catchUpContactShares();
  void flushChatOutbox();
}

export async function restartContactShareWatchIfRelaysChanged(): Promise<void> {
  const urls = await resolveChatRelaySet();
  if (noteChatRelaySet(urls) || (state && state.urls.join(",") !== urls.join(","))) {
    resumeContactShareWatch();
  }
}

function bindAppStateResume(): void {
  if (appStateBound) return;
  appStateBound = true;
  let last: AppStateStatus = AppState.currentState;
  AppState.addEventListener("change", (next) => {
    if (last.match(/inactive|background/) && next === "active") {
      resumeContactShareWatch();
    }
    last = next;
  });
}

/** Boot helper for reminder mount. */
export function queueContactShareWatchBoot(): void {
  bindAppStateResume();
  startContactShareWatch();
  void catchUpContactShares();
  void flushChatOutbox();
}

/** Alias for Pay in Chat call sites. */
export const resumeGiftWrapWatch = resumeContactShareWatch;
export const catchUpGiftWraps = catchUpContactShares;
