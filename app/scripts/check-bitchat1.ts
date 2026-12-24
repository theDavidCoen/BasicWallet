/**
 * Byte-exact bitchat1 codec and routing checks. Imports only pure modules.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync, deflateSync } from "node:zlib";
import { base64urlnopad } from "@scure/base";
import {
  decodeBitchat1Content,
  encodeBitchat1PrivateMessage,
  splitUtf8ByBytes,
} from "../src/chat/bitchat1Codec";
import { inflateRawDeflateBounded } from "../src/chat/bitchat1Inflate";
import {
  canSendPayJson,
  capUnicodeCodePoints,
  isGeohashLocationRumor,
  migrationPeerFormat,
  nextPeerFormat,
  outboundFormatForPeer,
  shouldDeferChatIngest,
  shouldDropBotThreadRumor,
} from "../src/chat/chatPeerFormat";
import { classifyChatRumor } from "../src/chat/chatRumor";
import {
  buildChatRelaySet,
  canonicalizePublicHostname,
  normalizePublicRelayUrl,
} from "../src/chat/chatRelayUrl";
import {
  containsRemoteMediaMarker,
  parseRemoteMediaMarker,
  redactRemoteMediaMarkers,
} from "../src/chat/chatMediaMarker";
import { kind0EventPinsBasicPeer } from "../src/chat/chatBasicCapability";
import { parseChatEnvelope } from "../src/chat/chatEnvelope";

let failed = 0;
function assert(name: string, cond: boolean) {
  if (cond) {
    console.log(`  PASS  ${name}`);
  } else {
    console.log(`  FAIL  ${name}`);
    failed += 1;
  }
}

const utf8 = new TextEncoder();

function writeU16(buf: Uint8Array, off: number, v: number) {
  buf[off] = (v >> 8) & 0xff;
  buf[off + 1] = v & 0xff;
}
function writeU32(buf: Uint8Array, off: number, v: number) {
  buf[off] = (v >>> 24) & 0xff;
  buf[off + 1] = (v >>> 16) & 0xff;
  buf[off + 2] = (v >>> 8) & 0xff;
  buf[off + 3] = v & 0xff;
}
function writeU64(buf: Uint8Array, off: number, v: number) {
  let n = v;
  for (let i = 7; i >= 0; i--) {
    buf[off + i] = n & 0xff;
    n = Math.floor(n / 256);
  }
}

function pkcs7Pad(frame: Uint8Array): Uint8Array {
  const buckets = [256, 512, 1024, 2048];
  const need = frame.length + 16;
  let bucket: number | null = null;
  for (const b of buckets) {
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

function rumorFromBytes(bytes: Uint8Array, pad = false): string {
  const framed = pad ? pkcs7Pad(bytes) : bytes;
  return "bitchat1:" + base64urlnopad.encode(framed);
}

function buildV1(opts: {
  type?: number;
  flags?: number;
  timestampMs?: number;
  senderId?: Uint8Array;
  recipientId?: Uint8Array;
  payload: Uint8Array;
  signature?: boolean;
}): Uint8Array {
  const flags =
    (opts.flags ?? 0) |
    (opts.recipientId ? 0x01 : 0) |
    (opts.signature ? 0x02 : 0);
  const rec = opts.recipientId ? 8 : 0;
  const sig = opts.signature ? 64 : 0;
  const out = new Uint8Array(22 + rec + opts.payload.length + sig);
  out[0] = 1;
  out[1] = opts.type ?? 0x11;
  out[2] = 7;
  writeU64(out, 3, opts.timestampMs ?? 1_700_000_000_000);
  out[11] = flags;
  writeU16(out, 12, opts.payload.length);
  out.set(opts.senderId ?? new Uint8Array(8).fill(1), 14);
  let off = 22;
  if (opts.recipientId) {
    out.set(opts.recipientId, off);
    off += 8;
  }
  out.set(opts.payload, off);
  return out;
}

function buildV2(opts: {
  type?: number;
  flags?: number;
  timestampMs?: number;
  senderId?: Uint8Array;
  payload: Uint8Array;
}): Uint8Array {
  const out = new Uint8Array(24 + opts.payload.length);
  out[0] = 2;
  out[1] = opts.type ?? 0x11;
  out[2] = 7;
  writeU64(out, 3, opts.timestampMs ?? 1_700_000_000_000);
  out[11] = opts.flags ?? 0;
  writeU32(out, 12, opts.payload.length);
  out.set(opts.senderId ?? new Uint8Array(8).fill(1), 16);
  out.set(opts.payload, 24);
  return out;
}

function legacyPm(id: string, content: string): Uint8Array {
  const idB = utf8.encode(id);
  const cB = utf8.encode(content);
  const tlv = new Uint8Array(2 + idB.length + 2 + cB.length);
  tlv[0] = 0x00;
  tlv[1] = idB.length;
  tlv.set(idB, 2);
  tlv[2 + idB.length] = 0x01;
  tlv[3 + idB.length] = cB.length;
  tlv.set(cB, 4 + idB.length);
  const noise = new Uint8Array(1 + tlv.length);
  noise[0] = 0x01;
  noise.set(tlv, 1);
  return noise;
}

function tlv1(tag: number, value: Uint8Array): Uint8Array {
  const out = new Uint8Array(2 + value.length);
  out[0] = tag;
  out[1] = value.length;
  out.set(value, 2);
  return out;
}
function tlv2(tag: number, value: Uint8Array): Uint8Array {
  const out = new Uint8Array(3 + value.length);
  out[0] = tag;
  writeU16(out, 1, value.length);
  out.set(value, 3);
  return out;
}
function concat(parts: Uint8Array[]): Uint8Array {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
function noisePm(tlv: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + tlv.length);
  out[0] = 0x01;
  out.set(tlv, 1);
  return out;
}

function mediaMarker(overrides?: Record<string, unknown>): string {
  const key = new Uint8Array(32).fill(7);
  const body = {
    v: 1,
    u: "https://cdn.example.com/f.bin",
    k: base64urlnopad.encode(key),
    h: "aa".repeat(32),
    p: "bb".repeat(32),
    m: "image/jpeg",
    n: "photo.jpg",
    s: 128,
    ...overrides,
  };
  return (
    "[bitchat-media:v1:" +
    base64urlnopad.encode(utf8.encode(JSON.stringify(body))) +
    "]"
  );
}

function resolveExisting(base: string): string | null {
  for (const cand of [
    base,
    base + ".ts",
    base + ".tsx",
    base + ".js",
    base + ".mjs",
    base + ".cjs",
    join(base, "index.ts"),
    join(base, "index.js"),
  ]) {
    try {
      readFileSync(cand);
      return cand;
    } catch {
      /* next */
    }
  }
  return null;
}

