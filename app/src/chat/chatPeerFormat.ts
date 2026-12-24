/**
 * Per-contact chat format classification and routing helpers.
 * Pure: no React Native, SQLCipher, AsyncStorage, or expo-crypto.
 */

export type ChatPeerFormat = "basic_json" | "bitchat1" | "plaintext" | "unknown";

export type PeerFormatEvidence =
  | "basic_json"
  | "kind0_basic_marker"
  | "bitchat1"
  | "plaintext";

export function outboundFormatForPeer(
  format: ChatPeerFormat,
): "basic_json" | "bitchat1" | "plaintext" {
  if (format === "basic_json") return "basic_json";
  if (format === "plaintext") return "plaintext";
  if (format === "bitchat1") return "bitchat1";
  return "bitchat1";
}

export function canSendPayJson(format: ChatPeerFormat): boolean {
  return format === "basic_json";
}

export function migrationPeerFormat(input: {
  hasAnyMessage: boolean;
  current: ChatPeerFormat;
}): ChatPeerFormat {
  if (input.current === "unknown" && input.hasAnyMessage) return "basic_json";
  return input.current;
}

export function nextPeerFormat(
  current: ChatPeerFormat,
  evidence: PeerFormatEvidence,
): ChatPeerFormat {
  if (evidence === "basic_json" || evidence === "kind0_basic_marker") {
    return "basic_json";
  }
  if (current === "basic_json") return "basic_json";
  if (evidence === "bitchat1") return "bitchat1";
  if (evidence === "plaintext") {
    if (current === "bitchat1") return "bitchat1";
    return "plaintext";
  }
  return current;
}

export function capUnicodeCodePoints(text: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return "";
  let n = 0;
  let out = "";
  for (const ch of text) {
    if (n >= maxCodePoints) break;
    out += ch;
    n += 1;
  }
  return out;
}

export function shouldDeferChatIngest(tourOpen: boolean): boolean {
  return tourOpen;
}

export function shouldDropBotThreadRumor(input: {
  contactId: string | null;
  senderPubkey: string;
  botContactId: string;
  botPubkey: string | null;
  classification: string;
}): boolean {
  const sender = input.senderPubkey.trim().toLowerCase();
  const botPk = (input.botPubkey ?? "").trim().toLowerCase();
  const isBotThread =
    input.contactId === input.botContactId || (botPk.length > 0 && sender === botPk);
  if (!isBotThread) return false;
  return input.classification !== "basic_json";
}

export type GeohashRumorLike = {
  kind?: number;
  tags?: string[][];
};

export function isGeohashLocationRumor(rumor: GeohashRumorLike): boolean {
  if (rumor.kind === 20000 || rumor.kind === 20001) return true;
  const tags = rumor.tags ?? [];
  for (const tag of tags) {
    if (!Array.isArray(tag) || tag.length < 2) continue;
    const name = tag[0];
    const value = tag[1];
    if ((name === "g" || name === "geohash") && typeof value === "string" && value.trim()) {
      return true;
    }
  }
  return false;
}
