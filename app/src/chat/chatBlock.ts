/**
 * Nostr block store, owner persist, and factory-reset wipe.
 * Chat moderation always uses the mainnet account database.
 */

import { accountKvGet, accountKvSet, getAccountDb } from "../account/accountDb";
import { getContact } from "../contacts/contactStore";
import { decode } from "nostr-tools/nip19";
import {
  CHAT_MODERATION_OWNER_KV_KEY,
  applyChatModerationOwnerRules,
  applyIdentityStoreAfterSuccessfulWrite,
  deleteNostrBlock,
  isNostrPeerBlockedOnDb,
  listNostrBlocksForOwner,
  readModerationOwner,
  wipeNostrChatModerationOnDb,
  writeNostrBlock,
  type SqlAdapter,
} from "./chatModerationSql";
import { normalizePubkeyHex } from "./chatModeration";
import {
  dismissContactShareOffersFromBlocked,
} from "../contacts/contactShareInbox";
import { dropBlockedTextFileOutbox } from "./chatDelete";

const MAINNET = "mainnet" as const;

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
    run: (sql, params = []) => {
      database.runSync(sql, params as never);
    },
    get: (sql, params = []) =>
      database.getFirstSync(sql, params as never) as never,
    all: (sql, params = []) =>
      database.getAllSync(sql, params as never) as never,
  };
}

export function readStoredModerationOwner(): string | null {
  try {
    return normalizePubkeyHex(accountKvGet(MAINNET, CHAT_MODERATION_OWNER_KV_KEY));
  } catch {
    return null;
  }
}

export function applyChatModerationOwner(currentPubkey: string | null): void {
  const db = mainnetSqlAdapter();
  if (!db) return;
  try {
    applyChatModerationOwnerRules(db, currentPubkey);
  } catch (e) {
    console.warn("[basic] chat moderation owner persist failed", e);
  }
}

export async function ensureChatModerationOwner(): Promise<void> {
  try {
    const { readNostrPubkeyForModeration } = await import("../nostr/identityStore");
    const pubkey = await readNostrPubkeyForModeration();
    applyChatModerationOwner(pubkey);
  } catch (e) {
    console.warn("[basic] ensureChatModerationOwner failed", e);
  }
}

export function applyIdentityChangeAfterStore(opts: {
  previousNsecPresent: boolean;
  previousPubkey: string | null;
  newPubkey: string;
  storeSucceeded: boolean;
}): void {
  const db = mainnetSqlAdapter();
  if (!db) return;
  const run = () => applyIdentityStoreAfterSuccessfulWrite(db, opts);
  try {
    run();
  } catch (e) {
    console.warn("[basic] identity-change moderation wipe failed, retrying", e);
    try {
      run();
    } catch (retryError) {
      console.warn("[basic] identity-change moderation wipe retry failed", retryError);
    }
  }
}

export function isNostrPeerBlocked(pubkey: string | null | undefined): boolean {
  const peer = normalizePubkeyHex(pubkey ?? null);
  if (!peer) return false;
  const db = mainnetSqlAdapter();
  if (!db) return false;
  return isNostrPeerBlockedOnDb(db, peer);
}

function contactNpubHex(contactId: string): string | null {
  const contact = getContact(contactId);
  if (!contact) return null;
  const npubIdent = contact.identifiers.find((i) => i.kind === "npub" && i.value.trim());
  if (!npubIdent) return null;
  try {
    const decoded = decode(npubIdent.value.trim().toLowerCase());
    if (decoded.type !== "npub") return null;
    const data = decoded.data;
    const pubkeyHex =
      typeof data === "string"
        ? data.toLowerCase()
        : Array.from(data as Uint8Array)
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("");
    return normalizePubkeyHex(pubkeyHex);
  } catch {
    return null;
  }
}

export function resolveContactBlockPubkeySync(contactId: string): string | null {
  try {
    const row = getAccountDb(MAINNET).getFirstSync<{ peer_pubkey: string | null }>(
      `SELECT peer_pubkey FROM chat_thread WHERE contact_id = ?`,
      [contactId],
    );
    const fromThread = normalizePubkeyHex(row?.peer_pubkey ?? null);
    if (fromThread) return fromThread;
  } catch {
    /* db may be closed */
  }
  return contactNpubHex(contactId);
}

function notifyChat(): void {
  void import("./chatStore")
    .then((mod) => mod.notifyChatStore())
    .catch(() => {
      /* store may be unavailable during boot */
    });
}

export function isContactBlocked(contactId: string): boolean {
  const peer = resolveContactBlockPubkeySync(contactId);
  if (peer && isNostrPeerBlocked(peer)) return true;
  const owner = readStoredModerationOwner();
  if (!owner) return false;
  const db = mainnetSqlAdapter();
  if (!db) return false;
  try {
    const row = db.get<{ peer_pubkey: string }>(
      `SELECT peer_pubkey FROM chat_nostr_block WHERE owner_pubkey = ? AND contact_id = ? LIMIT 1`,
      [owner, contactId],
    );
    return !!row;
  } catch {
    return false;
  }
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
}

export async function unblockNostrPeer(peerPubkey: string): Promise<void> {
  const peer = normalizePubkeyHex(peerPubkey);
  if (!peer) throw new Error("Could not resolve a Nostr public key for this sender.");
  await ensureChatModerationOwner();
  const owner = readStoredModerationOwner();
  if (!owner) return;
  const db = mainnetSqlAdapter();
  if (!db) return;
  deleteNostrBlock(db, owner, peer);
  notifyChat();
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

export function wipeNostrChatModerationLocal(): void {
  const db = mainnetSqlAdapter();
  if (!db) return;
  try {
    wipeNostrChatModerationOnDb(db);
  } catch (e) {
    console.warn("[basic] nostr chat moderation wipe failed", e);
  }
}

export function persistOwnerKeyIfPossible(pubkey: string): void {
  const hex = normalizePubkeyHex(pubkey);
  if (!hex) return;
  try {
    accountKvSet(MAINNET, CHAT_MODERATION_OWNER_KV_KEY, hex);
  } catch {
    /* DB may not exist yet */
  }
}

export { readModerationOwner };