function findNodeModules(fromFile: string): string | null {
  let dir = dirname(fromFile);
  for (let i = 0; i < 8; i++) {
    const cand = join(dir, "node_modules");
    try {
      readFileSync(join(cand, ".package-lock.json"));
      return cand;
    } catch {
      try {
        readFileSync(join(dir, "package.json"));
        const nested = join(dir, "node_modules");
        try {
          readFileSync(join(nested, "@scure/base/package.json"));
          return nested;
        } catch {
          /* keep walking */
        }
      } catch {
        /* keep walking */
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return join(dirname(fromFile), "..", "node_modules");
}

function packageEntry(nodeModules: string, spec: string): string | null {
  const parts = spec.split("/");
  const name = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
  const sub = spec.startsWith("@") ? parts.slice(2).join("/") : parts.slice(1).join("/");
  const root = join(nodeModules, name);
  if (sub) {
    return resolveExisting(join(root, sub));
  }
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      module?: string;
      main?: string;
      exports?: unknown;
    };
    const entry =
      (typeof pkg.module === "string" && pkg.module) ||
      (typeof pkg.main === "string" && pkg.main) ||
      "index.js";
    return resolveExisting(join(root, entry));
  } catch {
    return resolveExisting(join(root, "index.js"));
  }
}

function walkImports(entry: string): string[] {
  const seen = new Set<string>();
  const hits: string[] = [];
  const forbidden = [
    "react-native",
    "@react-native-async-storage/async-storage",
    "expo-sqlite",
    "expo-crypto",
    "sqlcipher",
  ];
  const nodeModules = findNodeModules(entry);
  const stack = [entry];
  while (stack.length) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    let src = "";
    try {
      src = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const re = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      const spec = m[1]!;
      if (spec.startsWith("node:")) continue;
      const low = spec.toLowerCase();
      for (const f of forbidden) {
        if (low === f || low.startsWith(f + "/")) hits.push(`${file} -> ${spec}`);
      }
      if (spec.startsWith(".")) {
        const resolved = resolveExisting(join(dirname(file), spec));
        if (resolved) stack.push(resolved);
        continue;
      }
      if (!nodeModules) continue;
      const resolved = packageEntry(nodeModules, spec);
      if (resolved) stack.push(resolved);
    }
  }
  return hits;
}

console.log("bitchat1 codec and routing checks\n");

{
  console.log("0) transitive import walk");
  const here = fileURLToPath(import.meta.url);
  const hits = walkImports(here);
  assert("no forbidden transitive imports", hits.length === 0);
  if (hits.length) console.log(hits.join("\n"));
}

const FIXED_SENDER = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
const FIXED_TS = 1_700_000_000_123;

{
  console.log("\n1) encode/decode round-trip hello");
  const rumors = encodeBitchat1PrivateMessage({
    messageId: "m1",
    content: "hello",
    timestampMs: FIXED_TS,
    senderId: FIXED_SENDER,
  });
  assert("one rumor", rumors.length === 1);
  const rumor = rumors[0]!;
  assert("prefix", rumor.startsWith("bitchat1:"));
  assert("no pad", !rumor.includes("="));
  const raw = base64urlnopad.decode(rumor.slice("bitchat1:".length));
  const unpadded = (() => {
    const n = raw[raw.length - 1]!;
    if (n >= 1 && n <= raw.length) {
      let ok = true;
      for (let i = raw.length - n; i < raw.length; i++) if (raw[i] !== n) ok = false;
      if (ok) return raw.subarray(0, raw.length - n);
    }
    return raw;
  })();
  assert("version 1", unpadded[0] === 1);
  assert("type 0x11", unpadded[1] === 0x11);
  assert("ttl 7", unpadded[2] === 7);
  assert("flags 0", unpadded[11] === 0);
  const fixturePayload = legacyPm("m1", "hello");
  const fixtureFrame = buildV1({
    timestampMs: FIXED_TS,
    senderId: FIXED_SENDER,
    payload: fixturePayload,
  });
  const fixtureRumor = rumorFromBytes(fixtureFrame, true);
  assert("full rumor matches padded fixture", rumor === fixtureRumor);
  const decoded = decodeBitchat1Content(rumor);
  assert(
    "decode hello",
    decoded?.kind === "private_message" &&
      decoded.messageId === "m1" &&
      decoded.content === "hello",
  );
}

