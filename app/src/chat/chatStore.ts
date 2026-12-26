/**
 * Pay in Chat local store — SQLCipher account DB (mainnet file, like Contacts).
 */

import { accountKvGet, getAccountDb } from "../account/accountDb";
import { CURSOR_BOT_CONTACT_ID } from "../agent/botConstants";
import type { ArkadeNetworkId } from "../config/network";
import { getFocusedChatContactId } from "./chatThreadFocus";
import { isPaymentRecord, normalizePubkeyHex } from "./chatModeration";
import { CHAT_MODERATION_OWNER_KV_KEY } from "./chatModerationSql";
import {
  type ChatDirection,
  type ChatFileStatus,
  type ChatMessage,
  type ChatMessageKind,
  type ChatMessageStatus,
  type ChatPeerFormat,
  type ChatThread,
  newChatId,
} from "./types";
import { nextPeerFormat, type PeerFormatEvidence } from "./chatPeerFormat";

const CHAT_NETWORK: ArkadeNetworkId = "mainnet";

function db() {
  return getAccountDb(CHAT_NETWORK);
}

type ThreadRow = {
  contact_id: string;
  peer_pubkey: string | null;
  last_message_at: number | null;
  unread_count: number;
  archived: number | null;
  created_at: number;
  updated_at: number;
  peer_format: string | null;
};

type MessageRow = {
  id: string;
  contact_id: string;
  kind: string;
  direction: string;
  body_text: string | null;
  amount_sats: number | null;
  fiat_caption: string | null;
  memo: string | null;
  status: string | null;
  request_id: string | null;
  payment_id: string | null;
  nostr_event_id: string | null;
  created_at: number;
  updated_at: number;
  pay_to_json: string | null;
  file_name: string | null;
  mime_type: string | null;
  file_size: number | null;
  attachment_id: string | null;
  file_status: string | null;
};

type Listener = () => void;
const listeners = new Set<Listener>();

export function subscribeChatStore(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notify(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch (e) {
      console.warn("[basic] chat store listener failed", e);
    }
  }
}

export function notifyChatStore(): void {
  notify();
}

function parsePeerFormat(raw: string | null | undefined): ChatPeerFormat {
  if (raw === "basic_json" || raw === "bitchat1" || raw === "plaintext" || raw === "unknown") {
    return raw;
  }
  return "unknown";
}

function rowToThread(r: ThreadRow): ChatThread {
  return {
    contactId: r.contact_id,
    peerPubkey: r.peer_pubkey,
    lastMessageAt: r.last_message_at,
    unreadCount: r.unread_count,
    archived: (r.archived ?? 0) !== 0,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    peerFormat: parsePeerFormat(r.peer_format),
  };
}

function rowToMessage(r: MessageRow): ChatMessage {
  return {
    id: r.id,
    contactId: r.contact_id,
    kind: r.kind as ChatMessageKind,
    direction: r.direction as ChatDirection,
    bodyText: r.body_text,
    amountSats: r.amount_sats,
    fiatCaption: r.fiat_caption,
    memo: r.memo,
    status: (r.status as ChatMessageStatus | null) ?? null,
    requestId: r.request_id,
    paymentId: r.payment_id,
    nostrEventId: r.nostr_event_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    payToJson: r.pay_to_json,
    fileName: r.file_name ?? null,
    mimeType: r.mime_type ?? null,
    fileSize: r.file_size ?? null,
    attachmentId: r.attachment_id ?? null,
    fileStatus: (r.file_status as ChatFileStatus | null) ?? null,
  };
}

function forceBotBasic(contactId: string, thread: ChatThread): ChatThread {
  if (contactId !== CURSOR_BOT_CONTACT_ID) return thread;
  if (thread.peerFormat === "basic_json") return thread;
  db().runSync(
    `UPDATE chat_thread SET peer_format = 'basic_json', updated_at = ? WHERE contact_id = ?`,
    [Date.now(), contactId],
  );
  return { ...thread, peerFormat: "basic_json" };
}

