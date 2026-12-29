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
  hasMeshDmMessage,
  hasPlain22Consent,
  insertMeshMedia,
  listMeshDmMessages,
  listMeshNpubLinks,
  listRetryableOutboundMeshDm,
  markOutboundMeshDmPending,
  readMeshMedia,
  meshDmBaseId,
  meshDmPartIndex,
  updateMeshDmMessage,
} from "./meshDmStore";
import { copyInboundMeshFile, deleteInboundCacheFile, deleteMeshMediaFile } from "./meshMediaStore";
import { meshMessageIdOk, meshPeerIdOk, sanitizeChatFileName, sanitizeChatMime } from "./meshFileSanitize";
import { logMeshFileFail } from "./meshFileLog";
import { applyMeshFileProgress } from "./meshFileProgress";
import {
  createMeshFileRetryRecord,
  meshFileRetryBegin,
  meshFileRetryCanStart,
  meshFileRetryDelayMs,
  meshFileRetryHoldExpired,
  meshFileRetryNoteTransfer,
  meshFileRetryOnFailure,
  meshFileRetryReset,
  type MeshFileRetryRecord,
} from "./meshFileRetry";

type DmListener = () => void;

const listeners = new Set<DmListener>();
const sessionUp = new Map<string, boolean>();
const dmRetry = new Map<string, { attempts: number; nextAt: number }>();
const fileTransfers = new Map<string, { peerIdHex: string; messageId: string }>();
const fileRetry = new Map<string, MeshFileRetryRecord>();
let fileRetryBusy = false;
let flushTail: Promise<void> = Promise.resolve();
export const MESH_DM_RETRY_MAX = 6;

function fileRetryRecord(rowId: string): MeshFileRetryRecord {
  return fileRetry.get(rowId) ?? createMeshFileRetryRecord();
}

function anyFileTransferInFlight(): boolean {
  for (const record of fileRetry.values()) {
    if (record.inFlight) return true;
  }
  return false;
}

export function markMeshFileSendStarted(peerIdHex: string, messageId: string): void {
  const peer = peerIdHex.trim().toLowerCase();
  if (!meshPeerIdOk(peer) || !meshMessageIdOk(messageId)) return;
  const rowId = `${peer}:${messageId}`;
  const current = fileRetryRecord(rowId);
  if (current.inFlight) return;
  fileRetry.set(rowId, meshFileRetryBegin(current.exhausted ? meshFileRetryReset() : current, Date.now()));
  applyMeshFileProgress(peer, messageId, { type: "start", now: Date.now() });
}

export function noteMeshFileTransfer(transferId: string, peerIdHex: string, messageId: string): void {
  const id = transferId.trim();
  const peer = peerIdHex.trim().toLowerCase();
  if (!id || !meshPeerIdOk(peer) || !meshMessageIdOk(messageId)) return;
  fileTransfers.set(id, { peerIdHex: peer, messageId });
  const rowId = `${peer}:${messageId}`;
  fileRetry.set(rowId, meshFileRetryNoteTransfer(fileRetryRecord(rowId), id));
}

export function noteMeshFileSendFailed(peerIdHex: string, messageId: string): boolean {
  const peer = peerIdHex.trim().toLowerCase();
  if (!meshPeerIdOk(peer) || !meshMessageIdOk(messageId)) return false;
  const rowId = `${peer}:${messageId}`;
  const current = fileRetryRecord(rowId);
  const transferId = current.transferId ?? `local:${rowId}:${current.attempts}`;
  const result = meshFileRetryOnFailure(current, transferId, Date.now(), Math.random());
  if (!result.accepted) return false;
  fileRetry.set(rowId, result.record);
  applyMeshFileProgress(peer, messageId, { type: result.record.exhausted ? "failed" : "waiting" });
  return result.record.exhausted;
}

function acceptMeshFileTransferFailure(transferId: string): {
  peerIdHex: string;
  messageId: string;
  exhausted: boolean;
} | null {
  const known = fileTransfers.get(transferId);
  if (!known) return null;
  const rowId = `${known.peerIdHex}:${known.messageId}`;
  const result = meshFileRetryOnFailure(fileRetryRecord(rowId), transferId, Date.now(), Math.random());
  if (!result.accepted) return null;
  fileRetry.set(rowId, result.record);
  applyMeshFileProgress(known.peerIdHex, known.messageId, {
    type: result.record.exhausted ? "failed" : "waiting",
  });
  if (result.log) logMeshFileFail("transfer");
  return { ...known, exhausted: result.record.exhausted };
}

