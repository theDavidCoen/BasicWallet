import { useFocusEffect } from "@react-navigation/native";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Keyboard,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import { ScreenChrome } from "../components/ScreenChrome";
import { Button, ScreenTitle, TextField } from "../components/ui";
import { npubEncode } from "nostr-tools/nip19";
import { useI18n } from "../i18n";
import {
  getMeshRuntimeSnapshot,
  saveMeshNickname,
  sendMeshPublic,
  setMeshChannelsVisible,
  setMeshEnabled,
  setMeshFgsCopy,
  subscribeMeshRuntime,
  type MeshRuntimeStatus,
} from "../mesh/meshRuntime";
import { fonts } from "../theme/typography";

function displayNpub(npubHex: string): string {
  try {
    return npubEncode(npubHex);
  } catch {
    return npubHex;
  }
}

function statusKey(status: MeshRuntimeStatus): string {
  switch (status) {
    case "starting":
      return "chat.meshStatusStarting";
    case "active":
      return "chat.meshStatusActive";
    case "paused":
      return "chat.meshStatusPausedPair";
    case "permission":
      return "chat.meshStatusPermission";
    case "btOff":
      return "chat.meshStatusBtOff";
    case "nativeMissing":
      return "chat.meshStatusNativeMissing";
    case "radioError":
      return "chat.meshStatusRadioError";
    default:
      return "chat.meshStatusOff";
  }
}

export function ChannelsMeshScreen() {
  const { t } = useI18n();
  const [snap, setSnap] = useState(() => getMeshRuntimeSnapshot());
  const [nickDraft, setNickDraft] = useState(snap.nickname);
  const [nickFeedback, setNickFeedback] = useState<string | null>(null);
  const [nickError, setNickError] = useState<string | null>(null);
  const [savingNick, setSavingNick] = useState(false);
  const savingNickRef = useRef(false);
  const mountedRef = useRef(true);
  const [composer, setComposer] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => () => {
    mountedRef.current = false;
  }, []);

  useEffect(() => {
    setMeshFgsCopy({
      channel: t("chat.meshFgsChannel"),
      title: t("chat.meshFgsTitle"),
      body: t("chat.meshFgsBody"),
      pausedPair: t("chat.meshFgsPausedPair"),
    });
    return subscribeMeshRuntime(() => {
      const next = getMeshRuntimeSnapshot();
      setSnap(next);
      setNickDraft((prev) => (prev ? prev : next.nickname));
    });
  }, [t]);

  useFocusEffect(
    useCallback(() => {
      void setMeshChannelsVisible(true);
      return () => {
        void setMeshChannelsVisible(false);
      };
    }, []),
  );

  async function onToggle(next: boolean) {
    setBusy(true);
    setSendError(null);
    try {
      await setMeshEnabled(next);
    } finally {
      setBusy(false);
      setSnap(getMeshRuntimeSnapshot());
    }
  }

  function onNickDraftChange(next: string) {
    setNickDraft(next);
    setNickFeedback(null);
    setNickError(null);
  }

  async function onSaveNickname() {
    if (savingNickRef.current) return;
    const trimmed = nickDraft.trim();
    if (!trimmed) {
      setNickDraft(snap.nickname);
      setNickFeedback(null);
      setNickError(null);
      return;
    }
    savingNickRef.current = true;
    setSavingNick(true);
    setNickFeedback(null);
    setNickError(null);
    try {
      const result = await saveMeshNickname(trimmed);
      if (!mountedRef.current) return;
      const next = getMeshRuntimeSnapshot();
      setSnap(next);
      if (result === "ok") {
        Keyboard.dismiss();
        setNickDraft(next.nickname);
        setNickFeedback(t("chat.meshNicknameSaved"));
        return;
      }
      if (result === "NICKNAME_TOO_LONG") {
        setNickError(t("chat.meshNicknameTooLong"));
        return;
      }
      setNickError(t("chat.meshNicknameSaveFailed"));
    } catch {
      if (mountedRef.current) {
        setNickError(t("chat.meshNicknameSaveFailed"));
      }
    } finally {
      savingNickRef.current = false;
      if (mountedRef.current) {
        setSavingNick(false);
      }
    }
  }

  async function onSend() {
    const text = composer.trim();
    if (!text) return;
    setSendError(null);
    const result = await sendMeshPublic(text);
    if (result === "NO_READY_LINK") {
      setSendError(t("chat.meshSendNoReadyLink"));
      return;
    }
    if (result === "FRAME_TOO_LARGE") {
      setSendError(t("chat.meshSendTooLong"));
      return;
    }
    if (result === "error") {
      setSendError(t("chat.meshSendFailed"));
      return;
    }
    if (result === "ok") setComposer("");
    setSnap(getMeshRuntimeSnapshot());
  }

  return (
    <ScreenChrome logoScale={0.77} embedInTabShell>
      <ScreenTitle>{t("chat.channelsTitle")}</ScreenTitle>
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <View style={styles.card}>
          <Text style={styles.title}>{t("chat.channelsComingSoonTitle")}</Text>
          <Text style={styles.body}>{t("chat.channelsComingSoonBody")}</Text>
          <View style={styles.row}>
            <Text style={styles.label}>{snap.enabled ? t("chat.meshDisable") : t("chat.meshEnable")}</Text>
            <Switch
              value={snap.enabled}
              onValueChange={(v) => void onToggle(v)}
              disabled={busy}
            />
          </View>
          <View style={styles.statusRow}>
            <View style={[styles.statusDot, snap.status === "active" && styles.statusDotOn]} />
            <Text style={styles.statusText}>{t(statusKey(snap.status))}</Text>
          </View>
        </View>

        <View style={styles.card}>
          <Text style={styles.label}>{t("chat.meshNicknameLabel")}</Text>
          <TextField
            value={nickDraft}
            onChangeText={onNickDraftChange}
            autoCapitalize="none"
            autoCorrect={false}
            editable={snap.enabled && !savingNick}
          />
          {nickError ? <Text style={styles.error}>{nickError}</Text> : null}
          {nickFeedback ? <Text style={styles.nickOk}>{nickFeedback}</Text> : null}
          <Button
            onPress={() => void onSaveNickname()}
            disabled={!snap.enabled || !nickDraft.trim()}
            busy={savingNick}
          >
            {t("chat.meshNicknameSave")}
          </Button>
        </View>

        <View style={styles.card}>
          <Text style={styles.title}>{t("chat.meshRadarTitle")}</Text>
          {snap.peers.length === 0 ? (
            <Text style={styles.body}>{t("chat.meshRadarEmpty")}</Text>
          ) : (
            snap.peers.map((peer) => (
              <View key={peer.peerIdHex} style={styles.peerRow}>
                <Text style={styles.peerName}>{peer.nickname || peer.peerIdHex}</Text>
                <Text style={styles.peerMeta}>
                  {t("chat.meshPeerIdLabel")} {peer.peerIdHex}
                </Text>
                <Text style={styles.peerMeta}>
                  {peer.badge === "sonar" ? t("chat.meshBadgeSonar") : t("chat.meshBadgeBitchat")}
                </Text>
                {peer.npubHex ? (
                  <Text style={styles.peerMeta}>
                    {t("chat.meshNpubLabel")} {displayNpub(peer.npubHex)}
                  </Text>
                ) : null}
              </View>
            ))
          )}
        </View>

        <View style={styles.card}>
          <Text style={styles.title}>{t("chat.meshRoomTitle")}</Text>
          {snap.messages.map((msg) => (
            <View key={msg.id} style={styles.msgRow}>
              <Text style={styles.peerMeta}>
                {msg.nickname} · {msg.direction}
              </Text>
              <Text style={styles.msgBody}>{msg.body}</Text>
            </View>
          ))}
          <TextField
            value={composer}
            onChangeText={setComposer}
            placeholder={t("chat.meshComposerPlaceholder")}
            editable={snap.enabled}
          />
          {sendError ? <Text style={styles.error}>{sendError}</Text> : null}
          <Button onPress={() => void onSend()} disabled={!snap.enabled}>
            {t("chat.meshSend")}
          </Button>
        </View>
      </ScrollView>
    </ScreenChrome>
  );
}

