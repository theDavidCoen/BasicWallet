/**
 * Dedicated public #bluetooth conversation.
 * Reuses mesh runtime storage and sendMeshPublic. Does not enable mesh.
 */

import { useFocusEffect, useNavigation, useRoute } from "@react-navigation/native";
import type { RouteProp } from "@react-navigation/native";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "../ui/basicAlert";
import {
  ActivityIndicator,
  FlatList,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { ScreenChrome } from "../components/ScreenChrome";
import { ChatTextBubble } from "../components/chat/ChatTextBubble";
import { Button, EmptyStateCard, ScreenTitle } from "../components/ui";
import { useI18n } from "../i18n";
import {
  getMeshRuntimeSnapshot,
  reloadMeshRuntimeMessages,
  sendMeshPublic,
  setMeshChannelsVisible,
  subscribeMeshRuntime,
  type MeshRuntimeStatus,
} from "../mesh/meshRuntime";
import type { MeshPublicMessage } from "../mesh/meshStore";
import {
  filterMeshChatMessagesForDisplay,
  type MeshBlockedPeerLoadState,
} from "../mesh/meshChatFailClosed";
import {
  blockMeshPeer,
  clearMeshPublicHistoryLocal,
  listBlockedMeshPeers,
} from "../mesh/meshStore";
import { isBlockableMeshPeerId } from "../chat/chatModeration";
import { pulseConfirmSuccess, pulseLongPressSurface } from "../ui/haptics";
import * as Clipboard from "expo-clipboard";
import { requestMainTab } from "../navigation/mainTabsStore";
import { setPayHubChatFilter } from "../navigation/payHubChatFilterStore";
import { setMeshPublicChatFocused } from "../mesh/meshPublicChatFocus";
import {
  insertMeshMention,
  meshMentionCandidates,
  meshMentionQuery,
} from "../mesh/meshMentions";
import type { RootNav, RootStackParamList } from "../navigation/types";
import { colors } from "../theme/colors";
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

function formatTime(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString(undefined, {
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export function MeshBluetoothChatScreen() {
  const navigation = useNavigation<RootNav>();
  const route = useRoute<RouteProp<RootStackParamList, "MeshBluetoothChat">>();
  const { t } = useI18n();
  const { height: windowHeight } = useWindowDimensions();
  const returnTo = route.params?.returnTo ?? "chats-mesh";
  const [snap, setSnap] = useState(() => getMeshRuntimeSnapshot());
  const [composer, setComposer] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  const [blockedMeshIds, setBlockedMeshIds] = useState<Set<string>>(new Set());
  const [blockedNicknames, setBlockedNicknames] = useState<Set<string>>(new Set());
  const [blockedLoad, setBlockedLoad] = useState<MeshBlockedPeerLoadState>("loading");
  const [sending, setSending] = useState(false);
  const [keyboardTopY, setKeyboardTopY] = useState<number | null>(null);
  const listRef = useRef<FlatList<MeshPublicMessage>>(null);
  const sendingRef = useRef(false);
  const mountedRef = useRef(true);
  const skipReturnRestoreRef = useRef(false);

  const meshUnavailable = !snap.enabled || snap.status !== "active";
  const visibleMessages = filterMeshChatMessagesForDisplay(
    snap.messages,
    blockedMeshIds,
    blockedLoad,
  );

  const reloadBlocked = useCallback(() => {
    setBlockedLoad("loading");
    void listBlockedMeshPeers()
      .then((rows) => {
        if (!mountedRef.current) return;
        setBlockedMeshIds(new Set(rows.map((row) => row.peer_id_hex.trim().toLowerCase())));
        setBlockedNicknames(
          new Set(
            rows
              .map((row) => (row.nickname ?? "").trim().toLowerCase())
              .filter((name) => name.length > 0),
          ),
        );
        setBlockedLoad("ready");
      })
      .catch(() => {
        if (!mountedRef.current) return;
        setBlockedLoad("error");
      });
  }, []);

  const restoreReturnTarget = useCallback(() => {
    if (skipReturnRestoreRef.current) return;
    if (returnTo === "channels") {
      requestMainTab("channels");
      return;
    }
    requestMainTab("chat");
    setPayHubChatFilter("mesh");
  }, [returnTo]);

  const isBackRemoval = useCallback((actionType: string | undefined) => {
    return (
      actionType === "GO_BACK" ||
      actionType === "POP" ||
      actionType === "POP_TO" ||
      actionType === "POP_TO_TOP"
    );
  }, []);

  const leaveConversation = useCallback(() => {
    restoreReturnTarget();
    if (navigation.canGoBack()) {
      navigation.goBack();
      return;
    }
    navigation.navigate("Home");
  }, [navigation, restoreReturnTarget]);

  const openChannelsControls = useCallback(() => {
    skipReturnRestoreRef.current = true;
    requestMainTab("channels");
    if (navigation.canGoBack()) {
      navigation.goBack();
      return;
    }
    navigation.navigate("Home");
  }, [navigation]);

  useEffect(() => () => {
    mountedRef.current = false;
  }, []);

  useEffect(() => {
    setSnap(getMeshRuntimeSnapshot());
    return subscribeMeshRuntime(() => {
      setSnap(getMeshRuntimeSnapshot());
    });
  }, []);

  useEffect(() => {
    return navigation.addListener("beforeRemove", (event) => {
      if (!isBackRemoval(event.data.action.type)) return;
      restoreReturnTarget();
    });
  }, [isBackRemoval, navigation, restoreReturnTarget]);

  useFocusEffect(
    useCallback(() => {
      reloadBlocked();
      void setMeshChannelsVisible(true);
      setMeshPublicChatFocused(true);
      return () => {
        setMeshPublicChatFocused(false);
        void setMeshChannelsVisible(false);
      };
    }, [reloadBlocked]),
  );

  useEffect(() => {
    const showEvt = Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow";
    const hideEvt = Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide";
    const onShow = Keyboard.addListener(showEvt, (e) => {
      const screenY = e.endCoordinates?.screenY;
      const height = e.endCoordinates?.height ?? 0;
      if (typeof screenY === "number" && screenY > 0) {
        setKeyboardTopY(screenY);
      } else if (height > 0) {
        setKeyboardTopY(Math.max(0, windowHeight - height));
      } else {
        setKeyboardTopY(null);
      }
    });
    const onHide = Keyboard.addListener(hideEvt, () => setKeyboardTopY(null));
    return () => {
      onShow.remove();
      onHide.remove();
    };
  }, [windowHeight]);

  const latestMessage = visibleMessages[visibleMessages.length - 1];
  const latestMessageKey = latestMessage
    ? `${latestMessage.id}:${latestMessage.timestamp_ms}`
    : "";

  useEffect(() => {
    if (!latestMessageKey) return;
    const timer = setTimeout(() => {
      listRef.current?.scrollToEnd({ animated: true });
    }, 80);
    return () => clearTimeout(timer);
  }, [latestMessageKey]);

  useEffect(() => {
    if (keyboardTopY == null) return;
    const timer = setTimeout(() => {
      listRef.current?.scrollToEnd({ animated: true });
    }, 50);
    return () => clearTimeout(timer);
  }, [keyboardTopY]);

  const androidComposerLift =
    Platform.OS === "android" && keyboardTopY != null
      ? Math.max(0, windowHeight - keyboardTopY)
      : 0;

  async function onSend() {
    const text = composer.trim();
    if (!text || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setSendError(null);
    try {
      const result = await sendMeshPublic(text);
      if (!mountedRef.current) return;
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
    } finally {
      sendingRef.current = false;
      if (mountedRef.current) setSending(false);
    }
  }

  return (
    <ScreenChrome logoScale={0.77}>
      <KeyboardAvoidingView
        style={[
          styles.flex,
          androidComposerLift > 0 && { paddingBottom: androidComposerLift },
        ]}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        keyboardVerticalOffset={8}
      >
        <View style={styles.headerRow}>
          <Pressable
            onPress={leaveConversation}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={t("common.back")}
            style={styles.backBtn}
          >
            <Text style={styles.backText}>{t("common.back")}</Text>
          </Pressable>
          <View style={styles.headerMeta}>
            <ScreenTitle align="left" style={styles.title}>
              {t("chat.meshRoomTitle")}
            </ScreenTitle>
            <Text style={styles.headerSub}>{t("chat.meshPublicNotice")}</Text>
          </View>
          <Pressable
            onPress={() => {
              Alert.alert(t("chat.meshClearTitle"), t("chat.meshClearBody"), [
                { text: t("chat.cancel"), style: "cancel" },
                {
                  text: t("chat.meshClear"),
                  style: "destructive",
                  onPress: () => {
                    void (async () => {
                      try {
                        await clearMeshPublicHistoryLocal();
                        await reloadMeshRuntimeMessages();
                        pulseConfirmSuccess();
                        setSnap(getMeshRuntimeSnapshot());
                      } catch {
                        Alert.alert(t("chat.deleteFailed"), t("chat.meshClearFailed"));
                      }
                    })();
                  },
                },
              ]);
            }}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={t("chat.meshClear")}
          >
            <Text style={styles.backText}>{t("chat.meshClear")}</Text>
          </Pressable>
        </View>

        {meshUnavailable ? (
          <View style={styles.statusCard}>
            <Text style={styles.statusText}>{t(statusKey(snap.status))}</Text>
            <Text style={styles.statusBody}>{t("chat.meshChatOffBody")}</Text>
            <Button
              variant="secondary"
              onPress={openChannelsControls}
              accessibilityLabel={t("chat.meshOpenChannels")}
            >
              {t("chat.meshOpenChannels")}
            </Button>
          </View>
        ) : (
          <Text style={styles.liveStatus}>{t(statusKey(snap.status))}</Text>
        )}

        {blockedLoad === "error" ? (
          <View style={styles.statusCard}>
            <Text style={styles.statusText}>{t("chat.meshBlockedLoadFailed")}</Text>
            <Button
              variant="secondary"
              onPress={reloadBlocked}
              accessibilityLabel={t("chat.meshBlockedLoadRetry")}
            >
              {t("chat.meshBlockedLoadRetry")}
            </Button>
          </View>
        ) : blockedLoad !== "ready" ? (
          <View style={styles.threadEmpty}>
            <ActivityIndicator color="#fff" />
          </View>
        ) : (
          <FlatList
            ref={listRef}
            style={styles.thread}
            data={visibleMessages}
            keyExtractor={(item) => item.id}
            contentContainerStyle={[
              styles.threadContent,
              visibleMessages.length === 0 && styles.threadEmpty,
            ]}
            keyboardShouldPersistTaps="handled"
            ListEmptyComponent={
              <EmptyStateCard variant="muted" style={styles.emptyCard}>
                <Text style={styles.emptyTitle}>{t("chat.filterMeshEmptyTitle")}</Text>
                <Text style={styles.emptyBody}>{t("chat.meshChatEmptyBody")}</Text>
              </EmptyStateCard>
            }
            renderItem={({ item }) => {
              const outgoing = item.direction === "out";
              return (
                <View style={styles.msgBlock}>
                  {!outgoing ? (
                    <Pressable
                      onPress={() => {
                        const nick = (item.nickname || "").trim();
                        if (!nick) return;
                        setComposer((prev) => `${prev}@${nick} `);
                      }}
                    >
                      <Text style={styles.sender}>
                        {item.nickname || item.peer_id_hex}
                      </Text>
                    </Pressable>
                  ) : null}
                  <ChatTextBubble
                    body={item.body}
                    outgoing={outgoing}
                    timeLabel={formatTime(item.timestamp_ms)}
                    mentionHighlight={{
                      localNickname: snap.nickname ?? "",
                      peerNicknames: snap.peers.map((peer) => peer.nickname).filter(Boolean),
                    }}
                    onLongPress={() => {
                      pulseLongPressSurface();
                      const canBlock = isBlockableMeshPeerId(
                        item.peer_id_hex,
                        snap.localPeerIdHex,
                      );
                      Alert.alert(t("chat.messageActions"), undefined, [
                        {
                          text: t("chat.copy"),
                          onPress: () => {
                            void Clipboard.setStringAsync(item.body).then(() => {
                              Alert.alert(t("chat.copiedTitle"), t("chat.copiedMessage"));
                            });
                          },
                        },
                        ...(canBlock
                          ? [
                              {
                                text: t("chat.blockSender"),
                                onPress: () => {
                                  Alert.alert(
                                    t("chat.blockTitle"),
                                    t("chat.meshBlockBody"),
                                    [
                                      { text: t("chat.cancel"), style: "cancel" },
                                      {
                                        text: t("chat.blockSender"),
                                        onPress: () => {
                                          void (async () => {
                                            try {
                                              await blockMeshPeer({
                                                peerIdHex: item.peer_id_hex,
                                                nickname: item.nickname,
                                                localPeerIdHex: snap.localPeerIdHex,
                                              });
                                              pulseConfirmSuccess();
                                              reloadBlocked();
                                            } catch {
                                              Alert.alert(t("chat.blockFailed"));
                                            }
                                          })();
                                        },
                                      },
                                    ],
                                  );
                                },
                              },
                            ]
                          : []),
                        { text: t("chat.cancel"), style: "cancel" },
                      ]);
                    }}
                  />
                </View>
              );
            }}
          />
        )}

        {sendError ? <Text style={styles.error}>{sendError}</Text> : null}

        {(() => {
          const query = meshMentionQuery(composer);
          if (query == null) return null;
          if (blockedLoad !== "ready") return null;
          const blocked = new Set(blockedNicknames);
          for (const peer of snap.peers) {
            if (blockedMeshIds.has(peer.peerIdHex.trim().toLowerCase())) {
              const nick = peer.nickname.trim().toLowerCase();
              if (nick) blocked.add(nick);
            }
          }
          const suggestions = meshMentionCandidates(
            query,
            snap.peers.map((peer) => peer.nickname),
            { selfNickname: snap.nickname, blocked },
          );
          if (suggestions.length === 0) return null;
          return (
            <View accessibilityLabel={t("chat.meshMentionSuggestionsA11y")}>
              {suggestions.map((nick) => (
                <Pressable
                  key={nick}
                  onPress={() => setComposer((prev) => insertMeshMention(prev, nick))}
                >
                  <Text style={styles.sender}>@{nick}</Text>
                </Pressable>
              ))}
            </View>
          );
        })()}

        <View style={styles.composerRow}>
          <TextInput
            value={composer}
            onChangeText={setComposer}
            placeholder={t("chat.meshComposerPlaceholder")}
            placeholderTextColor={colors.hint}
            style={styles.composer}
            multiline
            editable={snap.enabled && !sending}
          />
          <Pressable
            style={[
              styles.sendDraft,
              (!composer.trim() || sending || !snap.enabled) && styles.sendDraftDisabled,
            ]}
            disabled={!composer.trim() || sending || !snap.enabled}
            onPress={() => void onSend()}
            accessibilityRole="button"
            accessibilityLabel={t("chat.meshSend")}
          >
            {sending ? (
              <ActivityIndicator color="#000" />
            ) : (
              <Text style={styles.sendDraftText}>↑</Text>
            )}
          </Pressable>
        </View>
      </KeyboardAvoidingView>
    </ScreenChrome>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  headerRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    marginBottom: 12,
  },
  backBtn: {
    paddingVertical: 6,
    paddingRight: 4,
  },
  backText: {
    fontFamily: fonts.regular,
    fontSize: 13,
    color: colors.caption,
  },
  headerMeta: { flex: 1, minWidth: 0 },
  title: {
    marginBottom: 4,
  },
  headerSub: {
    fontFamily: fonts.regular,
    fontSize: 12,
    color: colors.hint,
    lineHeight: 18,
  },
  statusCard: {
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    borderRadius: 12,
    padding: 14,
    marginBottom: 12,
    gap: 8,
  },
  statusText: {
    fontFamily: fonts.bold,
    fontSize: 13,
    color: colors.fg,
  },
  statusBody: {
    fontFamily: fonts.regular,
    fontSize: 12,
    color: colors.caption,
    lineHeight: 18,
  },
  liveStatus: {
    fontFamily: fonts.regular,
    fontSize: 12,
    color: colors.caption,
    marginBottom: 8,
  },
  thread: { flex: 1 },
  threadContent: {
    paddingVertical: 8,
    paddingBottom: 16,
  },
  threadEmpty: {
    flexGrow: 1,
    justifyContent: "center",
  },
  emptyCard: {
    padding: 20,
    marginTop: 0,
  },
  emptyTitle: {
    fontFamily: fonts.bold,
    fontSize: 15,
    color: colors.fg,
    textAlign: "center",
    marginBottom: 10,
  },
  emptyBody: {
    fontFamily: fonts.regular,
    fontSize: 13,
    color: colors.caption,
    textAlign: "center",
    lineHeight: 20,
  },
  msgBlock: {
    marginBottom: 4,
  },
  sender: {
    fontFamily: fonts.regular,
    fontSize: 11,
    color: colors.hint,
    marginLeft: 4,
    marginBottom: 2,
  },
  error: {
    fontFamily: fonts.regular,
    fontSize: 12,
    color: "#e07474",
    marginBottom: 8,
  },
  composerRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 8,
  },
  composer: {
    flex: 1,
    minHeight: 44,
    maxHeight: 120,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    color: colors.fg,
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 13,
    backgroundColor: "#111",
  },
  sendDraft: {
    width: 44,
    height: 44,
    borderRadius: 10,
    backgroundColor: colors.fg,
    alignItems: "center",
    justifyContent: "center",
  },
  sendDraftDisabled: { opacity: 0.35 },
  sendDraftText: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 18,
    color: colors.onPrimary,
  },
});
