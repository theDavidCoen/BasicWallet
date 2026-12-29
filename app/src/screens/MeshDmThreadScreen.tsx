import { useFocusEffect, useNavigation, useRoute } from "@react-navigation/native";
import type { RouteProp } from "@react-navigation/native";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  FlatList,
  Keyboard,
  KeyboardAvoidingView,
  Linking,
  Modal,
  NativeScrollEvent,
  NativeSyntheticEvent,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import * as Clipboard from "expo-clipboard";
import * as DocumentPicker from "expo-document-picker";
import * as FileSystem from "expo-file-system/legacy";
import * as ImagePicker from "expo-image-picker";
import { npubEncode } from "nostr-tools/nip19";
import { midEllipsis } from "../nostr/keys";
import { ChatImagePreview } from "../components/chat/ChatImagePreview";
import { previewSaveKeepsRoute } from "../components/chat/chatPreviewSaveGuard";
import { logPreviewSaveSkip } from "../media/previewSaveLog";
import { saveImageToGallery } from "../media/saveImageToGallery";
import {
  ensureGalleryReadPermission,
  ensureGallerySavePermission,
} from "../media/galleryPermission";
import { beginOsPickerLatch, endOsPickerLatch } from "../security/osPickerLatch";
import { ScreenChrome } from "../components/ScreenChrome";
import { MeshFileBubble } from "../components/mesh/MeshFileBubble";
import { MeshTransferRing } from "../components/mesh/MeshTransferRing";
import {
  meshFileProgressPercent,
  readMeshFileProgress,
  subscribeMeshFileProgress,
} from "../mesh/meshFileProgress";
import { ChatPaymentCard } from "../components/chat/ChatPaymentCard";
import { ChatRequestCard } from "../components/chat/ChatRequestCard";
import { ChatTextBubble } from "../components/chat/ChatTextBubble";
import { Button } from "../components/ui";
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
  meshDmFilePorts,
  takeMeshImageCompressedNotice,
  meshDmLastSaveError,
  meshDmSessionUp,
  retryFailedMeshDmFile,
  sendFocusedMeshDmReads,
  sendMeshReadIfAllowed,
  setMeshDmThreadFocus,
  subscribeMeshDm,
} from "../mesh/meshDmRuntime";
import { meshLockLatch } from "../mesh/meshLockLatch";
import { meshPeerDisplayBadge } from "../mesh/meshPayGate";
import { getMeshRuntimeSnapshot, subscribeMeshRuntime } from "../mesh/meshRuntime";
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
import { meshPreviewMimeAllowed, meshSendMimeAllowed, resolveMeshSendMime, sanitizeChatMime } from "../mesh/meshFileSanitize";
import { logMeshFileFail, meshFileFailCode } from "../mesh/meshFileLog";
import { blockMeshPeer } from "../mesh/meshStore";
import type { RootNav, RootStackParamList } from "../navigation/types";
import { colors } from "../theme/colors";
import { fonts } from "../theme/typography";
import { Alert } from "../ui/basicAlert";
import { useWallet } from "../wallet/WalletProvider";
import { subscribeMeshPlaintextConsent, takeMeshPlaintextConsent } from "./meshDmConsent";
import { newMeshMessageId, sendMeshDmFile, sendMeshDmText } from "./meshDmSend";
import {
  meshFileGraceBlocks,
  queueMeshFilePick,
  releaseMeshFileSlot,
  startMeshFileSend,
  startQueuedHead,
  tryTakeMeshFileSlot,
} from "../mesh/meshFileOutbound";
import {
  awaitMeshFileTerminalSettle,
  writeMeshFileRowPendingUnlessTerminal,
} from "../mesh/meshFileRowWrite";
import { meshFileFailReasonTerminal } from "../mesh/meshFileReceiptBind";
import { meshFavoriteDisplayToken } from "../mesh/meshFavoriteControl";
import { classifyMeshFilePeer } from "../mesh/meshFilePeerClass";
import { evaluateMeshBasicProof, evaluateMeshPayGate } from "./meshPayEligibility";
import { meshOverCapTempMayDelete, meshPayDestinationFromJson, meshPayUsesLightningRail } from "./meshPayChecks";
import { settleMeshArkadePay, settleMeshLightningPay } from "./meshPaySettle";
import { classifyInboundMeshDmText } from "./meshDmIngest";
import { declineMeshPayRequest } from "./meshPayDecline";
import {
  meshArkadeWalletChoice,
  waitForMeshArkadeWalletBound,
  type MeshPayWalletLike,
} from "./meshPayWalletPick";
import { meshPayEnvelopeDisplay, meshPayEnvelopeLine } from "../mesh/meshPayEnvelopeLine";
import { getOpenWalletId } from "../wallet/hdWallet";