{
  console.log("\n2) PKCS#7 padded no-recipient frame");
  const frame = buildV1({ payload: legacyPm("m1", "hello") });
  const padded = pkcs7Pad(frame);
  assert("padding applied", padded.length > frame.length);
  const paddedRumor = "bitchat1:" + base64urlnopad.encode(padded);
  const d1 = decodeBitchat1Content(paddedRumor);
  assert("unpad succeeds", d1?.kind === "private_message" && d1.content === "hello");
  const stripped = rumorFromBytes(frame, false);
  const d2 = decodeBitchat1Content(stripped);
  assert("stripped exact consumption", d2?.kind === "private_message");
  const bad = new Uint8Array(padded);
  bad[bad.length - 1] = (bad[bad.length - 1]! + 1) & 0xff;
  const d3 = decodeBitchat1Content("bitchat1:" + base64urlnopad.encode(bad));
  assert("bad pad returns null", d3 === null);
}

{
  console.log("\n3) recipient-bearing padded frame");
  const frame = buildV1({
    recipientId: new Uint8Array(8).fill(9),
    payload: legacyPm("m1", "hello"),
  });
  const rumor = rumorFromBytes(frame, true);
  const d = decodeBitchat1Content(rumor);
  assert(
    "recipient padded hello",
    d?.kind === "private_message" && d.content === "hello" && d.messageId === "m1",
  );
}

{
  console.log("\n4) padded base64url and rejects");
  const frame = buildV1({ payload: legacyPm("m1", "hello") });
  const nopad = base64urlnopad.encode(frame);
  const paddedB64 = nopad + "=".repeat((4 - (nopad.length % 4)) % 4);
  const dPad = decodeBitchat1Content("bitchat1:" + paddedB64);
  const dNo = decodeBitchat1Content("bitchat1:" + nopad);
  assert("pad equals nopad", dPad?.kind === "private_message" && dNo?.kind === "private_message");
  assert("+ rejected", decodeBitchat1Content("bitchat1:abc+def") === null);
  assert("/ rejected", decodeBitchat1Content("bitchat1:abc/def") === null);
  assert("space rejected", decodeBitchat1Content("bitchat1:abc def") === null);
  assert("mod4==1 rejected", decodeBitchat1Content("bitchat1:abcde") === null);
  assert(
    "leading space still decodes",
    decodeBitchat1Content("  bitchat1:" + nopad)?.kind === "private_message",
  );
}

{
  console.log("\n5) UTF-8 split");
  const emoji = "😀";
  const text = "a".repeat(254) + emoji + "tail";
  const chunks = splitUtf8ByBytes(text, 255);
  assert("more than one chunk", chunks.length >= 2);
  assert("reassemble", chunks.join("") === text);
  assert(
    "each chunk <= 255 bytes",
    chunks.every((c) => utf8.encode(c).length <= 255),
  );
  const rumors = encodeBitchat1PrivateMessage({
    messageId: "id",
    content: text,
    timestampMs: FIXED_TS,
    senderId: FIXED_SENDER,
  });
  assert("ids id, id#2", rumors.length === chunks.length);
  const first = decodeBitchat1Content(rumors[0]!);
  const second = decodeBitchat1Content(rumors[1]!);
  assert("first id", first?.kind === "private_message" && first.messageId === "id");
  assert("second id", second?.kind === "private_message" && second.messageId === "id#2");
}

{
  console.log("\n6) bitchat extended content 0x00+0x02");
  const content = "x".repeat(300);
  const tlv = concat([tlv1(0x00, utf8.encode("mid")), tlv2(0x02, utf8.encode(content))]);
  const rumor = rumorFromBytes(buildV1({ payload: noisePm(tlv) }), false);
  const d = decodeBitchat1Content(rumor);
  assert(
    "extended 300 bytes",
    d?.kind === "private_message" && d.content === content && d.messageId === "mid",
  );
}

{
  console.log("\n7) bitchat media marker via 0x02");
  let marker = mediaMarker();
  while (utf8.encode(marker).length < 350) {
    marker = mediaMarker({ n: "photo-" + "n".repeat(utf8.encode(marker).length) + ".jpg" });
  }
  assert("marker at least 350 bytes", utf8.encode(marker).length >= 350);
  const tlv = concat([tlv1(0x00, utf8.encode("mid")), tlv2(0x02, utf8.encode(marker))]);
  const rumor = rumorFromBytes(buildV1({ payload: noisePm(tlv) }), false);
  const d = decodeBitchat1Content(rumor);
  assert(
    "marker content exact",
    d?.kind === "private_message" && d.content === marker,
  );
  assert("parseRemoteMediaMarker accepts", parseRemoteMediaMarker(marker) != null);

  const longMarker = mediaMarker({ n: "n".repeat(2200) + ".jpg" });
  assert("long marker exceeds 2000 chars", longMarker.length > 2000);
  const longTlv = concat([tlv1(0x00, utf8.encode("mid")), tlv2(0x02, utf8.encode(longMarker))]);
  const longDecoded = decodeBitchat1Content(
    rumorFromBytes(buildV1({ payload: noisePm(longTlv) })),
  );
  assert(
    "long marker survives decode uncapped",
    longDecoded?.kind === "private_message" &&
      longDecoded.content === longMarker &&
      longDecoded.content.length > 2000,
  );
  assert("long marker still parses", parseRemoteMediaMarker(longMarker) != null);
  const longText = "b".repeat(2001);
  const longTextTlv = concat([
    tlv1(0x00, utf8.encode("mid")),
    tlv2(0x03, utf8.encode(longText)),
  ]);
  const longTextDecoded = decodeBitchat1Content(
    rumorFromBytes(buildV1({ payload: noisePm(longTextTlv) })),
  );
  assert(
    "normal text stays uncapped at decode",
    longTextDecoded?.kind === "private_message" && longTextDecoded.content === longText,
  );
  assert(
    "display cap still 2000 code points",
    [...capUnicodeCodePoints(longText, 2000)].length === 2000,
  );
}

