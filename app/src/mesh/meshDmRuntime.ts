/** Mesh DM event ingest, receipts, pending flush, and opaque notifications. */

import { AppState } from "react-native";
import { t } from "../i18n/i18n";
import { isNostrPeerBlocked } from "../chat/chatBlockRead";
import { meshEventEmitter, meshNativeModule } from "./meshNative";
import { meshLockLatch, subscribeMeshLockUnlock } from "./meshLockLatch";
import { isMeshPeerBlocked } from "./meshStore";
import {
  bumpMeshDmUnread,
  clearMeshDmUnread,
  insertMeshDmMessage,
  insertMeshDmReceipt,
  hasPlain22Consent,
  insertMeshMedia,
  listMeshDmMessages,
  listMeshNpubLinks,
  listPendingOutboundMeshDm,
  markOutboundMeshDmPending,
  readMeshMedia,
  meshDmBaseId,
  meshDmPartIndex,
  updateMeshDmMessage,
} from "./meshDmStore";
import { copyInboundMeshFile, deleteInboundCacheFile, deleteMeshMediaFile } from "./meshMediaStore";
import { meshMessageIdOk, meshPeerIdOk, sanitizeChatFileName, sanitizeChatMime } from "./meshFileSanitize";

type DmListener = () => void;

const listeners = new Set<DmListener>();
const sessionUp = new Map<string, boolean>();
let started = false;
let focusedPeerId: string | null = null;
let openHandler: ((peerIdHex: string) => void) | null = null;
let lastSaveError: string | null = null;

function notify(): void {
  for (const cb of listeners) cb();
}

export function subscribeMeshDm(cb: DmListener): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function setMeshDmThreadFocus(peerIdHex: string | null): void {
  focusedPeerId = peerIdHex;
}

export function meshDmSessionUp(peerIdHex: string): boolean {
  return sessionUp.get(peerIdHex.trim().toLowerCase()) === true;
}

export function meshDmLastSaveError(): string | null {
  return lastSaveError;
}

export function setMeshDmOpenHandler(handler: ((peerIdHex: string) => void) | null): void {
  openHandler = handler;
}

export async function consumePendingMeshDmOpen(): Promise<void> {
  const mod = meshNativeModule();
  if (!mod?.consumeMeshDmPeer) return;
  try {
    const peer = await mod.consumeMeshDmPeer();
    if (peer && meshPeerIdOk(peer) && openHandler) openHandler(peer.toLowerCase());
  } catch {
    /* tap path is best effort */
  }
}

async function peerBlocked(peerIdHex: string): Promise<boolean> {
  if (await isMeshPeerBlocked(peerIdHex)) return true;
  const links = await listMeshNpubLinks();
  const link = links.find((row) => row.peer_id_hex.toLowerCase() === peerIdHex.toLowerCase());
  if (link && isNostrPeerBlocked(link.npub_hex)) return true;
  return false;
}

async function maybeNotify(peerIdHex: string): Promise<void> {
  if (await peerBlocked(peerIdHex)) return;
  const focused =
    focusedPeerId === peerIdHex && meshLockLatch.isUnlocked() && AppState.currentState !== "background";
  if (focused) return;
  const mod = meshNativeModule();
  if (!mod?.showMeshNotification) return;
  try {
    await mod.showMeshNotification(t("chat.meshNotifyTitle"), t("chat.meshNotifyBody"), peerIdHex);
  } catch {
    /* opaque notify is best effort */
  }
}

async function sendDeliveredIfAllowed(peerIdHex: string, messageId: string): Promise<void> {
  if (await peerBlocked(peerIdHex)) return;
  const mod = meshNativeModule();
  if (!mod?.sendDelivered) return;
  try {
    await mod.sendDelivered(peerIdHex, messageId);
  } catch {
    /* receipt send is best effort after persist */
  }
}

export async function sendMeshReadIfAllowed(peerIdHex: string, messageId: string): Promise<void> {
  if (!meshLockLatch.isUnlocked()) return;
  if (focusedPeerId !== peerIdHex) return;
  if (!meshMessageIdOk(messageId)) return;
  if (await peerBlocked(peerIdHex)) return;
  const mod = meshNativeModule();
  if (!mod?.sendRead) return;
  try {
    await mod.sendRead(peerIdHex, messageId);
  } catch {
    /* read receipt is best effort */
  }
}

export async function sendFocusedMeshDmReads(): Promise<void> {
  const peerIdHex = focusedPeerId;
  if (!peerIdHex || !meshLockLatch.isUnlocked()) return;
  const rows = await listMeshDmMessages(peerIdHex);
  for (const row of rows) {
    if (row.direction === "in") await sendMeshReadIfAllowed(peerIdHex, row.wire_id);
  }
  await clearMeshDmUnread(peerIdHex);
  notify();
}