export function setChatPeerFormat(contactId: string, format: ChatPeerFormat): void {
  ensureChatThread(contactId);
  db().runSync(
    `UPDATE chat_thread SET peer_format = ?, updated_at = ? WHERE contact_id = ?`,
    [format, Date.now(), contactId],
  );
  notify();
}

export function applyChatPeerEvidence(
  contactId: string,
  evidence: PeerFormatEvidence,
): ChatPeerFormat {
  const thread = ensureChatThread(contactId);
  const next = nextPeerFormat(thread.peerFormat, evidence);
  if (next !== thread.peerFormat) setChatPeerFormat(contactId, next);
  return next;
}

export function pinChatPeerBasicJson(contactId: string): void {
  applyChatPeerEvidence(contactId, "basic_json");
}

export function ensureChatThread(
  contactId: string,
  peerPubkey?: string | null,
): ChatThread {
  const database = db();
  const existing = database.getFirstSync<ThreadRow>(
    `SELECT * FROM chat_thread WHERE contact_id = ?`,
    [contactId],
  );
  const now = Date.now();
  if (existing) {
    if (peerPubkey && peerPubkey !== existing.peer_pubkey) {
      database.runSync(
        `UPDATE chat_thread SET peer_pubkey = ?, updated_at = ? WHERE contact_id = ?`,
        [peerPubkey.toLowerCase(), now, contactId],
      );
      notify();
      return forceBotBasic(contactId, {
        ...rowToThread(existing),
        peerPubkey: peerPubkey.toLowerCase(),
        updatedAt: now,
      });
    }
    return forceBotBasic(contactId, rowToThread(existing));
  }
  const initialFormat: ChatPeerFormat =
    contactId === CURSOR_BOT_CONTACT_ID ? "basic_json" : "unknown";
  database.runSync(
    `INSERT INTO chat_thread (contact_id, peer_pubkey, last_message_at, unread_count, archived, created_at, updated_at, peer_format)
     VALUES (?, ?, NULL, 0, 0, ?, ?, ?)`,
    [contactId, peerPubkey?.toLowerCase() ?? null, now, now, initialFormat],
  );
  notify();
  return {
    contactId,
    peerPubkey: peerPubkey?.toLowerCase() ?? null,
    lastMessageAt: null,
    unreadCount: 0,
    archived: false,
    createdAt: now,
    updatedAt: now,
    peerFormat: initialFormat,
  };
}

export function listChatThreads(opts?: { archived?: boolean }): ChatThread[] {
  const archived = opts?.archived === true ? 1 : 0;
  const rows = db().getAllSync<ThreadRow>(
    `SELECT * FROM chat_thread
     WHERE COALESCE(archived, 0) = ?
     ORDER BY COALESCE(last_message_at, updated_at) DESC`,
    [archived],
  );
  return rows.map(rowToThread);
}

function storedModerationOwner(): string | null {
  try {
    return normalizePubkeyHex(accountKvGet(CHAT_NETWORK, CHAT_MODERATION_OWNER_KV_KEY));
  } catch {
    return null;
  }
}

function threadPeerBlocked(thread: ChatThread): boolean {
  const owner = storedModerationOwner();
  if (!owner) return false;
  const peer = normalizePubkeyHex(thread.peerPubkey);
  try {
    if (peer) {
      const row = db().getFirstSync<{ peer_pubkey: string }>(
        `SELECT peer_pubkey FROM chat_nostr_block WHERE owner_pubkey = ? AND peer_pubkey = ? LIMIT 1`,
        [owner, peer],
      );
      if (row) return true;
    }
    const byContact = db().getFirstSync<{ peer_pubkey: string }>(
      `SELECT peer_pubkey FROM chat_nostr_block WHERE owner_pubkey = ? AND contact_id = ? LIMIT 1`,
      [owner, thread.contactId],
    );
    return !!byContact;
  } catch {
    return false;
  }
}

