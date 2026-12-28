/** Chats tab composer: mesh private DMs above the frozen PayHubScreen. */

import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { useCallback, useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { PayHubScreen } from "./PayHubScreen";
import { chatTransportBadge } from "../chat/chatTransportBadge";
import { useI18n } from "../i18n";
import { meshDmPreviewText } from "../mesh/meshDmPreview";
import { listMeshDmInbox, type MeshInboxRow } from "../mesh/meshDmStore";
import { subscribeMeshDm } from "../mesh/meshDmRuntime";
import { meshPeerLabel } from "../mesh/meshPeerLabel";
import { getMeshRuntimeSnapshot, subscribeMeshRuntime } from "../mesh/meshRuntime";
import { listTofuPins } from "../mesh/meshStore";
import type { RootNav } from "../navigation/types";
import { fonts } from "../theme/typography";

export function ChatsHomeScreen({ chatTabActive }: { chatTabActive: boolean }) {
  const navigation = useNavigation<RootNav>();
  const { t } = useI18n();
  const insets = useSafeAreaInsets();
  const [inbox, setInbox] = useState<MeshInboxRow[]>([]);
  const [nicks, setNicks] = useState<Record<string, string>>({});
  const [snap, setSnap] = useState(() => getMeshRuntimeSnapshot());
  const meshBadge = chatTransportBadge("mesh");

  const reload = useCallback(async () => {
    try {
      const [rows, pins] = await Promise.all([listMeshDmInbox(), listTofuPins()]);
      setInbox(rows);
      const next: Record<string, string> = {};
      for (const pin of pins) next[pin.peer_id_hex.toLowerCase()] = pin.nickname;
      setNicks(next);
    } catch {
      setInbox([]);
    }
  }, []);

  useEffect(() => {
    void reload();
    const unsubDm = subscribeMeshDm(() => {
      void reload();
    });
    const unsubRuntime = subscribeMeshRuntime(() => setSnap(getMeshRuntimeSnapshot()));
    return () => {
      unsubDm();
      unsubRuntime();
    };
  }, [reload]);

  useFocusEffect(
    useCallback(() => {
      if (chatTabActive) void reload();
    }, [chatTabActive, reload]),
  );

  return (
    <View style={styles.root}>
      {inbox.length > 0 ? (
        <View style={[styles.meshBlock, { paddingTop: Math.max(insets.top, 12) + 8 }]}>
          <Text style={styles.section}>{t("chat.meshChatsSectionTitle")}</Text>
          {inbox.map((row) => {
            const live = snap.peers.find((peer) => peer.peerIdHex.toLowerCase() === row.peer_id_hex);
            const name = meshPeerLabel(row.peer_id_hex, live?.nickname, nicks[row.peer_id_hex]);
            const preview = meshDmPreviewText(
              row.preview,
              {
                payRequest: t("chat.meshPreviewPayRequest"),
                payDecline: t("chat.meshPreviewPayDecline"),
                payment: t("chat.meshPreviewPayment"),
                file: t("chat.meshPreviewFile"),
              },
              row.kind,
            );
            return (
              <Pressable
                key={row.peer_id_hex}
                style={styles.row}
                onPress={() => navigation.navigate("MeshDmThread", { peerIdHex: row.peer_id_hex })}
                accessibilityRole="button"
                accessibilityLabel={t("chat.meshDmOpenA11y")}
              >
                <View style={styles.rowTop}>
                  <Text style={[styles.name, row.unread_count > 0 && styles.nameUnread]}>{name}</Text>
                  <Text style={styles.badge}>{t(meshBadge.labelKey)}</Text>
                </View>
                <Text style={styles.preview} numberOfLines={1}>
                  {preview}
                </Text>
                {row.unread_count > 0 ? (
                  <Text style={styles.unread}>
                    {t("chat.meshDmUnread")} {row.unread_count}
                  </Text>
                ) : null}
              </Pressable>
            );
          })}
        </View>
      ) : null}
      <View
        style={[
          styles.nostrHead,
          inbox.length === 0 ? { paddingTop: Math.max(insets.top, 12) + 8 } : null,
        ]}
      >
        <Text style={styles.section}>{t("chat.meshNostrSectionTitle")}</Text>
        <Text style={styles.badge}>{t("chat.meshTransportNostr")}</Text>
      </View>
      <View style={styles.hub}>
        <PayHubScreen chatTabActive={chatTabActive} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#0D0D0D" },
  meshBlock: {
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 4,
    borderBottomWidth: 1,
    borderBottomColor: "#222",
  },
  section: {
    fontFamily: fonts.bold,
    fontSize: 12,
    color: "#9ad7b4",
    marginBottom: 8,
  },
  row: {
    paddingVertical: 8,
  },
  rowTop: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  name: {
    fontFamily: fonts.bold,
    fontSize: 14,
    color: "#fff",
    flex: 1,
  },
  nameUnread: {
    color: "#d7ffe8",
  },
  badge: {
    fontFamily: fonts.regular,
    fontSize: 11,
    color: "#7dcea0",
  },
  preview: {
    marginTop: 2,
    fontFamily: fonts.regular,
    fontSize: 12,
    color: "#aaa",
  },
  unread: {
    marginTop: 2,
    fontFamily: fonts.regular,
    fontSize: 11,
    color: "#7dcea0",
  },
  hub: { flex: 1 },
  nostrHead: {
    paddingHorizontal: 16,
    paddingBottom: 4,
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
});
