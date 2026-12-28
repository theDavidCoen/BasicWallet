import { useFocusEffect, useNavigation, useRoute } from "@react-navigation/native";
import type { RouteProp } from "@react-navigation/native";
import { useCallback, useEffect, useState } from "react";
import { FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import { npubEncode } from "nostr-tools/nip19";
import { ScreenChrome } from "../components/ScreenChrome";
import { MeshFileBubble } from "../components/mesh/MeshFileBubble";
import { ChatPaymentCard } from "../components/chat/ChatPaymentCard";
import { ChatRequestCard } from "../components/chat/ChatRequestCard";
import { Button, ScreenTitle, TextField } from "../components/ui";
import { findContactIdByPeerPubkey } from "../chat/contactPeer";
import { isChatEnvelopeJson, parseChatEnvelope } from "../chat/chatEnvelope";
import { listContacts } from "../contacts/contactStore";
import { useFiatMode } from "../fiat/FiatModeProvider";
import { useI18n } from "../i18n";
import {
  clearMeshDmUnread,
  deleteMeshDmMessage,
  deleteMeshDmThread,
  hasPlain22Consent,
  listMeshDmDisplay,
  markMeshDmStorageWarningShown,
  meshDmStorageWarningNeeded,
  readMeshMedia,
  rememberPlain22Consent,
  type MeshDmDisplay,
} from "../mesh/meshDmStore";
import {
  sendMeshReadIfAllowed,
  setMeshDmThreadFocus,
  subscribeMeshDm,
} from "../mesh/meshDmRuntime";
import { meshLockLatch } from "../mesh/meshLockLatch";
import { getMeshRuntimeSnapshot } from "../mesh/meshRuntime";
import { meshNativeModule } from "../mesh/meshNative";
import {
  MESH_LEGACY_FILE_CAP,
  MESH_NOISE_FILE_CAP,
  MESH_PICKER_MAX_BYTES,
  copyPickerIntoMeshMedia,
  deleteCompressTemp,
  deleteMeshMediaFile,
  pickerFileSize,
} from "../mesh/meshMediaStore";
import { meshPreviewMimeAllowed, sanitizeChatMime } from "../mesh/meshFileSanitize";
import { blockMeshPeer } from "../mesh/meshStore";
import type { RootNav, RootStackParamList } from "../navigation/types";
import { fonts } from "../theme/typography";
import { Alert } from "../ui/basicAlert";
import { useWallet } from "../wallet/WalletProvider";
import { subscribeMeshPlaintextConsent, takeMeshPlaintextConsent } from "./meshDmConsent";
import { sendMeshDmFile, sendMeshDmText } from "./meshDmSend";
import { evaluateMeshPayGate } from "./meshPayEligibility";
import { settleMeshArkadePay, settleMeshLightningPay } from "./meshPaySettle";

export function MeshDmThreadScreen() {
  const navigation = useNavigation<RootNav>();
  const route = useRoute<RouteProp<RootStackParamList, "MeshDmThread">>();
  const peerIdHex = route.params.peerIdHex.trim().toLowerCase();
  const { t } = useI18n();
  const wallet = useWallet();
  const fiat = useFiatMode();
  const [rows, setRows] = useState<MeshDmDisplay[]>([]);
  const [draft, setDraft] = useState("");
  const [payEligible, setPayEligible] = useState(false);
  const [nostrContactId, setNostrContactId] = useState<string | null>(null);
  const [warning, setWarning] = useState(false);
  const [compressOffer, setCompressOffer] = useState<{ path: string; name: string; mime: string } | null>(null);
  const snap = getMeshRuntimeSnapshot();
  const peer = snap.peers.find((row) => row.peerIdHex.toLowerCase() === peerIdHex);

  const reload = useCallback(async () => {
    const next = await listMeshDmDisplay(peerIdHex);
    setRows(next);
    const gate = await evaluateMeshPayGate(peerIdHex, peer?.npubHex ?? null);
    setPayEligible(gate.eligible && meshLockLatch.isUnlocked());
    try {
      if (peer?.npubHex) {
        setNostrContactId(findContactIdByPeerPubkey(peer.npubHex, listContacts()));
      } else {
        setNostrContactId(null);
      }
    } catch {
      setNostrContactId(null);
    }
    const needWarning = await meshDmStorageWarningNeeded();
    if (needWarning) {
      setWarning(true);
      markMeshDmStorageWarningShown();
    }
  }, [peer?.npubHex, peerIdHex]);

  useFocusEffect(
    useCallback(() => {
      setMeshDmThreadFocus(peerIdHex);
      void clearMeshDmUnread(peerIdHex);
      void reload();
      void (async () => {
        const display = await listMeshDmDisplay(peerIdHex);
        for (const row of display) {
          if (row.direction === "in") await sendMeshReadIfAllowed(peerIdHex, row.wire_id);
        }
      })();
      return () => setMeshDmThreadFocus(null);
    }, [peerIdHex, reload]),
  );

  useEffect(() => subscribeMeshDm(() => void reload()), [reload]);

  useEffect(() => {
    return subscribeMeshPlaintextConsent(() => {
      const note = takeMeshPlaintextConsent();
      if (!note || note.peerIdHex.toLowerCase() !== peerIdHex) return;
      Alert.alert(t("chat.meshDmPlaintextConsentTitle"), t("chat.meshDmPlaintextConsentBody"), [
        { text: t("chat.cancel"), style: "cancel" },
        {
          text: t("chat.meshDmPlaintextConsentConfirm"),
          onPress: () => {
            void (async () => {
              await rememberPlain22Consent(peerIdHex);
              await meshNativeModule()?.confirmPlaintextFile?.(note.transferId);
            })();
          },
        },
      ]);
    });
  }, [peerIdHex, t]);

  async function activeWireCap(): Promise<number> {
    try {
      const caps = await meshNativeModule()?.proveCaps?.(peerIdHex);
      return caps?.privateMedia ? MESH_NOISE_FILE_CAP : MESH_LEGACY_FILE_CAP;
    } catch {
      return MESH_LEGACY_FILE_CAP;
    }
  }

  async function onSend() {
    const text = draft.trim();
    if (!text) return;
    if ([...text].length > 2000) {
      Alert.alert(t("chat.meshDmTooLong"));
      return;
    }
    const sent = await sendMeshDmText(peerIdHex, text, "text", peer?.npubHex ?? null);
    if (!sent.ok) Alert.alert(sent.message === "too_long" ? t("chat.meshDmTooLong") : t("chat.meshDmNearbyOnly"));
    else setDraft("");
    await reload();
  }

  async function sendPicked(uri: string, name: string, mime: string) {
    const size = await pickerFileSize(uri);
    if (size > MESH_PICKER_MAX_BYTES) {
      Alert.alert(t("chat.meshDmFileTooLarge"));
      return;
    }
    const messageId = `f${Date.now().toString(36)}`;
    const copied = await copyPickerIntoMeshMedia(uri, peerIdHex, messageId, name);
    const cap = await activeWireCap();
    if (copied.size > cap) {
      if (sanitizeChatMime(mime).startsWith("image/")) {
        setCompressOffer({ path: copied.path, name: copied.fileName, mime });
        Alert.alert(t("chat.meshDmFileCap"));
        return;
      }
      Alert.alert(t("chat.meshDmFileCap"));
      return;
    }
    const consent = await hasPlain22Consent(peerIdHex);
    const sent = await sendMeshDmFile({
      peerIdHex,
      path: copied.path,
      fileName: copied.fileName,
      mime: sanitizeChatMime(mime),
      plaintextConsent: consent,
    });
    if (!sent.ok) {
      if (sanitizeChatMime(mime).startsWith("image/")) {
        setCompressOffer({ path: copied.path, name: copied.fileName, mime });
      }
      Alert.alert(t("chat.meshSendFailed"));
    }
    await reload();
  }

  async function onPickImage() {
    const picked = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      quality: 1,
    });
    if (picked.canceled || !picked.assets[0]) return;
    const asset = picked.assets[0];
    await sendPicked(asset.uri, asset.fileName ?? "image.jpg", asset.mimeType ?? "image/jpeg");
  }

  async function onPickFile() {
    const picked = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true });
    if (picked.canceled || !picked.assets?.[0]) return;
    const asset = picked.assets[0];
    await sendPicked(asset.uri, asset.name ?? "file.bin", asset.mimeType ?? "application/octet-stream");
  }

  async function onCompress(path: string, name: string) {
    if (!meshLockLatch.isUnlocked()) {
      Alert.alert(t("chat.meshDmLocked"));
      return;
    }
    const cap = await activeWireCap();
    try {
      const compressed = await meshNativeModule()?.compressMeshImage?.(path, cap);
      if (!compressed) return;
      const copied = await copyPickerIntoMeshMedia(
        compressed.path.startsWith("file://") ? compressed.path : `file://${compressed.path}`,
        peerIdHex,
        `c${Date.now().toString(36)}`,
        name.replace(/\.[^.]+$/, "") + ".jpg",
      );
      await deleteCompressTemp(compressed.path);
      const consent = await hasPlain22Consent(peerIdHex);
      await sendMeshDmFile({
        peerIdHex,
        path: copied.path,
        fileName: copied.fileName,
        mime: "image/jpeg",
        plaintextConsent: consent,
      });
      setCompressOffer(null);
      await reload();
    } catch {
      Alert.alert(t("chat.meshDmNotImage"));
    }
  }

  async function onPay(row: MeshDmDisplay) {
    if (!meshLockLatch.isUnlocked() || !payEligible || !row.request_id) return;
    const dest = row.pay_to_json ? (JSON.parse(row.pay_to_json) as { kind?: string }) : null;
    const hooks = {
      wallet: wallet.wallet,
      selectedWallet: wallet.selectedWallet,
      balance: wallet.balance,
      balanceSats: wallet.balanceSats,
      beginOutboundSend: wallet.beginOutboundSend,
      endOutboundSend: wallet.endOutboundSend,
      applyLocalSpend: wallet.applyLocalSpend,
      bumpActivity: wallet.bumpActivity,
      fiatMode: fiat.fiatMode,
      depixDisplay: fiat.depixDisplay,
      holdAutoInboundForPay: fiat.holdAutoInboundForPay,
      convertDepixToSatsForPay: fiat.convertDepixToSatsForPay,
    };
    const result =
      dest?.kind === "bolt11" || dest?.kind === "lnurl"
        ? await settleMeshLightningPay({
            peerIdHex,
            npubHex: peer?.npubHex ?? null,
            requestId: row.request_id,
            hooks,
          })
        : await settleMeshArkadePay({
            peerIdHex,
            npubHex: peer?.npubHex ?? null,
            requestId: row.request_id,
            hooks,
          });
    if (!result.ok) Alert.alert(result.message);
    await reload();
  }

  function renderBody(item: MeshDmDisplay) {
    if (item.kind === "file") {
      return <FileRow peerIdHex={peerIdHex} item={item} />;
    }
    if (item.body && isChatEnvelopeJson(item.body)) {
      const parsed = parseChatEnvelope(item.body);
      if (parsed && payEligible && item.kind === "pay") {
        if (parsed.type === "basic.wallet.chat.pay_request" || item.request_id) {
          return (
            <ChatRequestCard
              outgoing={item.direction === "out"}
              amountSats={
                item.amount_sats ??
                (parsed.type === "basic.wallet.chat.pay_request" ? parsed.amountSats : 0)
              }
              memo={parsed.type === "basic.wallet.chat.pay_request" ? parsed.memo : null}
              status={item.status}
              onPay={
                item.direction === "in" && payEligible && meshLockLatch.isUnlocked()
                  ? () => void onPay(item)
                  : undefined
              }
            />
          );
        }
        if (parsed.type === "basic.wallet.chat.payment_receipt") {
          return (
            <ChatPaymentCard
              outgoing={item.direction === "out"}
              amountSats={parsed.amountSats}
              status="paid"
            />
          );
        }
      }
      if (parsed && !payEligible) {
        return <Text style={styles.body}>{item.body}</Text>;
      }
    }
    return (
      <View>
        <Text style={styles.body}>{item.pendingParts ? t("chat.meshDmPendingParts") : item.displayBody}</Text>
        {item.direction === "out" ? (
          <Text style={styles.meta}>
            {item.read ? t("chat.meshDmReceiptRead") : item.delivered ? t("chat.meshDmReceiptDelivered") : item.status}
          </Text>
        ) : null}
      </View>
    );
  }

  return (
    <ScreenChrome>
      <ScreenTitle>{peer?.nickname || peerIdHex}</ScreenTitle>
      <Text style={styles.meta}>
        {t("chat.meshPeerIdLabel")} {peerIdHex}
      </Text>
      <Text style={styles.meta}>
        {peer?.badge === "sonar" ? t("chat.meshBadgeSonar") : t("chat.meshBadgeBitchat")}
      </Text>
      {peer?.npubHex ? (
        <Text style={styles.meta}>
          {t("chat.meshDmVerifiedNpub")} {safeNpub(peer.npubHex)}
        </Text>
      ) : null}
      {nostrContactId ? (
        <Button onPress={() => navigation.navigate("ChatThread", { contactId: nostrContactId })}>
          {t("chat.meshDmOpenNostr")}
        </Button>
      ) : null}
      {warning ? <Text style={styles.warn}>{t("chat.meshDmStorageWarning")}</Text> : null}
      <FlatList
        data={rows}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => (
          <Pressable
            onLongPress={() => {
              Alert.alert(t("chat.meshDmDeleteMessage"), undefined, [
                { text: t("chat.cancel"), style: "cancel" },
                {
                  text: t("chat.delete"),
                  style: "destructive",
                  onPress: () => {
                    void (async () => {
                      const paths = await deleteMeshDmMessage(peerIdHex, item.wire_id);
                      for (const path of paths) await deleteMeshMediaFile(path);
                      await reload();
                    })();
                  },
                },
              ]);
            }}
            style={styles.row}
          >
            {renderBody(item)}
          </Pressable>
        )}
      />
      {compressOffer ? (
        <Button onPress={() => void onCompress(compressOffer.path, compressOffer.name)}>
          {t("chat.meshDmCompressResend")}
        </Button>
      ) : null}
      <TextField value={draft} onChangeText={setDraft} placeholder={t("chat.meshDmPlaceholder")} />
      <View style={styles.actions}>
        <Button onPress={() => void onSend()}>{t("chat.meshDmSend")}</Button>
        <Button onPress={() => void onPickImage()}>{t("chat.meshDmPickImage")}</Button>
        <Button onPress={() => void onPickFile()}>{t("chat.meshDmPickFile")}</Button>
        <Button
          onPress={() => {
            if (!meshLockLatch.isUnlocked()) {
              Alert.alert(t("chat.meshDmLocked"));
              return;
            }
            void (async () => {
              const media = rows.find((row) => row.kind === "file" && row.direction === "out");
              const stored = media ? await readMeshMedia(peerIdHex, media.wire_id) : null;
              if (stored) await onCompress(stored.path, stored.file_name);
            })();
          }}
        >
          {t("chat.meshDmCompress")}
        </Button>
        {payEligible && meshLockLatch.isUnlocked() ? (
          <Button onPress={() => navigation.navigate("MeshDmAmount", { peerIdHex, mode: "request" })}>
            {t("chat.meshDmRequest")}
          </Button>
        ) : null}
        <Button
          onPress={() => {
            void (async () => {
              await blockMeshPeer({ peerIdHex, nickname: peer?.nickname ?? null });
              navigation.goBack();
            })();
          }}
        >
          {t("chat.meshDmBlock")}
        </Button>
        <Button
          onPress={() => {
            void (async () => {
              const paths = await deleteMeshDmThread(peerIdHex);
              for (const path of paths) await deleteMeshMediaFile(path);
              navigation.goBack();
            })();
          }}
        >
          {t("chat.meshDmDeleteThread")}
        </Button>
      </View>
    </ScreenChrome>
  );
}

