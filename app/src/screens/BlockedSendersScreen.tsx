/**
 * Local blocked Nostr senders and mesh peers. Unblock asks for confirmation.
 */

import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { useCallback, useState } from "react";
import { Alert } from "../ui/basicAlert";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { RootNav } from "../navigation/types";
import { ScreenChrome } from "../components/ScreenChrome";
import { Button, Caption, EmptyStateCard, ScreenTitle } from "../components/ui";
import { useI18n } from "../i18n";
import { colors } from "../theme/colors";
import { getContact } from "../contacts/contactStore";
import { contactDisplayName } from "../contacts/types";
import {
  ensureChatModerationOwner,
  listBlockedNostrSenders,
  unblockNostrPeer,
} from "../chat/chatBlock";
import { shortMeshPeerId } from "../chat/chatModeration";
import { listBlockedMeshPeers, unblockMeshPeer } from "../mesh/meshStore";
import {
  blockedSendersEmptyStateVisible,
  type MeshBlockedPeerLoadState,
} from "../mesh/meshChatFailClosed";
import { npubEncode } from "nostr-tools/nip19";
import { pulseConfirmSuccess } from "../ui/haptics";

type Row =
  | { kind: "nostr"; peerPubkey: string; label: string }
  | { kind: "mesh"; peerIdHex: string; label: string };

export function BlockedSendersScreen() {
  const navigation = useNavigation<RootNav>();
  const { t } = useI18n();
  const [nostrRows, setNostrRows] = useState<Row[]>([]);
  const [meshRows, setMeshRows] = useState<Row[]>([]);
  const [nostrReady, setNostrReady] = useState(false);
  const [meshLoad, setMeshLoad] = useState<MeshBlockedPeerLoadState>("loading");

  const reload = useCallback(async () => {
    await ensureChatModerationOwner();
    const nostr = listBlockedNostrSenders().map((item) => {
      const contact = item.contactId ? getContact(item.contactId) : null;
      const label = contact
        ? contactDisplayName(contact)
        : npubEncode(item.peerPubkey).slice(0, 16);
      return { kind: "nostr" as const, peerPubkey: item.peerPubkey, label };
    });
    setNostrRows(nostr);
    setNostrReady(true);
    setMeshLoad("loading");
    try {
      const mesh = (await listBlockedMeshPeers()).map((item) => ({
        kind: "mesh" as const,
        peerIdHex: item.peer_id_hex,
        label: item.nickname?.trim() || shortMeshPeerId(item.peer_id_hex),
      }));
      setMeshRows(mesh);
      setMeshLoad("ready");
    } catch {
      setMeshRows([]);
      setMeshLoad("error");
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void reload();
    }, [reload]),
  );

  function confirmUnblock(row: Row) {
    Alert.alert(t("chat.unblockTitle"), t("chat.unblockBody", { name: row.label }), [
      { text: t("chat.cancel"), style: "cancel" },
      {
        text: t("chat.unblock"),
        onPress: () => {
          void (async () => {
            try {
              if (row.kind === "nostr") await unblockNostrPeer(row.peerPubkey);
              else await unblockMeshPeer(row.peerIdHex);
              const { pushMeshBlockUnion } = await import("../mesh/meshBlockUnion");
              await pushMeshBlockUnion();
              pulseConfirmSuccess();
              await reload();
            } catch {
              Alert.alert(t("chat.unblockFailed"));
            }
          })();
        },
      },
    ]);
  }

  const rows = [...nostrRows, ...(meshLoad === "ready" ? meshRows : [])];
  const showEmpty = blockedSendersEmptyStateVisible({
    nostrReady,
    meshLoad,
    nostrCount: nostrRows.length,
    meshCount: meshRows.length,
  });

  return (
    <ScreenChrome logoScale={0.77}>
      <ScrollView contentContainerStyle={{ paddingBottom: 40 }}>
        <ScreenTitle>{t("chat.blockedSendersTitle")}</ScreenTitle>
        <Caption>{t("chat.blockedSendersCaption")}</Caption>
        {meshLoad === "error" ? (
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>{t("chat.blockedMeshLoadFailed")}</Text>
            <Button
              variant="secondary"
              onPress={() => void reload()}
              accessibilityLabel={t("chat.blockedMeshLoadRetry")}
            >
              {t("chat.blockedMeshLoadRetry")}
            </Button>
          </View>
        ) : null}
        {showEmpty ? (
          <EmptyStateCard variant="muted" style={styles.empty}>
            <Text style={styles.emptyTitle}>{t("chat.blockedSendersEmpty")}</Text>
          </EmptyStateCard>
        ) : (
          rows.map((row) => (
            <View key={row.kind === "nostr" ? row.peerPubkey : row.peerIdHex} style={styles.row}>
              <View style={styles.meta}>
                <Text style={styles.name}>{row.label}</Text>
                <Text style={styles.sub}>
                  {row.kind === "mesh"
                    ? t("chat.blockedMeshPeer", { id: shortMeshPeerId(row.peerIdHex) })
                    : t("chat.blockedNostrSender")}
                </Text>
              </View>
              <Pressable
                onPress={() => confirmUnblock(row)}
                accessibilityRole="button"
                accessibilityLabel={t("chat.unblock")}
              >
                <Text style={styles.unblock}>{t("chat.unblock")}</Text>
              </Pressable>
            </View>
          ))
        )}
        <Button
          variant="secondary"
          onPress={() => navigation.goBack()}
          accessibilityLabel={t("common.back")}
        >
          {t("common.back")}
        </Button>
      </ScrollView>
    </ScreenChrome>
  );
}

const styles = StyleSheet.create({
  empty: { marginTop: 16, marginBottom: 16 },
  emptyTitle: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 14,
    color: colors.fg,
  },
  errorBox: {
    marginTop: 16,
    marginBottom: 16,
    gap: 8,
  },
  errorText: {
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 13,
    color: colors.fg,
    lineHeight: 20,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  meta: { flex: 1 },
  name: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 14,
    color: colors.fg,
  },
  sub: {
    marginTop: 4,
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 11,
    color: colors.caption,
  },
  unblock: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 13,
    color: colors.fg,
  },
});