export async function retryFailedMeshDmFile(peerIdHex: string, messageId: string): Promise<void> {
  const peer = peerIdHex.trim().toLowerCase();
  if (!meshPeerIdOk(peer) || !meshMessageIdOk(messageId)) return;
  const rowId = `${peer}:${messageId}`;
  fileRetry.set(rowId, meshFileRetryReset());
  applyMeshFileProgress(peer, messageId, { type: "start", now: Date.now() });
  await updateMeshDmMessage(rowId, { status: "pending" });
  notify();
  const live = sessionUp.get(peer) === false ? [] : [peer];
  if (live.length > 0) void flushPendingMeshDm(live);
}
let started = false;
let focusedPeerId: string | null = null;
let openHandler: ((peerIdHex: string) => void) | null = null;
let lastSaveError: string | null = null;

function notify(): void {
  for (const cb of listeners) cb();
}

export function notifyMeshDm(): void {
  notify();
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
    if (!inserted) {
      await sendDeliveredIfAllowed(peerIdHex, messageId);
      if (focusedPeerId === peerIdHex && meshLockLatch.isUnlocked()) {
        await sendMeshReadIfAllowed(peerIdHex, messageId);
      }
      return;
    }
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
  if (await hasMeshDmMessage(peerIdHex, messageId)) {
    await discardInboundCache(ev.path);
    await sendDeliveredIfAllowed(peerIdHex, messageId);
    if (focusedPeerId === peerIdHex && meshLockLatch.isUnlocked()) {
      await sendMeshReadIfAllowed(peerIdHex, messageId);
    }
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
      const owned = await readMeshMedia(peerIdHex, messageId);
      if (!owned || owned.path !== copied.path) {
        const stillOwned = await hasMeshDmMessage(peerIdHex, messageId);
        if (!stillOwned) await deleteMeshMediaFile(copied.path);
      }
      destPath = null;
      await discardInboundCache(ev.path);
      await sendDeliveredIfAllowed(peerIdHex, messageId);
      if (focusedPeerId === peerIdHex && meshLockLatch.isUnlocked()) {
        await sendMeshReadIfAllowed(peerIdHex, messageId);
      }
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
        const owned = await readMeshMedia(peerIdHex, messageId);
        const stored = await hasMeshDmMessage(peerIdHex, messageId);
        if (!stored && (!owned || owned.path !== destPath)) {
          await deleteMeshMediaFile(destPath);
        }
      } catch {
        /* uncommitted dest cleanup */
      }
    }
    await discardInboundCache(ev.path);
    lastSaveError = "save";
    logMeshFileFail("persist");
  }
  notify();
}

function retryBackoffMs(attempts: number): number {
  return Math.min(16_000, 2_000 * 2 ** Math.min(attempts, 3));
}

