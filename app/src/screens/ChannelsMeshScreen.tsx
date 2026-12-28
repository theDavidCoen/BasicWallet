import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import { ScreenChrome } from "../components/ScreenChrome";
import { MeshRadar } from "../components/mesh/MeshRadar";
import { Button, ScreenTitle, TextField } from "../components/ui";
import { useI18n } from "../i18n";
import {
  getMeshRuntimeSnapshot,
  saveMeshNickname,
  setMeshChannelsVisible,
  setMeshEnabled,
  setMeshFgsCopy,
  subscribeMeshRuntime,
  type MeshRuntimeStatus,
} from "../mesh/meshRuntime";
import { meshPeerDisplayBadge } from "../mesh/meshPayGate";
import { meshPeerLabel } from "../mesh/meshPeerLabel";
import { rssiBars } from "../mesh/meshRadarLayout";
import { evaluateMeshBasicProof } from "./meshPayEligibility";
import type { RootNav } from "../navigation/types";
import { fonts } from "../theme/typography";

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
  const navigation = useNavigation<RootNav>();
  const { t } = useI18n();
  const [snap, setSnap] = useState(() => getMeshRuntimeSnapshot());
  const [nickDraft, setNickDraft] = useState(snap.nickname);
  const [nickFeedback, setNickFeedback] = useState<string | null>(null);
  const [nickError, setNickError] = useState<string | null>(null);
  const [savingNick, setSavingNick] = useState(false);
  const savingNickRef = useRef(false);
  const mountedRef = useRef(true);
  const [busy, setBusy] = useState(false);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [basicProofs, setBasicProofs] = useState<Record<string, boolean>>({});
  const peerProofKey = snap.peers
    .map((peer) => `${peer.peerIdHex}:${peer.npubHex ?? ""}`)
    .sort()
    .join("|");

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
    const unsubRuntime = subscribeMeshRuntime(() => {
      const next = getMeshRuntimeSnapshot();
      setSnap(next);
      setNickDraft((prev) => (prev ? prev : next.nickname));
    });
    return () => {
      unsubRuntime();
    };
  }, [t]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const next: Record<string, boolean> = {};
      for (const peer of snap.peers) {
        const proof = await evaluateMeshBasicProof(peer.peerIdHex, peer.npubHex);
        next[peer.peerIdHex] = proof.basicProof;
      }
      if (!cancelled) setBasicProofs(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [peerProofKey]);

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
    setToggleError(null);
    try {
      await setMeshEnabled(next);
    } catch {
      if (mountedRef.current) {
        setToggleError(t(next ? "chat.meshEnableFailed" : "chat.meshDisableFailed"));
      }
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

  function openBluetoothChat() {
    navigation.navigate("MeshBluetoothChat", { returnTo: "channels" });
  }

  function badgeLabel(peer: (typeof snap.peers)[number]): string {
    const badge = meshPeerDisplayBadge({
      basicProof: !!basicProofs[peer.peerIdHex],
      sonarVerified: peer.badge === "sonar" || !!peer.npubHex,
    });
    if (badge === "basic") return t("chat.meshBadgeBasic");
    if (badge === "sonar") return t("chat.meshBadgeSonar");
    if (peer.badge === "bitchat" || peer.badge === "sonar") return t("chat.meshBadgeBitchat");
    return t("chat.meshBadgeBle");
  }

  const radarActive = snap.enabled;
  const radarEmpty = snap.enabled ? t("chat.meshRadarEmpty") : t("chat.meshRadarOff");
  const radarPeers = snap.peers.map((peer) => ({
    peerIdHex: peer.peerIdHex,
    nickname: meshPeerLabel(peer.peerIdHex, peer.nickname),
    badgeLabel: badgeLabel(peer),
    rssi: peer.rssi ?? null,
  }));

  return (
    <ScreenChrome logoScale={0.77} embedInTabShell>
      <ScreenTitle>{t("chat.channelsTitle")}</ScreenTitle>
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <View style={styles.statusBar}>
          <View style={styles.statusMain}>
            <View style={[styles.statusDot, snap.status === "active" && styles.statusDotOn]} />
            <View style={styles.statusCopy}>
              <Text style={styles.statusText}>{t(statusKey(snap.status))}</Text>
              <Text style={styles.statusMeta}>
                {snap.peers.length} · {snap.nickname || t("chat.meshNicknameLabel")}
              </Text>
            </View>
          </View>
          <Switch
            value={snap.enabled}
            onValueChange={(v) => void onToggle(v)}
            disabled={busy}
            accessibilityLabel={snap.enabled ? t("chat.meshDisable") : t("chat.meshEnable")}
          />
        </View>
        {toggleError ? <Text style={styles.error}>{toggleError}</Text> : null}

        <View style={styles.nickRow}>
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

        <Text style={styles.sectionTitle}>{t("chat.meshRadarTitle")}</Text>
        <MeshRadar
          peers={radarPeers}
          active={radarActive}
          emptyLabel={radarEmpty}
          onPeerPress={(peerIdHex) => navigation.navigate("MeshDmThread", { peerIdHex })}
        />
        <View
          style={styles.chipWrap}
          accessibilityRole="list"
          accessibilityLabel={t("chat.meshRadarSweepA11y")}
        >
          {snap.peers.length === 0 ? (
            <Text style={styles.body}>
              {radarEmpty}
            </Text>
          ) : (
            snap.peers.map((peer) => (
              <Pressable
                key={peer.peerIdHex}
                style={styles.chip}
                onPress={() => navigation.navigate("MeshDmThread", { peerIdHex: peer.peerIdHex })}
                accessibilityRole="button"
                accessibilityLabel={t("chat.meshDmOpenA11y")}
              >
                <Text style={styles.chipName}>{meshPeerLabel(peer.peerIdHex, peer.nickname)}</Text>
                <Text style={styles.chipMeta}>
                  {badgeLabel(peer)} · {"▮".repeat(rssiBars(peer.rssi))}
                  {typeof peer.rssi === "number" ? ` ${peer.rssi} dBm` : ""}
                </Text>
              </Pressable>
            ))
          )}
        </View>

        <Text style={styles.sectionTitle}>{t("chat.meshPublicChannelsTitle")}</Text>
        <Pressable
          style={styles.card}
          onPress={openBluetoothChat}
          accessibilityRole="button"
          accessibilityLabel={t("chat.meshOpenChatA11y")}
        >
          <Text style={styles.title}>{t("chat.meshRoomTitle")}</Text>
          <Text style={styles.body}>{t("chat.meshPublicNotice")}</Text>
          <Text style={styles.openChat}>{t("chat.meshOpenChat")}</Text>
        </Pressable>
      </ScrollView>
    </ScreenChrome>
  );
}

