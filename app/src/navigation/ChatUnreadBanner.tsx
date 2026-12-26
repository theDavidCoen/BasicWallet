/**
 * Home dialog: unread Pay in Chat activity (text and/or payment request).
 * Persists via SQLCipher unread_count; clears when the thread is opened.
 * X dismisses the current banner wave (watermark); CTA badge still shows count.
 * Same visual family as BackupReminderBanner / ContactShareReminder.
 */

import { useCallback, useEffect, useState } from "react";
import { AppState, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { NavigationContainerRefWithCurrent } from "@react-navigation/native";
import type { RootStackParamList } from "./types";
import {
  dismissChatUnreadBannerWave,
  readChatBannerDismissWatermark,
  shouldShowChatUnreadBanner,
} from "../chat/chatBannerDismiss";
import {
  subscribeChatStore,
  summarizeUnreadChatActivity,
  type UnreadChatSummary,
} from "../chat/chatStore";
import { ensureChatModerationOwner } from "../chat/chatBlock";
import {
  queueContactShareWatchBoot,
} from "../contacts/contactShareWatch";
import { useHomeTourUiOpen } from "../home/useHomeTourUiOpen";
import { useWallet } from "../wallet/WalletProvider";
import { useSheets } from "./SheetHost";
import { colors } from "../theme/colors";
import {
  getActiveMainTab,
  MAIN_TAB_BAR_HEIGHT,
  requestMainTab,
  subscribeMainTabs,
  type MainTab,
} from "./mainTabsStore";
import { setBottomBannerHeight } from "./bottomBannerInsetStore";

function emptySummary(): UnreadChatSummary {
  return {
    threadCount: 0,
    totalUnread: 0,
    singleContactId: null,
    hasText: false,
    hasPaymentRequest: false,
  };
}

function bannerCopy(s: UnreadChatSummary): { title: string; body: string } {
  const both = s.hasText && s.hasPaymentRequest;
  if (both) {
    return {
      title: "New chat message · Payment request",
      body: "Tap to open Chat & Pay.",
    };
  }
  if (s.hasPaymentRequest) {
    return {
      title: "Payment request",
      body:
        s.threadCount === 1
          ? "Someone asked you to pay. Tap to open."
          : "You have payment requests. Tap to open Chat & Pay.",
    };
  }
  return {
    title: "New chat message",
    body:
      s.threadCount === 1
        ? "You have an unread private message. Tap to open."
        : "You have unread private messages. Tap to open Chat & Pay.",
  };
}

export function ChatUnreadBanner({
  navigationRef,
}: {
  navigationRef: NavigationContainerRefWithCurrent<RootStackParamList>;
}) {
  const insets = useSafeAreaInsets();
  const { hasWallet } = useWallet();
  const {
    activityOpen,
    walletOpen,
    fundsReceivedOpen,
    fundsSentOpen,
    posOpen,
    scanOpen,
    fiatModeSheetOpen,
  } = useSheets();
  const [summary, setSummary] = useState<UnreadChatSummary>(emptySummary);
  const [dismissWatermarkMs, setDismissWatermarkMs] = useState(0);
  const [routeName, setRouteName] = useState<string | undefined>();
  const [activeTab, setActiveTab] = useState<MainTab>(() => getActiveMainTab());
  const homeTourOpen = useHomeTourUiOpen();

  useEffect(() => {
    setActiveTab(getActiveMainTab());
    return subscribeMainTabs(() => setActiveTab(getActiveMainTab()));
  }, []);

  const sheetOpen =
    activityOpen ||
    walletOpen ||
    fundsReceivedOpen ||
    fundsSentOpen ||
    posOpen ||
    scanOpen ||
    fiatModeSheetOpen;

  const refresh = useCallback(() => {
    if (!hasWallet) {
      setSummary(emptySummary());
      return;
    }
    void ensureChatModerationOwner()
      .catch(() => undefined)
      .then(() => {
        try {
          setSummary(summarizeUnreadChatActivity());
        } catch (e) {
          console.warn("[basic] chat unread summary failed", e);
          setSummary(emptySummary());
        }
      });
  }, [hasWallet]);

  useEffect(() => {
    void readChatBannerDismissWatermark().then(setDismissWatermarkMs);
  }, []);

  useEffect(() => {
    if (!hasWallet) {
      setSummary(emptySummary());
      return;
    }
    // Defer Nostr/chat/bot boot while Spotlight D tour owns the JS thread.
    if (homeTourOpen) return;
    // Gift-wrap demux (contact share + chat) — same boot as ContactShareReminder.
    queueContactShareWatchBoot();
    void import("../agent/botWatch")
      .then((m) => m.queueBotWatchBoot())
      .catch(() => {});
    void import("../chat/chatRelays")
      .then((m) => m.publishChatDmRelayList())
      .catch(() => {});
    void import("../chat/chatBasicPeer")
      .then((m) => m.republishKind0BasicMarker())
      .catch(() => {});
    refresh();
    return subscribeChatStore(refresh);
  }, [hasWallet, refresh, homeTourOpen]);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active") refresh();
    });
    return () => sub.remove();
  }, [refresh]);

  useEffect(() => {
    const syncRoute = () => {
      setRouteName(navigationRef.getCurrentRoute()?.name);
      refresh();
    };
    syncRoute();
    const unsub = navigationRef.addListener("state", syncRoute);
    return unsub;
  }, [navigationRef, refresh]);

  const onDismiss = useCallback(() => {
    void (async () => {
      const watermark = await dismissChatUnreadBannerWave();
      setDismissWatermarkMs(watermark);
    })();
  }, []);

  const bannerEligible = shouldShowChatUnreadBanner(
    summary.totalUnread,
    dismissWatermarkMs,
  );
  const hidden =
    sheetOpen ||
    homeTourOpen ||
    !bannerEligible ||
    !hasWallet ||
    routeName !== "Home" ||
    activeTab === "chat";

  useEffect(() => {
    if (hidden) setBottomBannerHeight("chatUnread", 0);
    return () => setBottomBannerHeight("chatUnread", 0);
  }, [hidden]);

  if (hidden) return null;

  const tabBarVisible = routeName === "Home" && !homeTourOpen;
  const bannerBottomPadding = tabBarVisible
    ? MAIN_TAB_BAR_HEIGHT + Math.max(insets.bottom, 12) + 8
    : Math.max(insets.bottom, 12) + 8;

  const { title, body } = bannerCopy(summary);

  return (
    <View
      pointerEvents="box-none"
      style={[styles.overlay, { paddingBottom: bannerBottomPadding }]}
    >
      <View
        pointerEvents="box-none"
        onLayout={(e) => setBottomBannerHeight("chatUnread", e.nativeEvent.layout.height)}
      >
      <View style={styles.dialog}>
        <Pressable
          style={styles.closeHit}
          onPress={onDismiss}
          hitSlop={12}
          accessibilityRole="button"
          accessibilityLabel="Dismiss chat unread banner"
        >
          <Text style={styles.closeX}>×</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            if (!navigationRef.isReady()) return;
            if (summary.singleContactId) {
              navigationRef.navigate("ChatThread", {
                contactId: summary.singleContactId,
              });
            } else {
              requestMainTab("chat");
              navigationRef.navigate("Home");
            }
          }}
          accessibilityRole="button"
          accessibilityLabel={title}
        >
          <Text style={styles.title}>{title}</Text>
          <Text style={styles.body}>{body}</Text>
        </Pressable>
      </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 28,
    zIndex: 52,
  },
  dialog: {
    backgroundColor: colors.card,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.fg,
    paddingTop: 14,
    paddingBottom: 14,
    paddingHorizontal: 16,
  },
  closeHit: {
    position: "absolute",
    top: 6,
    right: 8,
    zIndex: 2,
    width: 32,
    height: 32,
    alignItems: "center",
    justifyContent: "center",
  },
  closeX: {
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 22,
    color: colors.hint,
    lineHeight: 24,
  },
  title: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 14,
    color: colors.fg,
    textAlign: "center",
    marginBottom: 6,
    paddingRight: 24,
  },
  body: {
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 12,
    color: colors.caption,
    textAlign: "center",
    lineHeight: 17,
  },
});
