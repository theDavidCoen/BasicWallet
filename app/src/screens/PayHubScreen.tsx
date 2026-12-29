/**
 * Chat & Pay hub (Penpot 15g) — Ask Cursor section above human threads.
 */

import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { startTransition, useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "../ui/basicAlert";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Circle, Path } from "react-native-svg";
import type { RootNav } from "../navigation/types";
import { ScreenChrome } from "../components/ScreenChrome";
import {
  countVisibleArchivedChatThreads,
  getChatThread,
  isContactBlocked,
  listVisibleChatThreads,
  setChatThreadArchived,
  subscribeChatStore,
} from "../chat/chatStore";
import {
  blockNostrPeer,
  ensureChatModerationOwner,
  resolveBlockPubkeyForContact,
  unblockNostrPeer,
} from "../chat/chatBlock";
import { deleteChatContentLocal } from "../chat/chatDelete";
import { chatTransportBadge } from "../chat/chatTransportBadge";
import {
  filterUnifiedChats,
  sortUnifiedChats,
  visibleMeshInboxRows,
} from "../chat/unifiedChatsList";
import { pulseConfirmSuccess, pulseLongPressSurface } from "../ui/haptics";
import { listBlockedMeshPeers, listTofuPins } from "../mesh/meshStore";
import { meshDmPreviewText } from "../mesh/meshDmPreview";
import { listMeshDmInbox, type MeshInboxRow } from "../mesh/meshDmStore";
import { subscribeMeshDm } from "../mesh/meshDmRuntime";
import { meshPeerLabel } from "../mesh/meshPeerLabel";
import {
  latestMeshPreviewMessage,
  type MeshBlockedPeerLoadState,
} from "../mesh/meshChatFailClosed";
import type { ChatThread } from "../chat/types";
import { getContact, listContacts } from "../contacts/contactStore";
import { contactDisplayName, contactInitials } from "../contacts/types";
import type { Contact } from "../contacts/types";
import { CURSOR_BOT_CONTACT_ID } from "../agent/botConstants";
import {
  getCursorBotContact,
  isCursorBotContact,
} from "../agent/botContact";
import { suggestionChipsFor, useI18n } from "../i18n";
import {
  getMeshRuntimeSnapshot,
  subscribeMeshRuntime,
  type MeshRuntimeStatus,
} from "../mesh/meshRuntime";
import { hasNostrIdentity } from "../nostr/identityStore";
import {
  ensureAndroidNotificationPermission,
  readChatHubNotifPrompt,
  readPushNotificationPrefs,
  registerPushWithNotifier,
  writeChatHubNotifPrompt,
  writePushNotificationPrefs,
} from "../notifications";
import {
  getBottomBannerStackHeight,
  subscribeBottomBannerInset,
} from "../navigation/bottomBannerInsetStore";
import { MAIN_TAB_BAR_HEIGHT } from "../navigation/mainTabsStore";
import {
  getPayHubChatFilter,
  setPayHubChatFilter,
  subscribePayHubChatFilter,
} from "../navigation/payHubChatFilterStore";
import { Button, EmptyStateCard, ScreenTitle } from "../components/ui";
import { colors } from "../theme/colors";
import { fonts } from "../theme/typography";

const FAB_SIZE = 56;
const FAB_GAP = 16;

type ChatFilter = "all" | "direct" | "groups" | "mesh";

function meshPillKey(status: MeshRuntimeStatus): string {
  switch (status) {
    case "active":
      return "chat.transportMeshActive";
    case "starting":
      return "chat.transportMeshStarting";
    case "paused":
      return "chat.transportMeshPaused";
    case "permission":
      return "chat.transportMeshPermission";
    case "btOff":
      return "chat.transportMeshBtOff";
    case "radioError":
      return "chat.transportMeshRadioError";
    case "nativeMissing":
      return "chat.transportMeshNativeMissing";
    default:
      return "chat.transportMeshOff";
  }
}

function meshStatusKey(status: MeshRuntimeStatus): string {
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

function NostrIdentity({ size = 22 }: { size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" accessibilityElementsHidden>
      <Path
        d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"
        stroke={colors.fg}
        strokeWidth={1.7}
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
      <Circle cx={16.5} cy={7.5} r={0.8} fill={colors.fg} />
    </Svg>
  );
}

function Settings({ size = 22 }: { size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" accessibilityElementsHidden>
      <Path
        d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"
        stroke={colors.fg}
        strokeWidth={1.7}
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
      <Circle
        cx={12}
        cy={12}
        r={3}
        stroke={colors.fg}
        strokeWidth={1.7}
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </Svg>
  );
}

function formatDay(ms: number | null): string {
  if (!ms) return "";
  try {
    return new Date(ms).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
    });
  } catch {
    return "";
  }
}

