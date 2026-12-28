/**
 * Nostr block store, owner persist, and factory-reset wipe.
 * Chat moderation always uses the mainnet account database.
 */

import * as SecureStore from "expo-secure-store";
import { accountKvGet, accountKvSet, getAccountDb } from "../account/accountDb";
import { getContact } from "../contacts/contactStore";
import {
  CHAT_MODERATION_OWNER_KV_KEY,
  applyChatModerationOwnerRules,
  deleteNostrBlock,
  listNostrBlocksForOwner,
  readModerationOwner,
  writeNostrBlock,
  type SqlAdapter,
} from "./chatModerationSql";
import { normalizePubkeyHex } from "./chatModeration";
import {
  dismissContactShareOffersFromBlocked,
} from "../contacts/contactShareInbox";
import { dropBlockedTextFileOutbox } from "./chatDelete";
import {
  PENDING_IDENTITY_WIPE_SLOT,
  applyIdentityChangeOrQueuePendingWipe,
  identityChangeNeedsPendingWipe,
  pendingIdentityWipeMarkerGone,
  pendingMarkerAfterPersistAttempt,
  pendingWipeConsumeAction,
  planNostrModerationWipe,
  probeModerationTables,
  runPendingIdentityWipeOnDb,
  shouldDeferOwnerFirstPersist,
  wipeNostrChatModerationOnDbStrict,
} from "./chatModerationFailClosed";
import {
  isContactBlocked,
  isNostrPeerBlocked,
  resolveContactBlockPubkeySync,
} from "./chatBlockRead";

const MAINNET = "mainnet" as const;

const SECURE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

let pendingIdentityWipePubkey: string | null = null;

function tryMainnetDb() {
  try {
    return getAccountDb(MAINNET);
  } catch {
    return null;
  }
}

export function mainnetSqlAdapter(): SqlAdapter | null {
  const database = tryMainnetDb();
  if (!database) return null;
  return {
    exec: (sql) => {
      database.execSync(sql);
    },
    run: (sql, params = []) => database.runSync(sql, params as never),
    get: (sql, params = []) =>
      database.getFirstSync(sql, params as never) as never,
    all: (sql, params = []) =>
      database.getAllSync(sql, params as never) as never,
  };
}

async function persistPendingIdentityWipe(pubkey: string): Promise<void> {
  const hex = normalizePubkeyHex(pubkey);
  if (!hex) throw new Error("Chat identity is not ready.");
  const previousMemory = pendingIdentityWipePubkey;
  try {
    await SecureStore.setItemAsync(PENDING_IDENTITY_WIPE_SLOT, hex, SECURE_OPTIONS);
    const stored = await SecureStore.getItemAsync(PENDING_IDENTITY_WIPE_SLOT, SECURE_OPTIONS);
    const result = pendingMarkerAfterPersistAttempt({
      previousMemory,
      writeSucceeded: true,
      readBack: stored,
      newPubkey: hex,
    });
    if (!result.ok) throw new Error("Could not persist the pending identity wipe marker.");
    pendingIdentityWipePubkey = result.memory;
  } catch (error) {
    pendingIdentityWipePubkey = previousMemory;
    throw error instanceof Error ? error : new Error("Could not persist the pending identity wipe marker.");
  }
}

export async function persistPendingIdentityWipeMarker(pubkey: string): Promise<void> {
  await persistPendingIdentityWipe(pubkey);
}

export async function pendingIdentityWipeMarkerMatches(pubkey: string): Promise<boolean> {
  const hex = normalizePubkeyHex(pubkey);
  if (!hex) return false;
  try {
    const stored = await SecureStore.getItemAsync(PENDING_IDENTITY_WIPE_SLOT, SECURE_OPTIONS);
    return normalizePubkeyHex(stored) === hex;
  } catch {
    return pendingIdentityWipePubkey === hex;
  }
}

async function clearPendingIdentityWipe(): Promise<void> {
  pendingIdentityWipePubkey = null;
  await SecureStore.deleteItemAsync(PENDING_IDENTITY_WIPE_SLOT, SECURE_OPTIONS);
  const leftover = await SecureStore.getItemAsync(PENDING_IDENTITY_WIPE_SLOT, SECURE_OPTIONS);
  if (!pendingIdentityWipeMarkerGone(leftover)) {
    throw new Error("Could not clear the pending identity wipe marker.");
  }
}

