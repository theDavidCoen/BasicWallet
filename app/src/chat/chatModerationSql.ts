/**
 * Node-safe account moderation SQL and sqlite-adapter operations.
 * Must not import expo-sqlite, expo-secure-store, accountDb, or chatStore.
 */

import {
  classifyOutboxPayload,
  isDeletableChatMessage,
  isPaymentRecord,
  normalizePubkeyHex,
} from "./chatModeration";

export const CHAT_MODERATION_OWNER_KV_KEY = "chat.moderation.owner_pubkey.v1";

export const CHAT_NOSTR_BLOCK_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS chat_nostr_block (
  owner_pubkey TEXT NOT NULL,
  peer_pubkey TEXT NOT NULL,
  contact_id TEXT,
  blocked_at INTEGER NOT NULL,
  PRIMARY KEY (owner_pubkey, peer_pubkey)
);
`;

export type SqlAdapter = {
  exec(sql: string): void;
  run(sql: string, params?: unknown[]): { changes?: number } | void;
  get<T>(sql: string, params?: unknown[]): T | null;
  all<T>(sql: string, params?: unknown[]): T[];
};

export type ChatMessageSqlRow = {
  id: string;
  contact_id: string;
  kind: string;
  direction: string;
  body_text: string | null;
  amount_sats: number | null;
  status: string | null;
  request_id: string | null;
  payment_id: string | null;
  nostr_event_id: string | null;
  created_at: number;
  pay_to_json: string | null;
  attachment_id: string | null;
};

export type ChatOutboxSqlRow = {
  id: string;
  payload_json: string;
  recipient_pubkey: string;
  contact_id: string | null;
  local_message_id: string | null;
};

export type DeleteMode = "conversation" | "clear" | "message";

export class ChatDeleteRefusedError extends Error {
  readonly code = "pay_in_flight";
  constructor(message = "Cannot delete while a payment in this conversation is in flight.") {
    super(message);
    this.name = "ChatDeleteRefusedError";
  }
}

function kvGet(db: SqlAdapter, key: string): string | null {
  try {
    const row = db.get<{ value: string }>(`SELECT value FROM account_kv WHERE key = ?`, [key]);
    return row?.value ?? null;
  } catch {
    return null;
  }
}

function kvSet(db: SqlAdapter, key: string, value: string): void {
  db.run(`INSERT OR REPLACE INTO account_kv (key, value) VALUES (?, ?)`, [key, value]);
}

function kvDelete(db: SqlAdapter, key: string): void {
  db.run(`DELETE FROM account_kv WHERE key = ?`, [key]);
}

export function readModerationOwner(db: SqlAdapter): string | null {
  return normalizePubkeyHex(kvGet(db, CHAT_MODERATION_OWNER_KV_KEY));
}

export function writeModerationOwner(db: SqlAdapter, pubkey: string): void {
  const hex = normalizePubkeyHex(pubkey);
  if (!hex) throw new Error("Owner pubkey must be lowercase 64-hex.");
  kvSet(db, CHAT_MODERATION_OWNER_KV_KEY, hex);
}

export function deleteOtherOwnerBlocks(db: SqlAdapter, ownerPubkey: string): void {
  const hex = normalizePubkeyHex(ownerPubkey);
  if (!hex) throw new Error("Chat identity is not ready.");
  db.run(`DELETE FROM chat_nostr_block WHERE owner_pubkey != ?`, [hex]);
}

export function deleteAllNostrBlocks(db: SqlAdapter): void {
  db.run(`DELETE FROM chat_nostr_block`);
}

export function deleteAllSeenWraps(db: SqlAdapter): void {
  db.run(`DELETE FROM chat_seen_wrap`);
}

export function countSeenWrapsOnDb(db: SqlAdapter): number {
  const row = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM chat_seen_wrap`);
  return row?.n ?? 0;
}

