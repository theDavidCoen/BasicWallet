/**
 * Inbound file row. Image preview only for safe image MIME types.
 * Audio is a file row with no playback control.
 */

import { useMemo, useRef, useState } from "react";
import { Image, Pressable, StyleSheet, Text, View } from "react-native";
import { colors } from "../../theme/colors";
import { useI18n } from "../../i18n";
import type { ChatFileStatus } from "../../chat/types";
import { getChatAttachment } from "../../chat/chatAttachmentStore";
import { downloadRemoteMedia } from "../../chat/chatRemoteMedia";
import { replaceChatAttachmentBytes } from "../../chat/chatAttachmentStore";
import { updateChatMessage, getChatThread, getChatMessage } from "../../chat/chatStore";
import { getContact } from "../../contacts/contactStore";
import { isChatInvitePending } from "../../chat/contactPeer";
import type { RemoteMediaMarker } from "../../chat/chatMediaMarker";
import { ChatImagePreview } from "./ChatImagePreview";
import { Alert } from "../../ui/basicAlert";
import {
  bytesToBase64 as galleryBytesToBase64,
  deleteNostrGalleryTemp,
  writeNostrGalleryTemp,
} from "../../media/nostrGalleryTemp";
import { ensureGallerySavePermission } from "../../media/galleryPermission";
import { logGallerySaveFail } from "../../media/gallerySaveLog";
import { saveImageToGallery } from "../../media/saveImageToGallery";

const IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += B64[(triple >> 18) & 63];
    out += B64[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? B64[(triple >> 6) & 63] : "=";
    out += i + 2 < bytes.length ? B64[triple & 63] : "=";
  }
  return out;
}

function parsePendingMarker(bytes: Uint8Array): RemoteMediaMarker | null {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
      v?: number;
      u?: string;
      k?: number[];
      h?: string;
      p?: string;
      m?: string;
      n?: string;
      s?: number;
    };
    if (parsed.v !== 1 || !parsed.u || !Array.isArray(parsed.k) || parsed.k.length !== 32) {
      return null;
    }
    if (!parsed.h || !parsed.p || !parsed.m || !parsed.n || typeof parsed.s !== "number") {
      return null;
    }
    return {
      v: 1,
      u: parsed.u,
      k: Uint8Array.from(parsed.k),
      h: parsed.h,
      p: parsed.p,
      m: parsed.m,
      n: parsed.n,
      s: parsed.s,
    };
  } catch {
    return null;
  }
}

