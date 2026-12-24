/**
 * bitchat1 NIP-17 rumor codec. Decode failures return null and never throw
 * into the gift-wrap watcher. The codec does not import expo-crypto.
 */

import { base64urlnopad } from "@scure/base";
import { inflateRawDeflateBounded } from "./bitchat1Inflate";
import { sanitizeChatFileName, sanitizeChatMime } from "./chatMediaMarker";

export const BITCHAT1_PREFIX = "bitchat1:";
export const BITCHAT1_MAX_PACKET_BYTES = 2 * 1024 * 1024;
export const BITCHAT1_MAX_ENCODED_CHARS = Math.ceil(BITCHAT1_MAX_PACKET_BYTES / 3) * 4;
export const BITCHAT1_TEXT_MAX_CODE_POINTS = 2000;
export const BITCHAT1_LEGACY_FIELD_MAX = 255;
export const BITCHAT1_EXTENDED_CONTENT_MAX = 16000;
export const BITCHAT1_FILE_MAX_BYTES = 1 * 1024 * 1024;
export const BITCHAT1_REMOTE_MEDIA_MAX_BYTES = 2 * 1024 * 1024;
export const BITCHAT1_DEFLATE_RATIO_MAX = 1032;
export const NOISE_ENCRYPTED = 0x11;
export const PACKET_FILE_TRANSFER = 0x22;
export const PACKET_GROUP_MESSAGE = 0x25;

const FLAG_HAS_RECIPIENT = 0x01;
const FLAG_HAS_SIGNATURE = 0x02;
const FLAG_IS_COMPRESSED = 0x04;
const FLAG_HAS_ROUTE = 0x08;
const PAD_BUCKETS = [256, 512, 1024, 2048];
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

const TYPE_CEILING_FILE = 1 * 1024 * 1024 + 2 * 65535 + 18 + 96;
const TYPE_CEILING_DEFAULT = 128 * 1024;

export type Bitchat1PrivateMessage = {
  kind: "private_message";
  messageId: string;
  content: string;
  replyTo: string | null;
  timestampMs: number;
};

export type Bitchat1Receipt = {
  kind: "receipt";
  receipt: "read" | "delivered";
  messageId: string;
  timestampMs: number;
};

export type Bitchat1File = {
  kind: "file";
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
  messageId: string | null;
  timestampMs: number;
};

export type Bitchat1Verify = {
  kind: "verify";
  verify: "challenge" | "response";
  timestampMs: number;
};

export type Bitchat1Group = {
  kind: "group";
  group: "invite" | "key_update" | "message";
  timestampMs: number;
};

export type Bitchat1Ignored = {
  kind: "ignored";
  reason: "unknown_noise" | "unknown_packet" | "empty";
  timestampMs: number;
};

export type Bitchat1Decoded =
  | Bitchat1PrivateMessage
  | Bitchat1Receipt
  | Bitchat1File
  | Bitchat1Verify
  | Bitchat1Group
  | Bitchat1Ignored;

type Frame = {
  version: number;
  type: number;
  ttl: number;
  timestampMs: number;
  flags: number;
  payload: Uint8Array;
  hasRecipient: boolean;
};

const utf8Fatal = new TextDecoder("utf-8", { fatal: true });
const utf8Enc = new TextEncoder();

function typeCeiling(type: number): number {
  if (type === NOISE_ENCRYPTED || type === PACKET_FILE_TRANSFER) return TYPE_CEILING_FILE;
  return TYPE_CEILING_DEFAULT;
}

function readU16(buf: Uint8Array, off: number): number {
  return (buf[off]! << 8) | buf[off + 1]!;
}

function readU32(buf: Uint8Array, off: number): number {
  return (
    ((buf[off]! << 24) | (buf[off + 1]! << 16) | (buf[off + 2]! << 8) | buf[off + 3]!) >>> 0
  );
}

function readU64(buf: Uint8Array, off: number): number {
  let n = 0;
  for (let i = 0; i < 8; i++) n = n * 256 + buf[off + i]!;
  return n;
}

function writeU16(buf: Uint8Array, off: number, v: number): void {
  buf[off] = (v >> 8) & 0xff;
  buf[off + 1] = v & 0xff;
}

function writeU64(buf: Uint8Array, off: number, v: number): void {
  let n = v;
  for (let i = 7; i >= 0; i--) {
    buf[off + i] = n & 0xff;
    n = Math.floor(n / 256);
  }
}