export function MeshDmThreadScreen() {
  const navigation = useNavigation<RootNav>();
  const route = useRoute<RouteProp<RootStackParamList, "MeshDmThread">>();
  const peerIdHex = route.params.peerIdHex.trim().toLowerCase();
  const { t } = useI18n();
  const wallet = useWallet();
  const walletRef = useRef(wallet);
  walletRef.current = wallet;
  const fiat = useFiatMode();
  const { height: windowHeight } = useWindowDimensions();
  const [rows, setRows] = useState<MeshDmDisplay[]>([]);
  const [draft, setDraft] = useState("");
  const draftRef = useRef("");
  const composerRef = useRef<TextInput>(null);
  const [walletChoices, setWalletChoices] = useState<MeshPayWalletLike[] | null>(null);
  const [pendingPayRow, setPendingPayRow] = useState<MeshDmDisplay | null>(null);
  const [payEligible, setPayEligible] = useState(false);
  const [basicProof, setBasicProof] = useState(false);
  const [nostrContactId, setNostrContactId] = useState<string | null>(null);
  const [warning, setWarning] = useState(false);
  const [compressOffer, setCompressOffer] = useState<{ path: string; name: string; mime: string } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [keyboardTopY, setKeyboardTopY] = useState<number | null>(null);
  const [snap, setSnap] = useState(() => getMeshRuntimeSnapshot());
  const overCapTempRef = useRef<string | null>(null);
  const compressReadingRef = useRef<string | null>(null);
  const pendingOverCapDeleteRef = useRef<string | null>(null);
  const threadAliveRef = useRef(true);
  const listRef = useRef<FlatList<MeshDmDisplay>>(null);
  const atBottomRef = useRef(true);
  const didInitialScrollRef = useRef(false);
  const [preview, setPreview] = useState<{
    uri: string;
    mime: string;
    path: string;
  } | null>(null);
  const previewRouteKeyRef = useRef(route.key);
  const previewSaveBusyRef = useRef(false);
  const [previewSaving, setPreviewSaving] = useState(false);
  const peer = snap.peers.find((row) => row.peerIdHex.toLowerCase() === peerIdHex);
  const badge = meshPeerDisplayBadge({
    basicProof,
    sonarVerified: peer?.badge === "sonar" || !!peer?.npubHex,
  });
  const badgeLabel =
    badge === "basic"
      ? t("chat.meshBadgeBasic")
      : badge === "sonar"
        ? t("chat.meshBadgeSonar")
        : t("chat.meshBadgeBitchat");
  const sessionLabel = meshDmSessionUp(peerIdHex) ? t("chat.meshDmSessionUp") : t("chat.meshDmSessionPending");

  const reload = useCallback(async () => {
    const pending = await listMeshDmMessages(peerIdHex);
    for (const row of pending) {
      if (row.direction === "in" && row.kind === "text" && row.body && isChatEnvelopeJson(row.body)) {
        try {
          await classifyInboundMeshDmText(peerIdHex, row.wire_id, row.body);
        } catch {
          /* classification retries on the next reload */
        }
      }
    }
    const next = await listMeshDmDisplay(peerIdHex);
    setRows(next);
    const liveNpub = getMeshRuntimeSnapshot().peers.find((row) => row.peerIdHex.toLowerCase() === peerIdHex)
      ?.npubHex ?? null;
    const proof = await evaluateMeshBasicProof(peerIdHex, liveNpub);
    setBasicProof(proof.basicProof);
    const gate = await evaluateMeshPayGate(peerIdHex, liveNpub);
    setPayEligible(gate.eligible && meshLockLatch.isUnlocked());
    try {
      if (liveNpub) {
        setNostrContactId(findContactIdByPeerPubkey(liveNpub, listContacts()));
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
  }, [peerIdHex]);

  useFocusEffect(
    useCallback(() => {
      setMeshDmThreadFocus(peerIdHex);
      void clearMeshDmUnread(peerIdHex);
      void reload();
      void (async () => {
        const messages = await listMeshDmMessages(peerIdHex);
        for (const row of messages) {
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
  useEffect(() => subscribeMeshRuntime(() => setSnap(getMeshRuntimeSnapshot())), []);

  useEffect(() => {
    const showEvt = Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow";
    const hideEvt = Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide";
    const onShow = Keyboard.addListener(showEvt, (e) => {
      const screenY = e.endCoordinates?.screenY;
      const height = e.endCoordinates?.height ?? 0;
      if (typeof screenY === "number" && screenY > 0) {
        setKeyboardTopY(screenY);
      } else if (height > 0) {
        setKeyboardTopY(Math.max(0, windowHeight - height));
      } else {
        setKeyboardTopY(null);
      }
    });
    const onHide = Keyboard.addListener(hideEvt, () => setKeyboardTopY(null));
    return () => {
      onShow.remove();
      onHide.remove();
    };
  }, [windowHeight]);

  useEffect(() => {
    if (keyboardTopY == null) return;
    const timer = setTimeout(() => {
      listRef.current?.scrollToEnd({ animated: true });
    }, 50);
    return () => clearTimeout(timer);
  }, [keyboardTopY]);

  useEffect(() => {
    if (!rows.length) return;
    if (!didInitialScrollRef.current) {
      didInitialScrollRef.current = true;
      requestAnimationFrame(() => {
        listRef.current?.scrollToEnd({ animated: false });
      });
      return;
    }
    if (atBottomRef.current) {
      requestAnimationFrame(() => {
        listRef.current?.scrollToEnd({ animated: true });
      });
    }
  }, [rows]);

  function onThreadScroll(e: NativeSyntheticEvent<NativeScrollEvent>) {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    atBottomRef.current =
      contentOffset.y + layoutMeasurement.height >= contentSize.height - 24;
  }

  const androidComposerLift =
    Platform.OS === "android" && keyboardTopY != null
      ? Math.max(0, windowHeight - keyboardTopY)
      : 0;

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
                const ports = meshDmFilePorts();
                await awaitMeshFileTerminalSettle(peerIdHex, note.messageId);
                await writeMeshFileRowPendingUnlessTerminal(ports, peerIdHex, note.messageId);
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
    composerRef.current?.blur();
    const text = draftRef.current.trim();
    if (!text) return;
    if ([...text].length > 2000) {
      Alert.alert(t("chat.meshDmTooLong"));
      return;
    }
    const sent = await sendMeshDmText(peerIdHex, text, "text", peer?.npubHex ?? null);
    if (!sent.ok) Alert.alert(sent.message === "too_long" ? t("chat.meshDmTooLong") : t("chat.meshDmNearbyOnly"));
    else {
      draftRef.current = "";
      setDraft("");
    }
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
    const ports = meshDmFilePorts();
    const tookSlot = tryTakeMeshFileSlot(peerIdHex);
    let queued = false;
    try {
      await discardOverCapTemp("new_pick");
      const size = await pickerFileSize(uri);
      if (size > MESH_PICKER_MAX_BYTES) {
        logMeshFileFail("too_large");
        Alert.alert(t("chat.meshDmFileTooLarge"));
        return;
      }
      const messageId = newMeshMessageId();
      const sendMime = resolveMeshSendMime(mime, name);
      if (!meshSendMimeAllowed(sendMime)) {
        logMeshFileFail("mime");
        Alert.alert(t("chat.meshSendFailed"));
        return;
      }
      const copied = await copyPickerIntoMeshMedia(uri, peerIdHex, messageId, name);
      const media = {
        path: copied.path,
        file_name: copied.fileName,
        mime: sendMime,
        size: copied.size,
      };
      const awaiting = await ports.readSetting(`fileAwaiting:${peerIdHex.trim().toLowerCase()}`);
      const busy = !tookSlot || Boolean(awaiting) || (await meshFileGraceBlocks(ports, peerIdHex));
      if (busy) {
        if (tookSlot && !awaiting) await releaseMeshFileSlot(peerIdHex, ports);
        await queueMeshFilePick(ports, { peerIdHex, wireId: messageId, media });
        queued = true;
        return;
      }
      const nonBasic = classifyMeshFilePeer(peerIdHex) === "non_basic";
      if (nonBasic) {
        const outcome = await startMeshFileSend(ports, { peerIdHex, wireId: messageId, media });
        if (takeMeshImageCompressedNotice()) Alert.alert(t("chat.meshImageCompressedNotice"));
        if (outcome === "failed") {
          const row = (await listMeshDmMessages(peerIdHex)).find((item) => item.wire_id === messageId);
          if (row?.fail_reason === "FILE_CAP") Alert.alert(t("chat.meshDmFileCap"));
          else if (row?.fail_reason === "MISSING_MEDIA") Alert.alert(t("chat.meshFileMissingMedia"));
          else Alert.alert(t("chat.meshFileFragmentBudget"));
        }
        return;
      }
      const cap = await activeWireCap();
      if (copied.size > cap) {
        if (sanitizeChatMime(sendMime).startsWith("image/")) {
          overCapTempRef.current = copied.path;
          setCompressOffer({ path: copied.path, name: copied.fileName, mime: sendMime });
          Alert.alert(t("chat.meshDmFileCap"), undefined, [
            {
              text: t("chat.meshDmCompressResend"),
              onPress: () => {
                void onCompress(copied.path, copied.fileName);
              },
            },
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
        logMeshFileFail("cap");
        Alert.alert(t("chat.meshDmFileCap"));
        return;
      }
      const consent = await hasPlain22Consent(peerIdHex);
      const sent = await sendMeshDmFile({
        peerIdHex,
        messageId,
        path: copied.path,
        fileName: copied.fileName,
        mime: sendMime,
        size: copied.size,
        plaintextConsent: consent,
      });
      if (!sent.ok) {
        if (sanitizeChatMime(sendMime).startsWith("image/")) {
          setCompressOffer({ path: copied.path, name: copied.fileName, mime: sendMime });
        }
        Alert.alert(t("chat.meshSendFailed"));
      }
    } catch (error) {
      logMeshFileFail(meshFileFailCode(error));
      Alert.alert(t("chat.meshSendFailed"));
    } finally {
      if (tookSlot && !queued) {
        const awaiting = await ports.readSetting(`fileAwaiting:${peerIdHex.trim().toLowerCase()}`);
        if (!awaiting) {
          await releaseMeshFileSlot(peerIdHex, ports);
          if (!(await meshFileGraceBlocks(ports, peerIdHex))) {
            await startQueuedHead(ports, peerIdHex);
          }
        }
      }
      await reload();
    }
  }

  async function onPickImage() {
    beginOsPickerLatch();
    try {
      if (!(await ensureGalleryReadPermission())) return;
      const picked = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images"],
        quality: 1,
      });
      if (picked.canceled || !picked.assets[0]) return;
      const asset = picked.assets[0];
      await sendPicked(asset.uri, asset.fileName ?? "image.jpg", asset.mimeType ?? "image/jpeg");
    } catch (error) {
      logMeshFileFail(meshFileFailCode(error));
      Alert.alert(t("chat.meshSendFailed"));
    } finally {
      endOsPickerLatch(Date.now());
    }
  }

  async function onPickFile() {
    beginOsPickerLatch();
    try {
      if (!(await ensureGalleryReadPermission())) return;
      const picked = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true });
      if (picked.canceled || !picked.assets?.[0]) return;
      const asset = picked.assets[0];
      await sendPicked(
        asset.uri,
        asset.name ?? "file.bin",
        resolveMeshSendMime(asset.mimeType, asset.name ?? "file.bin"),
      );
    } catch (error) {
      logMeshFileFail(meshFileFailCode(error));
      Alert.alert(t("chat.meshSendFailed"));
    } finally {
      endOsPickerLatch(Date.now());
    }
  }

  function openAttach() {
    Alert.alert(t("chat.meshDmAttach"), undefined, [
      { text: t("chat.meshDmPickImage"), onPress: () => void onPickImage() },
      { text: t("chat.meshDmPickFile"), onPress: () => void onPickFile() },
      { text: t("chat.cancel"), style: "cancel" },
    ]);
  }

  function openOverflow() {
    const buttons: { text: string; style?: "cancel" | "destructive"; onPress?: () => void }[] = [];
    if (nostrContactId) {
      buttons.push({
        text: t("chat.meshDmOpenNostr"),
        onPress: () => navigation.navigate("ChatThread", { contactId: nostrContactId }),
      });
    }
    buttons.push({
      text: t("chat.meshDmBlock"),
      style: "destructive",
      onPress: () => {
        void (async () => {
          await blockMeshPeer({ peerIdHex, nickname: peer?.nickname ?? null });
          navigation.goBack();
        })();
      },
    });
    buttons.push({
      text: t("chat.meshDmDeleteThread"),
      style: "destructive",
      onPress: () => {
        void (async () => {
          const { deleteMeshFileThreadState, meshFileThreadSentUnbound } = await import("../mesh/meshFileOutbound");
          const sentUnbound = await meshFileThreadSentUnbound(meshDmFilePorts(), peerIdHex);
          const paths = await deleteMeshDmThread(peerIdHex);
          for (const path of paths) await deleteMeshMediaFile(path);
          await deleteMeshFileThreadState(meshDmFilePorts(), peerIdHex, sentUnbound);
          navigation.goBack();
        })();
      },
    });
    buttons.push({ text: t("chat.cancel"), style: "cancel" });
    Alert.alert(t("chat.threadActions"), undefined, buttons);
  }

  async function onCompress(path: string, name: string) {
    if (!meshLockLatch.isUnlocked()) {
      Alert.alert(t("chat.meshDmLocked"));
      return;
    }
    if (classifyMeshFilePeer(peerIdHex) === "non_basic") return;
    if (!tryTakeMeshFileSlot(peerIdHex)) return;
    const cap = await activeWireCap();
    compressReadingRef.current = path;
    let compressMessageId: string | undefined;
    try {
      const sourceUri = path.startsWith("file://") ? path : `file://${path}`;
      const before = await pickerFileSize(sourceUri);
      const compressed = await meshNativeModule()?.compressMeshImage?.(path, cap);
      if (!compressed || compressed.size <= 0 || compressed.size > cap || (before > 0 && compressed.size >= before)) {
        Alert.alert(t("chat.meshDmFileCap"));
        return;
      }
      if (!threadAliveRef.current || pendingOverCapDeleteRef.current === path) {
        await deleteCompressTemp(compressed.path);
        return;
      }
      const messageId = newMeshMessageId();
      compressMessageId = messageId;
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
      await releaseMeshFileSlot(peerIdHex, meshDmFilePorts(), messageId);
      compressReadingRef.current = null;
      await discardOverCapTemp("compress_success");
      await reload();
    } catch {
      Alert.alert(t("chat.meshDmNotImage"));
    } finally {
      await releaseMeshFileSlot(peerIdHex, meshDmFilePorts(), compressMessageId);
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

  async function onDecline(row: MeshDmDisplay) {
    if (!meshLockLatch.isUnlocked() || !payEligible || !row.request_id) return;
    const result = await declineMeshPayRequest({
      peerIdHex,
      requestId: row.request_id,
      npubHex: peer?.npubHex ?? null,
    });
    if (!result.ok) Alert.alert(result.message);
    await reload();
  }

  function readPayDest(row: MeshDmDisplay): {
    dest: ReturnType<typeof meshPayDestinationFromJson>;
    corrupt: boolean;
  } {
    if (!row.pay_to_json) return { dest: null, corrupt: false };
    const dest = meshPayDestinationFromJson(row.pay_to_json);
    return { dest, corrupt: dest == null };
  }

  async function bindChosenArkadeWallet(chosenId: string): Promise<boolean> {
    const live = walletRef.current;
    if (live.selectedWallet?.id !== chosenId) {
      await live.selectWallet(chosenId);
    }
    const ready = await waitForMeshArkadeWalletBound(chosenId, () => {
      const current = walletRef.current;
      return {
        selectedId: current.selectedWallet?.id ?? null,
        openWalletId: getOpenWalletId(),
        walletOpen: !!current.wallet && getOpenWalletId() === chosenId,
      };
    });
    if (!ready) Alert.alert(t("chat.meshPayWalletNotReady"));
    return ready;
  }

  async function settlePay(row: MeshDmDisplay) {
    const parsedDest = readPayDest(row);
    if (parsedDest.corrupt) {
      Alert.alert(t("chat.meshPayCorruptDest"));
      return;
    }
    const dest = parsedDest.dest;
    const live = walletRef.current;
    const hooks = {
      wallet: live.wallet,
      selectedWallet: live.selectedWallet,
      balance: live.balance,
      balanceSats: live.balanceSats,
      beginOutboundSend: live.beginOutboundSend,
      endOutboundSend: live.endOutboundSend,
      applyLocalSpend: live.applyLocalSpend,
      bumpActivity: live.bumpActivity,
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
            requestId: row.request_id!,
            hooks,
          })
        : await settleMeshArkadePay({
            peerIdHex,
            npubHex: peer?.npubHex ?? null,
            requestId: row.request_id!,
            hooks,
          });
    if (!result.ok) Alert.alert(result.message);
    await reload();
  }

  async function onPay(row: MeshDmDisplay) {
    if (!meshLockLatch.isUnlocked() || !payEligible || !row.request_id) return;
    const parsedDest = readPayDest(row);
    if (parsedDest.corrupt) {
      Alert.alert(t("chat.meshPayCorruptDest"));
      return;
    }
    const dest = parsedDest.dest;
    if (!meshPayUsesLightningRail(dest)) {
      const live = walletRef.current;
      const choice = meshArkadeWalletChoice(live.wallets, live.selectedWallet);
      if (choice.kind === "none") {
        Alert.alert(t("chat.meshPayNoArkadeWallet"));
        return;
      }
      if (choice.kind === "ready") {
        const chosenId = live.selectedWallet?.id;
        if (!chosenId || !(await bindChosenArkadeWallet(chosenId))) return;
      }
      if (choice.kind === "auto") {
        if (!(await bindChosenArkadeWallet(choice.walletId))) return;
      }
      if (choice.kind === "pick") {
        setPendingPayRow(row);
        setWalletChoices(choice.wallets);
        return;
      }
    }
    await settlePay(row);
  }

  async function onPayWithWallet(walletId: string) {
    const row = pendingPayRow;
    setWalletChoices(null);
    setPendingPayRow(null);
    if (!row) return;
    if (!(await bindChosenArkadeWallet(walletId))) return;
    await settlePay(row);
  }

  function receiptLabel(item: MeshDmDisplay): string {
    if (item.read) return t("chat.meshDmReceiptRead");
    if (item.delivered) return t("chat.meshDmReceiptDelivered");
    return item.status;
  }

  function confirmDeleteMeshMessage(item: MeshDmDisplay) {
    Alert.alert(t("chat.meshDmDeleteMessage"), undefined, [
      { text: t("chat.cancel"), style: "cancel" },
      {
        text: t("chat.delete"),
        style: "destructive",
        onPress: () => {
          void (async () => {
            const paths = await deleteMeshDmMessage(peerIdHex, item.wire_id);
            for (const path of paths) await deleteMeshMediaFile(path);
            const { deleteMeshFileMessageState } = await import("../mesh/meshFileOutbound");
            await deleteMeshFileMessageState(
              meshDmFilePorts(),
              peerIdHex,
              item.wire_id,
              item.direction === "out" && item.kind === "file" && !item.delivered && item.status !== "pending",
            );
            await reload();
          })();
        },
      },
    ]);
  }

  function renderBody(item: MeshDmDisplay) {
    const outgoing = item.direction === "out";
    const timeLabel = formatTime(item.timestamp_ms);
    const favoriteToken = meshFavoriteDisplayToken(item.displayBody ?? item.body, item.kind);
    if (favoriteToken) {
      const name = peer?.nickname?.trim() || peerIdHex;
      return (
        <Text style={styles.receipt}>
          {favoriteToken === "favorite:1"
            ? t("chat.meshFavoriteAdded", { name })
            : t("chat.meshFavoriteRemoved", { name })}
        </Text>
      );
    }
    if (item.kind === "file") {
      return (
        <View style={[styles.bubbleWrap, outgoing ? styles.outWrap : styles.inWrap]}>
          <FileRow
            peerIdHex={peerIdHex}
            item={item}
            onLongPress={() => confirmDeleteMeshMessage(item)}
            onOpenPreview={(uri, mime, path) => {
              previewRouteKeyRef.current = route.key;
              setPreview({ uri, mime, path });
            }}
          />
          {outgoing ? (
            <Text style={styles.receipt}>
              {item.status === "failed"
                ? item.fail_reason === "FRAGMENT_BUDGET"
                  ? t("chat.meshFileFragmentBudget")
                  : item.fail_reason === "FILE_CAP"
                    ? t("chat.meshDmFileCap")
                    : item.fail_reason === "MISSING_MEDIA"
                      ? t("chat.meshFileMissingMedia")
                      : t("chat.meshFileRetry")
                : item.status === "pending" && !item.delivered
                  ? t("chat.meshFileQueued")
                  : receiptLabel(item)}
            </Text>
          ) : null}
        </View>
      );
    }
    if (item.body && isChatEnvelopeJson(item.body)) {
      const parsed = parseChatEnvelope(item.body);
      if (parsed && parsed.type === "basic.wallet.chat.pay_request") {
        return (
          <Pressable
            onLongPress={() => confirmDeleteMeshMessage(item)}
            delayLongPress={350}
          >
            <ChatRequestCard
              outgoing={outgoing}
              amountSats={
                item.amount_sats ??
                (parsed.type === "basic.wallet.chat.pay_request" ? parsed.amountSats : 0)
              }
              memo={parsed.type === "basic.wallet.chat.pay_request" ? parsed.memo : null}
              status={item.status}
              timeLabel={timeLabel}
              onPay={
                item.direction === "in" && payEligible && meshLockLatch.isUnlocked()
                  ? () => void onPay(item)
                  : undefined
              }
              onDecline={
                item.direction === "in" && payEligible && meshLockLatch.isUnlocked()
                  ? () => void onDecline(item)
                  : undefined
              }
            />
          </Pressable>
        );
      }
      if (parsed && parsed.type === "basic.wallet.chat.payment_receipt") {
        return (
          <Pressable
            onLongPress={() => confirmDeleteMeshMessage(item)}
            delayLongPress={350}
          >
            <ChatPaymentCard
              outgoing={outgoing}
              amountSats={parsed.amountSats}
              status="paid"
              timeLabel={timeLabel}
            />
          </Pressable>
        );
      }
      return (
        <ChatTextBubble
          body={
            parsed
              ? meshPayEnvelopeLine(parsed, {
                  request: t("chat.meshPayRequestLine"),
                  declined: t("chat.meshPayDeclinedLine"),
                  sent: t("chat.meshPaySentLine"),
                })
              : meshPayEnvelopeDisplay(parsed, {
                  request: t("chat.meshPayRequestLine"),
                  declined: t("chat.meshPayDeclinedLine"),
                  sent: t("chat.meshPaySentLine"),
                  payment: t("chat.meshPreviewPayment"),
                })
          }
          outgoing={outgoing}
          status={item.status === "failed" ? "failed" : item.status === "pending" ? "pending_out" : null}
          timeLabel={timeLabel}
          onLongPress={() => confirmDeleteMeshMessage(item)}
        />
      );
    }
    return (
      <View style={[styles.bubbleWrap, outgoing ? styles.outWrap : styles.inWrap]}>
        <ChatTextBubble
          body={item.pendingParts ? t("chat.meshDmPendingParts") : item.displayBody}
          outgoing={outgoing}
          status={item.status === "failed" ? "failed" : item.status === "pending" ? "pending_out" : null}
          timeLabel={timeLabel}
          onLongPress={() => confirmDeleteMeshMessage(item)}
        />
        {outgoing ? <Text style={styles.receipt}>{receiptLabel(item)}</Text> : null}
      </View>
    );
  }

  return (
    <ScreenChrome logoScale={0.77}>
      <KeyboardAvoidingView
        style={[styles.flex, androidComposerLift > 0 && { paddingBottom: androidComposerLift }]}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        keyboardVerticalOffset={8}
      >
        <View style={styles.headerRow}>
          <View style={styles.avatar}>
            <Text style={styles.avatarText}>
              {peer?.nickname?.trim() ? peer.nickname.trim().charAt(0) : "?"}
            </Text>
          </View>
          <View style={styles.headerMeta}>
            <Text style={styles.headerName} numberOfLines={1}>
              {peer?.nickname || peerIdHex}
            </Text>
            <Text style={styles.headerSub} numberOfLines={1}>
              {t("chat.privateEncrypted")}
            </Text>
            <Text style={styles.headerSub} numberOfLines={1}>
              {badgeLabel} · {sessionLabel}
            </Text>
            {peer?.npubHex ? (
              <Pressable
                onPress={() => {
                  void (async () => {
                    try {
                      await Clipboard.setStringAsync(safeNpub(peer.npubHex!));
                      Alert.alert(t("chat.copiedTitle"), t("chat.copiedMessage"));
                    } catch {
                      /* clipboard */
                    }
                  })();
                }}
                onLongPress={() => Alert.alert(safeNpub(peer.npubHex!))}
                delayLongPress={350}
              >
                <Text style={styles.headerSub} numberOfLines={1}>
                  {midEllipsis(safeNpub(peer.npubHex), 12, 8)}
                </Text>
              </Pressable>
            ) : null}
          </View>
          <Pressable
            onPress={openOverflow}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={t("chat.threadActionsA11y")}
          >
            <Text style={styles.overflow}>⋯</Text>
          </Pressable>
        </View>
        {warning ? <Text style={styles.warn}>{t("chat.meshDmStorageWarning")}</Text> : null}
        {saveError ? <Text style={styles.warn}>{t("chat.meshDmSaveError")}</Text> : null}
        <FlatList
          ref={listRef}
          style={styles.thread}
          data={rows}
          keyExtractor={(item) => item.id}
          contentContainerStyle={styles.threadContent}
          keyboardShouldPersistTaps="handled"
          onScroll={onThreadScroll}
          scrollEventThrottle={16}
          onContentSizeChange={() => {
            if (!didInitialScrollRef.current && rows.length > 0) {
              didInitialScrollRef.current = true;
              listRef.current?.scrollToEnd({ animated: false });
              return;
            }
            if (atBottomRef.current) {
              listRef.current?.scrollToEnd({ animated: false });
            }
          }}
          renderItem={({ item }) => renderBody(item)}
        />
        {compressOffer ? (
          <View style={styles.retryBanner}>
            <Button onPress={() => void onCompress(compressOffer.path, compressOffer.name)}>
              {t("chat.meshDmCompressResend")}
            </Button>
            <Button variant="secondary" onPress={() => void discardOverCapTemp("cancel")}>
              {t("chat.cancel")}
            </Button>
          </View>
        ) : null}
        {payEligible && meshLockLatch.isUnlocked() ? (
          <View style={styles.actionBar}>
            <Button
              variant="secondary"
              style={styles.actionBtn}
              textStyle={styles.actionBtnText}
              onPress={() => navigation.navigate("MeshDmAmount", { peerIdHex, mode: "request" })}
            >
              {t("chat.meshDmRequest")}
            </Button>
          </View>
        ) : null}
        <Modal
          visible={!!walletChoices}
          transparent
          animationType="fade"
          onRequestClose={() => {
            setWalletChoices(null);
            setPendingPayRow(null);
          }}
        >
          <View style={styles.walletPickScrim}>
            <View style={styles.walletPick}>
              <Text style={styles.walletPickTitle}>{t("chat.meshPayPickWalletTitle")}</Text>
              {(walletChoices ?? []).map((choice) => (
                <Pressable
                  key={choice.id}
                  style={styles.walletPickRow}
                  onPress={() => void onPayWithWallet(choice.id)}
                  accessibilityRole="button"
                  accessibilityLabel={`${t("chat.meshPayUseWallet")} ${choice.label}`}
                >
                  <Text style={styles.walletPickLabel}>{choice.label}</Text>
                </Pressable>
              ))}
              <Pressable
                onPress={() => {
                  setWalletChoices(null);
                  setPendingPayRow(null);
                }}
              >
                <Text style={styles.walletPickCancel}>{t("chat.cancel")}</Text>
              </Pressable>
            </View>
          </View>
        </Modal>
        <ChatImagePreview
          visible={!!preview}
          uri={preview?.uri ?? null}
          saving={previewSaving}
          onClose={() => setPreview(null)}
          onSave={() => {
            void (async () => {
              if (!preview) {
                logPreviewSaveSkip("no_preview");
                return;
              }
              if (!preview.path) {
                logPreviewSaveSkip("missing");
                return;
              }
              if (!previewSaveKeepsRoute(previewRouteKeyRef.current, route.key)) {
                logPreviewSaveSkip("route_changed");
                return;
              }
              if (previewSaveBusyRef.current) {
                logPreviewSaveSkip("busy");
                return;
              }
              previewSaveBusyRef.current = true;
              setPreviewSaving(true);
              try {
                if (!(await ensureGallerySavePermission())) {
                  logPreviewSaveSkip("permission");
                  return;
                }
                await saveImageToGallery(preview.path, preview.mime, "");
                Alert.alert(t("chat.imageSaved"));
              } catch {
                Alert.alert(t("chat.imageSaveFailed"));
              } finally {
                previewSaveBusyRef.current = false;
                setPreviewSaving(false);
              }
            })();
          }}
        />
        <View style={styles.composerRow}>
          <Pressable
            onPress={openAttach}
            style={styles.attachBtn}
            accessibilityRole="button"
            accessibilityLabel={t("chat.meshDmAttach")}
          >
            <Text style={styles.attachText}>+</Text>
          </Pressable>
          <TextInput
            ref={composerRef}
            value={draft}
            onChangeText={(value) => {
              draftRef.current = value;
              setDraft(value);
            }}
            placeholder={t("chat.meshDmPlaceholder")}
            placeholderTextColor={colors.hint}
            style={styles.composer}
            multiline
          />
          <Pressable
            style={[styles.sendDraft, !draft.trim() && styles.sendDraftDisabled]}
            onPressIn={() => composerRef.current?.blur()}
            onPress={() => void onSend()}
            accessibilityRole="button"
            accessibilityLabel={t("chat.sendMessageA11y")}
          >
            <Text style={styles.sendDraftText}>↑</Text>
          </Pressable>
        </View>
      </KeyboardAvoidingView>
    </ScreenChrome>
  );
}

function FileRow({
  peerIdHex,
  item,
  onLongPress,
  onOpenPreview,
}: {
  peerIdHex: string;
  item: MeshDmDisplay;
  onLongPress?: () => void;
  onOpenPreview?: (uri: string, mime: string, path: string) => void;
}) {
  const { t } = useI18n();
  const [uri, setUri] = useState<string | null>(null);
  const [path, setPath] = useState<string | null>(null);
  const [mime, setMime] = useState("application/octet-stream");
  const [name, setName] = useState(item.body ?? "file");
  useEffect(() => {
    void readMeshMedia(peerIdHex, item.wire_id).then((row) => {
      if (!row) return;
      setName(row.file_name);
      setMime(row.mime);
      setPath(row.path);
      if (meshPreviewMimeAllowed(row.mime)) setUri(row.path.startsWith("file://") ? row.path : `file://${row.path}`);
    });
  }, [item.wire_id, peerIdHex]);
  const progress = useSyncExternalStore(
    (listener) => subscribeMeshFileProgress(peerIdHex, item.wire_id, listener),
    () => readMeshFileProgress(peerIdHex, item.wire_id),
  );
  const outgoing = item.direction === "out";
  const showRing =
    outgoing &&
    !item.delivered &&
    !item.read &&
    progress.phase !== "done" &&
    (item.status === "sending" ||
      item.status === "pending" ||
      item.status === "failed" ||
      progress.phase === "sending" ||
      progress.phase === "waiting" ||
      progress.phase === "failed");
  const failed = item.status === "failed" || progress.phase === "failed";
  const waiting = !failed && (progress.phase === "waiting" || (item.status === "pending" && progress.sawProgress));
  const percent = meshFileProgressPercent(progress);
  const ringLabel = failed
    ? t("chat.meshFileProgressFailedA11y", { percent })
    : waiting
      ? t("chat.meshFileProgressWaitingA11y", { percent })
      : t("chat.meshFileProgressA11y", { percent });
  return (
    <MeshFileBubble
      fileName={name}
      mime={mime}
      uri={uri}
      overlay={
        showRing ? (
          <MeshTransferRing
            percent={percent}
            indeterminate={!progress.sawProgress && !failed && !waiting}
            paused={waiting}
            failed={failed}
            label={ringLabel}
          />
        ) : null
      }
      onLongPress={onLongPress}
      onPress={() => {
        if (item.direction === "out" && item.status === "failed") {
          if (meshFileFailReasonTerminal(item.fail_reason)) return;
          void retryFailedMeshDmFile(peerIdHex, item.wire_id);
          return;
        }
        void (async () => {
          let nextPath = path;
          let nextMime = mime;
          let nextUri = uri;
          if (!nextPath || !nextUri) {
            const row = await readMeshMedia(peerIdHex, item.wire_id);
            if (!row) return;
            nextPath = row.path;
            nextMime = row.mime;
            nextUri = row.path.startsWith("file://") ? row.path : `file://${row.path}`;
            setName(row.file_name);
            setMime(row.mime);
            setPath(row.path);
            if (meshPreviewMimeAllowed(row.mime)) setUri(nextUri);
          }
          if (!nextPath || !nextUri) return;
          if (meshPreviewMimeAllowed(nextMime)) {
            onOpenPreview?.(nextUri, nextMime, nextPath);
            return;
          }
          try {
            const contentUri = await FileSystem.getContentUriAsync(nextUri);
            await Linking.openURL(contentUri);
          } catch {
            logMeshFileFail("open");
            Alert.alert(t("chat.meshFileOpenFailed"));
          }
        })();
      }}
    />
  );
}

function formatTime(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString(undefined, {
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function safeNpub(npubHex: string): string {
  try {
    return npubEncode(npubHex);
  } catch {
    return npubHex;
  }
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    marginBottom: 12,
  },
  avatar: {
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: "center",
    justifyContent: "center",
  },
  avatarText: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 13,
    color: colors.fg,
  },
  headerMeta: { flex: 1, minWidth: 0 },
  headerName: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 16,
    color: colors.fg,
  },
  headerSub: {
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 11,
    color: colors.hint,
    marginTop: 2,
  },
  editLink: {
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 12,
    color: colors.caption,
  },
  overflow: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 22,
    color: colors.fg,
    paddingHorizontal: 4,
  },
  thread: { flex: 1 },
  threadContent: {
    paddingVertical: 8,
    paddingBottom: 24,
  },
  warn: { color: "#f5c542", fontFamily: fonts.regular, fontSize: 13, marginBottom: 8 },
  bubbleWrap: { marginVertical: 4 },
  outWrap: { alignSelf: "flex-end" },
  inWrap: { alignSelf: "flex-start" },
  receipt: {
    marginTop: 4,
    fontFamily: fonts.regular,
    fontSize: 10,
    color: colors.hint,
    textAlign: "right",
  },
  retryBanner: { gap: 8, marginBottom: 8 },
  actionBar: {
    flexDirection: "row",
    gap: 10,
    marginBottom: 10,
  },
  actionBtn: {
    flex: 1,
    marginTop: 0,
    paddingVertical: 14,
  },
  actionBtnText: {
    fontFamily: fonts.bold,
    fontSize: 14,
    color: colors.fg,
  },
  composerRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 8,
  },
  attachBtn: {
    width: 44,
    height: 44,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: "center",
    justifyContent: "center",
  },
  attachText: {
    fontFamily: fonts.bold,
    fontSize: 22,
    color: colors.fg,
  },
  composer: {
    flex: 1,
    minHeight: 44,
    maxHeight: 120,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    color: colors.fg,
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 13,
    backgroundColor: "#111",
  },
  sendDraft: {
    width: 44,
    height: 44,
    borderRadius: 10,
    backgroundColor: colors.fg,
    alignItems: "center",
    justifyContent: "center",
  },
  sendDraftDisabled: { opacity: 0.35 },
  sendDraftText: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 18,
    color: colors.onPrimary,
  },
  walletPickScrim: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.55)",
    justifyContent: "center",
    paddingHorizontal: 24,
  },
  walletPick: {
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: "#111",
  },
  walletPickTitle: {
    fontFamily: fonts.bold,
    fontSize: 13,
    color: colors.fg,
    marginBottom: 8,
  },
  walletPickRow: {
    paddingVertical: 8,
  },
  walletPickLabel: {
    fontFamily: fonts.regular,
    fontSize: 13,
    color: colors.fg,
  },
  walletPickCancel: {
    marginTop: 6,
    fontFamily: fonts.regular,
    fontSize: 12,
    color: colors.hint,
  },
});
