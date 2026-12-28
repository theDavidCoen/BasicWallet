import { useFocusEffect, useNavigation, useRoute } from "@react-navigation/native";
import type { RouteProp } from "@react-navigation/native";
import { useCallback, useEffect, useRef, useState } from "react";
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
  listMeshDmMessages,
  markMeshDmStorageWarningShown,
  meshDmStorageWarningNeeded,
  readMeshMedia,
  rememberPlain22Consent,
  updateMeshDmMessage,
  type MeshDmDisplay,
} from "../mesh/meshDmStore";
import {
  meshDmLastSaveError,
  sendFocusedMeshDmReads,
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
import { newMeshMessageId, sendMeshDmFile, sendMeshDmText } from "./meshDmSend";
import { evaluateMeshPayGate } from "./meshPayEligibility";
import { meshOverCapTempMayDelete, meshPayUsesLightningRail } from "./meshPayChecks";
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
  const [lastImagePath, setLastImagePath] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const overCapTempRef = useRef<string | null>(null);
  const compressReadingRef = useRef<string | null>(null);
  const pendingOverCapDeleteRef = useRef<string | null>(null);
  const threadAliveRef = useRef(true);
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
    setSaveError(meshDmLastSaveError());
  }, [peer?.npubHex, peerIdHex]);

  useFocusEffect(
    useCallback(() => {
      setMeshDmThreadFocus(peerIdHex);
      void clearMeshDmUnread(peerIdHex);
      void reload();
      void (async () => {
        const rows = await listMeshDmMessages(peerIdHex);
        for (const row of rows) {
          if (row.direction === "in") await sendMeshReadIfAllowed(peerIdHex, row.wire_id);
        }
        await sendFocusedMeshDmReads();
      })();
      return () => {
        setMeshDmThreadFocus(null);
      };
    }, [peerIdHex, reload]),
  );

  useEffect(() => {
    threadAliveRef.current = true;
    return () => {
      threadAliveRef.current = false;
      const temp = overCapTempRef.current;
      if (!temp) return;
      if (
        !meshOverCapTempMayDelete({
          reason: "unmount",
          compressReading: compressReadingRef.current === temp,
        })
      ) {
        pendingOverCapDeleteRef.current = temp;
        overCapTempRef.current = null;
        return;
      }
      overCapTempRef.current = null;
      void deleteMeshMediaFile(temp);
    };
  }, [peerIdHex]);

  useEffect(() => subscribeMeshDm(() => void reload()), [reload]);

  useEffect(() => {
    return subscribeMeshPlaintextConsent(() => {
      const note = takeMeshPlaintextConsent();
      if (!note || note.peerIdHex.toLowerCase() !== peerIdHex) return;
      Alert.alert(t("chat.meshDmPlaintextConsentTitle"), t("chat.meshDmPlaintextConsentBody"), [
        {
          text: t("chat.cancel"),
          style: "cancel",
          onPress: () => {
            void (async () => {
              try {
                await meshNativeModule()?.cancelPlaintextFile?.(note.transferId);
              } catch {
                /* native fail still restores a retryable row */
              }
              if (note.messageId) {
                await updateMeshDmMessage(`${peerIdHex}:${note.messageId}`, { status: "pending" });
              }
              await reload();
            })();
          },
        },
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

  async function discardOverCapTemp(
    reason: "cancel" | "compress_success" | "new_pick" | "unmount" = "cancel",
  ): Promise<void> {
    const temp = overCapTempRef.current;
    setCompressOffer(null);
    if (!temp) return;
    if (
      !meshOverCapTempMayDelete({
        reason,
        compressReading: compressReadingRef.current === temp,
      })
    ) {
      pendingOverCapDeleteRef.current = temp;
      overCapTempRef.current = null;
      return;
    }
    overCapTempRef.current = null;
    try {
      await deleteMeshMediaFile(temp);
    } catch {
      /* temp cleanup */
    }
  }

  async function sendPicked(uri: string, name: string, mime: string) {
    await discardOverCapTemp("new_pick");
    const size = await pickerFileSize(uri);
    if (size > MESH_PICKER_MAX_BYTES) {
      Alert.alert(t("chat.meshDmFileTooLarge"));
      return;
    }
    const messageId = newMeshMessageId();
    const copied = await copyPickerIntoMeshMedia(uri, peerIdHex, messageId, name);
    if (sanitizeChatMime(mime).startsWith("image/")) setLastImagePath(copied.path);
    const cap = await activeWireCap();
    if (copied.size > cap) {
      if (sanitizeChatMime(mime).startsWith("image/")) {
        overCapTempRef.current = copied.path;
        setCompressOffer({ path: copied.path, name: copied.fileName, mime });
        Alert.alert(t("chat.meshDmFileCap"), undefined, [
          {
            text: t("chat.cancel"),
            style: "cancel",
            onPress: () => {
              void discardOverCapTemp("cancel");
            },
          },
        ]);
        return;
      }
      await deleteMeshMediaFile(copied.path);
      Alert.alert(t("chat.meshDmFileCap"));
      return;
    }
    const consent = await hasPlain22Consent(peerIdHex);
    const sent = await sendMeshDmFile({
      peerIdHex,
      messageId,
      path: copied.path,
      fileName: copied.fileName,
      mime: sanitizeChatMime(mime),
      size: copied.size,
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
    compressReadingRef.current = path;
    try {
      const compressed = await meshNativeModule()?.compressMeshImage?.(path, cap);
      if (!compressed) return;
      if (!threadAliveRef.current || pendingOverCapDeleteRef.current === path) {
        await deleteCompressTemp(compressed.path);
        return;
      }
      const messageId = newMeshMessageId();
      const copied = await copyPickerIntoMeshMedia(
        compressed.path.startsWith("file://") ? compressed.path : `file://${compressed.path}`,
        peerIdHex,
        messageId,
        name.replace(/\.[^.]+$/, "") + ".jpg",
      );
      await deleteCompressTemp(compressed.path);
      const consent = await hasPlain22Consent(peerIdHex);
      await sendMeshDmFile({
        peerIdHex,
        messageId,
        path: copied.path,
        fileName: copied.fileName,
        mime: "image/jpeg",
        size: copied.size,
        plaintextConsent: consent,
      });
      setLastImagePath(copied.path);
      compressReadingRef.current = null;
      await discardOverCapTemp("compress_success");
      await reload();
    } catch {
      Alert.alert(t("chat.meshDmNotImage"));
    } finally {
      if (compressReadingRef.current === path) compressReadingRef.current = null;
      const pending = pendingOverCapDeleteRef.current;
      if (pending === path) {
        pendingOverCapDeleteRef.current = null;
        try {
          await deleteMeshMediaFile(path);
        } catch {
          /* temp cleanup after compress finished reading */
        }
      } else if (!threadAliveRef.current && overCapTempRef.current === path) {
        overCapTempRef.current = null;
        try {
          await deleteMeshMediaFile(path);
        } catch {
          /* temp cleanup after thread leave */
        }
      }
    }
  }

  async function onPay(row: MeshDmDisplay) {
    if (!meshLockLatch.isUnlocked() || !payEligible || !row.request_id) return;
    const dest = row.pay_to_json
      ? (JSON.parse(row.pay_to_json) as { kind?: string; value?: string; lightningInvoice?: string })
      : null;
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
    const lightningDest = meshPayUsesLightningRail(dest);
    const result =
      lightningDest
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
      {saveError ? <Text style={styles.warn}>{t("chat.meshDmSaveError")}</Text> : null}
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
        <>
          <Button onPress={() => void onCompress(compressOffer.path, compressOffer.name)}>
            {t("chat.meshDmCompressResend")}
          </Button>
          <Button onPress={() => void discardOverCapTemp("cancel")}>{t("chat.cancel")}</Button>
        </>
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
              const path = lastImagePath ?? compressOffer?.path ?? null;
              if (!path) return;
              const name = compressOffer?.name ?? "image.jpg";
              await onCompress(path, name);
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