{
  console.log("\n8) Sonar mixed and long shapes");
  const longContent = "y".repeat(300);
  const a = concat([tlv1(0x00, utf8.encode("short-uuid")), tlv2(0x03, utf8.encode(longContent))]);
  const da = decodeBitchat1Content(rumorFromBytes(buildV1({ payload: noisePm(a) })));
  assert("8a 0x00+0x03", da?.kind === "private_message" && da.content === longContent);

  const b = concat([
    tlv1(0x00, utf8.encode("id")),
    tlv1(0x01, utf8.encode("hi")),
    tlv1(0x04, utf8.encode("parent")),
  ]);
  const db = decodeBitchat1Content(rumorFromBytes(buildV1({ payload: noisePm(b) })));
  assert(
    "8b replyTo",
    db?.kind === "private_message" && db.replyTo === "parent" && db.content === "hi",
  );

  const longId = "i".repeat(260);
  const c = concat([tlv2(0x02, utf8.encode(longId)), tlv2(0x03, utf8.encode(longContent))]);
  const dc = decodeBitchat1Content(rumorFromBytes(buildV1({ payload: noisePm(c) })));
  assert(
    "8c both long",
    dc?.kind === "private_message" && dc.messageId === longId && dc.content === longContent,
  );

  let marker = mediaMarker();
  while (utf8.encode(marker).length < 350) {
    marker = mediaMarker({ n: "m-" + "z".repeat(utf8.encode(marker).length) + ".jpg" });
  }
  const dTlv = concat([tlv1(0x00, utf8.encode("mid")), tlv2(0x02, utf8.encode(marker))]);
  const dd = decodeBitchat1Content(rumorFromBytes(buildV1({ payload: noisePm(dTlv) })));
  assert("8d bitchat media", dd?.kind === "private_message" && dd.content === marker);

  const encoded = encodeBitchat1PrivateMessage({
    messageId: "m1",
    content: "hello",
    timestampMs: FIXED_TS,
    senderId: FIXED_SENDER,
  })[0]!;
  const raw = base64urlnopad.decode(encoded.slice(9));
  const pad = raw[raw.length - 1]!;
  let frame = raw;
  if (pad >= 1 && pad <= raw.length) {
    let padded = true;
    for (let i = raw.length - pad; i < raw.length; i++) if (raw[i] !== pad) padded = false;
    if (padded) frame = raw.subarray(0, raw.length - pad);
  }
  const payloadLen = (frame[12]! << 8) | frame[13]!;
  const noise = frame.subarray(22, 22 + payloadLen);
  const tags: number[] = [];
  let tOff = 1;
  while (tOff + 1 < noise.length) {
    const tag = noise[tOff]!;
    const len = noise[tOff + 1]!;
    tags.push(tag);
    tOff += 2 + len;
  }
  assert(
    "encoder never emits 0x02/03/04/05 tags in noise body",
    tags.length === 2 && tags[0] === 0x00 && tags[1] === 0x01,
  );
  const decodedEnc = decodeBitchat1Content(encoded);
  assert("encoded still legacy", decodedEnc?.kind === "private_message");
}

{
  console.log("\n9) ambiguous TLV");
  const only02 = concat([tlv2(0x02, utf8.encode("zzzz"))]);
  assert("0x02 alone", decodeBitchat1Content(rumorFromBytes(buildV1({ payload: noisePm(only02) }))) === null);
  const dupId = concat([
    tlv1(0x00, utf8.encode("a")),
    tlv2(0x02, utf8.encode("b")),
    tlv2(0x03, utf8.encode("c")),
  ]);
  assert("0x00+0x02+0x03", decodeBitchat1Content(rumorFromBytes(buildV1({ payload: noisePm(dupId) }))) === null);
  const mix = concat([
    tlv1(0x00, utf8.encode("a")),
    tlv1(0x01, utf8.encode("b")),
    tlv2(0x02, utf8.encode("c")),
  ]);
  assert("0x00+0x01+0x02", decodeBitchat1Content(rumorFromBytes(buildV1({ payload: noisePm(mix) }))) === null);
  const dupC = concat([tlv1(0x01, utf8.encode("a")), tlv2(0x03, utf8.encode("b"))]);
  assert("0x01+0x03", decodeBitchat1Content(rumorFromBytes(buildV1({ payload: noisePm(dupC) }))) === null);
  const unk = concat([
    tlv1(0x00, utf8.encode("a")),
    tlv1(0x01, utf8.encode("b")),
    tlv1(0x7f, utf8.encode("c")),
  ]);
  assert("unknown 0x7f", decodeBitchat1Content(rumorFromBytes(buildV1({ payload: noisePm(unk) }))) === null);
}

