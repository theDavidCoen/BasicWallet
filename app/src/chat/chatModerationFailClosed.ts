/**
 * Node-safe fail-closed helpers for moderation wipe, identity change, and reset.
 * Must not import expo-sqlite, expo-secure-store, accountDb, or chatStore.
 */

import { normalizePubkeyHex } from "./chatModeration";
import {
  applyIdentityStoreAfterSuccessfulWrite,
  deleteAllNostrBlocks,
  deleteAllSeenWraps,
  readModerationOwner,
  verifyIdentityChangeWipeOnDb,
  writeModerationOwner,
  type SqlAdapter,
} from "./chatModerationSql";

export const PENDING_IDENTITY_WIPE_SLOT = "chat.moderation.pending_identity_wipe.v1";

export function pendingIdentityWipeMarkerGone(value: string | null | undefined): boolean {
  return value == null || value === "";
}

/** In-memory marker stays unchanged until SecureStore write and read-back both succeed. */
export function pendingMarkerAfterPersistAttempt(opts: {
  previousMemory: string | null;
  writeSucceeded: boolean;
  readBack: string | null;
  newPubkey: string;
}): { memory: string | null; ok: boolean } {
  const next = normalizePubkeyHex(opts.newPubkey);
  if (!opts.writeSucceeded || !next || normalizePubkeyHex(opts.readBack) !== next) {
    return { memory: opts.previousMemory, ok: false };
  }
  return { memory: next, ok: true };
}

export type PendingWipeConsumeAction = "wipe" | "clear_stale" | "defer" | "none";

/** Wipe only when the pending marker matches the active stored identity. */
export function pendingWipeConsumeAction(
  pendingMarkerPubkey: string | null,
  activeOwnerPubkey: string | null,
): PendingWipeConsumeAction {
  const marker = normalizePubkeyHex(pendingMarkerPubkey);
  if (!marker) return "none";
  const active = normalizePubkeyHex(activeOwnerPubkey);
  if (!active) return "defer";
  if (marker === active) return "wipe";
  return "clear_stale";
}

export type ModerationWipePlan = "noop" | "wipe" | "fail";
export type ModerationTableProbe = "present" | "absent" | "error";

/** Missing DB file or confirmed-absent moderation tables is a successful no-op. */
export function planNostrModerationWipe(opts: {
  dbFileExists: boolean;
  openFailed: boolean;
  tablesPresent: boolean;
  probeFailed?: boolean;
}): ModerationWipePlan {
  if (!opts.dbFileExists) return "noop";
  if (opts.openFailed || opts.probeFailed) return "fail";
  if (!opts.tablesPresent) return "noop";
  return "wipe";
}

export function probeModerationTables(db: SqlAdapter): ModerationTableProbe {
  try {
    const block = db.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
      ["chat_nostr_block"],
    );
    const seen = db.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
      ["chat_seen_wrap"],
    );
    if (block?.name && seen?.name) return "present";
    if (!block?.name && !seen?.name) return "absent";
    return "error";
  } catch {
    return "error";
  }
}

export function moderationTablesPresent(db: SqlAdapter): boolean {
  return probeModerationTables(db) === "present";
}

export function wipeNostrChatModerationOnDbStrict(db: SqlAdapter): void {
  db.run(`DELETE FROM chat_nostr_block`);
  db.run(`DELETE FROM chat_seen_wrap`);
  db.run(`DELETE FROM account_kv WHERE key = ?`, ["chat.moderation.owner_pubkey.v1"]);
  const blocksLeft = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM chat_nostr_block`);
  const wrapsLeft = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM chat_seen_wrap`);
  const ownerLeft = readModerationOwner(db);
  if ((blocksLeft?.n ?? 0) > 0 || (wrapsLeft?.n ?? 0) > 0 || ownerLeft) {
    throw new Error("Could not wipe chat moderation.");
  }
}

export function identityChangeNeedsPendingWipe(opts: {
  storeSucceeded: boolean;
  previousNsecPresent: boolean;
  previousPubkey: string | null;
  newPubkey: string;
}): boolean {
  if (!opts.storeSucceeded) return false;
  if (!opts.previousNsecPresent) return false;
  const next = normalizePubkeyHex(opts.newPubkey);
  if (!next) return false;
  const prev = normalizePubkeyHex(opts.previousPubkey);
  return prev !== next;
}

