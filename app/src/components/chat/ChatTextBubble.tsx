import * as Clipboard from "expo-clipboard";
import { useMemo, type ReactNode } from "react";
import { Alert } from "../../ui/basicAlert";
import {
  Linking,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { colors } from "../../theme/colors";
import { useI18n } from "../../i18n";
import { findMeshMentions } from "../../mesh/meshMentions";

const HTTPS_URL_RE = /https:\/\/[^\s<>"'）)\]]+/gi;
/** `PIN: CODE` or `PIN: CODE https://…` (deeplink attached to PIN value). */
const PIN_RE =
  /PIN:\s*([A-Za-z0-9][A-Za-z0-9._-]*)(?:\s+(https:\/\/[^\s<>"'）)\]]+))?/gi;

function trimTrailingPunct(url: string): string {
  return url.replace(/[.,;:!?)]+$/g, "");
}

type BodyPart =
  | { type: "text"; value: string }
  | { type: "link"; value: string }
  | { type: "pin"; label: string; copyValue: string; url?: string };

function splitBodyWithLinks(body: string): BodyPart[] {
  const parts: BodyPart[] = [];
  let last = 0;
  // Merge PIN + bare HTTPS matches in one left-to-right pass.
  type Hit =
    | { kind: "pin"; index: number; end: number; code: string; url?: string }
    | { kind: "link"; index: number; end: number; url: string };
  const hits: Hit[] = [];
  const pinRe = new RegExp(PIN_RE.source, "gi");
  let m: RegExpExecArray | null;
  while ((m = pinRe.exec(body)) != null) {
    const code = m[1] ?? "";
    const rawUrl = m[2] ? trimTrailingPunct(m[2]) : undefined;
    hits.push({
      kind: "pin",
      index: m.index,
      end: m.index + m[0].length,
      code,
      url: rawUrl,
    });
  }
  const linkRe = new RegExp(HTTPS_URL_RE.source, "gi");
  while ((m = linkRe.exec(body)) != null) {
    const url = trimTrailingPunct(m[0]);
    const end = m.index + url.length;
    // Skip URLs already consumed as PIN deeplinks.
    const covered = hits.some(
      (h) => h.kind === "pin" && m!.index >= h.index && end <= h.end,
    );
    if (!covered) {
      hits.push({ kind: "link", index: m.index, end, url });
    }
  }
  hits.sort((a, b) => a.index - b.index || a.end - b.end);

  for (const hit of hits) {
    if (hit.index < last) continue;
    if (hit.index > last) {
      parts.push({ type: "text", value: body.slice(last, hit.index) });
    }
    if (hit.kind === "pin") {
      parts.push({
        type: "pin",
        label: `PIN: ${hit.code}`,
        copyValue: hit.code,
        url: hit.url,
      });
    } else {
      parts.push({ type: "link", value: hit.url });
    }
    last = hit.end;
  }
  if (last < body.length) {
    parts.push({ type: "text", value: body.slice(last) });
  }
  if (parts.length === 0) parts.push({ type: "text", value: body });
  return parts;
}

export function ChatTextBubble({
  body,
  outgoing,
  status,
  timeLabel,
  onLongPress,
  mentionHighlight,
}: {
  body: string;
  outgoing: boolean;
  status?: string | null;
  timeLabel?: string;
  onLongPress?: () => void;
  mentionHighlight?: { localNickname: string; peerNicknames: readonly string[] };
}) {
  const { t } = useI18n();
  const parts = useMemo(() => splitBodyWithLinks(body), [body]);
  const hasLink = parts.some(
    (p) => p.type === "link" || (p.type === "pin" && Boolean(p.url)),
  );
  const hasPinCopy = parts.some((p) => p.type === "pin" && !p.url);

  async function copyMessage() {
    const text = body.trim();
    if (!text) return;
    try {
      await Clipboard.setStringAsync(text);
      Alert.alert(t("chat.copiedTitle"), t("chat.copiedMessage"));
    } catch {
      /* */
    }
  }

  async function openLink(url: string) {
    try {
      await Linking.openURL(url);
    } catch {
      Alert.alert("Could not open link", url.slice(0, 120));
    }
  }

  async function onPinPress(p: Extract<BodyPart, { type: "pin" }>) {
    if (p.url) {
      await openLink(p.url);
      return;
    }
    try {
      await Clipboard.setStringAsync(p.copyValue);
      Alert.alert(t("chat.copiedTitle"), t("chat.copiedPin"));
    } catch {
      /* */
    }
  }

  const showMeta =
    Boolean(timeLabel) || status === "pending_out" || status === "failed";

  return (
    <Pressable
      style={outgoing ? styles.pressOut : styles.pressIn}
      onLongPress={() => {
        if (onLongPress) onLongPress();
        else void copyMessage();
      }}
      delayLongPress={350}
      accessibilityRole="text"
      accessibilityHint={
        hasLink
          ? "Tap a link or PIN to open. Long-press to copy."
          : hasPinCopy
            ? "Tap PIN to copy. Long-press to copy message."
            : "Long-press to copy."
      }
    >
      <View style={[styles.wrap, outgoing ? styles.out : styles.in]}>
        <Text style={[styles.body, outgoing ? styles.bodyOut : styles.bodyIn]}>
          {parts.map((p, i) =>
            p.type === "link" ? (
              <Text
                key={`l-${i}`}
                style={[styles.link, outgoing ? styles.linkOut : styles.linkIn]}
                onPress={() => void openLink(p.value)}
              >
                {p.value}
              </Text>
            ) : p.type === "pin" ? (
              <Text
                key={`p-${i}`}
                style={[styles.link, outgoing ? styles.linkOut : styles.linkIn]}
                onPress={() => void onPinPress(p)}
              >
                {p.label}
              </Text>
            ) : mentionHighlight ? (
              <Text key={`t-${i}`}>
                {renderMentionText(p.value, mentionHighlight, outgoing)}
              </Text>
            ) : (
              <Text key={`t-${i}`}>{p.value}</Text>
            ),
          )}
        </Text>
        {showMeta ? (
          <View style={styles.meta}>
            {timeLabel ? (
              <Text style={[styles.metaText, outgoing && styles.metaOut]}>
                {timeLabel}
              </Text>
            ) : null}
            {status === "pending_out" ? (
              <Text style={[styles.metaText, outgoing && styles.metaOut]}>
                Waiting for network
              </Text>
            ) : status === "failed" ? (
              <Text style={[styles.metaText, outgoing && styles.metaOut]}>
                Failed
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>
    </Pressable>
  );
}

function renderMentionText(
  value: string,
  highlight: { localNickname: string; peerNicknames: readonly string[] },
  outgoing: boolean,
) {
  const spans = findMeshMentions(value, highlight.localNickname, highlight.peerNicknames);
  if (spans.length === 0) return value;
  const nodes: ReactNode[] = [];
  let last = 0;
  spans.forEach((span, index) => {
    if (span.start > last) nodes.push(value.slice(last, span.start));
    nodes.push(
      <Text
        key={`m-${index}`}
        style={span.local ? (outgoing ? styles.mentionLocalOut : styles.mentionLocalIn) : styles.mention}
      >
        {value.slice(span.start, span.end)}
      </Text>,
    );
    last = span.end;
  });
  if (last < value.length) nodes.push(value.slice(last));
  return nodes;
}

const styles = StyleSheet.create({
  pressOut: { alignSelf: "flex-end" },
  pressIn: { alignSelf: "flex-start" },
  wrap: {
    maxWidth: "88%",
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    marginVertical: 4,
  },
  out: {
    alignSelf: "flex-end",
    backgroundColor: colors.fg,
  },
  in: {
    alignSelf: "flex-start",
    backgroundColor: "#0D0D0D",
    borderWidth: 1,
    borderColor: "#333",
  },
  body: {
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 14,
    lineHeight: 20,
  },
  bodyOut: { color: "#000" },
  bodyIn: { color: colors.fg },
  link: {
    textDecorationLine: "underline",
  },
  linkOut: { color: "#0A5" },
  linkIn: { color: "#7EC8FF" },
  mention: { fontFamily: "JetBrainsMono_700Bold" },
  mentionLocalIn: { fontFamily: "JetBrainsMono_700Bold", color: "#F5C542" },
  mentionLocalOut: { fontFamily: "JetBrainsMono_700Bold", color: "#0A5" },
  meta: {
    marginTop: 4,
    flexDirection: "row",
    gap: 8,
    justifyContent: "flex-end",
  },
  metaText: {
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 10,
    color: colors.hint,
  },
  metaOut: { color: "#666" },
});