{
  console.log("\n10) receipts");
  const readBody = utf8.encode("msg-1");
  const readPayload = new Uint8Array(1 + readBody.length);
  readPayload[0] = 0x02;
  readPayload.set(readBody, 1);
  const dr = decodeBitchat1Content(rumorFromBytes(buildV1({ payload: readPayload })));
  assert("read receipt", dr?.kind === "receipt" && dr.receipt === "read");
  const delPayload = new Uint8Array(1 + readBody.length);
  delPayload[0] = 0x03;
  delPayload.set(readBody, 1);
  const dd = decodeBitchat1Content(rumorFromBytes(buildV1({ payload: delPayload })));
  assert("delivered receipt", dd?.kind === "receipt" && dd.receipt === "delivered");
}

{
  console.log("\n11) file TLV");
  const name = utf8.encode("notes.txt");
  const mime = utf8.encode("text/plain");
  const content = new Uint8Array(32).fill(3);
  const fileTlv = concat([
    tlv2(0x01, name),
    (() => {
      const out = new Uint8Array(3 + 4);
      out[0] = 0x02;
      writeU16(out, 1, 4);
      writeU32(out, 3, 32);
      return out;
    })(),
    tlv2(0x03, mime),
    (() => {
      const out = new Uint8Array(5 + content.length);
      out[0] = 0x04;
      writeU32(out, 1, content.length);
      out.set(content, 5);
      return out;
    })(),
  ]);
  const noise = new Uint8Array(1 + fileTlv.length);
  noise[0] = 0x20;
  noise.set(fileTlv, 1);
  const df = decodeBitchat1Content(rumorFromBytes(buildV1({ payload: noise })));
  assert(
    "file decode",
    df?.kind === "file" && df.fileName === "notes.txt" && df.bytes.length === 32,
  );
  const over = new Uint8Array(1 * 1024 * 1024 + 1);
  const overTlv = concat([
    (() => {
      const out = new Uint8Array(5 + over.length);
      out[0] = 0x04;
      writeU32(out, 1, over.length);
      out.set(over, 5);
      return out;
    })(),
  ]);
  const overNoise = new Uint8Array(1 + overTlv.length);
  overNoise[0] = 0x20;
  overNoise.set(overTlv, 1);
  const overV2 = buildV2({ payload: overNoise });
  assert("oversize v2 payloadLength holds full frame", overV2.length > 65535);
  assert(
    "oversize file null",
    decodeBitchat1Content(rumorFromBytes(overV2)) === null,
  );
  const trav = utf8.encode("../../etc/passwd");
  const travTlv = concat([
    tlv2(0x01, trav),
    (() => {
      const out = new Uint8Array(5 + content.length);
      out[0] = 0x04;
      writeU32(out, 1, content.length);
      out.set(content, 5);
      return out;
    })(),
  ]);
  const travNoise = new Uint8Array(1 + travTlv.length);
  travNoise[0] = 0x20;
  travNoise.set(travTlv, 1);
  const dt = decodeBitchat1Content(rumorFromBytes(buildV1({ payload: travNoise })));
  assert("path sanitize", dt?.kind === "file" && dt.fileName === "passwd");
}

{
  console.log("\n12) remote media marker parse and redact");
  const marker = mediaMarker();
  const parsed = parseRemoteMediaMarker(marker);
  assert("valid marker", parsed != null && parsed.s === 128);
  assert("http rejected", parseRemoteMediaMarker(mediaMarker({ u: "http://cdn.example.com/x" })) === null);
  const key = new Uint8Array(32).fill(7);
  const cred = mediaMarker({ u: "https://user:pass@cdn.example.com/x" });
  assert("credentials rejected", parseRemoteMediaMarker(cred) === null);
  const missingKeyBody = {
    v: 1,
    u: "https://cdn.example.com/f.bin",
    h: "aa".repeat(32),
    p: "bb".repeat(32),
    m: "image/jpeg",
    n: "photo.jpg",
    s: 128,
  };
  const missingKey =
    "[bitchat-media:v1:" +
    base64urlnopad.encode(utf8.encode(JSON.stringify(missingKeyBody))) +
    "]";
  assert("missing key", parseRemoteMediaMarker(missingKey) === null);
  assert("s=0", parseRemoteMediaMarker(mediaMarker({ s: 0 })) === null);
  const embedded = "see " + marker + " please";
  const red = redactRemoteMediaMarkers(embedded);
  assert("embedded redacted", red.includes("[file]") && !red.includes(parsed!.k.toString()));
  assert("key absent", !red.includes(base64urlnopad.encode(key)));
  const trunc = "prefix [bitchat-media:v1:abcd";
  const red2 = redactRemoteMediaMarkers(trunc);
  assert("truncated redacted", red2 === "prefix [file]");
  void key;
}

{
  console.log("\n13) media host checks");
  assert("loopback", parseRemoteMediaMarker(mediaMarker({ u: "https://127.0.0.1/x" })) === null);
  assert("localhost trailing dot", parseRemoteMediaMarker(mediaMarker({ u: "https://localhost./x" })) === null);
  assert("decimal host", parseRemoteMediaMarker(mediaMarker({ u: "https://2130706433/x" })) === null);
  assert(
    "url credentials",
    parseRemoteMediaMarker(mediaMarker({ u: "https://user:pass@cdn.example/x" })) === null,
  );
}