export function shouldDeferOwnerFirstPersist(pendingMarker: string | null): boolean {
  return !!normalizePubkeyHex(pendingMarker);
}

/**
 * Q7 identity-change wipe. Deletes previous blocks and seen wraps, then writes
 * the new owner. Callers must not first-persist the new owner before this.
 */
export function runPendingIdentityWipeOnDb(db: SqlAdapter, newPubkey: string): void {
  const next = normalizePubkeyHex(newPubkey);
  if (!next) throw new Error("Chat identity is not ready.");
  deleteAllNostrBlocks(db);
  deleteAllSeenWraps(db);
  verifyIdentityChangeWipeOnDb(db, { newPubkey: next, deleteAllBlocks: true });
  writeModerationOwner(db, next);
}

export function applyIdentityChangeOrQueuePendingWipe(
  db: SqlAdapter | null,
  opts: {
    previousNsecPresent: boolean;
    previousPubkey: string | null;
    newPubkey: string;
    storeSucceeded: boolean;
  },
): { wiped: boolean; pendingMarker: string | null } {
  if (!opts.storeSucceeded) return { wiped: false, pendingMarker: null };
  const needsWipe = identityChangeNeedsPendingWipe(opts);
  if (!db) {
    return {
      wiped: false,
      pendingMarker: needsWipe ? normalizePubkeyHex(opts.newPubkey) : null,
    };
  }
  applyIdentityStoreAfterSuccessfulWrite(db, opts);
  return { wiped: needsWipe, pendingMarker: null };
}

/** Wipe must finish before factoryResetWipeDevice. A throw aborts reset. */
export function runFactoryResetAfterModerationWipe(wipe: () => void, factoryReset: () => void): void {
  wipe();
  factoryReset();
}

export type InboundBlockRead = {
  ownerPresent: boolean;
  queryFailed: boolean;
  blocked: boolean;
};

export function readInboundBlockState(db: SqlAdapter | null, peerPubkey: string): InboundBlockRead {
  const peer = normalizePubkeyHex(peerPubkey);
  if (!db) return { ownerPresent: false, queryFailed: true, blocked: true };
  try {
    const owner = readModerationOwner(db);
    if (!owner) return { ownerPresent: false, queryFailed: false, blocked: true };
    if (!peer) return { ownerPresent: true, queryFailed: false, blocked: false };
    const row = db.get<{ peer_pubkey: string }>(
      `SELECT peer_pubkey FROM chat_nostr_block WHERE owner_pubkey = ? AND peer_pubkey = ? LIMIT 1`,
      [owner, peer],
    );
    return { ownerPresent: true, queryFailed: false, blocked: !!row };
  } catch {
    return { ownerPresent: false, queryFailed: true, blocked: true };
  }
}

export function applyProductionInboundModeration(opts: {
  db: SqlAdapter;
  peerPubkey: string;
  wrapEventId: string;
  payment: boolean;
  decide: (input: {
    ownerPresent: boolean;
    queryFailed: boolean;
    blocked: boolean;
    payment: boolean;
  }) => { kind: string };
  markSeen: (wrapEventId: string) => void;
  storePayment: () => void;
}): { action: string; markedSeen: boolean; storedPayment: boolean; bumpUnread: boolean } {
  const state = readInboundBlockState(opts.db, opts.peerPubkey);
  const decision = opts.decide({ ...state, payment: opts.payment });
  if (decision.kind === "drop_blocked") {
    opts.markSeen(opts.wrapEventId);
    return { action: decision.kind, markedSeen: true, storedPayment: false, bumpUnread: false };
  }
  if (decision.kind === "refuse_unseen") {
    return { action: decision.kind, markedSeen: false, storedPayment: false, bumpUnread: false };
  }
  if (decision.kind === "store_payment_silent") {
    opts.storePayment();
    return { action: decision.kind, markedSeen: false, storedPayment: true, bumpUnread: false };
  }
  return { action: decision.kind, markedSeen: false, storedPayment: false, bumpUnread: true };
}
