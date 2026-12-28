/**
 * Shared fail-closed Nostr block reader.
 * chatStore, ingest, UI, unread counts, and push routing all use this module.
 * Must not import chatStore or chatDelete.
 */

import { accountKvGet, getAccountDb } from "../account/accountDb";
import { getContact } from "../contacts/contactStore";
import { decode } from "nostr-tools/nip19";
import {
  CHAT_MODERATION_OWNER_KV_KEY,
  isNostrPeerBlockedOnDb,
  type SqlAdapter,
} from "./chatModerationSql";
import { normalizePubkeyHex } from "./chatModeration";

const MAINNET = "mainnet" as const;

function tryMainnetDb() {
  try {
    return getAccountDb(MAINNET);
  } catch {
    return null;
  }
}

function mainnetSqlAdapter(): SqlAdapter | null {
  const database = tryMainnetDb();
  if (!database) return null;
  return {
    exec: (sql) => {
      database.execSync(sql);
    },
    run: (sql, params = []) => database.runSync(sql, params as never),
    get: (sql, params = []) => database.getFirstSync(sql, params as never) as never,
    all: (sql, params = []) => database.getAllSync(sql, params as never) as never,
  };
}

function readStoredModerationOwner(): string | null {
  try {
    return normalizePubkeyHex(accountKvGet(MAINNET, CHAT_MODERATION_OWNER_KV_KEY));
  } catch {
    return null;
  }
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
    return null;
  }
  return contactNpubHex(contactId);
}

function missingOwnerUiBlocked(db: SqlAdapter): boolean {
  try {
    const row = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM chat_nostr_block`);
    return (row?.n ?? 0) > 0;
  } catch {
    return true;
  }
}

/**
 * UI block read. DB or query failure fails closed.
 * Missing owner on a clean upgrade with no block rows is unblocked.
 * Missing owner with leftover block rows fails closed until ensure reconciles.
 */
export function isNostrPeerBlocked(pubkey: string | null | undefined): boolean {
  const peer = normalizePubkeyHex(pubkey ?? null);
  if (!peer) return false;
  const db = mainnetSqlAdapter();
  if (!db) return true;
  try {
    return isNostrPeerBlockedOnDb(db, peer);
  } catch {
    return true;
  }
}

export function isContactBlocked(contactId: string): boolean {
  const db = mainnetSqlAdapter();
  if (!db) return true;
  const owner = readStoredModerationOwner();
  if (!owner) return missingOwnerUiBlocked(db);
  const peer = resolveContactBlockPubkeySync(contactId);
  if (peer && isNostrPeerBlocked(peer)) return true;
  try {
    const row = db.get<{ peer_pubkey: string }>(
      `SELECT peer_pubkey FROM chat_nostr_block WHERE owner_pubkey = ? AND contact_id = ? LIMIT 1`,
      [owner, contactId],
    );
    return !!row;
  } catch {
    return true;
  }
}