export function isNostrPeerBlocked(pubkey: string | null | undefined): boolean {
  const peer = normalizePubkeyHex(pubkey ?? null);
  const owner = storedModerationOwner();
  if (!peer || !owner) return false;
  try {
    const row = db().getFirstSync<{ peer_pubkey: string }>(
      `SELECT peer_pubkey FROM chat_nostr_block WHERE owner_pubkey = ? AND peer_pubkey = ? LIMIT 1`,
      [owner, peer],
    );
    return !!row;
  } catch {
    return false;
  }
}

export function isContactBlocked(contactId: string): boolean {
  const thread = getChatThread(contactId);
  if (thread && threadPeerBlocked(thread)) return true;
  const owner = storedModerationOwner();
  if (!owner) return false;
  try {
    const row = db().getFirstSync<{ peer_pubkey: string }>(
      `SELECT peer_pubkey FROM chat_nostr_block WHERE owner_pubkey = ? AND contact_id = ? LIMIT 1`,
      [owner, contactId],
    );
    return !!row;
  } catch {
    return false;
  }
}

/** UI list reader. Payment matching keeps using unfiltered listChatThreads. */
export function listVisibleChatThreads(opts?: { archived?: boolean }): ChatThread[] {
  return listChatThreads(opts).filter((thread) => !threadPeerBlocked(thread));
}

export function countVisibleArchivedChatThreads(): number {
  return listVisibleChatThreads({ archived: true }).length;
}

export function setChatThreadArchived(contactId: string, archived: boolean): void {
  ensureChatThread(contactId);
  db().runSync(
    `UPDATE chat_thread SET archived = ?, updated_at = ? WHERE contact_id = ?`,
    [archived ? 1 : 0, Date.now(), contactId],
  );
  notify();
}

export function countArchivedChatThreads(): number {
  const row = db().getFirstSync<{ n: number }>(
    `SELECT COUNT(*) AS n FROM chat_thread WHERE COALESCE(archived, 0) = 1`,
  );
  return row?.n ?? 0;
}

export function getChatThread(contactId: string): ChatThread | null {
  const row = db().getFirstSync<ThreadRow>(
    `SELECT * FROM chat_thread WHERE contact_id = ?`,
    [contactId],
  );
  return row ? forceBotBasic(contactId, rowToThread(row)) : null;
}

export function listChatMessages(contactId: string, limit = 200): ChatMessage[] {
  const rows = db().getAllSync<MessageRow>(
    `SELECT * FROM chat_message WHERE contact_id = ? ORDER BY created_at ASC LIMIT ?`,
    [contactId, limit],
  );
  return rows.map(rowToMessage);
}

/** Newest `limit` rows, returned in ascending created_at order for the thread UI. */
export function listChatMessagesNewest(contactId: string, limit = 200): ChatMessage[] {
  const rows = db().getAllSync<MessageRow>(
    `SELECT * FROM (
       SELECT * FROM chat_message WHERE contact_id = ? ORDER BY created_at DESC LIMIT ?
     ) ORDER BY created_at ASC`,
    [contactId, limit],
  );
  return rows.map(rowToMessage);
}

export function listPaymentRecordsForContact(contactId: string): ChatMessage[] {
  const rows = db().getAllSync<MessageRow>(
    `SELECT * FROM chat_message WHERE contact_id = ? ORDER BY created_at ASC`,
    [contactId],
  );
  return rows.map(rowToMessage).filter((row) => isPaymentRecord(row));
}