async function discardInboundCache(path: string | undefined): Promise<void> {
  if (!path) return;
  try {
    await deleteInboundCacheFile(path);
  } catch {
    /* cache cleanup is best effort after a jail check */
  }
}

async function handleInboundDm(ev: {
  peerIdHex?: string;
  messageId?: string;
  text?: string;
  timestampMs?: number;
}): Promise<void> {
  const peerIdHex = (ev.peerIdHex ?? "").trim().toLowerCase();
  const messageId = ev.messageId ?? "";
  if (!meshPeerIdOk(peerIdHex) || !meshMessageIdOk(messageId) || typeof ev.text !== "string") return;
  if (await peerBlocked(peerIdHex)) return;
  try {
    const inserted = await insertMeshDmMessage({
      id: `${peerIdHex}:${messageId}`,
      peer_id_hex: peerIdHex,
      wire_id: messageId,
      base_id: meshDmBaseId(messageId),
      part_index: meshDmPartIndex(messageId),
      kind: "text",
      direction: "in",
      body: ev.text,
      status: "received",
      timestamp_ms: ev.timestampMs ?? Date.now(),
      request_id: null,
      payment_id: null,
      amount_sats: null,
      asset: null,
      pay_to_json: null,
      rail: null,
    });
    if (!inserted) return;
    const { classifyInboundMeshDmText } = await import("../screens/meshDmIngest");
    await classifyInboundMeshDmText(peerIdHex, messageId, ev.text);
    await bumpMeshDmUnread(peerIdHex);
    await sendDeliveredIfAllowed(peerIdHex, messageId);
    if (focusedPeerId === peerIdHex && meshLockLatch.isUnlocked()) {
      await sendMeshReadIfAllowed(peerIdHex, messageId);
      await clearMeshDmUnread(peerIdHex);
    } else {
      await maybeNotify(peerIdHex);
    }
    lastSaveError = null;
  } catch {
    lastSaveError = "save";
  }
  notify();
}

async function handleInboundFile(ev: {
  peerIdHex?: string;
  messageId?: string;
  path?: string;
  fileName?: string;
  mime?: string;
  size?: number;
  sha256Hex?: string;
}): Promise<void> {
  const peerIdHex = (ev.peerIdHex ?? "").trim().toLowerCase();
  const messageId = ev.messageId ?? "";
  if (!meshPeerIdOk(peerIdHex) || !meshMessageIdOk(messageId) || !ev.path) {
    await discardInboundCache(ev.path);
    return;
  }
  if (await peerBlocked(peerIdHex)) {
    await discardInboundCache(ev.path);
    return;
  }
  let destPath: string | null = null;
  try {
    const copied = await copyInboundMeshFile({
      cachePath: ev.path,
      peerIdHex,
      messageId,
      fileName: ev.fileName ?? "file.bin",
      mime: ev.mime ?? "application/octet-stream",
    });
    destPath = copied.path;
    const inserted = await insertMeshDmMessage({
      id: `${peerIdHex}:${messageId}`,
      peer_id_hex: peerIdHex,
      wire_id: messageId,
      base_id: messageId,
      part_index: 1,
      kind: "file",
      direction: "in",
      body: copied.fileName,
      status: "received",
      timestamp_ms: Date.now(),
      request_id: null,
      payment_id: null,
      amount_sats: null,
      asset: null,
      pay_to_json: null,
      rail: null,
    });
    if (!inserted) {
      await deleteMeshMediaFile(copied.path);
      destPath = null;
      await discardInboundCache(ev.path);
      return;
    }
    try {
      await insertMeshMedia({
        message_id: messageId,
        peer_id_hex: peerIdHex,
        path: copied.path,
        file_name: sanitizeChatFileName(copied.fileName),
        mime: sanitizeChatMime(copied.mime),
        size: typeof ev.size === "number" ? ev.size : 0,
        sha256_hex: ev.sha256Hex ?? null,
        direction: "in",
      });
    } catch (error) {
      await deleteMeshMediaFile(copied.path);
      destPath = null;
      throw error;
    }
    destPath = null;
    await bumpMeshDmUnread(peerIdHex);
    await sendDeliveredIfAllowed(peerIdHex, messageId);
    if (focusedPeerId === peerIdHex && meshLockLatch.isUnlocked()) {
      await sendMeshReadIfAllowed(peerIdHex, messageId);
      await clearMeshDmUnread(peerIdHex);
    } else {
      await maybeNotify(peerIdHex);
    }
    lastSaveError = null;
  } catch {
    if (destPath) {
      try {
        await deleteMeshMediaFile(destPath);
      } catch {
        /* uncommitted dest cleanup */
      }
    }
    await discardInboundCache(ev.path);
    lastSaveError = "save";
  }
  notify();
}