export function countOtherOwnerBlocksOnDb(db: SqlAdapter, ownerPubkey: string): number {
  const hex = normalizePubkeyHex(ownerPubkey);
  if (!hex) throw new Error("Chat identity is not ready.");
  const row = db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM chat_nostr_block WHERE owner_pubkey != ?`,
    [hex],
  );
  return row?.n ?? 0;
}

export function verifyIdentityChangeWipeOnDb(
  db: SqlAdapter,
  opts: { newPubkey: string; deleteAllBlocks: boolean },
): void {
  const wrapsLeft = countSeenWrapsOnDb(db);
  const blocksLeft = opts.deleteAllBlocks
    ? countNostrBlocksOnDb(db)
    : countOtherOwnerBlocksOnDb(db, opts.newPubkey);
  if (wrapsLeft > 0 || blocksLeft > 0) {
    throw new Error("Identity-change moderation wipe did not finish.");
  }
}

/**
 * Owner rules used by every ensure caller.
 * Missing owner key is first persist and keeps seen wraps and block rows.
 */
export function applyChatModerationOwnerRules(
  db: SqlAdapter,
  currentPubkey: string | null,
): void {
  const current = normalizePubkeyHex(currentPubkey);
  if (!current) return;
  const stored = readModerationOwner(db);
  if (!stored) {
    writeModerationOwner(db, current);
    return;
  }
  if (stored === current) return;
  deleteOtherOwnerBlocks(db, current);
  deleteAllSeenWraps(db);
  verifyIdentityChangeWipeOnDb(db, { newPubkey: current, deleteAllBlocks: false });
  writeModerationOwner(db, current);
}

export function countNostrBlocksOnDb(db: SqlAdapter): number {
  const row = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM chat_nostr_block`);
  return row?.n ?? 0;
}

/**
 * UI block read. Query or DB errors fail closed.
 * A missing owner key on a clean upgrade (empty block table) is unblocked.
 * A missing owner key with leftover block rows fails closed until ensure reconciles.
 */
export function isNostrPeerBlockedOnDb(db: SqlAdapter, peerPubkey: string): boolean {
  const peer = normalizePubkeyHex(peerPubkey);
  if (!peer) return false;
  try {
    const owner = readModerationOwner(db);
    if (!owner) return countNostrBlocksOnDb(db) > 0;
    const row = db.get<{ peer_pubkey: string }>(
      `SELECT peer_pubkey FROM chat_nostr_block WHERE owner_pubkey = ? AND peer_pubkey = ? LIMIT 1`,
      [owner, peer],
    );
    return !!row;
  } catch {
    return true;
  }
}

export function writeNostrBlock(
  db: SqlAdapter,
  opts: { ownerPubkey: string; peerPubkey: string; contactId?: string | null; blockedAt?: number },
): void {
  const owner = normalizePubkeyHex(opts.ownerPubkey);
  const peer = normalizePubkeyHex(opts.peerPubkey);
  if (!owner || !peer) throw new Error("Block key must be lowercase 64-hex.");
  db.run(
    `INSERT OR REPLACE INTO chat_nostr_block (owner_pubkey, peer_pubkey, contact_id, blocked_at)
     VALUES (?, ?, ?, ?)`,
    [owner, peer, opts.contactId ?? null, opts.blockedAt ?? Date.now()],
  );
}

export function deleteNostrBlock(db: SqlAdapter, ownerPubkey: string, peerPubkey: string): void {
  const owner = normalizePubkeyHex(ownerPubkey);
  const peer = normalizePubkeyHex(peerPubkey);
  if (!owner || !peer) throw new Error("Could not unblock this sender.");
  db.run(`DELETE FROM chat_nostr_block WHERE owner_pubkey = ? AND peer_pubkey = ?`, [owner, peer]);
  const still = db.get<{ peer_pubkey: string }>(
    `SELECT peer_pubkey FROM chat_nostr_block WHERE owner_pubkey = ? AND peer_pubkey = ? LIMIT 1`,
    [owner, peer],
  );
  if (still) throw new Error("Could not unblock this sender.");
}

export function listNostrBlocksForOwner(
  db: SqlAdapter,
  ownerPubkey: string,
): Array<{ owner_pubkey: string; peer_pubkey: string; contact_id: string | null; blocked_at: number }> {
  const owner = normalizePubkeyHex(ownerPubkey);
  if (!owner) return [];
  try {
    return db.all(
      `SELECT owner_pubkey, peer_pubkey, contact_id, blocked_at
       FROM chat_nostr_block WHERE owner_pubkey = ? ORDER BY blocked_at DESC`,
      [owner],
    );
  } catch {
    return [];
  }
}