export function ChatFileBubble({
  contactId,
  messageId,
  fileName,
  mimeType,
  fileSize,
  fileStatus,
  attachmentId,
  outgoing,
  timeLabel,
  onLongPress,
}: {
  contactId: string;
  messageId: string;
  fileName: string | null;
  mimeType: string | null;
  fileSize: number | null;
  fileStatus: ChatFileStatus | null;
  attachmentId: string | null;
  outgoing: boolean;
  timeLabel?: string;
  onLongPress?: () => void;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [localStatus, setLocalStatus] = useState(fileStatus);
  const [tooLarge, setTooLarge] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewFullUri, setPreviewFullUri] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const tempHeldRef = useRef(false);
  const name = fileName?.trim() || t("chat.fileFallbackName");
  const mime = mimeType ?? "application/octet-stream";
  const sizeLabel =
    fileSize != null && fileSize > 0 ? `${Math.max(1, Math.round(fileSize / 1024))} KB` : "";

  const previewUri = useMemo(() => {
    if (localStatus !== "ready" || !attachmentId) return null;
    if (!IMAGE_MIME.has(mime)) return null;
    if ((fileSize ?? 0) > MAX_PREVIEW_BYTES) return null;
    const att = getChatAttachment(attachmentId);
    if (!att || att.bytes.length === 0 || att.bytes.length > MAX_PREVIEW_BYTES) return null;
    return `data:${mime};base64,${bytesToBase64(att.bytes)}`;
  }, [attachmentId, fileSize, localStatus, mime]);

  async function closePreview() {
    setPreviewOpen(false);
    setPreviewFullUri(null);
    if (tempHeldRef.current && attachmentId) {
      tempHeldRef.current = false;
      await deleteNostrGalleryTemp(attachmentId, mime);
    }
  }

  async function openReadyPreview() {
    if (!attachmentId || !IMAGE_MIME.has(mime)) return;
    const att = getChatAttachment(attachmentId);
    if (!att || att.bytes.length === 0) return;
    const overCap =
      att.bytes.length > MAX_PREVIEW_BYTES || (fileSize ?? 0) > MAX_PREVIEW_BYTES;
    if (overCap) {
      const uri = await writeNostrGalleryTemp(attachmentId, mime, att.bytes);
      tempHeldRef.current = true;
      setPreviewFullUri(uri.startsWith("file://") ? uri : `file://${uri}`);
    } else {
      setPreviewFullUri(`data:${mime};base64,${galleryBytesToBase64(att.bytes)}`);
    }
    setPreviewOpen(true);
  }

  async function onSavePreview() {
    if (!attachmentId || saving) return;
    const att = getChatAttachment(attachmentId);
    if (!att || att.bytes.length === 0) {
      logGallerySaveFail(new Error("missing"));
      Alert.alert(t("chat.imageSaveFailed"));
      return;
    }
    setSaving(true);
    try {
      if (!(await ensureGallerySavePermission())) return;
      const uri = await writeNostrGalleryTemp(attachmentId, mime, att.bytes);
      tempHeldRef.current = true;
      await saveImageToGallery(uri, mime, attachmentId);
    } catch (error) {
      logGallerySaveFail(error);
      Alert.alert(t("chat.imageSaveFailed"));
    } finally {
      await deleteNostrGalleryTemp(attachmentId, mime);
      tempHeldRef.current = false;
      setSaving(false);
    }
  }

  async function onTap() {
    if (busy) return;
    if (localStatus === "ready") {
      if (IMAGE_MIME.has(mime)) await openReadyPreview();
      return;
    }
    const thread = getChatThread(contactId);
    const format = thread?.peerFormat ?? "unknown";
    const contact = getContact(contactId);
    if (format !== "basic_json" && format !== "bitchat1") return;
    if (contact && isChatInvitePending(contact)) return;
    if (!attachmentId) return;
    const att = getChatAttachment(attachmentId);
    if (!att) return;
    const marker = parsePendingMarker(att.bytes);
    if (!getChatMessage(messageId)) return;
    if (!marker) {
      if (!getChatMessage(messageId)) return;
      updateChatMessage(messageId, { fileStatus: "failed" });
      setLocalStatus("failed");
      return;
    }
    if (marker.s > MAX_PREVIEW_BYTES) {
      if (!getChatMessage(messageId)) return;
      updateChatMessage(messageId, { fileStatus: "failed" });
      setLocalStatus("failed");
      setTooLarge(true);
      return;
    }
    setBusy(true);
    try {
      const plain = await downloadRemoteMedia(marker);
      if (!getChatMessage(messageId)) return;
      if (!plain) {
        updateChatMessage(messageId, { fileStatus: "failed" });
        setLocalStatus("failed");
        return;
      }
      if (!getChatMessage(messageId)) return;
      replaceChatAttachmentBytes(attachmentId, plain, marker.m);
      updateChatMessage(messageId, {
        fileStatus: "ready",
        fileSize: plain.length,
        mimeType: marker.m,
        fileName: marker.n,
      });
      setLocalStatus("ready");
    } catch {
      if (!getChatMessage(messageId)) return;
      updateChatMessage(messageId, { fileStatus: "failed" });
      setLocalStatus("failed");
    } finally {
      setBusy(false);
    }
  }

  const statusLine =
    localStatus === "pending"
      ? t("chat.fileTapToDownload")
      : localStatus === "failed"
        ? tooLarge
          ? t("chat.fileTooLarge")
          : t("chat.fileDownloadFailed")
        : localStatus === "ready"
          ? t("chat.fileSavedInChat")
          : "";

  return (
    <>
      <Pressable
        onPress={() => void onTap()}
        onLongPress={onLongPress}
        delayLongPress={350}
        accessibilityRole="button"
        accessibilityLabel={name}
      >
        <View style={[styles.wrap, outgoing ? styles.out : styles.in]}>
          {IMAGE_MIME.has(mime) && localStatus === "ready" && (fileSize ?? 0) <= MAX_PREVIEW_BYTES ? (
            <View style={styles.preview}>
              {previewUri ? (
                <Image source={{ uri: previewUri }} style={styles.previewImage} resizeMode="cover" />
              ) : null}
            </View>
          ) : null}
          <Text style={[styles.name, outgoing ? styles.nameOut : styles.nameIn]}>{name}</Text>
          <Text style={[styles.meta, outgoing && styles.metaOut]}>
            {[mime, sizeLabel].filter(Boolean).join(" · ")}
          </Text>
          {statusLine ? (
            <Text style={[styles.meta, outgoing && styles.metaOut]}>{statusLine}</Text>
          ) : null}
          {timeLabel ? (
            <Text style={[styles.meta, outgoing && styles.metaOut]}>{timeLabel}</Text>
          ) : null}
        </View>
      </Pressable>
      <ChatImagePreview
        visible={previewOpen}
        uri={previewFullUri}
        saving={saving}
        onClose={() => void closePreview()}
        onSave={() => void onSavePreview()}
      />
    </>
  );
}

const styles = StyleSheet.create({
  wrap: {
    maxWidth: "88%",
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    marginVertical: 4,
  },
  out: {
    alignSelf: "flex-end",
    backgroundColor: colors.fg,
  },
  in: {
    alignSelf: "flex-start",
    backgroundColor: "#0D0D0D",
    borderWidth: 1,
    borderColor: "#333",
  },
  preview: {
    width: 180,
    height: 180,
    borderRadius: 8,
    marginBottom: 8,
    overflow: "hidden",
    backgroundColor: "#0a0a0a",
  },
  previewImage: {
    width: 180,
    height: 180,
  },
  name: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 13,
  },
  nameOut: { color: "#000" },
  nameIn: { color: colors.fg },
  meta: {
    marginTop: 4,
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 10,
    color: colors.hint,
  },
  metaOut: { color: "#666" },
});