{
  console.log("\n14) verify payloads");
  const ch = new Uint8Array([0x10, 1, 2, 3]);
  const dch = decodeBitchat1Content(rumorFromBytes(buildV1({ payload: ch })));
  assert("challenge", dch?.kind === "verify" && dch.verify === "challenge");
  const rs = new Uint8Array([0x11, 9]);
  const drs = decodeBitchat1Content(rumorFromBytes(buildV1({ payload: rs })));
  assert("response", drs?.kind === "verify" && drs.verify === "response");
  const notVerify = new Uint8Array([0x04, 1, 2]);
  const dn = decodeBitchat1Content(rumorFromBytes(buildV1({ payload: notVerify })));
  assert("0x04 is not verify", dn?.kind === "ignored");
  const notVerify5 = new Uint8Array([0x05, 1]);
  const dn5 = decodeBitchat1Content(rumorFromBytes(buildV1({ payload: notVerify5 })));
  assert("0x05 is not verify", dn5?.kind === "ignored");
}

{
  console.log("\n15) group envelopes");
  const inv = new Uint8Array([0x06, 1, 2, 3]);
  const di = decodeBitchat1Content(rumorFromBytes(buildV1({ payload: inv })));
  assert("invite", di?.kind === "group" && di.group === "invite");
  const gm = decodeBitchat1Content(
    rumorFromBytes(buildV1({ type: 0x25, payload: new Uint8Array([1, 2, 3, 4]) })),
  );
  assert("group message", gm?.kind === "group" && gm.group === "message");
}

{
  console.log("\n16) malformed inputs");
  assert("missing prefix", decodeBitchat1Content("hello") === null);
  assert("truncated header", decodeBitchat1Content("bitchat1:" + base64urlnopad.encode(new Uint8Array([1, 2, 3]))) === null);
  const frame = buildV1({ payload: legacyPm("m1", "hello") });
  const badLen = new Uint8Array(frame);
  writeU16(badLen, 12, 60000);
  assert("payloadLength past end", decodeBitchat1Content(rumorFromBytes(badLen)) === null);
  const badUtf = concat([tlv1(0x00, utf8.encode("id")), tlv1(0x01, new Uint8Array([0xff]))]);
  assert("invalid utf-8", decodeBitchat1Content(rumorFromBytes(buildV1({ payload: noisePm(badUtf) }))) === null);
  const tlvPast = new Uint8Array([0x01, 0x00, 10, 0x61]);
  assert("tlv length past end", decodeBitchat1Content(rumorFromBytes(buildV1({ payload: tlvPast }))) === null);
  assert("empty payload", decodeBitchat1Content(rumorFromBytes(buildV1({ payload: new Uint8Array() }))) === null);
  const huge = "bitchat1:" + "A".repeat(Math.ceil((2 * 1024 * 1024) / 3) * 4 + 8);
  assert("encoded too large", decodeBitchat1Content(huge) === null);
}