export function hasConversationPayInFlightOnDb(db: SqlAdapter, contactId: string): boolean {
  const row = db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM chat_message
     WHERE contact_id = ?
       AND kind = 'payment'
       AND (
         (direction = 'out' AND status IN ('converting', 'sending'))
         OR (direction = 'in' AND status IN ('arriving', 'converting'))
       )`,
    [contactId],
  );
  return (row?.n ?? 0) > 0;
}

function loadContactMessages(db: SqlAdapter, contactId: string): ChatMessageSqlRow[] {
  return db.all<ChatMessageSqlRow>(
    `SELECT id, contact_id, kind, direction, body_text, amount_sats, status,
            request_id, payment_id, nostr_event_id, created_at, pay_to_json, attachment_id
     FROM chat_message WHERE contact_id = ? ORDER BY created_at ASC`,
    [contactId],
  );
}

function tombstoneWrap(db: SqlAdapter, wrapId: string | null): void {
  const id = (wrapId ?? "").trim().toLowerCase();
  if (!id) return;
  db.run(`INSERT OR IGNORE INTO chat_seen_wrap (nostr_event_id, seen_at) VALUES (?, ?)`, [
    id,
    Date.now(),
  ]);
}

function newestRemainingAt(db: SqlAdapter, contactId: string): number | null {
  const row = db.get<{ created_at: number }>(
    `SELECT created_at FROM chat_message WHERE contact_id = ? ORDER BY created_at DESC LIMIT 1`,
    [contactId],
  );
  return row?.created_at ?? null;
}

export function deleteChatContentOnDb(
  db: SqlAdapter,
  opts: { contactId: string; mode: DeleteMode; messageId?: string },
): { deletedIds: string[]; keptPayment: boolean; threadDeleted: boolean } {
  const contactId = opts.contactId.trim();
  if (!contactId) throw new Error("Missing contact id.");
  if (hasConversationPayInFlightOnDb(db, contactId)) {
    throw new ChatDeleteRefusedError();
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    const all = loadContactMessages(db, contactId);
    let candidates: ChatMessageSqlRow[];
    if (opts.mode === "message") {
      const messageId = opts.messageId?.trim();
      if (!messageId) throw new Error("Missing message id.");
      const hit = all.find((row) => row.id === messageId);
      if (!hit) throw new Error("Message not found.");
      if (!isDeletableChatMessage(hit)) {
        throw new Error("This message cannot be deleted.");
      }
      candidates = [hit];
    } else {
      candidates = all.filter((row) => !isPaymentRecord(row));
    }

    const deletedIds = candidates.map((row) => row.id);
    const deletedIdSet = new Set(deletedIds);

    for (const row of candidates) {
      if (isPaymentRecord(row)) continue;
      tombstoneWrap(db, row.nostr_event_id);
    }

    for (const id of deletedIds) {
      db.run(`DELETE FROM chat_attachment WHERE message_id = ?`, [id]);
    }

    const outbox = db.all<ChatOutboxSqlRow>(
      `SELECT id, payload_json, recipient_pubkey, contact_id, local_message_id
       FROM chat_outbox WHERE contact_id = ?`,
      [contactId],
    );
    for (const item of outbox) {
      const cls = classifyOutboxPayload(item.payload_json);
      const localDeleted = item.local_message_id ? deletedIdSet.has(item.local_message_id) : false;
      const dropTextFile =
        cls === "text_or_file" && (opts.mode !== "message" || localDeleted);
      const dropByDeletedLocal =
        localDeleted &&
        (() => {
          const msg = all.find((row) => row.id === item.local_message_id);
          return !!msg && isDeletableChatMessage(msg);
        })();
      if (dropTextFile || dropByDeletedLocal) {
        db.run(`DELETE FROM chat_outbox WHERE id = ?`, [item.id]);
      }
    }

    for (const id of deletedIds) {
      db.run(`DELETE FROM chat_message WHERE id = ?`, [id]);
    }

    const remaining = loadContactMessages(db, contactId);
    const keptPayment = remaining.some((row) => isPaymentRecord(row));
    const thread = db.get<{ archived: number | null }>(
      `SELECT archived FROM chat_thread WHERE contact_id = ?`,
      [contactId],
    );
    const now = Date.now();
    let threadDeleted = false;

    if (opts.mode === "clear" || opts.mode === "message") {
      if (thread) {
        if (opts.mode === "clear") {
          db.run(
            `UPDATE chat_thread SET unread_count = 0, last_message_at = ?, updated_at = ? WHERE contact_id = ?`,
            [newestRemainingAt(db, contactId), now, contactId],
          );
        } else {
          db.run(
            `UPDATE chat_thread SET last_message_at = ?, updated_at = ? WHERE contact_id = ?`,
            [newestRemainingAt(db, contactId), now, contactId],
          );
        }
      }
    } else if (remaining.length === 0) {
      db.run(`DELETE FROM chat_thread WHERE contact_id = ?`, [contactId]);
      threadDeleted = true;
    } else if (thread) {
      db.run(
        `UPDATE chat_thread SET last_message_at = ?, updated_at = ? WHERE contact_id = ?`,
        [newestRemainingAt(db, contactId), now, contactId],
      );
    }

    db.exec("COMMIT");
    return { deletedIds, keptPayment, threadDeleted };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* rollback after failed delete */
    }
    throw error;
  }
}

export function wipeNostrChatModerationOnDb(db: SqlAdapter): void {
  try {
    const block = db.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
      ["chat_nostr_block"],
    );
    const seen = db.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
      ["chat_seen_wrap"],
    );
    if (!block?.name && !seen?.name) return;
  } catch (error) {
    throw error instanceof Error ? error : new Error("Could not wipe chat moderation.");
  }
  deleteAllNostrBlocks(db);
  deleteAllSeenWraps(db);
  kvDelete(db, CHAT_MODERATION_OWNER_KV_KEY);
}

export function listChatMessagesOldestOnDb(
  db: SqlAdapter,
  contactId: string,
  limit = 200,
): ChatMessageSqlRow[] {
  return db.all<ChatMessageSqlRow>(
    `SELECT id, contact_id, kind, direction, body_text, amount_sats, status,
            request_id, payment_id, nostr_event_id, created_at, pay_to_json, attachment_id
     FROM chat_message WHERE contact_id = ? ORDER BY created_at ASC LIMIT ?`,
    [contactId, limit],
  );
}

export function listChatMessagesNewestOnDb(
  db: SqlAdapter,
  contactId: string,
  limit = 200,
): ChatMessageSqlRow[] {
  return db.all<ChatMessageSqlRow>(
    `SELECT * FROM (
       SELECT id, contact_id, kind, direction, body_text, amount_sats, status,
              request_id, payment_id, nostr_event_id, created_at, pay_to_json, attachment_id
       FROM chat_message WHERE contact_id = ? ORDER BY created_at DESC LIMIT ?
     ) ORDER BY created_at ASC`,
    [contactId, limit],
  );
}

export function listPaymentRecordsForContactOnDb(
  db: SqlAdapter,
  contactId: string,
): ChatMessageSqlRow[] {
  const rows = loadContactMessages(db, contactId);
  return rows.filter((row) => isPaymentRecord(row));
}

export function findOpenOutboundPayRequestOnDb(
  db: SqlAdapter,
  amountSats: number,
  nowMs = Date.now(),
): ChatMessageSqlRow | null {
  const abs = Math.abs(Math.floor(amountSats));
  if (!(abs > 0)) return null;
  const since = nowMs - 24 * 60 * 60_000;
  const rows = db.all<ChatMessageSqlRow>(
    `SELECT id, contact_id, kind, direction, body_text, amount_sats, status,
            request_id, payment_id, nostr_event_id, created_at, pay_to_json, attachment_id
     FROM chat_message
     WHERE kind = 'request' AND direction = 'out'
       AND created_at >= ?
       AND (status IS NULL OR status NOT IN ('paid', 'declined', 'expired'))
     ORDER BY created_at DESC`,
    [since],
  );
  for (const row of rows) {
    if (row.amount_sats == null) continue;
    if (Math.abs(row.amount_sats - abs) > 1) continue;
    return row;
  }
  return null;
}

export function hasSeenWrapOnDb(db: SqlAdapter, eventId: string): boolean {
  const id = eventId.trim().toLowerCase();
  if (!id) return false;
  const msg = db.get<{ id: string }>(
    `SELECT id FROM chat_message WHERE nostr_event_id = ? LIMIT 1`,
    [id],
  );
  if (msg) return true;
  const row = db.get<{ nostr_event_id: string }>(
    `SELECT nostr_event_id FROM chat_seen_wrap WHERE nostr_event_id = ? LIMIT 1`,
    [id],
  );
  return !!row;
}

export function markWrapSeenOnDb(db: SqlAdapter, eventId: string): void {
  tombstoneWrap(db, eventId);
}

export function applyIdentityStoreAfterSuccessfulWrite(
  db: SqlAdapter,
  opts: {
    previousNsecPresent: boolean;
    previousPubkey: string | null;
    newPubkey: string;
    storeSucceeded: boolean;
  },
): void {
  if (!opts.storeSucceeded) return;
  const next = normalizePubkeyHex(opts.newPubkey);
  if (!next) return;
  if (!opts.previousNsecPresent) {
    // First-time store persists the new owner. Leftover foreign blocks stay
    // invisible. Do not delete chat_seen_wrap on this first persist.
    writeModerationOwner(db, next);
    return;
  }
  const prev = normalizePubkeyHex(opts.previousPubkey);
  if (prev && prev === next) {
    if (!readModerationOwner(db)) writeModerationOwner(db, next);
    return;
  }
  if (!prev) {
    deleteAllNostrBlocks(db);
    deleteAllSeenWraps(db);
    verifyIdentityChangeWipeOnDb(db, { newPubkey: next, deleteAllBlocks: true });
    writeModerationOwner(db, next);
    return;
  }
  deleteOtherOwnerBlocks(db, next);
  deleteAllSeenWraps(db);
  verifyIdentityChangeWipeOnDb(db, { newPubkey: next, deleteAllBlocks: false });
  writeModerationOwner(db, next);
}