export function findOpenOutboundPayRequest(amountSats: number): ChatMessage | null {
  const abs = Math.abs(Math.floor(amountSats));
  if (!(abs > 0)) return null;
  const since = Date.now() - 24 * 60 * 60_000;
  const rows = db().getAllSync<MessageRow>(
    `SELECT * FROM chat_message
     WHERE kind = 'request' AND direction = 'out'
       AND created_at >= ?
       AND (status IS NULL OR status NOT IN ('paid', 'declined', 'expired'))
     ORDER BY created_at DESC`,
    [since],
  );
  for (const row of rows) {
    if (row.amount_sats == null) continue;
    if (Math.abs(row.amount_sats - abs) > 1) continue;
    return rowToMessage(row);
  }
  return null;
}

export function getChatMessage(id: string): ChatMessage | null {
  const row = db().getFirstSync<MessageRow>(`SELECT * FROM chat_message WHERE id = ?`, [id]);
  return row ? rowToMessage(row) : null;
}

export function findMessageByNostrEventId(eventId: string): ChatMessage | null {
  const row = db().getFirstSync<MessageRow>(
    `SELECT * FROM chat_message WHERE nostr_event_id = ? LIMIT 1`,
    [eventId],
  );
  return row ? rowToMessage(row) : null;
}

export function hasSeenChatWrap(eventId: string): boolean {
  const id = eventId.trim().toLowerCase();
  if (!id) return false;
  if (findMessageByNostrEventId(id)) return true;
  const row = db().getFirstSync<{ nostr_event_id: string }>(
    `SELECT nostr_event_id FROM chat_seen_wrap WHERE nostr_event_id = ? LIMIT 1`,
    [id],
  );
  return !!row;
}

export function markChatWrapSeen(eventId: string): void {
  const id = eventId.trim().toLowerCase();
  if (!id) return;
  db().runSync(
    `INSERT OR IGNORE INTO chat_seen_wrap (nostr_event_id, seen_at) VALUES (?, ?)`,
    [id, Date.now()],
  );
}

/**
 * Locate the pay-request row for a requestId.
 * Outbound payment bubbles also store the same request_id — without kind='request'
 * LIMIT 1 can return the payment and leave the request stuck on pending (buttons live).
 */
export function findMessageByRequestId(
  contactId: string,
  requestId: string,
): ChatMessage | null {
  const row = db().getFirstSync<MessageRow>(
    `SELECT * FROM chat_message
     WHERE contact_id = ? AND request_id = ? AND kind = 'request'
     LIMIT 1`,
    [contactId, requestId],
  );
  return row ? rowToMessage(row) : null;
}

/** Flip linked inbound/outbound request card to paid after a payment settles. */
export function markPayRequestPaid(
  contactId: string,
  requestId: string | null | undefined,
): void {
  const id = requestId?.trim();
  if (!id) return;
  const req = findMessageByRequestId(contactId, id);
  if (!req) return;
  if (req.status === "paid" || req.status === "declined") return;
  updateChatMessage(req.id, { status: "paid" });
}

export function findMessageByPaymentId(paymentId: string): ChatMessage | null {
  const id = paymentId.trim();
  if (!id) return null;
  const row = db().getFirstSync<MessageRow>(
    `SELECT * FROM chat_message WHERE payment_id = ? LIMIT 1`,
    [id],
  );
  return row ? rowToMessage(row) : null;
}

/** Newest inbound payment of this amount for contact (dedupe Ark notify vs receipt). */
export function findRecentInboundPaymentByAmount(
  contactId: string,
  amountSats: number,
  newerThanMs = 180_000,
): ChatMessage | null {
  const abs = Math.abs(Math.floor(amountSats));
  const since = Date.now() - Math.max(0, newerThanMs);
  const row = db().getFirstSync<MessageRow>(
    `SELECT * FROM chat_message
     WHERE contact_id = ? AND kind = 'payment' AND direction = 'in'
       AND amount_sats IS NOT NULL
       AND ABS(amount_sats - ?) <= 1
       AND created_at >= ?
     ORDER BY created_at DESC
     LIMIT 1`,
    [contactId, abs, since],
  );
  return row ? rowToMessage(row) : null;
}