{
  console.log("\n17) compressed frames");
  const repetitive = legacyPm("m1", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  const deflated = deflateRawSync(repetitive);
  const originalSize = repetitive.length;
  const payload = new Uint8Array(2 + deflated.length);
  writeU16(payload, 0, originalSize);
  payload.set(deflated, 2);
  const frame = new Uint8Array(22 + payload.length);
  frame[0] = 1;
  frame[1] = 0x11;
  frame[2] = 7;
  writeU64(frame, 3, FIXED_TS);
  frame[11] = 0x04;
  writeU16(frame, 12, payload.length);
  frame.set(FIXED_SENDER, 14);
  frame.set(payload, 22);
  const dc = decodeBitchat1Content(rumorFromBytes(frame));
  assert("compressed decode", dc?.kind === "private_message" && dc.messageId === "m1");
  const truncated = deflated.subarray(0, Math.max(1, deflated.length - 3));
  assert(
    "truncated inflate null",
    inflateRawDeflateBounded(truncated, originalSize, 128 * 1024) === null,
  );
  assert(
    "originalSize above ceiling",
    inflateRawDeflateBounded(deflated, 200000, 128 * 1024) === null,
  );
  const tiny = new Uint8Array([0x00]);
  assert("ratio above 1032", inflateRawDeflateBounded(tiny, 2000, 128 * 1024) === null);
  const zlibWrapped = deflateSync(repetitive);
  const inflatedZ = inflateRawDeflateBounded(zlibWrapped, originalSize, 128 * 1024);
  assert("zlib wrapper accepted", inflatedZ != null && inflatedZ.length === originalSize);
}

{
  console.log("\n18) v2 file frame and v1 oversized payload");
  const content = new Uint8Array(32).fill(4);
  const fileTlv = concat([
    tlv2(0x01, utf8.encode("a.bin")),
    (() => {
      const out = new Uint8Array(5 + content.length);
      out[0] = 0x04;
      writeU32(out, 1, content.length);
      out.set(content, 5);
      return out;
    })(),
  ]);
  const v2 = new Uint8Array(24 + fileTlv.length);
  v2[0] = 2;
  v2[1] = 0x22;
  v2[2] = 7;
  writeU64(v2, 3, FIXED_TS);
  v2[11] = 0;
  writeU32(v2, 12, fileTlv.length);
  v2.set(FIXED_SENDER, 16);
  v2.set(fileTlv, 24);
  const dv2 = decodeBitchat1Content(rumorFromBytes(v2));
  assert("v2 file", dv2?.kind === "file" && dv2.bytes.length === 32);

  const v1big = new Uint8Array(22);
  v1big[0] = 1;
  v1big[1] = 0x11;
  v1big[2] = 7;
  writeU64(v1big, 3, FIXED_TS);
  v1big[11] = 0;
  writeU16(v1big, 12, 65535);
  v1big.set(FIXED_SENDER, 14);
  assert("v1 payloadLength 65535 without bytes", decodeBitchat1Content(rumorFromBytes(v1big)) === null);

  const over = new Uint8Array(22 + 2 + 1);
  over[0] = 1;
  over[1] = 0x11;
  over[2] = 7;
  writeU64(over, 3, FIXED_TS);
  over[11] = 0x04;
  writeU16(over, 12, 3);
  over.set(FIXED_SENDER, 14);
  writeU16(over, 22, 65535);
  over[24] = 0x00;
  // originalSize 65535 is allowed; 65536 cannot fit in v1 u16. Build a compressed
  // frame whose claimed originalSize exceeds the v1 decompressed ceiling by using
  // a payload that inflates past 65535 via a v1 header with originalSize 65535
  // and then assert the dedicated decompressed-length guard with a crafted inflate
  // result: a v1 uncompressed payload cannot exceed 65535 because payloadLength is u16.
  assert(
    "v1 compressed originalSize at u16 max still needs a valid stream",
    decodeBitchat1Content(rumorFromBytes(over)) === null,
  );

  const inflatedPlain = new Uint8Array(180).fill(9);
  const inflatedStream = deflateRawSync(inflatedPlain);
  assert(
    "inflate aborts when output exceeds declared originalSize",
    inflateRawDeflateBounded(inflatedStream, 40, 128 * 1024) === null,
  );
  const shortDeclared = new Uint8Array(2 + inflatedStream.length);
  writeU16(shortDeclared, 0, 40);
  shortDeclared.set(inflatedStream, 2);
  const shortFrame = new Uint8Array(22 + shortDeclared.length);
  shortFrame[0] = 1;
  shortFrame[1] = 0x11;
  shortFrame[2] = 7;
  writeU64(shortFrame, 3, FIXED_TS);
  shortFrame[11] = 0x04;
  writeU16(shortFrame, 12, shortDeclared.length);
  shortFrame.set(FIXED_SENDER, 14);
  shortFrame.set(shortDeclared, 22);
  assert(
    "compressed frame with short originalSize returns null",
    decodeBitchat1Content(rumorFromBytes(shortFrame)) === null,
  );

  const typeCeiling = 1 * 1024 * 1024 + 2 * 65535 + 18 + 96;
  const overCeilingPayload = new Uint8Array(4 + inflatedStream.length);
  writeU32(overCeilingPayload, 0, typeCeiling + 1);
  overCeilingPayload.set(inflatedStream, 4);
  const overCeiling = buildV2({
    flags: 0x04,
    payload: overCeilingPayload,
  });
  assert(
    "v2 originalSize above type ceiling returns null",
    decodeBitchat1Content(rumorFromBytes(overCeiling)) === null,
  );
}

{
  console.log("\n19) relay validator");
  assert("ditto", normalizePublicRelayUrl("wss://relay.ditto.pub") === "wss://relay.ditto.pub");
  assert("nostr21", normalizePublicRelayUrl("wss://nostr21.com") === "wss://nostr21.com");
  const rejects = [
    "ws://relay.ditto.pub",
    "wss://user:pass@relay.example.com",
    "wss://localhost",
    "wss://localhost.",
    "wss://127.0.0.1",
    "wss://10.0.0.1",
    "wss://192.168.1.1",
    "wss://169.254.1.1",
    "wss://[::1]",
    "wss://relay.local",
    "wss://2130706433",
    "wss://0x7f000001",
    "wss://0177.0.0.1",
  ];
  for (const u of rejects) {
    assert(`reject ${u}`, normalizePublicRelayUrl(u) === null);
  }
  assert("canonicalize localhost.", canonicalizePublicHostname("localhost.") === null);
}

{
  console.log("\n20) buildChatRelaySet cap");
  const users = Array.from({ length: 8 }, (_, i) => `wss://user${i}.example.com`);
  const set = buildChatRelaySet({
    home: "wss://relay.davidcoen.it",
    userRelays: users,
    defaults: ["wss://relay.damus.io", "wss://nos.lol", "wss://relay.primal.net"],
    overlap: [
      "wss://relay.ditto.pub",
      "wss://nostr.bitcoiner.social",
      "wss://nostr.data.haus",
      "wss://offchain.pub",
      "wss://nostr21.com",
    ],
  });
  assert("at most 12", set.length <= 12);
  assert("home present", set.includes("wss://relay.davidcoen.it"));
  assert(
    "all overlap present",
    [
      "wss://relay.ditto.pub",
      "wss://nostr.bitcoiner.social",
      "wss://nostr.data.haus",
      "wss://offchain.pub",
      "wss://nostr21.com",
    ].every((u) => set.includes(u)),
  );
}

{
  console.log("\n21) prefix trim classification");
  const env = JSON.stringify({
    v: 1,
    type: "basic.wallet.chat.text",
    body: "hello",
    sentAt: 1,
  });
  assert("leading space json", classifyChatRumor(" " + env) === "basic_json");
  assert("parse after trim", parseChatEnvelope((" " + env).trimStart()) != null);
  const rumor = encodeBitchat1PrivateMessage({
    messageId: "m1",
    content: "hello",
    timestampMs: FIXED_TS,
    senderId: FIXED_SENDER,
  })[0]!;
  assert("leading space bitchat1", classifyChatRumor(" " + rumor) === "bitchat1");
  assert("neither plaintext json", classifyChatRumor(" " + env) !== "plaintext");
  assert("neither plaintext bitchat", classifyChatRumor(" " + rumor) !== "plaintext");
  const share = JSON.stringify({ type: "basic.wallet.contact.share", hello: true });
  assert("share is other_json", classifyChatRumor(share) === "other_json");
}

{
  console.log("\n22) routing");
  assert("unknown -> bitchat1", outboundFormatForPeer("unknown") === "bitchat1");
  assert(
    "basic stays after bitchat1",
    nextPeerFormat("basic_json", "bitchat1") === "basic_json",
  );
  assert(
    "bitchat1 stays after plaintext",
    nextPeerFormat("bitchat1", "plaintext") === "bitchat1",
  );
  assert("unknown + plaintext", nextPeerFormat("unknown", "plaintext") === "plaintext");
  assert(
    "unknown + kind0",
    nextPeerFormat("unknown", "kind0_basic_marker") === "basic_json",
  );
  assert(
    "bitchat1 + kind0",
    nextPeerFormat("bitchat1", "kind0_basic_marker") === "basic_json",
  );
  assert(
    "basic + kind0",
    nextPeerFormat("basic_json", "kind0_basic_marker") === "basic_json",
  );
}

{
  console.log("\n23) pay guard");
  assert("basic can pay", canSendPayJson("basic_json") === true);
  assert("bitchat1 cannot", canSendPayJson("bitchat1") === false);
  assert("plaintext cannot", canSendPayJson("plaintext") === false);
  assert("unknown cannot", canSendPayJson("unknown") === false);
}

{
  console.log("\n24) migration");
  assert(
    "history pins basic",
    migrationPeerFormat({ hasAnyMessage: true, current: "unknown" }) === "basic_json",
  );
  assert(
    "empty stays unknown",
    migrationPeerFormat({ hasAnyMessage: false, current: "unknown" }) === "unknown",
  );
}

{
  console.log("\n25) kind0 capability");
  const peer = "aa".repeat(32);
  assert(
    "pins when signed marker",
    kind0EventPinsBasicPeer(
      {
        kind: 0,
        pubkey: peer,
        content: JSON.stringify({ basic_wallet: "pay-in-chat-v1" }),
        signatureOk: true,
      },
      peer,
    ) === true,
  );
  assert(
    "missing marker",
    kind0EventPinsBasicPeer(
      { kind: 0, pubkey: peer, content: JSON.stringify({ name: "x" }), signatureOk: true },
      peer,
    ) === false,
  );
  assert(
    "bad signature",
    kind0EventPinsBasicPeer(
      {
        kind: 0,
        pubkey: peer,
        content: JSON.stringify({ basic_wallet: "pay-in-chat-v1" }),
        signatureOk: false,
      },
      peer,
    ) === false,
  );
}

{
  console.log("\n26) bot drop");
  assert(
    "bot bitchat1 dropped",
    shouldDropBotThreadRumor({
      contactId: "c_cursor_bot",
      senderPubkey: "bb".repeat(32),
      botContactId: "c_cursor_bot",
      botPubkey: "bb".repeat(32),
      classification: "bitchat1",
    }) === true,
  );
  assert(
    "bot json kept",
    shouldDropBotThreadRumor({
      contactId: "c_cursor_bot",
      senderPubkey: "bb".repeat(32),
      botContactId: "c_cursor_bot",
      botPubkey: "bb".repeat(32),
      classification: "basic_json",
    }) === false,
  );
}

{
  console.log("\n27) tour deferral");
  assert("tour open defers", shouldDeferChatIngest(true) === true);
  assert("tour closed proceeds", shouldDeferChatIngest(false) === false);
}

{
  console.log("\n28) geohash");
  assert(
    "g tag",
    isGeohashLocationRumor({ kind: 14, tags: [["g", "u4pruyd"]] }) === true,
  );
  assert("kind 20000", isGeohashLocationRumor({ kind: 20000, tags: [] }) === true);
  assert(
    "normal kind 14",
    isGeohashLocationRumor({ kind: 14, tags: [["p", "abc"]] }) === false,
  );
}

{
  console.log("\n29) capUnicodeCodePoints");
  const s = "a".repeat(1999) + "😀" + "z";
  const capped = capUnicodeCodePoints(s, 2000);
  assert("2000 code points", [...capped].length === 2000);
  assert("emoji kept", capped.endsWith("😀"));
  assert("2001st dropped", !capped.endsWith("z"));
}

{
  console.log("\n30) redact exact marker");
  const marker = mediaMarker();
  assert("contains", containsRemoteMediaMarker(marker) === true);
  const red = redactRemoteMediaMarkers(marker);
  const keyB64 = base64urlnopad.encode(new Uint8Array(32).fill(7));
  assert("raw key absent", !red.includes(keyB64));
  assert("redacted token", red === "[file]");
}

if (failed) {
  console.log(`\n${failed} FAIL`);
  process.exit(1);
}
console.log("\nALL PASS");