function formatMeshTime(ms: number): string {
  if (!ms) return "";
  try {
    return new Date(ms).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

type Row = { thread: ChatThread; contact: Contact };

type UnifiedHubRow =
  | { id: string; transport: "nostr"; activityAt: number; row: Row }
  | { id: string; transport: "mesh"; activityAt: number; row: MeshInboxRow };

function TransportTag({ kind }: { kind: "nostr" | "mesh" }) {
  const { t } = useI18n();
  const badge = kind === "mesh" ? chatTransportBadge("mesh") : chatTransportBadge("nostr");
  return <Text style={styles.transportTag}>{t(badge.labelKey)}</Text>;
}

function ThreadRow({
  row,
  onOpen,
  onLongPress,
}: {
  row: Row;
  onOpen: () => void;
  onLongPress?: () => void;
}) {
  const { t } = useI18n();
  const name = contactDisplayName(row.contact);
  return (
    <Pressable
      style={styles.row}
      onPress={onOpen}
      onLongPress={onLongPress}
      delayLongPress={350}
      accessibilityRole="button"
      accessibilityLabel={t("chat.openChatWith", { name })}
    >
      <View style={styles.avatar}>
        <Text style={styles.avatarText}>{contactInitials(row.contact)}</Text>
      </View>
      <View style={styles.rowMeta}>
        <Text style={styles.rowName} numberOfLines={1}>
          {name}
        </Text>
        <View style={styles.rowSubLine}>
          <Text style={styles.rowSub} numberOfLines={1}>
            {row.thread.unreadCount > 0
              ? t("chat.unread", { count: row.thread.unreadCount })
              : row.thread.archived
                ? t("chat.archivedLongPress")
                : t("chat.privateChat")}
          </Text>
          <TransportTag kind="nostr" />
        </View>
      </View>
      <View style={styles.rowRight}>
        <Text style={styles.rowDate}>{formatDay(row.thread.lastMessageAt)}</Text>
        {row.thread.unreadCount > 0 ? (
          <View style={styles.badge}>
            <Text style={styles.badgeText}>
              {row.thread.unreadCount > 9 ? "9+" : String(row.thread.unreadCount)}
            </Text>
          </View>
        ) : null}
      </View>
    </Pressable>
  );
}

function MeshDmRow({
  row,
  name,
  preview,
  onOpen,
}: {
  row: MeshInboxRow;
  name: string;
  preview: string;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  const initial = name.trim() ? name.trim()[0]!.toUpperCase() : "?";
  return (
    <Pressable
      style={styles.row}
      onPress={onOpen}
      accessibilityRole="button"
      accessibilityLabel={t("chat.meshDmOpenA11y")}
    >
      <View style={styles.avatar}>
        <Text style={styles.avatarText}>{initial}</Text>
      </View>
      <View style={styles.rowMeta}>
        <Text style={styles.rowName} numberOfLines={1}>
          {name}
        </Text>
        <View style={styles.rowSubLine}>
          <Text style={styles.rowSub} numberOfLines={1}>
            {preview.trim() ? preview : t("chat.privateChat")}
          </Text>
          <TransportTag kind="mesh" />
        </View>
      </View>
      <View style={styles.rowRight}>
        <Text style={styles.rowDate}>{formatDay(row.timestamp_ms)}</Text>
        {row.unread_count > 0 ? (
          <View style={styles.badge}>
            <Text style={styles.badgeText}>
              {row.unread_count > 9 ? "9+" : String(row.unread_count)}
            </Text>
          </View>
        ) : null}
      </View>
    </Pressable>
  );
}

const FILTER_LABEL_KEYS: Record<ChatFilter, string> = {
  all: "chat.filterAll",
  direct: "chat.filterDirect",
  groups: "chat.filterGroups",
  mesh: "chat.filterMesh",
};

export function PayHubScreen({ chatTabActive = false }: { chatTabActive?: boolean }) {
  const navigation = useNavigation<RootNav>();
  const insets = useSafeAreaInsets();
  const { t, locale } = useI18n();
  const mountedRef = useRef(true);
  const suggestionChips = suggestionChipsFor(locale);
  const [filter, setFilter] = useState<ChatFilter>(() => getPayHubChatFilter());
  const [identityPresent, setIdentityPresent] = useState<boolean | null>(null);
  const [meshSnap, setMeshSnap] = useState(() => getMeshRuntimeSnapshot());
  const [bannerStackHeight, setBannerStackHeight] = useState(() =>
    getBottomBannerStackHeight(),
  );
  const [threads, setThreads] = useState<ChatThread[]>([]);
  const [archivedThreads, setArchivedThreads] = useState<ChatThread[]>([]);
  const [archivedCount, setArchivedCount] = useState(0);
  const [blockedMeshIds, setBlockedMeshIds] = useState<Set<string>>(new Set());
  const [blockedLoad, setBlockedLoad] = useState<MeshBlockedPeerLoadState>("loading");
  const blockedLoadRef = useRef<MeshBlockedPeerLoadState>("loading");
  blockedLoadRef.current = blockedLoad;
  const [showArchived, setShowArchived] = useState(false);
  const [contactCount, setContactCount] = useState(() => listContacts().length);
  const [botContact, setBotContact] = useState<Contact | null>(() => getCursorBotContact());
  const [meshInbox, setMeshInbox] = useState<MeshInboxRow[]>([]);
  const [meshNicks, setMeshNicks] = useState<Record<string, string>>({});
  const [showNotifPrompt, setShowNotifPrompt] = useState(false);
  const [showNotifOffBadge, setShowNotifOffBadge] = useState(false);
  const [notifBusy, setNotifBusy] = useState(false);

  const tabBarTopFromScreenBottom = MAIN_TAB_BAR_HEIGHT + insets.bottom;
  const bannerCardBottomFromScreenBottom =
    MAIN_TAB_BAR_HEIGHT + Math.max(insets.bottom, 12) + 8; // section 6.4, tab bar visible
  const bannerTopFromContentBottom =
    bannerStackHeight > 0
      ? bannerCardBottomFromScreenBottom + bannerStackHeight - tabBarTopFromScreenBottom
      : 0;
  const fabBottom =
    bannerTopFromContentBottom === 0
      ? FAB_GAP
      : bannerTopFromContentBottom + FAB_GAP;
  const listBottomPadding = fabBottom + FAB_SIZE + FAB_GAP;

  const reloadChatLists = useCallback(() => {
    startTransition(() => {
      setThreads(listVisibleChatThreads({ archived: false }));
      setArchivedThreads(listVisibleChatThreads({ archived: true }));
      setArchivedCount(countVisibleArchivedChatThreads());
      setContactCount(listContacts().length);
      setBotContact(getCursorBotContact());
    });
  }, []);

  const reloadBlockedPeers = useCallback((mode: "load" | "keep" | "retry") => {
    const current = blockedLoadRef.current;
    if (mode === "keep" && current === "error") return;
    if (mode !== "keep" || current !== "ready") {
      setBlockedLoad("loading");
    }
    void listBlockedMeshPeers()
      .then((rows) => {
        if (!mountedRef.current) return;
        setBlockedMeshIds(new Set(rows.map((row) => row.peer_id_hex.trim().toLowerCase())));
        setBlockedLoad("ready");
      })
      .catch(() => {
        if (!mountedRef.current) return;
        setBlockedLoad("error");
      });
  }, []);

  const reloadMeshInbox = useCallback(() => {
    void Promise.all([listMeshDmInbox(), listTofuPins()])
      .then(([inboxRows, pins]) => {
        if (!mountedRef.current) return;
        startTransition(() => {
          setMeshInbox(inboxRows);
          const next: Record<string, string> = {};
          for (const pin of pins) next[pin.peer_id_hex.toLowerCase()] = pin.nickname;
          setMeshNicks(next);
        });
      })
      .catch(() => {
        if (!mountedRef.current) return;
        setMeshInbox([]);
      });
  }, []);

  const reload = useCallback(() => {
    reloadChatLists();
    reloadBlockedPeers("load");
    reloadMeshInbox();
  }, [reloadBlockedPeers, reloadChatLists, reloadMeshInbox]);

  const retryBlockedLoad = useCallback(() => {
    reloadChatLists();
    reloadBlockedPeers("retry");
    reloadMeshInbox();
  }, [reloadBlockedPeers, reloadChatLists, reloadMeshInbox]);

  const readIdentity = useCallback(() => {
    void hasNostrIdentity().then((present) => {
      if (!mountedRef.current) return;
      setIdentityPresent(present);
    });
  }, []);

  const refreshNotifChrome = useCallback(async () => {
    const prefs = await readPushNotificationPrefs();
    const prompt = await readChatHubNotifPrompt();
    if (prefs.enabled) {
      if (!prompt.answered) {
        await writeChatHubNotifPrompt("enable");
      }
      setShowNotifPrompt(false);
      setShowNotifOffBadge(false);
      return;
    }
    if (!prompt.answered) {
      setShowNotifPrompt(true);
      setShowNotifOffBadge(false);
      return;
    }
    setShowNotifPrompt(false);
    setShowNotifOffBadge(prompt.choice === "deny");
  }, []);

  useFocusEffect(
    useCallback(() => {
      void ensureChatModerationOwner().finally(() => {
        if (!mountedRef.current) return;
        reload();
      });
      void readIdentity();
      void refreshNotifChrome();
      setMeshSnap(getMeshRuntimeSnapshot());
    }, [reload, readIdentity, refreshNotifChrome]),
  );

  useEffect(() => () => {
    mountedRef.current = false;
  }, []);

  useEffect(
    () =>
      subscribeChatStore(() => {
        reloadChatLists();
        reloadBlockedPeers("keep");
      }),
    [reloadBlockedPeers, reloadChatLists],
  );

  useEffect(() => {
    setFilter(getPayHubChatFilter());
    return subscribePayHubChatFilter(() => {
      setFilter(getPayHubChatFilter());
    });
  }, []);

  useEffect(() => {
    return subscribeMeshRuntime(() => {
      setMeshSnap(getMeshRuntimeSnapshot());
    });
  }, []);

  useEffect(() => {
    reloadMeshInbox();
    return subscribeMeshDm(() => {
      reloadMeshInbox();
    });
  }, [reloadMeshInbox]);

  useEffect(() => {
    if (!chatTabActive) return;
    reload();
    void readIdentity();
  }, [chatTabActive, reload, readIdentity]);

  useEffect(() => {
    setBannerStackHeight(getBottomBannerStackHeight());
    return subscribeBottomBannerInset(() => {
      setBannerStackHeight(getBottomBannerStackHeight());
    });
  }, []);

  const onNotifPromptEnable = useCallback(async () => {
    if (notifBusy) return;
    setNotifBusy(true);
    try {
      if (Platform.OS !== "android") {
        await writeChatHubNotifPrompt("enable");
        setShowNotifPrompt(false);
        setShowNotifOffBadge(false);
        Alert.alert(
          t("notifications.alertAndroidOnlyTitle"),
          t("notifications.alertAndroidOnlyBody"),
        );
        return;
      }
      if (!(await hasNostrIdentity())) {
        Alert.alert(
          t("notifications.alertNostrRequiredTitle"),
          t("notifications.alertNostrRequiredBody"),
        );
        return;
      }
      const perm = await ensureAndroidNotificationPermission();
      if (!perm.granted) {
        Alert.alert(
          t("notifications.alertPermissionTitle"),
          t("notifications.alertPermissionBody"),
        );
        return;
      }
      await writePushNotificationPrefs({ enabled: true });
      await writeChatHubNotifPrompt("enable");
      setShowNotifPrompt(false);
      setShowNotifOffBadge(false);
      const reg = await registerPushWithNotifier();
      if (!reg.ok) {
        Alert.alert(
          t("notifications.alertRegisteredLocallyTitle"),
          t("notifications.alertRegisteredLocallyBody", {
            reason: reg.reason,
          }),
        );
      }
    } finally {
      setNotifBusy(false);
      void refreshNotifChrome();
    }
  }, [notifBusy, refreshNotifChrome, t]);

  const onNotifPromptDeny = useCallback(async () => {
    if (notifBusy) return;
    setNotifBusy(true);
    try {
      await writeChatHubNotifPrompt("deny");
      setShowNotifPrompt(false);
      setShowNotifOffBadge(true);
    } finally {
      setNotifBusy(false);
    }
  }, [notifBusy]);

  const onNewChatPress = useCallback(async () => {
    const present = identityPresent === true ? true : await hasNostrIdentity();
    startTransition(() => {
      if (present) {
        navigation.navigate("Contacts", { selectForChat: true });
      } else {
        navigation.navigate("NostrIdentity");
      }
    });
  }, [identityPresent, navigation]);

  const rows: Row[] = threads
    .map((th) => {
      const c = getContact(th.contactId);
      if (!c || isCursorBotContact(c)) return null;
      return { thread: th, contact: c };
    })
    .filter((r): r is Row => r != null);

  const archivedRows: Row[] = archivedThreads
    .map((th) => {
      const c = getContact(th.contactId);
      if (!c || isCursorBotContact(c)) return null;
      return { thread: th, contact: c };
    })
    .filter((r): r is Row => r != null);

  function openThread(contactId: string) {
    startTransition(() => {
      navigation.navigate("ChatThread", { contactId });
    });
  }

  function openMeshBluetoothChat() {
    setPayHubChatFilter("mesh");
    startTransition(() => {
      navigation.navigate("MeshBluetoothChat", { returnTo: "chats-mesh" });
    });
  }

  function openMeshDm(peerIdHex: string) {
    startTransition(() => {
      navigation.navigate("MeshDmThread", { peerIdHex });
    });
  }

  function meshRowName(row: MeshInboxRow): string {
    const live = meshSnap.peers.find(
      (peer) => peer.peerIdHex.toLowerCase() === row.peer_id_hex.toLowerCase(),
    );
    return meshPeerLabel(row.peer_id_hex, live?.nickname, meshNicks[row.peer_id_hex.toLowerCase()]);
  }

  function meshRowPreview(row: MeshInboxRow): string {
    return meshDmPreviewText(
      row.preview,
      {
        payRequest: t("chat.meshPreviewPayRequest"),
        payDecline: t("chat.meshPreviewPayDecline"),
        payment: t("chat.meshPreviewPayment"),
        file: t("chat.meshPreviewFile"),
        favoriteAdded: t("chat.meshFavoriteAdded"),
        favoriteRemoved: t("chat.meshFavoriteRemoved"),
        favoriteName: meshRowName(row),
      },
      row.kind,
    );
  }

  function openBotWithChip(chip: string) {
    startTransition(() => {
      navigation.navigate("ChatThread", {
        contactId: CURSOR_BOT_CONTACT_ID,
        seedDraft: chip,
      });
    });
  }

  const botThread = botContact ? getChatThread(CURSOR_BOT_CONTACT_ID) : null;
  const botUnread = botThread?.unreadCount ?? 0;

  const askTitle = t("chat.askCursor");
  const aiCaption = t("chat.aiConcierge");

  const showBotSection = filter === "all" && botContact;
  const filterComingSoon = filter === "groups";
  const showMeshRoom = filter === "mesh";
  const showThreadList = identityPresent === true && !filterComingSoon && !showMeshRoom;
  const nostrUnified: UnifiedHubRow[] =
    identityPresent === true
      ? rows.map((row) => ({
          id: `nostr:${row.thread.contactId}`,
          transport: "nostr" as const,
          activityAt: row.thread.lastMessageAt ?? 0,
          row,
        }))
      : [];
  const meshUnified: UnifiedHubRow[] = visibleMeshInboxRows(
    meshInbox,
    blockedMeshIds,
    blockedLoad,
  ).map((row) => ({
    id: `mesh:${row.peer_id_hex}`,
    transport: "mesh" as const,
    activityAt: row.timestamp_ms,
    row,
  }));
  const unifiedRows = filterUnifiedChats(
    sortUnifiedChats([...nostrUnified, ...meshUnified]),
    filter,
  );
  const meshPrivateRows = unifiedRows.filter((row) => row.transport === "mesh");
  const identityLoading = identityPresent === null;
  const latestMesh = latestMeshPreviewMessage(meshSnap.messages, blockedMeshIds, blockedLoad);

  function confirmArchive(contactId: string, archived: boolean, name: string) {
    Alert.alert(
      archived ? t("chat.archiveTitle") : t("chat.unarchiveTitle"),
      archived
        ? t("chat.archiveBody", { name })
        : t("chat.unarchiveBody", { name }),
      [
        { text: t("chat.cancel"), style: "cancel" },
        {
          text: archived ? t("chat.archive") : t("chat.unarchive"),
          onPress: () => {
            setChatThreadArchived(contactId, archived);
            pulseConfirmSuccess();
          },
        },
      ],
    );
  }

  function confirmDeleteConversation(contactId: string, name: string) {
    Alert.alert(
      t("chat.deleteConversationTitle"),
      t("chat.deleteConversationBody", { name }),
      [
        { text: t("chat.cancel"), style: "cancel" },
        {
          text: t("chat.deleteConversation"),
          style: "destructive",
          onPress: () => {
            try {
              deleteChatContentLocal({ contactId, mode: "conversation" });
              pulseConfirmSuccess();
            } catch (e) {
              Alert.alert(
                t("chat.deleteFailed"),
                e instanceof Error ? e.message : t("common.unknownError"),
              );
            }
          },
        },
      ],
    );
  }

  function confirmBlockToggle(contactId: string, name: string) {
    const blocked = isContactBlocked(contactId);
    Alert.alert(
      blocked ? t("chat.unblockTitle") : t("chat.blockTitle"),
      blocked ? t("chat.unblockBody", { name }) : t("chat.blockBody", { name }),
      [
        { text: t("chat.cancel"), style: "cancel" },
        {
          text: blocked ? t("chat.unblock") : t("chat.blockSender"),
          onPress: () => {
            void (async () => {
              try {
                if (blocked) {
                  const peer = await resolveBlockPubkeyForContact(contactId);
                  await unblockNostrPeer(peer);
                } else {
                  const peer = await resolveBlockPubkeyForContact(contactId);
                  await blockNostrPeer({ peerPubkey: peer, contactId });
                }
                pulseConfirmSuccess();
                reload();
              } catch (e) {
                Alert.alert(
                  t("chat.blockFailed"),
                  e instanceof Error ? e.message : t("chat.blockResolveFailed"),
                );
              }
            })();
          },
        },
      ],
    );
  }

  function openThreadActions(contactId: string, archived: boolean) {
    const contact = getContact(contactId);
    const name = contact ? contactDisplayName(contact) : contactId;
    pulseLongPressSurface();
    const blocked = isContactBlocked(contactId);
    Alert.alert(name, undefined, [
      {
        text: archived ? t("chat.unarchive") : t("chat.archive"),
        onPress: () => confirmArchive(contactId, !archived, name),
      },
      {
        text: t("chat.deleteConversation"),
        style: "destructive",
        onPress: () => confirmDeleteConversation(contactId, name),
      },
      {
        text: blocked ? t("chat.unblock") : t("chat.blockSender"),
        onPress: () => confirmBlockToggle(contactId, name),
      },
      { text: t("chat.cancel"), style: "cancel" },
    ]);
  }

  const nostrTransportLabel =
    identityPresent === true
      ? t("chat.transportNostrReady")
      : identityPresent === false
        ? t("chat.transportNostrNoIdentity")
        : "";

  const notifOffBadge = showNotifOffBadge ? (
    <Pressable
      onPress={() => navigation.navigate("Notifications")}
      hitSlop={8}
      accessibilityRole="button"
      accessibilityLabel={t("chat.notifOffBadgeA11y")}
      style={styles.notifOffHit}
    >
      <Text style={styles.notifOffText}>{t("chat.notifOffBadge")}</Text>
    </Pressable>
  ) : null;

  const headerRight = (
    <View style={styles.headerActions}>
      <Pressable
        onPress={() => navigation.navigate("NostrIdentity")}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={t("chat.identityA11y")}
        style={styles.headerIconBtn}
      >
        <NostrIdentity />
      </Pressable>
      <Pressable
        onPress={() => navigation.navigate("Settings")}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={t("chat.settingsA11y")}
        style={styles.headerIconBtn}
      >
        <Settings />
      </Pressable>
      {notifOffBadge}
    </View>
  );

  return (
    <View style={styles.shell}>
      <ScreenChrome logoScale={0.77} embedInTabShell headerRight={headerRight}>
        <ScreenTitle>{t("chat.tabTitle")}</ScreenTitle>

        <View style={styles.transportRow}>
          <View style={styles.transportPill}>
            <View
              style={[
                styles.transportDot,
                identityPresent === true ? styles.transportDotOn : styles.transportDotOff,
              ]}
            />
            <Text
              style={[styles.transportText, identityPresent === true && styles.transportOn]}
              numberOfLines={1}
            >
              {nostrTransportLabel}
            </Text>
          </View>
          <View style={styles.transportPill}>
            <View
              style={[
                styles.transportDot,
                meshSnap.status === "active" ? styles.transportDotOn : styles.transportDotOff,
              ]}
            />
            <Text
              style={[
                meshSnap.status === "active" ? styles.transportText : styles.transportTextMuted,
                meshSnap.status === "active" && styles.transportOn,
              ]}
              numberOfLines={1}
            >
              {t(meshPillKey(meshSnap.status))}
            </Text>
          </View>
        </View>

        {showNotifPrompt ? (
          <View style={styles.inlineNotifBanner}>
            <View style={styles.inlineNotifBody}>
              <Text style={styles.promptKicker}>{t("settings.notifications")}</Text>
              <Text style={styles.promptTitle}>{t("chat.notifPromptTitle")}</Text>
              <Text style={styles.promptBody}>{t("chat.notifPromptBody")}</Text>
              <View style={styles.promptActions}>
                <Pressable
                  style={styles.promptDenyBtn}
                  disabled={notifBusy}
                  onPress={() => void onNotifPromptDeny()}
                  accessibilityRole="button"
                  accessibilityLabel={t("chat.notifPromptDeny")}
                >
                  <Text style={styles.promptDenyText}>{t("chat.notifPromptDeny")}</Text>
                </Pressable>
                <Pressable
                  style={styles.promptEnableBtn}
                  disabled={notifBusy}
                  onPress={() => void onNotifPromptEnable()}
                  accessibilityRole="button"
                  accessibilityLabel={t("chat.notifPromptEnable")}
                >
                  {notifBusy ? (
                    <ActivityIndicator color="#000" />
                  ) : (
                    <Text style={styles.promptEnableText}>{t("chat.notifPromptEnable")}</Text>
                  )}
                </Pressable>
              </View>
            </View>
            <Pressable
              onPress={() => void onNotifPromptDeny()}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t("chat.notifPromptDismissA11y")}
              style={styles.inlineNotifClose}
            >
              <Text style={styles.inlineNotifCloseText}>×</Text>
            </Pressable>
          </View>
        ) : null}

        {identityPresent === false ? (
          <View
            style={[styles.noIdentityBody, { paddingBottom: listBottomPadding }]}
          >
            <EmptyStateCard variant="muted" style={styles.emptyCard}>
              <Text style={styles.emptyTitle}>{t("chat.noIdentityTitle")}</Text>
              <Text style={styles.emptyBody}>{t("chat.noIdentityBody")}</Text>
              <View style={styles.noIdentityActions}>
                <Button
                  variant="primary"
                  onPress={() => navigation.navigate("NostrIdentity")}
                  accessibilityLabel={t("chat.noIdentitySetup")}
                >
                  {t("chat.noIdentitySetup")}
                </Button>
                <Button
                  variant="secondary"
                  onPress={() => navigation.navigate("ImportNsecWarning")}
                  accessibilityLabel={t("chat.noIdentityImport")}
                >
                  {t("chat.noIdentityImport")}
                </Button>
              </View>
            </EmptyStateCard>
            {meshPrivateRows.map((item) =>
              item.transport === "mesh" ? (
                <MeshDmRow
                  key={item.id}
                  row={item.row}
                  name={meshRowName(item.row)}
                  preview={meshRowPreview(item.row)}
                  onOpen={() => openMeshDm(item.row.peer_id_hex)}
                />
              ) : null,
            )}
          </View>
        ) : identityLoading ? null : (
          <>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.filterChipRow}
              style={styles.filterChipScroll}
            >
              {(["all", "direct", "groups", "mesh"] as const).map((id) => {
                const selected = filter === id;
                return (
                  <Pressable
                    key={id}
                    onPress={() => {
                      setPayHubChatFilter(id);
                      setFilter(id);
                    }}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    accessibilityLabel={t(FILTER_LABEL_KEYS[id])}
                    style={[styles.filterChip, selected && styles.filterChipSelected]}
                  >
                    <Text
                      style={[
                        styles.filterChipText,
                        selected && styles.filterChipTextSelected,
                      ]}
                    >
                      {t(FILTER_LABEL_KEYS[id])}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>

            <ScrollView
              style={styles.list}
              contentContainerStyle={[
                styles.listContent,
                { paddingBottom: listBottomPadding },
              ]}
              showsVerticalScrollIndicator={false}
            >
              {filterComingSoon ? (
                <EmptyStateCard variant="muted" style={styles.emptyCard}>
                  <Text style={styles.emptyTitle}>{t("chat.filterGroupsEmptyTitle")}</Text>
                  <Text style={styles.emptyBody}>{t("chat.filterGroupsEmptyBody")}</Text>
                </EmptyStateCard>
              ) : (
                <>
                  {showMeshRoom ? (
                    <>
                      <Pressable
                        style={styles.row}
                        onPress={openMeshBluetoothChat}
                        accessibilityRole="button"
                        accessibilityLabel={t("chat.filterMeshOpenA11y")}
                      >
                        <View style={styles.avatar}>
                          <Text style={styles.avatarText}>#</Text>
                        </View>
                        <View style={styles.rowMeta}>
                          <Text style={styles.rowName} numberOfLines={1}>
                            {t("chat.meshRoomTitle")}
                          </Text>
                          <Text style={styles.rowSub} numberOfLines={1}>
                            {t(meshStatusKey(meshSnap.status))}
                          </Text>
                          {blockedLoad === "ready" && latestMesh ? (
                            <Text style={styles.rowSub} numberOfLines={1}>
                              {t("chat.filterMeshPreview", {
                                sender: latestMesh.nickname || latestMesh.peer_id_hex,
                                text: latestMesh.body,
                              })}
                            </Text>
                          ) : blockedLoad === "ready" ? (
                            <>
                              <Text style={styles.rowSub} numberOfLines={1}>
                                {t("chat.filterMeshEmptyTitle")}
                              </Text>
                              <Text style={styles.rowSub} numberOfLines={2}>
                                {t("chat.filterMeshEmptyBody")}
                              </Text>
                            </>
                          ) : blockedLoad === "loading" ? (
                            <ActivityIndicator color="#fff" />
                          ) : null}
                        </View>
                        <View style={styles.rowRight}>
                          <Text style={styles.rowDate}>
                            {blockedLoad === "ready" && latestMesh
                              ? formatMeshTime(latestMesh.timestamp_ms)
                              : ""}
                          </Text>
                        </View>
                      </Pressable>
                      {blockedLoad === "error" ? (
                        <View style={styles.meshBlockError}>
                          <Text style={styles.rowSub}>{t("chat.meshBlockedLoadFailed")}</Text>
                          <Button
                            variant="secondary"
                            onPress={retryBlockedLoad}
                            accessibilityLabel={t("chat.meshBlockedLoadRetry")}
                          >
                            {t("chat.meshBlockedLoadRetry")}
                          </Button>
                        </View>
                      ) : null}
                      {meshPrivateRows.length === 0 ? (
                        <EmptyStateCard variant="muted" style={styles.emptyCard}>
                          <Text style={styles.emptyTitle}>
                            {t("chat.filterMeshPrivateEmptyTitle")}
                          </Text>
                          <Text style={styles.emptyBody}>
                            {t("chat.filterMeshPrivateEmptyBody")}
                          </Text>
                        </EmptyStateCard>
                      ) : null}
                    </>
                  ) : null}

                  {showBotSection ? (
                    <View style={styles.botSection}>
                      <Pressable
                        style={styles.botRow}
                        onPress={() => openThread(CURSOR_BOT_CONTACT_ID)}
                        accessibilityRole="button"
                        accessibilityLabel={`${askTitle}. ${aiCaption}`}
                      >
                        <View style={styles.botAvatar}>
                          <Text style={styles.botAvatarText}>AI</Text>
                        </View>
                        <View style={styles.rowMeta}>
                          <Text style={styles.botTitle}>{askTitle}</Text>
                          <Text style={styles.botCaption}>
                            {aiCaption}
                            {botUnread > 0 ? t("chat.unreadDot", { count: botUnread }) : ""}
                          </Text>
                        </View>
                        <View style={styles.rowRight}>
                          <Text style={styles.rowDate}>
                            {formatDay(botThread?.lastMessageAt ?? null)}
                          </Text>
                          {botUnread > 0 ? (
                            <View style={styles.botBadge}>
                              <Text style={styles.badgeText}>
                                {botUnread > 9 ? "9+" : String(botUnread)}
                              </Text>
                            </View>
                          ) : null}
                        </View>
                      </Pressable>

                      <ScrollView
                        horizontal
                        showsHorizontalScrollIndicator={false}
                        contentContainerStyle={styles.chipRow}
                      >
                        {suggestionChips.map((chip) => (
                          <Pressable
                            key={chip}
                            style={styles.chip}
                            onPress={() => openBotWithChip(chip)}
                            accessibilityRole="button"
                            accessibilityLabel={chip}
                          >
                            <Text style={styles.chipText} numberOfLines={2}>
                              {chip}
                            </Text>
                          </Pressable>
                        ))}
                      </ScrollView>
                    </View>
                  ) : null}

                  {!showMeshRoom && showThreadList && unifiedRows.length === 0 ? (
                    <EmptyStateCard variant="muted" style={styles.emptyCard}>
                      <Text style={styles.emptyTitle}>
                        {showBotSection ? t("chat.noContactChatsYet") : t("chat.noChatsYet")}
                      </Text>
                      <Text style={styles.emptyBody}>
                        {showBotSection ? t("chat.emptyWithBot") : t("chat.emptyWithoutBot")}
                      </Text>
                    </EmptyStateCard>
                  ) : (
                    unifiedRows.map((item) =>
                      item.transport === "mesh" ? (
                        <MeshDmRow
                          key={item.id}
                          row={item.row}
                          name={meshRowName(item.row)}
                          preview={meshRowPreview(item.row)}
                          onOpen={() => openMeshDm(item.row.peer_id_hex)}
                        />
                      ) : (
                        <ThreadRow
                          key={item.id}
                          row={item.row}
                          onOpen={() => openThread(item.row.thread.contactId)}
                          onLongPress={() => {
                            openThreadActions(item.row.thread.contactId, false);
                          }}
                        />
                      ),
                    )
                  )}

                  {showThreadList ? (
                    <Pressable
                      style={styles.archivedToggle}
                      onPress={() => navigation.navigate("BlockedSenders")}
                      accessibilityRole="button"
                      accessibilityLabel={t("chat.blockedSendersTitle")}
                    >
                      <Text style={styles.archivedToggleText}>
                        {t("chat.blockedSendersTitle")}
                      </Text>
                    </Pressable>
                  ) : null}

                  {showThreadList && archivedCount > 0 ? (
                    <Pressable
                      style={styles.archivedToggle}
                      onPress={() => setShowArchived((v) => !v)}
                      accessibilityRole="button"
                      accessibilityLabel={
                        showArchived ? t("chat.hideArchived") : t("chat.showArchived")
                      }
                    >
                      <Text style={styles.archivedToggleText}>
                        {showArchived ? "▾" : "▸"}{" "}
                        {t("chat.archivedToggle", { count: archivedCount })}
                      </Text>
                    </Pressable>
                  ) : null}

                  {showThreadList && showArchived
                    ? archivedRows.map((row) => (
                        <ThreadRow
                          key={`a-${row.thread.contactId}`}
                          row={row}
                          onOpen={() => openThread(row.thread.contactId)}
                          onLongPress={() => {
                            openThreadActions(row.thread.contactId, true);
                          }}
                        />
                      ))
                    : null}

                  {showThreadList && contactCount > 0 && rows.length === 0 ? (
                    <Text style={styles.hint}>
                      {contactCount === 1
                        ? t("chat.contactsAvailable", { count: contactCount })
                        : t("chat.contactsAvailablePlural", { count: contactCount })}
                    </Text>
                  ) : null}
                </>
              )}
            </ScrollView>
          </>
        )}
      </ScreenChrome>

      <Pressable
        onPress={() => void onNewChatPress()}
        accessibilityRole="button"
        accessibilityLabel={t("chat.newChatA11y")}
        style={[styles.fab, { bottom: fabBottom }]}
      >
        <Text style={styles.fabLabel}>+</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  shell: { flex: 1 },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
    flexWrap: "wrap",
  },
  headerIconBtn: {
    padding: 4,
  },
  notifOffHit: {
    paddingVertical: 4,
    paddingHorizontal: 6,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
    backgroundColor: colors.card,
  },
  notifOffText: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 10,
    color: colors.caption,
  },
  transportRow: {
    flexDirection: "row",
    gap: 8,
    marginTop: 4,
    marginBottom: 12,
  },
  transportPill: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#333333",
    backgroundColor: "#141414",
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  transportDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    marginRight: 7,
  },
  transportDotOn: {
    backgroundColor: "#7DCEA0",
  },
  transportDotOff: {
    backgroundColor: "#666666",
  },
  transportText: {
    fontFamily: fonts.regular,
    fontSize: 11,
    color: colors.caption,
    flexShrink: 1,
  },
  transportTextMuted: {
    fontFamily: fonts.regular,
    fontSize: 11,
    color: colors.hint,
    flexShrink: 1,
  },
  transportOn: {
    color: colors.fg,
    fontFamily: fonts.bold,
  },
  filterChipScroll: {
    flexGrow: 0,
    marginBottom: 8,
  },
  filterChipRow: {
    gap: 8,
    paddingRight: 4,
  },
  filterChip: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 8,
    backgroundColor: colors.card,
  },
  filterChipSelected: {
    borderColor: colors.fg,
    backgroundColor: colors.fg,
  },
  filterChipText: {
    fontFamily: fonts.regular,
    fontSize: 11,
    color: colors.caption,
  },
  filterChipTextSelected: {
    fontFamily: fonts.bold,
    color: colors.bg,
  },
  inlineNotifBanner: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    padding: 14,
    marginBottom: 12,
  },
  inlineNotifBody: {
    flex: 1,
    minWidth: 0,
  },
  inlineNotifClose: {
    padding: 4,
    marginTop: -2,
  },
  inlineNotifCloseText: {
    fontFamily: fonts.bold,
    fontSize: 20,
    lineHeight: 22,
    color: colors.caption,
  },
  noIdentityBody: {
    flex: 1,
  },
  noIdentityActions: {
    marginTop: 16,
    gap: 10,
  },
  fab: {
    position: "absolute",
    right: 16,
    width: FAB_SIZE,
    height: FAB_SIZE,
    borderRadius: 14,
    backgroundColor: colors.fg,
    alignItems: "center",
    justifyContent: "center",
    elevation: 4,
    shadowColor: "#000",
    shadowOpacity: 0.25,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
  },
  fabLabel: {
    fontFamily: fonts.bold,
    fontSize: 28,
    lineHeight: 30,
    color: colors.bg,
    marginTop: -2,
  },
  promptBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.55)",
    justifyContent: "center",
    paddingHorizontal: 24,
  },
  promptCard: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    padding: 18,
  },
  promptKicker: {
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 11,
    color: colors.caption,
    marginBottom: 8,
  },
  promptTitle: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 18,
    color: colors.fg,
  },
  promptBody: {
    marginTop: 10,
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 13,
    color: colors.caption,
    lineHeight: 19,
  },
  promptActions: {
    flexDirection: "row",
    gap: 10,
    marginTop: 18,
  },
  promptDenyBtn: {
    flex: 1,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    paddingVertical: 12,
    alignItems: "center",
  },
  promptDenyText: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 14,
    color: colors.fg,
  },
  promptEnableBtn: {
    flex: 1,
    borderRadius: 10,
    backgroundColor: colors.fg,
    paddingVertical: 12,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 44,
  },
  promptEnableText: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 14,
    color: "#000",
  },
  list: { flex: 1, marginTop: 8 },
  listContent: { paddingBottom: 16 },
  botSection: {
    marginBottom: 18,
    paddingBottom: 14,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  botRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 10,
  },
  botAvatar: {
    width: 44,
    height: 44,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: "#555555",
    backgroundColor: "#141414",
    alignItems: "center",
    justifyContent: "center",
  },
  botAvatarText: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 12,
    color: colors.fg,
  },
  botTitle: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 15,
    color: colors.fg,
  },
  botCaption: {
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 11,
    color: colors.caption,
    marginTop: 2,
  },
  botBadge: {
    minWidth: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: colors.fg,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 6,
  },
  chipRow: {
    gap: 8,
    paddingTop: 10,
    paddingRight: 8,
  },
  chip: {
    maxWidth: 220,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    backgroundColor: colors.card,
  },
  chipText: {
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 11,
    color: colors.caption,
    lineHeight: 16,
  },
  emptyCard: {
    padding: 20,
    marginTop: 0,
    marginBottom: 12,
  },
  meshBlockError: {
    gap: 8,
    marginBottom: 12,
  },
  emptyTitle: {
    fontFamily: fonts.bold,
    fontSize: 16,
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
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: "#1F1F1F",
  },
  avatar: {
    width: 44,
    height: 44,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: "#555555",
    backgroundColor: "#141414",
    alignItems: "center",
    justifyContent: "center",
  },
  avatarText: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 13,
    color: colors.fg,
  },
  rowMeta: { flex: 1, minWidth: 0 },
  rowName: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 15,
    color: colors.fg,
  },
  rowSubLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 2,
    minWidth: 0,
  },
  rowSub: {
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 11,
    color: colors.hint,
    flexShrink: 1,
  },
  transportTag: {
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 10,
    color: colors.caption,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 6,
    paddingHorizontal: 5,
    paddingVertical: 1,
    overflow: "hidden",
  },
  rowRight: { alignItems: "flex-end", gap: 6 },
  rowDate: {
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 11,
    color: colors.hint,
  },
  badge: {
    minWidth: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: colors.fg,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 6,
  },
  badgeText: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 11,
    color: "#000",
  },
  archivedToggle: {
    marginTop: 18,
    marginBottom: 4,
    paddingVertical: 8,
  },
  archivedToggleText: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 12,
    color: colors.caption,
  },
  hint: {
    marginTop: 16,
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 12,
    color: colors.hint,
    textAlign: "center",
  },
});