/** Recent inbound payment cards in the given statuses (oldest last). */
export function listInboundPaymentsByStatus(
  statuses: ChatMessageStatus[],
  newerThanMs = 30 * 60_000,
): ChatMessage[] {
  if (statuses.length === 0) return [];
  const since = Date.now() - Math.max(0, newerThanMs);
  const placeholders = statuses.map(() => "?").join(", ");
  const rows = db().getAllSync<MessageRow>(
    `SELECT * FROM chat_message
     WHERE kind = 'payment' AND direction = 'in'
       AND status IN (${placeholders})
       AND created_at >= ?
     ORDER BY created_at ASC
     LIMIT 20`,
    [...statuses, since],
  );
  return rows.map(rowToMessage);
}

/** Recent outbound payment cards in the given statuses (newest first). */
export function listOutboundPaymentsByStatus(
  statuses: ChatMessageStatus[],
  newerThanMs = 30 * 60_000,
): ChatMessage[] {
  if (statuses.length === 0) return [];
  const since = Date.now() - Math.max(0, newerThanMs);
  const placeholders = statuses.map(() => "?").join(", ");
  const rows = db().getAllSync<MessageRow>(
    `SELECT * FROM chat_message
     WHERE kind = 'payment' AND direction = 'out'
       AND status IN (${placeholders})
       AND created_at >= ?
     ORDER BY created_at DESC
     LIMIT 40`,
    [...statuses, since],
  );
  return rows.map(rowToMessage);
}

/**
 * Mark orphaned outbound converting/sending bubbles as failed.
 * Background convert+send dies on kill/reinstall; UI must not stay on Converting forever.
 * Prefer reconcileOutboundChatPayments first — false timeouts must not stick as Failed (α69).
 */
export function failStaleOutboundPayments(opts?: {
  olderThanMs?: number;
}): number {
  // Default above chat send soft-timeout (90–120s) so in-flight Maxi sends are not
  // falsely failed while ASP is still settling the promise.
  const olderThanMs = opts?.olderThanMs ?? 4 * 60_000;
  const cutoff = Date.now() - Math.max(0, olderThanMs);
  try {
    const result = db().runSync(
      `UPDATE chat_message
       SET status = 'failed', updated_at = ?
       WHERE kind = 'payment' AND direction = 'out'
         AND status IN ('converting', 'sending')
         AND created_at < ?`,
      [Date.now(), cutoff],
    );
    const n = Number((result as { changes?: number } | null)?.changes ?? 0);
    if (n > 0) {
      console.warn("[basic] failStaleOutboundPayments", { n, olderThanMs });
      notify();
    }
    return n;
  } catch (e) {
    console.warn("[basic] failStaleOutboundPayments failed", e);
    return 0;
  }
}

/** True while an outbound chat pay is still mid convert/send (any age). */
export function hasOutboundPayInFlight(): boolean {
  try {
    const row = db().getFirstSync<{ n: number }>(
      `SELECT COUNT(*) AS n FROM chat_message
       WHERE kind = 'payment' AND direction = 'out'
         AND status IN ('converting', 'sending')`,
    );
    return (row?.n ?? 0) > 0;
  } catch {
    return false;
  }
}

export type InsertChatMessageInput = {
  id?: string;
  contactId: string;
  kind: ChatMessageKind;
  direction: ChatDirection;
  bodyText?: string | null;
  amountSats?: number | null;
  fiatCaption?: string | null;
  memo?: string | null;
  status?: ChatMessageStatus | null;
  requestId?: string | null;
  paymentId?: string | null;
  nostrEventId?: string | null;
  createdAt?: number;
  payToJson?: string | null;
  fileName?: string | null;
  mimeType?: string | null;
  fileSize?: number | null;
  attachmentId?: string | null;
  fileStatus?: ChatFileStatus | null;
  bumpUnread?: boolean;
};

