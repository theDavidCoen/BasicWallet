/** Public mesh mention parse, highlight spans, and autocomplete. Node-safe. */

const GRAMMAR = /@([\p{L}0-9_]+(?:#[a-fA-F0-9]{4})?)/gu;

export type MeshMentionSpan = {
  start: number;
  end: number;
  token: string;
  local: boolean;
};

function isMentionBoundary(ch: string | undefined): boolean {
  if (ch == null) return true;
  return !/[\p{L}0-9_]/u.test(ch);
}

function isMentionWordChar(ch: string | undefined): boolean {
  if (ch == null) return false;
  return /[\p{L}\p{M}0-9_]/u.test(ch);
}

function charAtCodeUnit(text: string, index: number): string | undefined {
  if (index < 0 || index >= text.length) return undefined;
  const point = text.codePointAt(index);
  return point == null ? undefined : String.fromCodePoint(point);
}

function nicknameEquals(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function meshMentionQuery(composer: string): string | null {
  const at = composer.lastIndexOf("@");
  if (at < 0) return null;
  if (at > 0 && !isMentionBoundary(composer[at - 1])) return null;
  const query = composer.slice(at + 1);
  if (query.includes(" ") || query.includes("\n")) return null;
  return query;
}

export function meshMentionCandidates(
  query: string,
  nicknames: readonly string[],
  opts: { selfNickname?: string | null; blocked?: ReadonlySet<string> } = {},
): string[] {
  const prefix = query.trim().toLowerCase();
  const self = (opts.selfNickname ?? "").trim().toLowerCase();
  const seen = new Set<string>();
  const out: string[] = [];
  const sorted = [...nicknames]
    .map((name) => name.trim())
    .filter((name) => name.length > 0)
    .sort((a, b) => a.localeCompare(b));
  for (const name of sorted) {
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    if (self && key === self) continue;
    if (opts.blocked?.has(key)) continue;
    if (prefix && !key.startsWith(prefix)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= 5) break;
  }
  return out;
}

export function insertMeshMention(composer: string, nickname: string): string {
  const at = composer.lastIndexOf("@");
  if (at < 0) return `${composer}@${nickname} `;
  return `${composer.slice(0, at)}@${nickname} `;
}

function tolerantNeedles(localNickname: string, peerNicknames: readonly string[]): string[] {
  const names = [localNickname, ...peerNicknames]
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  names.sort((a, b) => b.length - a.length);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of names) {
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

export function findMeshMentions(
  text: string,
  localNickname: string,
  peerNicknames: readonly string[] = [],
): MeshMentionSpan[] {
  const spans: MeshMentionSpan[] = [];
  const taken = new Array<boolean>(text.length).fill(false);

  const mark = (start: number, end: number, token: string, local: boolean) => {
    for (let i = start; i < end; i++) {
      if (taken[i]) return;
    }
    for (let i = start; i < end; i++) taken[i] = true;
    spans.push({ start, end, token, local });
  };

  const needles = tolerantNeedles(localNickname, peerNicknames);
  const decidedAt = new Set<number>();
  for (let at = 0; at < text.length; at++) {
    if (text[at] !== "@") continue;
    const before = at === 0 ? undefined : text[at - 1];
    if (!isMentionBoundary(before)) continue;
    let longest: { name: string; end: number } | null = null;
    for (const name of needles) {
      const needle = `@${name}`;
      const matched = new RegExp(`^${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "iu").exec(text.slice(at));
      if (!matched) continue;
      longest = { name, end: at + matched[0].length };
      break;
    }
    if (!longest) continue;
    const suffix = /^#[a-fA-F0-9]{4}/.exec(text.slice(longest.end));
    const end = suffix ? longest.end + suffix[0].length : longest.end;
    if (isMentionWordChar(charAtCodeUnit(text, end))) {
      const grammar = /^@([\p{L}0-9_]+(?:#[a-fA-F0-9]{4})?)/u.exec(text.slice(at));
      const grammarBare = (grammar?.[1] ?? "").replace(/#[a-fA-F0-9]{4}$/, "");
      const properPrefix =
        grammarBare.length > longest.name.length &&
        grammarBare.toLowerCase().startsWith(longest.name.toLowerCase());
      const longerKnown = needles.some((name) => {
        if (name.length <= longest.name.length) return false;
        const needle = `@${name}`;
        return new RegExp(`^${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "iu").test(text.slice(at));
      });
      if (!properPrefix || longerKnown) decidedAt.add(at);
      continue;
    }
    decidedAt.add(at);
    mark(at, end, text.slice(at, end), nicknameEquals(longest.name, localNickname));
  }

  GRAMMAR.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = GRAMMAR.exec(text)) != null) {
    const start = match.index;
    if (decidedAt.has(start)) continue;
    const before = start === 0 ? undefined : text[start - 1];
    if (!isMentionBoundary(before)) continue;
    const end = start + match[0].length;
    if (isMentionWordChar(charAtCodeUnit(text, end))) continue;
    const raw = match[1] ?? "";
    const bare = raw.replace(/#[a-fA-F0-9]{4}$/, "");
    mark(start, end, match[0], nicknameEquals(bare, localNickname));
  }

  spans.sort((a, b) => a.start - b.start);
  return spans;
}

export function meshTextMentionsLocal(
  text: string,
  localNickname: string,
  peerNicknames: readonly string[] = [],
): boolean {
  if (!localNickname.trim()) return false;
  return findMeshMentions(text, localNickname, peerNicknames).some((span) => span.local);
}