async function readPendingIdentityWipe(): Promise<string | null> {
  if (pendingIdentityWipePubkey) return pendingIdentityWipePubkey;
  try {
    const stored = await SecureStore.getItemAsync(PENDING_IDENTITY_WIPE_SLOT, SECURE_OPTIONS);
    pendingIdentityWipePubkey = normalizePubkeyHex(stored);
    return pendingIdentityWipePubkey;
  } catch {
    if (pendingIdentityWipePubkey) return pendingIdentityWipePubkey;
    throw new Error("Could not read the pending identity wipe marker.");
  }
}

export async function rollbackPendingIdentityWipeMarker(): Promise<void> {
  pendingIdentityWipePubkey = null;
  try {
    await SecureStore.deleteItemAsync(PENDING_IDENTITY_WIPE_SLOT, SECURE_OPTIONS);
  } catch {
    /* best-effort rollback after a failed nsec write */
  }
}

async function consumePendingIdentityWipeBeforeOwnerPersist(
  db: SqlAdapter,
  activeOwnerPubkey: string | null,
): Promise<void> {
  const marker = await readPendingIdentityWipe();
  const action = pendingWipeConsumeAction(marker, activeOwnerPubkey);
  if (action === "none" || action === "defer") return;
  if (action === "clear_stale") {
    await clearPendingIdentityWipe();
    return;
  }
  if (!marker) return;
  runPendingIdentityWipeOnDb(db, marker);
  await clearPendingIdentityWipe();
}

export async function applyIdentityChangeAfterStore(opts: {
  previousNsecPresent: boolean;
  previousPubkey: string | null;
  newPubkey: string;
  storeSucceeded: boolean;
}): Promise<void> {
  if (!opts.storeSucceeded) return;
  const needsWipe = identityChangeNeedsPendingWipe(opts);
  if (!needsWipe) {
    const db = mainnetSqlAdapter();
    if (!db) return;
    applyIdentityChangeOrQueuePendingWipe(db, opts);
    return;
  }
  const db = mainnetSqlAdapter();
  if (!db) {
    if (!(await pendingIdentityWipeMarkerMatches(opts.newPubkey))) {
      await persistPendingIdentityWipe(opts.newPubkey);
    }
    return;
  }
  try {
    applyIdentityChangeOrQueuePendingWipe(db, opts);
    await clearPendingIdentityWipe();
  } catch (error) {
    if (!(await pendingIdentityWipeMarkerMatches(opts.newPubkey))) {
      await persistPendingIdentityWipe(opts.newPubkey);
    }
    throw error instanceof Error ? error : new Error("Identity-change moderation wipe did not finish.");
  }
}

export function readStoredModerationOwner(): string | null {
  try {
    return normalizePubkeyHex(accountKvGet(MAINNET, CHAT_MODERATION_OWNER_KV_KEY));
  } catch {
    return null;
  }
}

export async function applyChatModerationOwner(currentPubkey: string | null): Promise<void> {
  const db = mainnetSqlAdapter();
  if (!db) return;
  try {
    await consumePendingIdentityWipeBeforeOwnerPersist(db, currentPubkey);
    applyChatModerationOwnerRules(db, currentPubkey);
  } catch (e) {
    console.warn("[basic] chat moderation owner persist failed", e);
  }
}

export async function ensureChatModerationOwner(): Promise<void> {
  try {
    const { readNostrPubkeyForModeration } = await import("../nostr/identityStore");
    const pubkey = await readNostrPubkeyForModeration();
    await applyChatModerationOwner(pubkey);
  } catch (e) {
    console.warn("[basic] ensureChatModerationOwner failed", e);
  }
}

export { isNostrPeerBlocked, isContactBlocked, resolveContactBlockPubkeySync };

function notifyChat(): void {
  void import("./chatStore")
    .then((mod) => mod.notifyChatStore())
    .catch(() => {
      /* store may be unavailable during boot */
    });
}

export function listBlockedNostrSenders(): Array<{
  peerPubkey: string;
  contactId: string | null;
  blockedAt: number;
}> {
  const owner = readStoredModerationOwner();
  if (!owner) return [];
  const db = mainnetSqlAdapter();
  if (!db) return [];
  return listNostrBlocksForOwner(db, owner).map((row) => ({
    peerPubkey: row.peer_pubkey,
    contactId: row.contact_id,
    blockedAt: row.blocked_at,
  }));
}