const styles = StyleSheet.create({
  scroll: {
    paddingBottom: 32,
  },
  statusBar: {
    marginTop: 12,
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#333",
    backgroundColor: "#141414",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  statusMain: {
    flexDirection: "row",
    alignItems: "center",
    flex: 1,
  },
  statusCopy: {
    flex: 1,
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
    color: "#dddddd",
  },
  statusMeta: {
    fontFamily: fonts.regular,
    fontSize: 11,
    color: "#888",
    marginTop: 2,
  },
  nickRow: {
    marginTop: 12,
  },
  sectionTitle: {
    marginTop: 18,
    marginBottom: 8,
    fontFamily: fonts.bold,
    fontSize: 13,
    color: "#9ad7b4",
  },
  chipWrap: {
    marginTop: 10,
    gap: 8,
  },
  chip: {
    borderWidth: 1,
    borderColor: "#2a2a2a",
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    backgroundColor: "#101010",
  },
  chipName: {
    fontFamily: fonts.bold,
    fontSize: 13,
    color: "#fff",
  },
  chipMeta: {
    marginTop: 2,
    fontFamily: fonts.regular,
    fontSize: 11,
    color: "#9ad7b4",
  },
  card: {
    backgroundColor: "#141414",
    borderColor: "#333333",
    borderWidth: 1,
    borderRadius: 12,
    padding: 16,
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
  openChat: {
    fontFamily: fonts.bold,
    fontSize: 13,
    color: "#fff",
    marginTop: 12,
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
