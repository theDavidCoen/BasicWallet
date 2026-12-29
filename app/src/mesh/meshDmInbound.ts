/** Node-safe inbound DM and receipt apply. Runtime and headless checks share this path. */

import {
  meshFavoriteSystemBody,
  parseMeshFavoriteControl,
} from "./meshFavoriteControl";
import { bindMeshFileDeliveryReceipt, meshFileFailReasonTerminal } from "./meshFileReceiptBind";
import { meshMessageIdOk, meshPeerIdOk } from "./meshFileSanitize";

export type MeshInboundDmEvent = {
  peerIdHex?: string;
  messageId?: string;
  text?: string;
  timestampMs?: number;
};

export type MeshInboundReceiptEvent = {
  peerIdHex?: string;
  messageId?: string;
  kind?: string;
};

export type MeshInboundStore = {
  peerBlocked: (peerIdHex: string) => Promise<boolean>;
  hasMessage: (peerIdHex: string, messageId: string) => Promise<boolean>;
  insertMessage: (row: {
    id: string;
    peer_id_hex: string;
    wire_id: string;
    base_id: string;
    part_index: number;
    kind: string;
    direction: "in" | "out";
    body: string | null;
    status: string;
    timestamp_ms: number;
  }) => Promise<boolean>;
  classifyText: (peerIdHex: string, messageId: string, text: string) => Promise<void>;
  bumpUnread: (peerIdHex: string) => Promise<void>;
  clearUnread: (peerIdHex: string) => Promise<void>;
  sendDelivered: (peerIdHex: string, messageId: string) => Promise<void>;
  sendReadIfFocused: (peerIdHex: string, messageId: string) => Promise<void>;
  notifyUser: (peerIdHex: string) => Promise<void>;
  writeFavoritedUs: (peerIdHex: string, favorited: boolean, npubHex: string | null) => Promise<void>;
  focusedUnlocked: (peerIdHex: string) => boolean;
  notifyUi: () => void;
  setSaveError: (value: string | null) => void;
  listOutboundWireIds: (peerIdHex: string) => Promise<string[]>;
  readAwaitingWireId: (peerIdHex: string) => Promise<string | null>;
  readOutboundFile: (
    peerIdHex: string,
    wireId: string,
  ) => Promise<{
    direction: string;
    kind: string;
    status: string;
    fail_reason?: string | null;
  } | null>;
  readQueuedWireIds: (peerIdHex: string) => Promise<string[]>;
  hasDelivered: (peerIdHex: string, wireId: string) => Promise<boolean>;
  clearAwaitingWireId: (peerIdHex: string) => Promise<void>;
  insertReceipt: (peerIdHex: string, messageId: string, kind: string, atMs: number) => Promise<void>;
  onBoundDelivery: (peerIdHex: string, wireId: string) => Promise<void>;
  now: () => number;
};

function baseId(wireId: string): string {
  const hash = wireId.lastIndexOf("#");
  if (hash <= 0) return wireId;
  const suffix = wireId.slice(hash + 1);
  if (!/^\d+$/.test(suffix)) return wireId;
  return wireId.slice(0, hash);
}

function partIndex(wireId: string): number {
  const hash = wireId.lastIndexOf("#");
  if (hash <= 0) return 1;
  const suffix = wireId.slice(hash + 1);
  if (!/^\d+$/.test(suffix)) return 1;
  return Number(suffix);
}

