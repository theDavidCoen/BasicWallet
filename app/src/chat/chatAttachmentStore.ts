/**
 * Persist chat attachment metadata and bytes in SQLCipher.
 * Never logs file keys, data URIs, or raw media markers.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { getAccountDb } from "../account/accountDb";
import type { ArkadeNetworkId } from "../config/network";
import { newChatId } from "./types";

const CHAT_NETWORK: ArkadeNetworkId = "mainnet";

function db() {
  return getAccountDb(CHAT_NETWORK);
}

export type ChatAttachment = {
  id: string;
  messageId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256Hex: string;
  bytes: Uint8Array;
  createdAt: number;
};

type AttachmentRow = {
  id: string;
  message_id: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  sha256_hex: string;
  bytes: Uint8Array | ArrayBuffer | number[];
  created_at: number;
};

function asBytes(raw: AttachmentRow["bytes"]): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (Array.isArray(raw)) return Uint8Array.from(raw);
  return new Uint8Array();
}

function rowToAttachment(r: AttachmentRow): ChatAttachment {
  return {
    id: r.id,
    messageId: r.message_id,
    fileName: r.file_name,
    mimeType: r.mime_type,
    sizeBytes: r.size_bytes,
    sha256Hex: r.sha256_hex,
    bytes: asBytes(r.bytes),
    createdAt: r.created_at,
  };
}

export function insertChatAttachment(input: {
  messageId: string;
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
}): ChatAttachment {
  const id = newChatId("att");
  const hash = bytesToHex(sha256(input.bytes));
  const now = Date.now();
  db().runSync(
    `INSERT INTO chat_attachment (id, message_id, file_name, mime_type, size_bytes, sha256_hex, bytes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.messageId,
      input.fileName,
      input.mimeType,
      input.bytes.length,
      hash,
      input.bytes,
      now,
    ],
  );
  return {
    id,
    messageId: input.messageId,
    fileName: input.fileName,
    mimeType: input.mimeType,
    sizeBytes: input.bytes.length,
    sha256Hex: hash,
    bytes: input.bytes,
    createdAt: now,
  };
}

export function replaceChatAttachmentBytes(
  id: string,
  bytes: Uint8Array,
  mimeType?: string,
): ChatAttachment | null {
  const existing = getChatAttachment(id);
  if (!existing) return null;
  const hash = bytesToHex(sha256(bytes));
  db().runSync(
    `UPDATE chat_attachment SET bytes = ?, size_bytes = ?, sha256_hex = ?, mime_type = ? WHERE id = ?`,
    [bytes, bytes.length, hash, mimeType ?? existing.mimeType, id],
  );
  return getChatAttachment(id);
}

export function getChatAttachment(id: string): ChatAttachment | null {
  const row = db().getFirstSync<AttachmentRow>(
    `SELECT * FROM chat_attachment WHERE id = ?`,
    [id],
  );
  return row ? rowToAttachment(row) : null;
}

export function getChatAttachmentByMessageId(messageId: string): ChatAttachment | null {
  const row = db().getFirstSync<AttachmentRow>(
    `SELECT * FROM chat_attachment WHERE message_id = ? LIMIT 1`,
    [messageId],
  );
  return row ? rowToAttachment(row) : null;
}