const styles = StyleSheet.create({
  scroll: {
    paddingBottom: 32,
  },
  card: {
    marginTop: 16,
    backgroundColor: "#141414",
    borderColor: "#333333",
    borderWidth: 1,
    borderRadius: 12,
    padding: 16,
  },
  row: {
    marginTop: 14,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    marginTop: 12,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: "#666666",
    marginRight: 7,
  },
  statusDotOn: {
    backgroundColor: "#7dcea0",
  },
  statusText: {
    fontFamily: fonts.regular,
    fontSize: 12,
    color: "#aaaaaa",
    flexShrink: 1,
  },
  title: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 16,
    color: "#fff",
    marginBottom: 8,
  },
  body: {
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 13,
    color: "#aaa",
    lineHeight: 20,
  },
  label: {
    fontFamily: fonts.regular,
    fontSize: 13,
    color: "#ddd",
    marginBottom: 8,
  },
  peerRow: {
    marginBottom: 12,
  },
  peerName: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 14,
    color: "#fff",
  },
  peerMeta: {
    fontFamily: fonts.regular,
    fontSize: 12,
    color: "#999",
    marginTop: 2,
  },
  msgRow: {
    marginBottom: 10,
  },
  msgBody: {
    fontFamily: fonts.regular,
    fontSize: 13,
    color: "#eee",
  },
  error: {
    fontFamily: fonts.regular,
    fontSize: 12,
    color: "#e07474",
    marginBottom: 8,
  },
  nickOk: {
    fontFamily: fonts.regular,
    fontSize: 12,
    color: "#7dcea0",
    marginBottom: 8,
  },
});
