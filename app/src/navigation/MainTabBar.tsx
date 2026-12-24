import { Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useCallback, useEffect, useState } from "react";
import { listUnreadChatThreads, subscribeChatStore } from "../chat/chatStore";
import { useHomeTourUiOpen } from "../home/useHomeTourUiOpen";
import { useI18n } from "../i18n";
import { colors } from "../theme/colors";
import { fonts } from "../theme/typography";
import {
  getActiveMainTab,
  MAIN_TAB_BAR_HEIGHT,
  setActiveMainTab,
  subscribeMainTabs,
  type MainTab,
} from "./mainTabsStore";

const TABS: MainTab[] = ["chat", "channels", "wallet"];

const LABEL_KEYS: Record<MainTab, string> = {
  chat: "chat.tabChat",
  channels: "chat.tabChannels",
  wallet: "chat.tabWallet",
};

const A11Y_KEYS: Record<MainTab, string> = {
  chat: "chat.tabChatA11y",
  channels: "chat.tabChannelsA11y",
  wallet: "chat.tabWalletA11y",
};

export function MainTabBar() {
  const insets = useSafeAreaInsets();
  const { t } = useI18n();
  const homeTourOpen = useHomeTourUiOpen();
  const [tab, setTab] = useState<MainTab>(() => getActiveMainTab());
  const [unreadTotal, setUnreadTotal] = useState(0);

  const refreshTab = useCallback(() => {
    setTab(getActiveMainTab());
  }, []);

  const refreshUnread = useCallback(() => {
    try {
      const total = listUnreadChatThreads().reduce((sum, th) => sum + th.unreadCount, 0);
      setUnreadTotal(total);
    } catch {
      setUnreadTotal(0);
    }
  }, []);

  useEffect(() => {
    refreshTab();
    return subscribeMainTabs(refreshTab);
  }, [refreshTab]);

  useEffect(() => {
    void refreshUnread();
    return subscribeChatStore(() => {
      void refreshUnread();
    });
  }, [refreshUnread]);

  if (homeTourOpen) {
    return <View style={styles.hidden} />;
  }

  return (
    <View
      style={[
        styles.outer,
        { paddingBottom: insets.bottom, borderTopColor: colors.border, backgroundColor: colors.bg },
      ]}
    >
      <View style={[styles.row, { height: MAIN_TAB_BAR_HEIGHT }]}>
        {TABS.map((id) => {
          const selected = tab === id;
          return (
            <Pressable
              key={id}
              style={styles.item}
              onPress={() => setActiveMainTab(id)}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              accessibilityLabel={t(A11Y_KEYS[id])}
            >
              <View style={styles.labelRow}>
                <Text style={[styles.label, selected && styles.labelSelected]}>{t(LABEL_KEYS[id])}</Text>
                {id === "chat" && unreadTotal > 0 ? (
                  <View style={styles.badge}>
                    <Text style={styles.badgeText}>
                      {unreadTotal > 99 ? "99+" : String(unreadTotal)}
                    </Text>
                  </View>
                ) : null}
              </View>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  hidden: { display: "none" },
  outer: {
    borderTopWidth: 1,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
  },
  item: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  labelRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  label: {
    fontFamily: fonts.regular,
    fontSize: 13,
    color: colors.caption,
  },
  labelSelected: {
    fontFamily: fonts.bold,
    color: colors.fg,
  },
  badge: {
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: colors.fg,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 4,
  },
  badgeText: {
    fontFamily: fonts.bold,
    fontSize: 10,
    color: colors.bg,
  },
});