function FileRow({ peerIdHex, item }: { peerIdHex: string; item: MeshDmDisplay }) {
  const [uri, setUri] = useState<string | null>(null);
  const [mime, setMime] = useState("application/octet-stream");
  const [name, setName] = useState(item.body ?? "file");
  useEffect(() => {
    void readMeshMedia(peerIdHex, item.wire_id).then((row) => {
      if (!row) return;
      setName(row.file_name);
      setMime(row.mime);
      if (meshPreviewMimeAllowed(row.mime)) setUri(row.path.startsWith("file://") ? row.path : `file://${row.path}`);
    });
  }, [item.wire_id, peerIdHex]);
  return <MeshFileBubble fileName={name} mime={mime} uri={uri} />;
}

function safeNpub(npubHex: string): string {
  try {
    return npubEncode(npubHex);
  } catch {
    return npubHex;
  }
}

const styles = StyleSheet.create({
  meta: { color: "#999999", fontFamily: fonts.regular, fontSize: 12, marginTop: 4 },
  body: { color: "#f5f5f5", fontFamily: fonts.regular, fontSize: 15 },
  warn: { color: "#f5c542", fontFamily: fonts.regular, fontSize: 13, marginTop: 8 },
  row: {
    marginTop: 8,
    backgroundColor: "#141414",
    borderColor: "#333333",
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
  },
  actions: { gap: 8, marginTop: 8, marginBottom: 16 },
});