function strictUtf8(bytes: Uint8Array): string | null {
  try {
    return utf8Fatal.decode(bytes);
  } catch {
    return null;
  }
}

function capCodePoints(text: string, max: number): string {
  let n = 0;
  let out = "";
  for (const ch of text) {
    if (n >= max) break;
    out += ch;
    n += 1;
  }
  return out;
}

export function splitUtf8ByBytes(text: string, maxBytes: number): string[] {
  if (maxBytes < 1) return [];
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const ch of text) {
    const b = utf8Enc.encode(ch).length;
    if (b > maxBytes) continue;
    if (currentBytes + b > maxBytes) {
      if (current) chunks.push(current);
      current = ch;
      currentBytes = b;
    } else {
      current += ch;
      currentBytes += b;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function pkcs7Pad(frame: Uint8Array): Uint8Array {
  const need = frame.length + 16;
  let bucket: number | null = null;
  for (const b of PAD_BUCKETS) {
    if (b >= need) {
      bucket = b;
      break;
    }
  }
  if (bucket == null) return frame;
  const n = bucket - frame.length;
  if (n < 1 || n > 255) return frame;
  const out = new Uint8Array(frame.length + n);
  out.set(frame, 0);
  out.fill(n, frame.length);
  return out;
}

function pkcs7Unpad(buf: Uint8Array): Uint8Array {
  if (buf.length === 0) return buf;
  const n = buf[buf.length - 1]!;
  if (n < 1 || n > buf.length) return buf;
  for (let i = buf.length - n; i < buf.length; i++) {
    if (buf[i] !== n) return buf;
  }
  return buf.subarray(0, buf.length - n);
}

function decodeBase64UrlLenient(encoded: string): Uint8Array | null {
  if (!encoded) return null;
  if (encoded.length > BITCHAT1_MAX_ENCODED_CHARS) return null;
  for (let i = 0; i < encoded.length; i++) {
    const c = encoded.charCodeAt(i);
    const ok =
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 45 ||
      c === 95 ||
      c === 61;
    if (!ok) return null;
  }
  const eq = encoded.indexOf("=");
  if (eq >= 0) {
    const tail = encoded.slice(eq);
    if (tail !== "=" && tail !== "==") return null;
  }
  const withoutPad = encoded.replace(/=+$/, "");
  if (withoutPad.length % 4 === 1) return null;
  const outLen = Math.floor((withoutPad.length * 3) / 4);
  if (outLen <= 0 || outLen > BITCHAT1_MAX_PACKET_BYTES) return null;
  const std = withoutPad.replace(/-/g, "+").replace(/_/g, "/");
  const pad = withoutPad.length % 4 === 0 ? 0 : 4 - (withoutPad.length % 4);
  try {
    const bin = atob(std + "=".repeat(pad));
    if (bin.length === 0 || bin.length > BITCHAT1_MAX_PACKET_BYTES) return null;
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function encodeBase64UrlNoPad(bytes: Uint8Array): string {
  return base64urlnopad.encode(bytes);
}

function decodeFrameExact(bytes: Uint8Array): Frame | null {
  if (bytes.length < 22) return null;
  let off = 0;
  const version = bytes[off++]!;
  if (version !== 1 && version !== 2) return null;
  const type = bytes[off++]!;
  const ttl = bytes[off++]!;
  if (off + 8 > bytes.length) return null;
  const timestampMs = readU64(bytes, off);
  off += 8;
  if (off >= bytes.length) return null;
  const flags = bytes[off++]!;
  let payloadLength: number;
  if (version === 1) {
    if (off + 2 > bytes.length) return null;
    payloadLength = readU16(bytes, off);
    off += 2;
  } else {
    if (off + 4 > bytes.length) return null;
    payloadLength = readU32(bytes, off);
    off += 4;
  }
  if (off + 8 > bytes.length) return null;
  off += 8; // senderID, discarded after framing (Q10)
  const hasRecipient = (flags & FLAG_HAS_RECIPIENT) !== 0;
  if (hasRecipient) {
    if (off + 8 > bytes.length) return null;
    off += 8;
  }
  if (version >= 2 && (flags & FLAG_HAS_ROUTE) !== 0) {
    if (off >= bytes.length) return null;
    const n = bytes[off++]!;
    if (n > 16) return null;
    if (off + n * 8 > bytes.length) return null;
    off += n * 8;
  }
  const compressed = (flags & FLAG_IS_COMPRESSED) !== 0;
  const ceiling = typeCeiling(type);
  let payload: Uint8Array;
  if (compressed) {
    const sizeBytes = version === 1 ? 2 : 4;
    if (payloadLength < sizeBytes) return null;
    if (off + payloadLength > bytes.length) return null;
    const originalSize = version === 1 ? readU16(bytes, off) : readU32(bytes, off);
    const stream = bytes.subarray(off + sizeBytes, off + payloadLength);
    const inflated = inflateRawDeflateBounded(stream, originalSize, ceiling);
    if (!inflated) return null;
    payload = inflated;
    off += payloadLength;
  } else {
    if (payloadLength > ceiling) return null;
    if (off + payloadLength > bytes.length) return null;
    payload = bytes.subarray(off, off + payloadLength);
    off += payloadLength;
  }
  if (version === 1 && payload.length > 65535) return null;
  if ((flags & FLAG_HAS_SIGNATURE) !== 0) {
    if (off + 64 > bytes.length) return null;
    off += 64;
  }
  if (off !== bytes.length) return null;
  return { version, type, ttl, timestampMs, flags, payload, hasRecipient };
}

function decodeFrame(raw: Uint8Array): Frame | null {
  const exact = decodeFrameExact(raw);
  if (exact) return exact;
  const unpadded = pkcs7Unpad(raw);
  if (unpadded.length === raw.length) return null;
  return decodeFrameExact(unpadded);
}

type TlvField = { tag: number; value: Uint8Array };

function parsePrivateTlvs(body: Uint8Array): TlvField[] | null {
  const fields: TlvField[] = [];
  const seen = new Set<number>();
  let off = 0;
  while (off < body.length) {
    if (off === body.length - 1) {
      // Trailing lone byte after the last complete TLV is ignored.
      break;
    }
    const tag = body[off]!;
    let width: number;
    if (tag === 0x00 || tag === 0x01 || tag === 0x04) width = 1;
    else if (tag === 0x02 || tag === 0x03 || tag === 0x05) width = 2;
    else return null;
    if (off + 1 + width > body.length) return null;
    const len = width === 1 ? body[off + 1]! : readU16(body, off + 1);
    const start = off + 1 + width;
    if (start + len > body.length) return null;
    if (seen.has(tag)) return null;
    seen.add(tag);
    fields.push({ tag, value: body.subarray(start, start + len) });
    off = start + len;
  }
  return fields;
}

function decodePrivateMessage(body: Uint8Array, timestampMs: number): Bitchat1PrivateMessage | null {
  const fields = parsePrivateTlvs(body);
  if (!fields) return null;
  const byTag = new Map<number, Uint8Array>();
  for (const f of fields) byTag.set(f.tag, f.value);
  const has00 = byTag.has(0x00);
  const has01 = byTag.has(0x01);
  const has02 = byTag.has(0x02);
  const has03 = byTag.has(0x03);
  const has04 = byTag.has(0x04);
  const has05 = byTag.has(0x05);
  if (has04 && has05) return null;

  let idBytes: Uint8Array | null = null;
  let contentBytes: Uint8Array | null = null;
  let bitchatExtended = false;

  if (has00 && has02 && !has01 && !has03) {
    bitchatExtended = true;
    idBytes = byTag.get(0x00)!;
    contentBytes = byTag.get(0x02)!;
  } else {
    if (has00 && has02) return null;
    if (has01 && has03) return null;
    if (has02 && !has00 && !has01 && !has03) return null;
    if (has00) idBytes = byTag.get(0x00)!;
    else if (has02) idBytes = byTag.get(0x02)!;
    if (has01) contentBytes = byTag.get(0x01)!;
    else if (has03) contentBytes = byTag.get(0x03)!;
  }
  if (!idBytes || !contentBytes) return null;

  if (has00 && (idBytes.length < 1 || idBytes.length > 255)) return null;
  if (!has00 && has02 && !bitchatExtended) {
    if (idBytes.length < 1 || idBytes.length > 65535) return null;
  }
  if (has01 && (contentBytes.length < 1 || contentBytes.length > 255)) return null;
  if (bitchatExtended && (contentBytes.length < 1 || contentBytes.length > 16000)) return null;
  if (has03 && (contentBytes.length < 1 || contentBytes.length > 16000)) return null;

  const messageId = strictUtf8(idBytes);
  const contentRaw = strictUtf8(contentBytes);
  if (messageId == null || contentRaw == null) return null;
  if (!messageId) return null;

  let replyTo: string | null = null;
  const replyBytes = has04 ? byTag.get(0x04)! : has05 ? byTag.get(0x05)! : null;
  if (replyBytes) {
    const r = strictUtf8(replyBytes);
    if (r == null) return null;
    replyTo = capCodePoints(r, 255);
  }

  return {
    kind: "private_message",
    messageId,
    // Keep the TLV wire ceiling here. Display storage caps code points later,
    // after remote-media marker detection, so a long marker is not truncated.
    content: contentRaw,
    replyTo,
    timestampMs,
  };
}

function decodeReceipt(
  body: Uint8Array,
  receipt: "read" | "delivered",
  timestampMs: number,
): Bitchat1Receipt | null {
  if (body.length < 1 || body.length > 255) return null;
  const messageId = strictUtf8(body);
  if (messageId == null || !messageId) return null;
  return { kind: "receipt", receipt, messageId, timestampMs };
}

function decodeFileTlvWithContentWidth(
  body: Uint8Array,
  timestampMs: number,
  contentWidth: 2 | 4,
): Bitchat1File | null {
  let off = 0;
  let fileName: string | null = null;
  let mimeType: string | null = null;
  let messageId: string | null = null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (off < body.length) {
    if (off + 1 > body.length) return null;
    const tag = body[off]!;
    if (tag === 0x01 || tag === 0x02 || tag === 0x03 || tag === 0x05) {
      if (off + 3 > body.length) return null;
      const len = readU16(body, off + 1);
      const start = off + 3;
      if (start + len > body.length) return null;
      const value = body.subarray(start, start + len);
      if (tag === 0x01) {
        const n = strictUtf8(value);
        if (n == null) return null;
        fileName = n;
      } else if (tag === 0x02) {
        if (len === 4) {
          // size is advisory; allocation uses concatenated content
        } else if (len === 8) {
          const hi = readU32(value, 0);
          if (hi !== 0) return null;
        } else {
          return null;
        }
      } else if (tag === 0x03) {
        const m = strictUtf8(value);
        if (m == null) return null;
        mimeType = m;
      } else if (tag === 0x05) {
        const id = strictUtf8(value);
        if (id && id.length > 0) messageId = id;
      }
      off = start + len;
      continue;
    }
    if (tag === 0x04) {
      const header = 1 + contentWidth;
      if (off + header > body.length) return null;
      const len = contentWidth === 4 ? readU32(body, off + 1) : readU16(body, off + 1);
      const start = off + header;
      if (start + len > body.length) return null;
      total += len;
      if (total > BITCHAT1_FILE_MAX_BYTES) return null;
      chunks.push(body.subarray(start, start + len));
      off = start + len;
      continue;
    }
    return null;
  }
  if (off !== body.length) return null;
  if (total < 1 || total > BITCHAT1_FILE_MAX_BYTES) return null;
  const bytes = new Uint8Array(total);
  let p = 0;
  for (const c of chunks) {
    bytes.set(c, p);
    p += c.length;
  }
  return {
    kind: "file",
    fileName: sanitizeChatFileName(fileName ?? "file.bin"),
    mimeType: sanitizeChatMime(mimeType ?? "application/octet-stream"),
    bytes,
    messageId,
    timestampMs,
  };
}

function decodeFileTlv(body: Uint8Array, timestampMs: number): Bitchat1File | null {
  // Prefer the standard four-byte content length, then the legacy two-byte length.
  return (
    decodeFileTlvWithContentWidth(body, timestampMs, 4) ??
    decodeFileTlvWithContentWidth(body, timestampMs, 2)
  );
}

function dispatchNoise(payload: Uint8Array, timestampMs: number): Bitchat1Decoded | null {
  if (payload.length < 1) return null;
  const type = payload[0]!;
  const body = payload.subarray(1);
  switch (type) {
    case 0x01:
      return decodePrivateMessage(body, timestampMs);
    case 0x02:
      return decodeReceipt(body, "read", timestampMs);
    case 0x03:
      return decodeReceipt(body, "delivered", timestampMs);
    case 0x06:
      if (body.length < 1 || body.length > 65535) return null;
      return { kind: "group", group: "invite", timestampMs };
    case 0x07:
      if (body.length < 1 || body.length > 65535) return null;
      return { kind: "group", group: "key_update", timestampMs };
    case 0x09:
    case 0x20:
      return decodeFileTlv(body, timestampMs);
    case 0x10:
      if (body.length > 4096) return null;
      return { kind: "verify", verify: "challenge", timestampMs };
    case 0x11:
      if (body.length > 4096) return null;
      return { kind: "verify", verify: "response", timestampMs };
    default:
      return { kind: "ignored", reason: "unknown_noise", timestampMs };
  }
}

function encodeLegacyTlv(messageId: string, content: string): Uint8Array | null {
  const idBytes = utf8Enc.encode(messageId);
  const contentBytes = utf8Enc.encode(content);
  if (idBytes.length < 1 || idBytes.length > 255) return null;
  if (contentBytes.length < 1 || contentBytes.length > 255) return null;
  const out = new Uint8Array(2 + idBytes.length + 2 + contentBytes.length);
  let off = 0;
  out[off++] = 0x00;
  out[off++] = idBytes.length;
  out.set(idBytes, off);
  off += idBytes.length;
  out[off++] = 0x01;
  out[off++] = contentBytes.length;
  out.set(contentBytes, off);
  return out;
}

function encodeV1Frame(opts: {
  timestampMs: number;
  senderId: Uint8Array;
  noisePayload: Uint8Array;
}): Uint8Array {
  const payload = opts.noisePayload;
  const headerLen = 22;
  const frame = new Uint8Array(headerLen + payload.length);
  frame[0] = 1;
  frame[1] = NOISE_ENCRYPTED;
  frame[2] = 7;
  writeU64(frame, 3, opts.timestampMs);
  frame[11] = 0x00;
  writeU16(frame, 12, payload.length);
  frame.set(opts.senderId.subarray(0, 8), 14);
  frame.set(payload, 22);
  return pkcs7Pad(frame);
}

function randomSenderId(): Uint8Array {
  const out = new Uint8Array(8);
  const c = globalThis.crypto;
  if (c && typeof c.getRandomValues === "function") {
    c.getRandomValues(out);
    return out;
  }
  for (let i = 0; i < 8; i++) out[i] = Math.floor(Math.random() * 256);
  return out;
}

export function encodeBitchat1PrivateMessage(input: {
  messageId: string;
  content: string;
  timestampMs?: number;
  senderId?: Uint8Array;
}): string[] {
  const messageId = input.messageId;
  const content = input.content.trim();
  if (!messageId) throw new Error("empty id");
  if (!content) throw new Error("empty content");
  const timestampMs = input.timestampMs ?? Date.now();
  const senderId = input.senderId && input.senderId.length >= 8 ? input.senderId : randomSenderId();
  const chunks = splitUtf8ByBytes(content, 255);
  if (chunks.length === 0) throw new Error("empty content");
  const rumors: string[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const chunkId = i === 0 ? messageId : `${messageId}#${i + 1}`;
    const tlv = encodeLegacyTlv(chunkId, chunks[i]!);
    if (!tlv) throw new Error("chunk id or content exceeds legacy TLV");
    const noise = new Uint8Array(1 + tlv.length);
    noise[0] = 0x01;
    noise.set(tlv, 1);
    const frame = encodeV1Frame({ timestampMs, senderId, noisePayload: noise });
    rumors.push(BITCHAT1_PREFIX + encodeBase64UrlNoPad(frame));
  }
  return rumors;
}

export function decodeBitchat1Content(content: string): Bitchat1Decoded | null {
  try {
    const trimmed = content.trimStart();
    if (!trimmed.startsWith(BITCHAT1_PREFIX)) return null;
    const encoded = trimmed.slice(BITCHAT1_PREFIX.length);
    if (!encoded || encoded.length > BITCHAT1_MAX_ENCODED_CHARS) return null;
    const raw = decodeBase64UrlLenient(encoded);
    if (!raw) return null;
    const frame = decodeFrame(raw);
    if (!frame) return null;
    if (frame.version !== 1 && frame.version !== 2) return null;
    if (frame.type === PACKET_GROUP_MESSAGE) {
      if (frame.payload.length > TYPE_CEILING_DEFAULT) return null;
      return { kind: "group", group: "message", timestampMs: frame.timestampMs };
    }
    if (frame.type === PACKET_FILE_TRANSFER) {
      return decodeFileTlv(frame.payload, frame.timestampMs);
    }
    if (frame.type === NOISE_ENCRYPTED) {
      return dispatchNoise(frame.payload, frame.timestampMs);
    }
    return { kind: "ignored", reason: "unknown_packet", timestampMs: frame.timestampMs };
  } catch {
    return null;
  }
}

export function packetTimestampOrNow(timestampMs: number, now = Date.now()): number {
  if (timestampMs > 0 && Math.abs(now - timestampMs) <= SEVEN_DAYS_MS) return timestampMs;
  return now;
}
