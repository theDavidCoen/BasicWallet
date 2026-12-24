import { useCallback, useEffect, useState } from "react";
import { AppState, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { NavigationContainerRefWithCurrent } from "@react-navigation/native";
import type { RootStackParamList } from "./types";
import { BackupPassphraseSheet } from "../components/BackupPassphraseSheet";
import {
  needsBackupPassphraseEntry,
  onBackupPassphraseSessionChange,
} from "../nostr/backupSync";
import { useHomeTourUiOpen } from "../home/useHomeTourUiOpen";
import { isBackupReminderPending } from "../wallet/backupReminder";
import { colors } from "../theme/colors";
import { fonts } from "../theme/typography";
import { radii } from "../theme/radii";
import { useWallet } from "../wallet/WalletProvider";
import { useSheets } from "./SheetHost";
import { MAIN_TAB_BAR_HEIGHT } from "./mainTabsStore";
import { setBottomBannerHeight } from "./bottomBannerInsetStore";

type BannerKind = "no-backup" | "passphrase" | null;

/**
 * Bottom dialogs on Home only (never while a sheet is open):
 * - "No backup set up" — onboarding/pair skipped cloud backup
 * - "Enter your backup passphrase" — legacy after-pair flag only
 *   (α41+ happy path persists passphrase over BLE and never sets the flag)
 */
export function BackupReminderBanner({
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
  const [bannerKind, setBannerKind] = useState<BannerKind>(null);
  const [passphraseSheetOpen, setPassphraseSheetOpen] = useState(false);
  const [routeName, setRouteName] = useState<string | undefined>();
  const homeTourOpen = useHomeTourUiOpen();

  const sheetOpen =
    activityOpen ||
    walletOpen ||
    fundsReceivedOpen ||
    fundsSentOpen ||
    posOpen ||
    scanOpen ||
    fiatModeSheetOpen ||
    passphraseSheetOpen;

  const refresh = useCallback(() => {
    void (async () => {
      if (!hasWallet) {
        setBannerKind(null);
        return;
      }
      // Armed meta + missing passphrase wins over "no backup set up".
      if (await needsBackupPassphraseEntry()) {
        setBannerKind("passphrase");
        return;
      }
      if (await isBackupReminderPending()) {
        setBannerKind("no-backup");
        return;
      }
      setBannerKind(null);
    })();
  }, [hasWallet]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Refresh when session passphrase or after-pair flag changes.
  useEffect(() => {
    return onBackupPassphraseSessionChange(() => {
      refresh();
    });
  }, [refresh]);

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

  const hidden =
    sheetOpen ||
    homeTourOpen ||
    bannerKind == null ||
    !hasWallet ||
    routeName !== "Home";

  useEffect(() => {
    if (hidden) setBottomBannerHeight("backup", 0);
    return () => setBottomBannerHeight("backup", 0);
  }, [hidden]);

  const tabBarVisible = routeName === "Home" && !homeTourOpen;
  const bannerBottomPadding = tabBarVisible
    ? MAIN_TAB_BAR_HEIGHT + Math.max(insets.bottom, 12) + 8
    : Math.max(insets.bottom, 12) + 8;

  return (
    <>
      {!hidden ? (
        <View
          pointerEvents="box-none"
          style={[styles.overlay, { paddingBottom: bannerBottomPadding }]}
        >
          <View
            pointerEvents="box-none"
            onLayout={(e) => setBottomBannerHeight("backup", e.nativeEvent.layout.height)}
          >
          {bannerKind === "passphrase" ? (
            <Pressable
              style={styles.dialog}
              onPress={() => setPassphraseSheetOpen(true)}
              accessibilityRole="button"
              accessibilityLabel="Enter your backup passphrase"
            >
              <Text style={styles.title}>Enter your backup passphrase</Text>
              <Text style={styles.body}>
                Cloud backup is already set up. Tap to enter the passphrase so this
                device can encrypt and upload updates. It stays in memory for this
                session only.
              </Text>
            </Pressable>
          ) : (
            <Pressable
              style={styles.dialog}
              onPress={() => {
                if (!navigationRef.isReady()) return;
                navigationRef.navigate("AdvancedBackup");
              }}
              accessibilityRole="button"
              accessibilityLabel="No backup set up"
            >
              <Text style={styles.title}>No backup set up</Text>
              <Text style={styles.body}>
                Your wallet is only on this device. Pairing does not move your passkey.
                Tap to add Nostr, home server, or export your recovery phrase.
              </Text>
            </Pressable>
          )}
          </View>
        </View>
      ) : null}

      <BackupPassphraseSheet
        open={passphraseSheetOpen}
        onDismiss={() => setPassphraseSheetOpen(false)}
        onArmed={() => {
          setBannerKind(null);
          refresh();
        }}
      />
    </>
  );
}

const styles = StyleSheet.create({
  overlay: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 28,
    zIndex: 50,
  },
  dialog: {
    backgroundColor: colors.card,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.fg,
    paddingVertical: 14,
    paddingHorizontal: 16,
  },
  title: {
    fontFamily: fonts.bold,
    fontSize: 14,
    color: colors.fg,
    textAlign: "center",
    marginBottom: 6,
  },
  body: {
    fontFamily: fonts.regular,
    fontSize: 12,
    color: colors.caption,
    textAlign: "center",
    lineHeight: 17,
  },
});