export async function applyInboundMeshDm(ev: MeshInboundDmEvent, store: MeshInboundStore): Promise<void> {
  const peerIdHex = (ev.peerIdHex ?? "").trim().toLowerCase();
  const messageId = ev.messageId ?? "";
  if (!meshPeerIdOk(peerIdHex) || !meshMessageIdOk(messageId) || typeof ev.text !== "string") return;
  if (await store.peerBlocked(peerIdHex)) return;
  const favorite = parseMeshFavoriteControl(ev.text);
  try {
    if (favorite) {
      await store.sendDelivered(peerIdHex, messageId);
      const exists = await store.hasMessage(peerIdHex, messageId);
      if (!exists) {
        await store.insertMessage({
          id: `${peerIdHex}:${messageId}`,
          peer_id_hex: peerIdHex,
          wire_id: messageId,
          base_id: baseId(messageId),
          part_index: partIndex(messageId),
          kind: "system",
          direction: "in",
          body: meshFavoriteSystemBody(favorite.favorite),
          status: "received",
          timestamp_ms: ev.timestampMs ?? store.now(),
        });
        await store.writeFavoritedUs(peerIdHex, favorite.favorite, favorite.npubHex);
      }
      store.setSaveError(null);
      store.notifyUi();
      return;
    }
    const inserted = await store.insertMessage({
      id: `${peerIdHex}:${messageId}`,
      peer_id_hex: peerIdHex,
      wire_id: messageId,
      base_id: baseId(messageId),
      part_index: partIndex(messageId),
      kind: "text",
      direction: "in",
      body: ev.text,
      status: "received",
      timestamp_ms: ev.timestampMs ?? store.now(),
    });
    if (!inserted) {
      await store.sendDelivered(peerIdHex, messageId);
      if (store.focusedUnlocked(peerIdHex)) {
        await store.sendReadIfFocused(peerIdHex, messageId);
      }
      return;
    }
    await store.classifyText(peerIdHex, messageId, ev.text);
    await store.bumpUnread(peerIdHex);
    await store.sendDelivered(peerIdHex, messageId);
    if (store.focusedUnlocked(peerIdHex)) {
      await store.sendReadIfFocused(peerIdHex, messageId);
      await store.clearUnread(peerIdHex);
    } else {
      await store.notifyUser(peerIdHex);
    }
    store.setSaveError(null);
  } catch {
    store.setSaveError("save");
  }
  store.notifyUi();
}

async function liveAwaitingWireId(
  store: MeshInboundStore,
  peer: string,
  awaiting: string,
): Promise<string | null> {
  const row = await store.readOutboundFile(peer, awaiting);
  if (!row || row.direction !== "out" || row.kind !== "file") return null;
  if (row.status === "failed" || meshFileFailReasonTerminal(row.fail_reason)) return null;
  if (await store.hasDelivered(peer, awaiting)) return null;
  const queued = await store.readQueuedWireIds(peer);
  if (queued.includes(awaiting)) return null;
  if (row.status !== "pending" && row.status !== "sending" && row.status !== "sent") return null;
  return awaiting;
}

export async function applyMeshDmReceipt(
  ev: MeshInboundReceiptEvent,
  store: MeshInboundStore,
): Promise<void> {
  const peer = (ev.peerIdHex ?? "").trim().toLowerCase();
  const messageId = ev.messageId ?? "";
  if (!meshPeerIdOk(peer) || !meshMessageIdOk(messageId) || !ev.kind) return;
  const outbound = await store.listOutboundWireIds(peer);
  const matches = outbound.includes(messageId) || outbound.some((id) => messageId === id || messageId.startsWith(`${id}#`));
  const awaiting = await store.readAwaitingWireId(peer);
  const liveAwaiting = awaiting ? await liveAwaitingWireId(store, peer, awaiting) : null;
  if (awaiting && !liveAwaiting) await store.clearAwaitingWireId(peer);
  const decision = bindMeshFileDeliveryReceipt({
    receiptId: messageId,
    kind: ev.kind,
    matchesOutboundWireId: matches,
    awaitingWireId: liveAwaiting,
  });
  if (decision.action === "drop") return;
  const boundId = decision.action === "bind" ? decision.wireId : messageId;
  await store.insertReceipt(peer, boundId, ev.kind, store.now());
  if (ev.kind === "delivered" || ev.kind === "read") {
    await store.onBoundDelivery(peer, boundId);
  }
  store.notifyUi();
}