export async function blockNostrPeer(opts: {
  peerPubkey: string;
  contactId?: string | null;
}): Promise<void> {
  const peer = normalizePubkeyHex(opts.peerPubkey);
  if (!peer) throw new Error("Could not resolve a Nostr public key for this sender.");
  await ensureChatModerationOwner();
  const owner = readStoredModerationOwner();
  if (!owner) throw new Error("Chat identity is not ready.");
  const db = mainnetSqlAdapter();
  if (!db) throw new Error("Chat database is not ready.");
  writeNostrBlock(db, {
    ownerPubkey: owner,
    peerPubkey: peer,
    contactId: opts.contactId ?? null,
  });
  dropBlockedTextFileOutbox(peer);
  await dismissContactShareOffersFromBlocked(peer);
  notifyChat();
  try {
    const { pushMeshBlockUnion } = await import("../mesh/meshBlockUnion");
    await pushMeshBlockUnion();
  } catch {
    /* mesh union push is best effort */
  }
}

export async function unblockNostrPeer(peerPubkey: string): Promise<void> {
  const peer = normalizePubkeyHex(peerPubkey);
  if (!peer) throw new Error("Could not resolve a Nostr public key for this sender.");
  await ensureChatModerationOwner();
  const owner = readStoredModerationOwner();
  if (!owner) throw new Error("Chat identity is not ready.");
  const db = mainnetSqlAdapter();
  if (!db) throw new Error("Chat database is not ready.");
  deleteNostrBlock(db, owner, peer);
  notifyChat();
  try {
    const { pushMeshBlockUnion } = await import("../mesh/meshBlockUnion");
    await pushMeshBlockUnion();
  } catch {
    /* mesh union push is best effort */
  }
}

export async function resolveBlockPubkeyForContact(contactId: string): Promise<string> {
  const sync = resolveContactBlockPubkeySync(contactId);
  if (sync) return sync;
  const contact = getContact(contactId);
  if (!contact) throw new Error("Could not resolve a Nostr public key for this sender.");
  const { resolveContactPeerPubkey } = await import("./contactPeer");
  const resolved = await resolveContactPeerPubkey(contact);
  if (!resolved.ok) throw new Error("Could not resolve a Nostr public key for this sender.");
  const hex = normalizePubkeyHex(resolved.pubkeyHex);
  if (!hex) throw new Error("Could not resolve a Nostr public key for this sender.");
  return hex;
}

async function wipePendingIdentityWipeMarker(): Promise<void> {
  pendingIdentityWipePubkey = null;
  try {
    await SecureStore.deleteItemAsync(PENDING_IDENTITY_WIPE_SLOT, SECURE_OPTIONS);
  } catch {
    throw new Error("Could not wipe chat moderation.");
  }
  let leftover: string | null = null;
  try {
    leftover = await SecureStore.getItemAsync(PENDING_IDENTITY_WIPE_SLOT, SECURE_OPTIONS);
  } catch {
    throw new Error("Could not wipe chat moderation.");
  }
  if (leftover) throw new Error("Could not wipe chat moderation.");
}

export async function wipeNostrChatModerationLocal(): Promise<void> {
  let db: SqlAdapter | null = null;
  let openFailed = false;
  try {
    const database = getAccountDb(MAINNET);
    db = {
      exec: (sql) => {
        database.execSync(sql);
      },
      run: (sql, params = []) => database.runSync(sql, params as never),
      get: (sql, params = []) => database.getFirstSync(sql, params as never) as never,
      all: (sql, params = []) => database.getAllSync(sql, params as never) as never,
    };
  } catch {
    openFailed = true;
  }
  const probe = db ? probeModerationTables(db) : "error";
  const plan = planNostrModerationWipe({
    dbFileExists: true,
    openFailed,
    tablesPresent: probe === "present",
    probeFailed: !openFailed && probe === "error",
  });
  if (plan === "fail" || (plan === "wipe" && !db)) {
    throw new Error("Could not wipe chat moderation.");
  }
  if (plan === "wipe" && db) {
    try {
      wipeNostrChatModerationOnDbStrict(db);
    } catch {
      throw new Error("Could not wipe chat moderation.");
    }
  }
  await wipePendingIdentityWipeMarker();
}

export function persistOwnerKeyIfPossible(pubkey: string): void {
  const hex = normalizePubkeyHex(pubkey);
  if (!hex) return;
  if (shouldDeferOwnerFirstPersist(pendingIdentityWipePubkey)) return;
  try {
    accountKvSet(MAINNET, CHAT_MODERATION_OWNER_KV_KEY, hex);
  } catch {
    /* DB may not exist yet */
  }
}

export { readModerationOwner };
