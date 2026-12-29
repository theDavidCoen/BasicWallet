import { StackActions, useFocusEffect, useNavigation } from "@react-navigation/native";
import type { ReactNode } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { BackHandler, Platform, StyleSheet, ToastAndroid, View } from "react-native";
import { isHomeTourUiOpen } from "../home/homeTour";
import { useI18n } from "../i18n";
import { setMeshFgsCopy, startMeshRuntime } from "../mesh/meshRuntime";
import { ChatsHomeScreen } from "../screens/ChatsHomeScreen";
import { HomeScreen } from "../screens/HomeScreen";
import { ChannelsMeshScreen } from "../screens/ChannelsMeshScreen";
import type { RootNav } from "./types";
import { releaseSplash } from "../boot/splashHold";
import { MainTabBar } from "./MainTabBar";
import {
  consumePendingMainTab,
  getActiveMainTab,
  setActiveMainTab,
  requestMainTab,
  setMainTabsShellMounted,
  subscribeMainTabs,
  type MainTab,
} from "./mainTabsStore";
import { resetPayHubChatFilter } from "./payHubChatFilterStore";

export { requestMainTab };

function TabPane({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  return (
    <View
      style={[styles.pane, !active && styles.paneHidden]}
      pointerEvents={active ? "auto" : "none"}
      accessibilityElementsHidden={!active}
      importantForAccessibility={active ? "auto" : "no-hide-descendants"}
    >
      {children}
    </View>
  );
}

export function HomeTabsScreen() {
  const navigation = useNavigation<RootNav>();
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<MainTab>(() => getActiveMainTab());
  const remountResetRef = useRef(false);
  if (!remountResetRef.current) {
    remountResetRef.current = true;
    resetPayHubChatFilter();
  }

  useLayoutEffect(() => {
    setMainTabsShellMounted(true);
    const pending = consumePendingMainTab();
    if (pending !== null) {
      setActiveMainTab(pending);
    }
    setActiveTab(getActiveMainTab());
    return () => {
      setMainTabsShellMounted(false);
    };
  }, []);

  useEffect(() => {
    setActiveTab(getActiveMainTab());
    return subscribeMainTabs(() => setActiveTab(getActiveMainTab()));
  }, []);

  useEffect(() => {
    setMeshFgsCopy({
      channel: t("chat.meshFgsChannel"),
      title: t("chat.meshFgsTitle"),
      body: t("chat.meshFgsBody"),
      pausedPair: t("chat.meshFgsPausedPair"),
    });
    void startMeshRuntime().catch(() => {
      /* Home stays usable if mesh DB or runtime start fails */
    });
  }, [t]);

  useFocusEffect(
    useCallback(() => {
      let lastBackAt = 0;
      const onBack = () => {
        if (navigation.canGoBack()) return false;
        if (isHomeTourUiOpen()) return true;
        const tab = getActiveMainTab();
        if (tab === "channels" || tab === "wallet") {
          setActiveMainTab("chat");
          return true;
        }
        const now = Date.now();
        if (now - lastBackAt < 2000) return false;
        lastBackAt = now;
        if (Platform.OS === "android") {
          ToastAndroid.show(t("home.tapAgainToExit"), ToastAndroid.SHORT);
        }
        return true;
      };
      const sub = BackHandler.addEventListener("hardwareBackPress", onBack);
      return () => sub.remove();
    }, [navigation, t]),
  );

  return (
    <View style={styles.root} onLayout={() => releaseSplash()}>
      <View style={styles.content}>
        <TabPane active={activeTab === "chat"}>
          <ChatsHomeScreen chatTabActive={activeTab === "chat"} />
        </TabPane>
        <TabPane active={activeTab === "channels"}>
          <ChannelsMeshScreen />
        </TabPane>
        <TabPane active={activeTab === "wallet"}>
          <HomeScreen walletTabActive={activeTab === "wallet"} />
        </TabPane>
      </View>
      <MainTabBar />
    </View>
  );
}

export function PayHubRedirectScreen() {
  const navigation = useNavigation<RootNav>();

  useEffect(() => {
    requestMainTab("chat");
    const state = navigation.getState();
    const hasHome = state?.routes?.some((r) => r.name === "Home");
    if (hasHome) {
      navigation.navigate("Home");
    } else {
      navigation.dispatch(StackActions.replace("Home"));
    }
  }, [navigation]);

  return null;
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { flex: 1 },
  pane: { flex: 1 },
  paneHidden: { display: "none" },
});