export function flushPendingMeshDm(livePeerIds: readonly string[]): Promise<void> {
  const run = flushTail.then(() => flushPendingMeshDmNow(livePeerIds));
  flushTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function peerReadyForFileRetry(peerIdHex: string, live: Set<string>): boolean {
  if (!live.has(peerIdHex)) return false;
  return sessionUp.get(peerIdHex) !== false;
}

async function flushPendingMeshDmNow(livePeerIds: readonly string[]): Promise<void> {
  const live = new Set(livePeerIds.map((id) => id.toLowerCase()));
  const pending = await listRetryableOutboundMeshDm();
  const mod = meshNativeModule();
  if (!mod?.sendPrivateText && !mod?.sendPrivateFile) return;
  const now = Date.now();
  for (const row of pending) {
    if (!live.has(row.peer_id_hex)) continue;
    if (row.kind === "file") continue;
    if (row.kind !== "text" && row.kind !== "pay") continue;
    if (!mod?.sendPrivateText) continue;
    if (row.status === "sent") {
      const state = dmRetry.get(row.id) ?? { attempts: 0, nextAt: 0 };
      if (state.attempts >= MESH_DM_RETRY_MAX) {
        await updateMeshDmMessage(row.id, { status: "failed" });
        dmRetry.delete(row.id);
        try {
          await mod.resetPeerSession?.(row.peer_id_hex);
        } catch {
          /* session reset is best effort after retries exhaust */
        }
        sessionUp.set(row.peer_id_hex, false);
        continue;
      }
      if (now < state.nextAt) continue;
      dmRetry.set(row.id, {
        attempts: state.attempts + 1,
        nextAt: now + retryBackoffMs(state.attempts + 1),
      });
    }
    try {
      const expectedPartCount =
        row.status === "sent" && row.split_part_count && row.split_part_count > 0
          ? row.split_part_count
          : 0;
      const result = await mod.sendPrivateText(
        row.peer_id_hex,
        row.wire_id,
        row.body ?? "",
        expectedPartCount,
      );
      await updateMeshDmMessage(row.id, { status: result.status === "sent" ? "sent" : "pending" });
    } catch {
      await updateMeshDmMessage(row.id, { status: "pending" });
    }
  }
  if (mod?.sendPrivateFile) {
    for (const [rowId, record] of fileRetry) {
      if (!meshFileRetryHoldExpired(record, now)) continue;
      const holdId = record.transferId ?? `hold:${rowId}:${record.startedAt}`;
      const expired = meshFileRetryOnFailure(record, holdId, now, Math.random());
      if (!expired.accepted) continue;
      fileRetry.set(rowId, expired.record);
      const splitAt = rowId.indexOf(":");
      if (splitAt > 0) {
        applyMeshFileProgress(rowId.slice(0, splitAt), rowId.slice(splitAt + 1), {
          type: expired.record.exhausted ? "failed" : "waiting",
        });
      }
      if (expired.log) logMeshFileFail("transfer");
      await updateMeshDmMessage(rowId, { status: expired.record.exhausted ? "failed" : "pending" });
      if (expired.record.exhausted) logMeshFileFail("retry_exhausted");
    }
  }
  if (mod?.sendPrivateFile && !fileRetryBusy && !anyFileTransferInFlight()) {
    for (const row of pending) {
      if (row.kind !== "file") continue;
      if (row.status !== "pending" && row.status !== "sending" && row.status !== "sent") continue;
      if (!peerReadyForFileRetry(row.peer_id_hex, live)) continue;
      const record = fileRetryRecord(row.id);
      if (record.exhausted) {
        await updateMeshDmMessage(row.id, { status: "failed" });
        continue;
      }
      if (record.attempts === 0 && row.status !== "pending" && record.nextAt === 0) {
        fileRetry.set(row.id, {
          ...record,
          nextAt: now + meshFileRetryDelayMs(0, Math.random()),
        });
        continue;
      }
      const gate = meshFileRetryCanStart(record, now, true);
      if (!gate.ok) continue;
      const media = await readMeshMedia(row.peer_id_hex, row.wire_id);
      if (!media) {
        logMeshFileFail("missing_media");
        continue;
      }
      fileRetryBusy = true;
      fileRetry.set(row.id, meshFileRetryBegin(record, now));
      applyMeshFileProgress(row.peer_id_hex, row.wire_id, { type: "start", now });
      try {
        await updateMeshDmMessage(row.id, { status: "sending" });
        const consent = await hasPlain22Consent(row.peer_id_hex);
        const result = await mod.sendPrivateFile(
          row.peer_id_hex,
          row.wire_id,
          media.path,
          media.file_name,
          media.mime,
          consent,
        );
        if (result.transferId) noteMeshFileTransfer(result.transferId, row.peer_id_hex, row.wire_id);
      } catch {
        const exhausted = noteMeshFileSendFailed(row.peer_id_hex, row.wire_id);
        await updateMeshDmMessage(row.id, { status: exhausted ? "failed" : "pending" });
        logMeshFileFail(exhausted ? "retry_exhausted" : "retry");
      } finally {
        fileRetryBusy = false;
      }
      break;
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
  emitter.addListener("BasicBitchatMesh_onMeshDmOpen", () => {
    void consumePendingMeshDmOpen();
  });
  emitter.addListener("BasicBitchatMesh_onDm", (ev: {
    peerIdHex?: string;
    messageId?: string;
    text?: string;
    timestampMs?: number;
  }) => {
    void handleInboundDm(ev);
  });
  emitter.addListener("BasicBitchatMesh_onDmEncoded", (ev: {
    peerIdHex?: string;
    messageId?: string;
    partCount?: number;
  }) => {
    const peer = (ev.peerIdHex ?? "").trim().toLowerCase();
    const messageId = ev.messageId ?? "";
    const partCount = typeof ev.partCount === "number" ? ev.partCount : 0;
    if (!meshPeerIdOk(peer) || !meshMessageIdOk(messageId) || partCount < 1) return;
    void (async () => {
      try {
        const rows = await listMeshDmMessages(peer);
        const row = rows.find((item) => item.wire_id === messageId && item.direction === "out");
        if (!row) return;
        await updateMeshDmMessage(row.id, {
          split_part_count: partCount,
          status: row.status === "pending" ? "sent" : row.status,
        });
        notify();
      } catch {
        /* encoding lock is best effort after native send */
      }
    })();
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
    const messageId = ev.messageId ?? "";
    if (!meshPeerIdOk(peer) || !meshMessageIdOk(messageId) || !ev.kind) return;
    void insertMeshDmReceipt(peer, messageId, ev.kind, Date.now()).then(() => {
      if (ev.kind === "delivered" || ev.kind === "read") {
        dmRetry.delete(`${peer}:${messageId}`);
        fileRetry.delete(`${peer}:${messageId}`);
        applyMeshFileProgress(peer, messageId, { type: "done" });
      }
      notify();
    });
  });
  emitter.addListener("BasicBitchatMesh_onSession", (ev: { peerIdHex?: string; up?: boolean; type?: string }) => {
    const peer = (ev.peerIdHex ?? "").trim().toLowerCase();
    if (!meshPeerIdOk(peer)) return;
    if (ev.type === "handshakeDrop" || ev.up !== true) {
      sessionUp.set(peer, false);
      const now = Date.now();
      for (const [rowId, record] of fileRetry) {
        if (!rowId.startsWith(`${peer}:`) || !record.inFlight) continue;
        const holdId = record.transferId ?? `hold:${rowId}:${record.startedAt}`;
        const failed = meshFileRetryOnFailure(record, holdId, now, Math.random());
        if (!failed.accepted) continue;
        fileRetry.set(rowId, failed.record);
        const splitAt = rowId.indexOf(":");
        if (splitAt > 0) {
          applyMeshFileProgress(rowId.slice(0, splitAt), rowId.slice(splitAt + 1), {
            type: failed.record.exhausted ? "failed" : "waiting",
          });
        }
        void updateMeshDmMessage(rowId, { status: failed.record.exhausted ? "failed" : "pending" }).catch(
          () => undefined,
        );
      }
    } else {
      sessionUp.set(peer, true);
      void flushPendingMeshDm([peer]);
    }
    notify();
  });
  emitter.addListener("BasicBitchatMesh_onTransferProgress", (ev: {
    transferId?: string;
    sent?: number;
    total?: number;
  }) => {
    const transferId = ev.transferId?.trim() ?? "";
    const known = transferId ? fileTransfers.get(transferId) : undefined;
    if (!known || typeof ev.sent !== "number" || typeof ev.total !== "number") return;
    const rowId = `${known.peerIdHex}:${known.messageId}`;
    if (fileRetryRecord(rowId).transferId !== transferId) return;
    applyMeshFileProgress(known.peerIdHex, known.messageId, {
      type: "progress",
      transferId,
      sent: ev.sent,
      total: ev.total,
      now: Date.now(),
    });
  });
  emitter.addListener("BasicBitchatMesh_onTransfer", (ev: {
    transferId?: string;
    peerIdHex?: string;
    status?: string;
    messageId?: string;
  }) => {
    if (ev.status === "failed") {
      const transferId = ev.transferId?.trim() ?? "";
      const failed = transferId ? acceptMeshFileTransferFailure(transferId) : null;
      if (!failed) return;
      void updateMeshDmMessage(`${failed.peerIdHex}:${failed.messageId}`, {
        status: failed.exhausted ? "failed" : "pending",
      })
        .catch(() => undefined)
        .then(() => notify());
      return;
    }
    void (async () => {
      if (ev.status === "NEED_PLAINTEXT_CONSENT" && ev.transferId) {
        const { noteMeshPlaintextConsent } = await import("../screens/meshDmConsent");
        noteMeshPlaintextConsent(ev.transferId, ev.peerIdHex ?? "", ev.messageId ?? "");
      }
      const known = ev.transferId ? fileTransfers.get(ev.transferId) : undefined;
      const peerIdHex = (ev.peerIdHex ?? known?.peerIdHex ?? "").trim().toLowerCase();
      const messageId = ev.messageId ?? known?.messageId ?? "";
      if (messageId && peerIdHex && ev.status === "sent") {
        try {
          await updateMeshDmMessage(`${peerIdHex}:${messageId}`, { status: "sent" });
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
