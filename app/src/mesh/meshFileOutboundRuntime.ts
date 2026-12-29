/** Production ports for the outbound mesh file queue. */

import { meshNativeModule } from "./meshNative";
import { classifyMeshFilePeer } from "./meshFilePeerClass";
import {
  hasMeshDmDelivered,
  hasPlain22Consent,
  insertMeshDmMessage,
  insertMeshMedia,
  listMeshDmMessages,
  readMeshMedia,
  updateMeshDmMessage,
} from "./meshDmStore";
import { deleteMeshSetting, readMeshSetting, writeMeshSetting } from "./meshStore";
import { copyPickerIntoMeshMedia, deleteMeshMediaFile } from "./meshMediaStore";
import type { MeshFileOutboundPorts, MeshFileRow } from "./meshFileOutbound";
import type { MeshFileRetryRecord } from "./meshFileRetry";

type RetryHooks = {
  retryRecord: (rowId: string) => MeshFileRetryRecord;
  setRetryRecord: (rowId: string, record: MeshFileRetryRecord) => void;
  clearRetry: (rowId: string) => void;
  markSendStarted: (peerIdHex: string, wireId: string) => void;
  noteTransfer: (transferId: string, peerIdHex: string, wireId: string) => void;
  notifyUi: () => void;
  peerReady: (peerIdHex: string) => boolean;
  readyLink: () => boolean;
  onTerminalNotice: (reason: string) => void;
  onCompressedNotice: () => void;
};

export function meshFileOutboundPorts(hooks: RetryHooks): MeshFileOutboundPorts {
  return {
    now: () => Date.now(),
    schedule: (delayMs, fn) => {
      setTimeout(fn, delayMs);
    },
    readSetting: readMeshSetting,
    writeSetting: writeMeshSetting,
    deleteSetting: deleteMeshSetting,
    getRow: async (peerIdHex, wireId) => {
      const rows = await listMeshDmMessages(peerIdHex);
      const row = rows.find((item) => item.wire_id === wireId && item.direction === "out");
      return row ? (row as MeshFileRow) : null;
    },
    listOutboundFiles: async (peerIdHex) => {
      const rows = await listMeshDmMessages(peerIdHex);
      return rows.filter((row) => row.direction === "out" && row.kind === "file") as MeshFileRow[];
    },
    insertFailedOrQueued: async (row) => {
      await insertMeshDmMessage({
        id: row.id,
        peer_id_hex: row.peer_id_hex,
        wire_id: row.wire_id,
        base_id: row.wire_id,
        part_index: 1,
        kind: "file",
        direction: "out",
        body: row.body,
        status: row.status,
        timestamp_ms: row.timestamp_ms,
        request_id: null,
        payment_id: null,
        amount_sats: null,
        asset: null,
        pay_to_json: null,
        rail: null,
        split_part_count: 1,
        fail_reason: row.fail_reason ?? null,
      });
    },
    updateRow: async (id, patch) => {
      await updateMeshDmMessage(id, patch);
    },
    readMedia: readMeshMedia,
    writeMedia: async (peerIdHex, wireId, media) => {
      await insertMeshMedia({
        message_id: wireId,
        peer_id_hex: peerIdHex,
        path: media.path,
        file_name: media.file_name,
        mime: media.mime,
        size: media.size,
        sha256_hex: null,
        direction: "out",
      });
    },
    hasDelivered: hasMeshDmDelivered,
    classifyBasic: async (peerIdHex) => classifyMeshFilePeer(peerIdHex) === "basic",
    plan: async (input) => {
      const mod = meshNativeModule();
      if (!mod?.planNoiseFileBudget) {
        return { fragments: 249, maxContentBytes: 0, emitMax: 248 };
      }
      return mod.planNoiseFileBudget(
        input.peerIdHex,
        input.messageId,
        input.fileName,
        input.mime,
        input.contentLen,
        input.basicPeer,
      );
    },
    compress: async (path, maxBytes) => {
      const mod = meshNativeModule();
      const out = await mod?.compressMeshImage?.(path, maxBytes);
      if (!out) throw new Error("compress failed");
      return out;
    },
    copyCompressed: async (input) => {
      const uri = input.sourcePath.startsWith("file://") ? input.sourcePath : `file://${input.sourcePath}`;
      const copied = await copyPickerIntoMeshMedia(uri, input.peerIdHex, input.wireId, input.fileName);
      return { path: copied.path, file_name: copied.fileName, mime: "image/jpeg", size: copied.size };
    },
    deletePath: deleteMeshMediaFile,
    sendPrivateFile: async (input) => {
      const mod = meshNativeModule();
      if (!mod?.sendPrivateFile) throw new Error("Mesh native module is unavailable.");
      return mod.sendPrivateFile(
        input.peerIdHex,
        input.messageId,
        input.path,
        input.fileName,
        input.mime,
        input.plaintextConsent,
        input.basicPeer,
      );
    },
    plaintextConsent: hasPlain22Consent,
    peerReady: hooks.peerReady,
    readyLink: hooks.readyLink,
    onTerminalNotice: hooks.onTerminalNotice,
    onCompressedNotice: hooks.onCompressedNotice,
    markSendStarted: hooks.markSendStarted,
    noteTransfer: hooks.noteTransfer,
    retryRecord: hooks.retryRecord,
    setRetryRecord: hooks.setRetryRecord,
    clearRetry: hooks.clearRetry,
    notifyUi: hooks.notifyUi,
  };
}