export async function flushPendingMeshDm(livePeerIds: readonly string[]): Promise<void> {
  const live = new Set(livePeerIds.map((id) => id.toLowerCase()));
  const pending = await listPendingOutboundMeshDm();
  const mod = meshNativeModule();
  if (!mod?.sendPrivateText && !mod?.sendPrivateFile) return;
  for (const row of pending) {
    if (!live.has(row.peer_id_hex)) continue;
    if (row.status === "sent") continue;
    if (row.kind === "file") {
      if (!mod?.sendPrivateFile) continue;
      const media = await readMeshMedia(row.peer_id_hex, row.wire_id);
      if (!media) continue;
      try {
        await updateMeshDmMessage(row.id, { status: "sending" });
        const consent = await hasPlain22Consent(row.peer_id_hex);
        await mod.sendPrivateFile(
          row.peer_id_hex,
          row.wire_id,
          media.path,
          media.file_name,
          media.mime,
          consent,
        );
      } catch {
        await updateMeshDmMessage(row.id, { status: "pending" });
      }
      continue;
    }
    if (row.kind !== "text" && row.kind !== "pay") continue;
    if (!mod?.sendPrivateText) continue;
    try {
      const result = await mod.sendPrivateText(row.peer_id_hex, row.wire_id, row.body ?? "");
      await updateMeshDmMessage(row.id, { status: result.status === "sent" ? "sent" : "pending" });
    } catch {
      await updateMeshDmMessage(row.id, { status: "pending" });
    }
  }
  notify();
}

export async function markMeshDmPendingOnPause(): Promise<void> {
  await markOutboundMeshDmPending();
  notify();
}

export function startMeshDmRuntime(): void {
  if (started) return;
  started = true;
  const emitter = meshEventEmitter();
  if (!emitter) return;
  emitter.addListener("BasicBitchatMesh_onDm", (ev: {
    peerIdHex?: string;
    messageId?: string;
    text?: string;
    timestampMs?: number;
  }) => {
    void handleInboundDm(ev);
  });
  emitter.addListener("BasicBitchatMesh_onFile", (ev: {
    peerIdHex?: string;
    messageId?: string;
    path?: string;
    fileName?: string;
    mime?: string;
    size?: number;
    sha256Hex?: string;
  }) => {
    void handleInboundFile(ev);
  });
  emitter.addListener("BasicBitchatMesh_onReceipt", (ev: {
    peerIdHex?: string;
    messageId?: string;
    kind?: string;
  }) => {
    const peer = (ev.peerIdHex ?? "").trim().toLowerCase();
    if (!meshPeerIdOk(peer) || !ev.messageId || !meshMessageIdOk(ev.messageId) || !ev.kind) return;
    void insertMeshDmReceipt(peer, ev.messageId, ev.kind, Date.now()).then(notify);
  });
  emitter.addListener("BasicBitchatMesh_onSession", (ev: { peerIdHex?: string; up?: boolean; type?: string }) => {
    const peer = (ev.peerIdHex ?? "").trim().toLowerCase();
    if (!meshPeerIdOk(peer)) return;
    if (ev.type === "handshakeDrop" || ev.up !== true) sessionUp.set(peer, false);
    else sessionUp.set(peer, true);
    notify();
  });
  emitter.addListener("BasicBitchatMesh_onTransfer", (ev: {
    transferId?: string;
    peerIdHex?: string;
    status?: string;
    messageId?: string;
  }) => {
    void (async () => {
      if (ev.status === "NEED_PLAINTEXT_CONSENT" && ev.transferId) {
        const { noteMeshPlaintextConsent } = await import("../screens/meshDmConsent");
        noteMeshPlaintextConsent(ev.transferId, ev.peerIdHex ?? "", ev.messageId ?? "");
      }
      if (ev.messageId && ev.peerIdHex && (ev.status === "sent" || ev.status === "failed")) {
        try {
          await updateMeshDmMessage(`${ev.peerIdHex}:${ev.messageId}`, {
            status: ev.status === "sent" ? "sent" : "pending",
          });
        } catch {
          /* row may use a different id */
        }
      }
      notify();
    })();
  });
  AppState.addEventListener("change", (next) => {
    if (next === "active") void consumePendingMeshDmOpen();
  });
  subscribeMeshLockUnlock(() => {
    void sendFocusedMeshDmReads();
  });
  void consumePendingMeshDmOpen();
}
