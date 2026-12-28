import { Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useCallback, useEffect, useState } from "react";
import Svg, { Circle, Path, Rect } from "react-native-svg";
import { listUnreadChatThreads, subscribeChatStore } from "../chat/chatStore";
import { listMeshDmUnreadTotal } from "../mesh/meshDmStore";
import { subscribeMeshDm } from "../mesh/meshDmRuntime";
import { ensureChatModerationOwner } from "../chat/chatBlock";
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

const ICON_ACTIVE = "#FFFFFF";
const ICON_INACTIVE = "#777777";

function TabIcon({ tab, color }: { tab: MainTab; color: string }) {
  const stroke = {
    stroke: color,
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    fill: "none" as const,
  };

  return (
    <Svg width={22} height={22} viewBox="0 0 24 24" accessibilityElementsHidden>
      {tab === "chat" ? <Path d="M4 5h16v11H9l-5 4z" {...stroke} /> : null}
      {tab === "channels" ? (
        <>
          <Circle cx={12} cy={12} r={2.2} {...stroke} />
          <Path
            d="M7.5 7.5a6.4 6.4 0 0 0 0 9M16.5 7.5a6.4 6.4 0 0 1 0 9M4.5 4.5a10.6 10.6 0 0 0 0 15M19.5 4.5a10.6 10.6 0 0 1 0 15"
            {...stroke}
          />
        </>
      ) : null}
      {tab === "wallet" ? (
        <>
          <Rect x={3} y={6} width={18} height={13} rx={2} {...stroke} />
          <Path d="M16 12.5h5" {...stroke} />
        </>
      ) : null}
    </Svg>
  );
}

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
    void ensureChatModerationOwner()
      .catch(() => undefined)
      .then(() => {
        try {
          const total = listUnreadChatThreads().reduce((sum, th) => sum + th.unreadCount, 0);
          void listMeshDmUnreadTotal()
            .then((meshUnread) => setUnreadTotal(total + meshUnread))
            .catch(() => setUnreadTotal(total));
        } catch {
          setUnreadTotal(0);
        }
      });
  }, []);

  useEffect(() => {
    refreshTab();
    return subscribeMainTabs(refreshTab);
  }, [refreshTab]);

  useEffect(() => {
    void refreshUnread();
    const unsubChat = subscribeChatStore(() => {
      void refreshUnread();
    });
    const unsubMesh = subscribeMeshDm(() => {
      void refreshUnread();
    });
    return () => {
      unsubChat();
      unsubMesh();
    };
  }, [refreshUnread]);

  if (homeTourOpen) {
    return <View style={styles.hidden} />;
  }

  return (
    <View
      style={[styles.outer, { paddingBottom: insets.bottom, backgroundColor: colors.bg }]}
    >
      <View style={styles.row}>
        {TABS.map((id) => {
          const selected = tab === id;
          const color = selected ? ICON_ACTIVE : ICON_INACTIVE;
          return (
            <Pressable
              key={id}
              style={styles.item}
              onPress={() => setActiveMainTab(id)}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              accessibilityLabel={t(A11Y_KEYS[id])}
            >
              <View style={styles.tabInner}>
                <View style={styles.iconWrap}>
                  <TabIcon tab={id} color={color} />
                  {id === "chat" && unreadTotal > 0 ? (
                    <View style={styles.badge}>
                      <Text style={styles.badgeText}>
                        {unreadTotal > 99 ? "99+" : String(unreadTotal)}
                      </Text>
                    </View>
                  ) : null}
                </View>
                <Text style={[styles.label, selected && styles.labelSelected]}>
                  {t(LABEL_KEYS[id])}
                </Text>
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
  outer: {},
  row: {
    flexDirection: "row",
    alignItems: "center",
    height: MAIN_TAB_BAR_HEIGHT,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  item: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  tabInner: {
    alignItems: "center",
    gap: 4,
  },
  iconWrap: {
    position: "relative",
  },
  label: {
    fontFamily: fonts.regular,
    fontSize: 11,
    color: ICON_INACTIVE,
  },
  labelSelected: {
    fontFamily: fonts.bold,
    color: ICON_ACTIVE,
  },
  badge: {
    position: "absolute",
    top: -5,
    right: -8,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: colors.fg,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 3,
  },
  badgeText: {
    fontFamily: fonts.bold,
    fontSize: 9,
    color: colors.bg,
  },
});