export function insertChatMessage(input: InsertChatMessageInput): ChatMessage {
  if (input.nostrEventId) {
    const dup = findMessageByNostrEventId(input.nostrEventId);
    if (dup) return dup;
  }
  ensureChatThread(input.contactId);
  const now = Date.now();
  const id = input.id ?? newChatId("m");
  const createdAt = input.createdAt ?? now;
  db().runSync(
    `INSERT INTO chat_message (
      id, contact_id, kind, direction, body_text, amount_sats, fiat_caption, memo,
      status, request_id, payment_id, nostr_event_id, created_at, updated_at, pay_to_json,
      file_name, mime_type, file_size, attachment_id, file_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.contactId,
      input.kind,
      input.direction,
      input.bodyText ?? null,
      input.amountSats ?? null,
      input.fiatCaption ?? null,
      input.memo ?? null,
      input.status ?? null,
      input.requestId ?? null,
      input.paymentId ?? null,
      input.nostrEventId ?? null,
      createdAt,
      now,
      input.payToJson ?? null,
      input.fileName ?? null,
      input.mimeType ?? null,
      input.fileSize ?? null,
      input.attachmentId ?? null,
      input.fileStatus ?? null,
    ],
  );
  // Do not bump unread for the thread the user is currently reading.
  const focusedId = getFocusedChatContactId();
  const unreadBump =
    input.bumpUnread &&
    input.direction === "in" &&
    focusedId !== input.contactId &&
    !isContactBlocked(input.contactId)
      ? 1
      : 0;
  db().runSync(
    `UPDATE chat_thread SET
      last_message_at = ?,
      updated_at = ?,
      unread_count = unread_count + ?
     WHERE contact_id = ?`,
    [createdAt, now, unreadBump, input.contactId],
  );
  notify();
  return getChatMessage(id)!;
}

export function updateChatMessage(
  id: string,
  patch: Partial<{
    bodyText: string | null;
    amountSats: number | null;
    fiatCaption: string | null;
    memo: string | null;
    status: ChatMessageStatus | null;
    paymentId: string | null;
    nostrEventId: string | null;
    payToJson: string | null;
    fileName: string | null;
    mimeType: string | null;
    fileSize: number | null;
    attachmentId: string | null;
    fileStatus: ChatFileStatus | null;
  }>,
): ChatMessage | null {
  const existing = getChatMessage(id);
  if (!existing) return null;
  const now = Date.now();
  const next = {
    bodyText: patch.bodyText !== undefined ? patch.bodyText : existing.bodyText,
    amountSats: patch.amountSats !== undefined ? patch.amountSats : existing.amountSats,
    fiatCaption: patch.fiatCaption !== undefined ? patch.fiatCaption : existing.fiatCaption,
    memo: patch.memo !== undefined ? patch.memo : existing.memo,
    status: patch.status !== undefined ? patch.status : existing.status,
    paymentId: patch.paymentId !== undefined ? patch.paymentId : existing.paymentId,
    nostrEventId:
      patch.nostrEventId !== undefined ? patch.nostrEventId : existing.nostrEventId,
    payToJson: patch.payToJson !== undefined ? patch.payToJson : existing.payToJson,
    fileName: patch.fileName !== undefined ? patch.fileName : existing.fileName,
    mimeType: patch.mimeType !== undefined ? patch.mimeType : existing.mimeType,
    fileSize: patch.fileSize !== undefined ? patch.fileSize : existing.fileSize,
    attachmentId: patch.attachmentId !== undefined ? patch.attachmentId : existing.attachmentId,
    fileStatus: patch.fileStatus !== undefined ? patch.fileStatus : existing.fileStatus,
  };
  db().runSync(
    `UPDATE chat_message SET
      body_text = ?, amount_sats = ?, fiat_caption = ?, memo = ?, status = ?,
      payment_id = ?, nostr_event_id = ?, pay_to_json = ?, updated_at = ?,
      file_name = ?, mime_type = ?, file_size = ?, attachment_id = ?, file_status = ?
     WHERE id = ?`,
    [
      next.bodyText,
      next.amountSats,
      next.fiatCaption,
      next.memo,
      next.status,
      next.paymentId,
      next.nostrEventId,
      next.payToJson,
      now,
      next.fileName,
      next.mimeType,
      next.fileSize,
      next.attachmentId,
      next.fileStatus,
      id,
    ],
  );
  db().runSync(`UPDATE chat_thread SET updated_at = ? WHERE contact_id = ?`, [
    now,
    existing.contactId,
  ]);
  notify();
  return getChatMessage(id);
}

export function clearThreadUnread(contactId: string): void {
  const row = db().getFirstSync<{ unread_count: number }>(
    `SELECT unread_count FROM chat_thread WHERE contact_id = ?`,
    [contactId],
  );
  if (!row || row.unread_count === 0) return;
  db().runSync(
    `UPDATE chat_thread SET unread_count = 0, updated_at = ? WHERE contact_id = ?`,
    [Date.now(), contactId],
  );
  notify();
}

/** Threads with unread_count > 0 (active + archived). */
export function listUnreadChatThreads(): ChatThread[] {
  const rows = db().getAllSync<ThreadRow>(
    `SELECT * FROM chat_thread
     WHERE unread_count > 0
     ORDER BY COALESCE(last_message_at, updated_at) DESC`,
  );
  return rows.map(rowToThread).filter((thread) => !threadPeerBlocked(thread));
}

export type UnreadChatSummary = {
  threadCount: number;
  totalUnread: number;
  /** When exactly one thread has unread — banner can deep-link to it. */
  singleContactId: string | null;
  hasText: boolean;
  hasPaymentRequest: boolean;
};

/**
 * Home banner input: unread text and/or payment requests across threads.
 * Uses last N inbound messages per thread (N = unread_count) to classify kinds.
 */
export function summarizeUnreadChatActivity(): UnreadChatSummary {
  const threads = listUnreadChatThreads();
  let hasText = false;
  let hasPaymentRequest = false;
  let totalUnread = 0;

  for (const t of threads) {
    totalUnread += t.unreadCount;
    const limit = Math.max(1, Math.min(t.unreadCount, 50));
    const rows = db().getAllSync<{ kind: string }>(
      `SELECT kind FROM chat_message
       WHERE contact_id = ? AND direction = 'in'
       ORDER BY created_at DESC LIMIT ?`,
      [t.contactId, limit],
    );
    for (const r of rows) {
      if (r.kind === "text" || r.kind === "file") hasText = true;
      if (r.kind === "request") hasPaymentRequest = true;
    }
  }

  // Unread without text/request (e.g. payment receipt) still surfaces as message.
  if (totalUnread > 0 && !hasText && !hasPaymentRequest) {
    hasText = true;
  }

  return {
    threadCount: threads.length,
    totalUnread,
    singleContactId: threads.length === 1 ? threads[0]!.contactId : null,
    hasText,
    hasPaymentRequest,
  };
}

export type ChatOutboxItem = {
  id: string;
  payloadJson: string;
  recipientPubkey: string;
  attempts: number;
  nextAttemptAt: number | null;
  lastError: string | null;
  contactId: string | null;
  localMessageId: string | null;
};

export function enqueueChatOutbox(input: {
  payloadJson: string;
  recipientPubkey: string;
  contactId?: string | null;
  localMessageId?: string | null;
}): string {
  const id = newChatId("out");
  db().runSync(
    `INSERT INTO chat_outbox (id, payload_json, recipient_pubkey, attempts, next_attempt_at, last_error, contact_id, local_message_id)
     VALUES (?, ?, ?, 0, ?, NULL, ?, ?)`,
    [
      id,
      input.payloadJson,
      input.recipientPubkey.toLowerCase(),
      Date.now(),
      input.contactId ?? null,
      input.localMessageId ?? null,
    ],
  );
  return id;
}

export function countChatOutboxForMessage(localMessageId: string): number {
  const row = db().getFirstSync<{ n: number }>(
    `SELECT COUNT(*) AS n FROM chat_outbox WHERE local_message_id = ?`,
    [localMessageId],
  );
  return row?.n ?? 0;
}

export function listDueChatOutbox(now = Date.now()): ChatOutboxItem[] {
  const rows = db().getAllSync<{
    id: string;
    payload_json: string;
    recipient_pubkey: string;
    attempts: number;
    next_attempt_at: number | null;
    last_error: string | null;
    contact_id: string | null;
    local_message_id: string | null;
  }>(
    `SELECT * FROM chat_outbox
     WHERE next_attempt_at IS NULL OR next_attempt_at <= ?
     ORDER BY next_attempt_at ASC LIMIT 20`,
    [now],
  );
  return rows.map((r) => ({
    id: r.id,
    payloadJson: r.payload_json,
    recipientPubkey: r.recipient_pubkey,
    attempts: r.attempts,
    nextAttemptAt: r.next_attempt_at,
    lastError: r.last_error,
    contactId: r.contact_id,
    localMessageId: r.local_message_id,
  }));
}

export function removeChatOutbox(id: string): void {
  db().runSync(`DELETE FROM chat_outbox WHERE id = ?`, [id]);
}

export function bumpChatOutboxFailure(id: string, error: string): void {
  const row = db().getFirstSync<{ attempts: number }>(
    `SELECT attempts FROM chat_outbox WHERE id = ?`,
    [id],
  );
  const attempts = (row?.attempts ?? 0) + 1;
  const delay = Math.min(60_000 * attempts, 15 * 60_000);
  db().runSync(
    `UPDATE chat_outbox SET attempts = ?, next_attempt_at = ?, last_error = ? WHERE id = ?`,
    [attempts, Date.now() + delay, error.slice(0, 400), id],
  );
}

/**
 * Clear messages + outbox for a contact but keep the thread row (and contact).
 * Used by Ask Cursor `/new` so the bot contact stays in hub.
 */
function deleteAttachmentsForContact(contactId: string): void {
  try {
    db().runSync(
      `DELETE FROM chat_attachment WHERE message_id IN (SELECT id FROM chat_message WHERE contact_id = ?)`,
      [contactId],
    );
  } catch {
    /* */
  }
}

export function clearChatMessagesLocal(contactId: string): void {
  if (!contactId) return;
  const database = db();
  try {
    database.runSync(`DELETE FROM chat_outbox WHERE contact_id = ?`, [contactId]);
  } catch {
    /* */
  }
  deleteAttachmentsForContact(contactId);
  try {
    database.runSync(`DELETE FROM chat_message WHERE contact_id = ?`, [contactId]);
  } catch {
    /* */
  }
  try {
    database.runSync(
      `UPDATE chat_thread SET last_message_at = NULL, unread_count = 0, updated_at = ? WHERE contact_id = ?`,
      [Date.now(), contactId],
    );
  } catch {
    /* */
  }
  notify();
}

/** Wipe one thread (messages + outbox + thread row). Used when disabling the Cursor bot. */
export function deleteChatThreadLocal(contactId: string): void {
  if (!contactId) return;
  const database = db();
  try {
    database.runSync(`DELETE FROM chat_outbox WHERE contact_id = ?`, [contactId]);
  } catch {
    /* */
  }
  deleteAttachmentsForContact(contactId);
  try {
    database.runSync(`DELETE FROM chat_message WHERE contact_id = ?`, [contactId]);
  } catch {
    /* */
  }
  try {
    database.runSync(`DELETE FROM chat_thread WHERE contact_id = ?`, [contactId]);
  } catch {
    /* */
  }
  notify();
}
