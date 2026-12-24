/**
 * Classify inbound NIP-17 rumor content after trimStart.
 * Does not import contactShare.ts. Contact-share JSON is other_json.
 */

import { decodeBitchat1Content } from "./bitchat1Codec";
import { parseChatEnvelope } from "./chatEnvelope";
import { containsRemoteMediaMarker } from "./chatMediaMarker";

export type ChatRumorClass =
  | "basic_json"
  | "bitchat1"
  | "plaintext"
  | "other_json"
  | "drop";

const utf8Fatal = new TextDecoder("utf-8", { fatal: true });
const utf8Enc = new TextEncoder();

function isStrictUtf8String(text: string): boolean {
  try {
    const bytes = utf8Enc.encode(text);
    utf8Fatal.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export function classifyChatRumor(raw: string): ChatRumorClass {
  const trimmed = raw.trimStart();
  if (!trimmed) return "drop";
  if (trimmed.startsWith("{")) {
    if (parseChatEnvelope(trimmed)) return "basic_json";
    return "other_json";
  }
  if (trimmed.startsWith("bitchat1:")) {
    return decodeBitchat1Content(trimmed) ? "bitchat1" : "drop";
  }
  const fullyTrimmed = trimmed.trim();
  if (!fullyTrimmed) return "drop";
  if (fullyTrimmed.startsWith("verify:")) return "drop";
  if (!isStrictUtf8String(trimmed)) return "drop";
  if (utf8Enc.encode(trimmed).length > 16384) return "drop";
  // Ingest redacts or stores a file row. Classification stays plaintext so a
  // marker rumor is never treated as Basic JSON or bitchat1.
  void containsRemoteMediaMarker(trimmed);
  return "plaintext";
}
