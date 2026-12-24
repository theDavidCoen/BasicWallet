/**
 * Public relay URL validation and chat relay-set construction.
 * Chat connections require wss:// and a canonical public hostname.
 */

export const BITCHAT_OVERLAP_RELAYS = [
  "wss://relay.ditto.pub",
  "wss://nostr.bitcoiner.social",
  "wss://nostr.data.haus",
  "wss://offchain.pub",
  "wss://nostr21.com",
] as const;

export const CHAT_DEFAULT_RELAYS = [
  "wss://relay.damus.io",
  "wss://nos.lol",
  "wss://relay.primal.net",
] as const;

export const CHAT_RELAY_SET_CAP = 12;
export const CHAT_10050_ADVERTISE_CAP = 8;
export const CHAT_10050_RECIPIENT_CAP = 8;
export const CHAT_SEND_SET_CAP = 16;

function ipv4Octets(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function ipv4Blocked(octets: number[]): boolean {
  const [a, b] = octets;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b! >= 16 && b! <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 0) return true;
  if (a === 100 && b! >= 64 && b! <= 127) return true;
  if (a === 192 && b === 0 && octets[2] === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a! >= 224) return true;
  return false;
}

function parseIpv6(host: string): number[] | null {
  if (!host.includes(":")) return null;
  const halves = host.split("::");
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const parts = side.split(":");
    const out: number[] = [];
    for (const p of parts) {
      if (p.includes(".")) {
        const v4 = ipv4Octets(p);
        if (!v4) return null;
        out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
      out.push(parseInt(p, 16));
    }
    return out;
  };
  if (halves.length === 1) {
    const all = parseSide(halves[0]!);
    if (!all || all.length !== 8) return null;
    return all;
  }
  const left = parseSide(halves[0]!);
  const right = parseSide(halves[1]!);
  if (!left || !right) return null;
  const fill = 8 - left.length - right.length;
  if (fill < 0) return null;
  return [...left, ...new Array<number>(fill).fill(0), ...right];
}

function ipv6Blocked(groups: number[]): boolean {
  const allZero = groups.every((g) => g === 0);
  if (allZero) return true;
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;
  const first = groups[0]!;
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xffc0) === 0xfe80) return true;
  // IPv4-mapped ::ffff:x.x.x.x
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    const a = (groups[6]! >> 8) & 0xff;
    const b = groups[6]! & 0xff;
    const c = (groups[7]! >> 8) & 0xff;
    const d = groups[7]! & 0xff;
    return ipv4Blocked([a, b, c, d]);
  }
  return false;
}

function looksLikeNonCanonicalIpv4(host: string): boolean {
  if (/^0x[0-9a-f]+$/i.test(host)) return true;
  if (/^[0-9]+$/.test(host)) return true;
  const parts = host.split(".");
  if (parts.length === 4) {
    for (const p of parts) {
      if (/^0x[0-9a-f]+$/i.test(p)) return true;
      if (/^0[0-9]+$/.test(p)) return true;
    }
  }
  return false;
}

export function canonicalizePublicHostname(host: string): string | null {
  let h = host.trim().toLowerCase();
  if (!h) return null;
  if (h.startsWith("[") && h.endsWith("]")) {
    h = h.slice(1, -1);
  }
  while (h.endsWith(".")) h = h.slice(0, -1);
  if (!h) return null;
  if (h === "localhost") return null;
  if (
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h.endsWith(".home.arpa") ||
    h.endsWith(".onion")
  ) {
    return null;
  }
  if (looksLikeNonCanonicalIpv4(h)) return null;
  const v4 = ipv4Octets(h);
  if (v4) {
    if (ipv4Blocked(v4)) return null;
    return h;
  }
  if (h.includes(":")) {
    const v6 = parseIpv6(h);
    if (!v6) return null;
    if (ipv6Blocked(v6)) return null;
    return h;
  }
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/.test(h)) {
    return null;
  }
  return h;
}

export function normalizePublicRelayUrl(raw: string): string | null {
  try {
    let s = raw.trim();
    if (s.endsWith("/")) s = s.slice(0, -1);
    if (!s) return null;
    const url = new URL(s);
    if (url.protocol !== "wss:") return null;
    if (url.username || url.password) return null;
    if (url.search || url.hash) return null;
    const host = canonicalizePublicHostname(url.hostname);
    if (!host) return null;
    if (url.port) {
      const port = Number(url.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    }
    const path = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
    const port = url.port ? `:${url.port}` : "";
    const hostOut = host.includes(":") ? `[${host}]` : host;
    return `wss://${hostOut}${port}${path}`;
  } catch {
    return null;
  }
}

function pushUnique(out: string[], seen: Set<string>, raw: string | null | undefined): void {
  if (!raw) return;
  const n = normalizePublicRelayUrl(raw);
  if (!n) return;
  const key = n.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  out.push(n);
}

export function buildChatRelaySet(input: {
  home: string;
  userRelays?: string[] | null;
  defaults?: readonly string[] | null;
  overlap?: readonly string[] | null;
}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  pushUnique(out, seen, input.home);
  for (const u of input.overlap ?? BITCHAT_OVERLAP_RELAYS) {
    pushUnique(out, seen, u);
  }
  for (const u of input.defaults ?? CHAT_DEFAULT_RELAYS) {
    pushUnique(out, seen, u);
  }
  for (const u of input.userRelays ?? []) {
    if (out.length >= CHAT_RELAY_SET_CAP) break;
    pushUnique(out, seen, u);
  }
  return out.slice(0, CHAT_RELAY_SET_CAP);
}

export function buildAdvertisedDmRelays(input: {
  home: string;
  userRelays?: string[] | null;
}): string[] {
  const set = buildChatRelaySet(input);
  return set.slice(0, CHAT_10050_ADVERTISE_CAP);
}

export function mergeSendRelays(input: {
  home: string;
  chatRelays: string[];
  recipientInbox: string[];
}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  pushUnique(out, seen, input.home);
  for (const u of input.chatRelays) pushUnique(out, seen, u);
  let added = 0;
  for (const u of input.recipientInbox) {
    if (added >= CHAT_10050_RECIPIENT_CAP) break;
    const before = out.length;
    pushUnique(out, seen, u);
    if (out.length > before) added += 1;
    if (out.length >= CHAT_SEND_SET_CAP) break;
  }
  return out.slice(0, CHAT_SEND_SET_CAP);
}
