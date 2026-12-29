/** Private mesh DM rows in basic-mesh.db. Public 7-day retention does not apply. */

import { openMeshDatabase } from "./meshDb";
import {
  meshOutboundSplitDelivered,
  meshOutboundSplitReceiptComplete,
  meshSplitReceiptComplete,
} from "./meshDmSplit";
import { readMeshSetting, writeMeshSetting } from "./meshStore";

export const MESH_DM_ROW_CAP = 2000;

export type MeshDmMessage = {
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
  request_id: string | null;
  payment_id: string | null;
  amount_sats: number | null;
  asset: string | null;
  pay_to_json: string | null;
  rail: string | null;
  split_part_count?: number;
  fail_reason?: string | null;
};

export type MeshDmDisplay = MeshDmMessage & {
  displayBody: string;
  pendingParts: boolean;
  delivered: boolean;
  read: boolean;
};

export type MeshNpubLinkRow = {
  peer_id_hex: string;
  npub_hex: string;
};

export type MeshInboxRow = {
  peer_id_hex: string;
  preview: string;
  kind: string;
  timestamp_ms: number;
  unread_count: number;
};

let dmStorageWarningShownThisSession = false;

export function markMeshDmStorageWarningShown(): void {
  dmStorageWarningShownThisSession = true;
}

export function meshDmStorageWarningShownThisSession(): boolean {
  return dmStorageWarningShownThisSession;
}

export function meshDmBaseId(wireId: string): string {
  const hash = wireId.lastIndexOf("#");
  if (hash <= 0) return wireId;
  const suffix = wireId.slice(hash + 1);
  if (!/^\d+$/.test(suffix)) return wireId;
  return wireId.slice(0, hash);
}

export function meshDmPartIndex(wireId: string): number {
  const hash = wireId.lastIndexOf("#");
  if (hash <= 0) return 1;
  const suffix = wireId.slice(hash + 1);
  if (!/^\d+$/.test(suffix)) return 1;
  return Number(suffix);
}

export async function listMeshNpubLinks(): Promise<MeshNpubLinkRow[]> {
  const db = await openMeshDatabase();
  return db.getAllSync<MeshNpubLinkRow>(
    "SELECT peer_id_hex, npub_hex FROM mesh_npub_link",
  );
}

export async function hasMeshDmMessage(peerIdHex: string, messageId: string): Promise<boolean> {
  const db = await openMeshDatabase();
  const row = db.getFirstSync<{ id: string }>(
    "SELECT id FROM mesh_dm_message WHERE peer_id_hex = ? AND wire_id = ? LIMIT 1",
    [peerIdHex.trim().toLowerCase(), messageId],
  );
  return !!row;
}

export async function insertMeshDmMessage(row: MeshDmMessage): Promise<boolean> {
  const db = await openMeshDatabase();
  const existing = db.getFirstSync<{ id: string }>(
    "SELECT id FROM mesh_dm_message WHERE peer_id_hex = ? AND wire_id = ? LIMIT 1",
    [row.peer_id_hex, row.wire_id],
  );
  if (existing) return false;
  db.runSync(
    `INSERT INTO mesh_dm_message
      (id, peer_id_hex, wire_id, base_id, part_index, kind, direction, body, status, timestamp_ms,
       request_id, payment_id, amount_sats, asset, pay_to_json, rail, split_part_count, fail_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.id,
      row.peer_id_hex,
      row.wire_id,
      row.base_id,
      row.part_index,
      row.kind,
      row.direction,
      row.body,
      row.status,
      row.timestamp_ms,
      row.request_id,
      row.payment_id,
      row.amount_sats,
      row.asset,
      row.pay_to_json,
      row.rail,
      row.split_part_count && row.split_part_count > 0 ? row.split_part_count : 1,
      row.fail_reason ?? null,
    ],
  );
  await enforceMeshDmCap();
  return true;
}

export async function updateMeshDmMessage(
  id: string,
  patch: Partial<
    Pick<
      MeshDmMessage,
      | "kind"
      | "body"
      | "status"
      | "request_id"
      | "payment_id"
      | "amount_sats"
      | "asset"
      | "pay_to_json"
      | "rail"
      | "split_part_count"
      | "fail_reason"
    >
  >,
): Promise<void> {
  const db = await openMeshDatabase();
  const row = db.getFirstSync<MeshDmMessage>("SELECT * FROM mesh_dm_message WHERE id = ?", [id]);
  if (!row) return;
  db.runSync(
    `UPDATE mesh_dm_message SET kind = ?, body = ?, status = ?, request_id = ?, payment_id = ?,
      amount_sats = ?, asset = ?, pay_to_json = ?, rail = ?, split_part_count = ?, fail_reason = ? WHERE id = ?`,
    [
      patch.kind ?? row.kind,
      patch.body === undefined ? row.body : patch.body,
      patch.status ?? row.status,
      patch.request_id === undefined ? row.request_id : patch.request_id,
      patch.payment_id === undefined ? row.payment_id : patch.payment_id,
      patch.amount_sats === undefined ? row.amount_sats : patch.amount_sats,
      patch.asset === undefined ? row.asset : patch.asset,
      patch.pay_to_json === undefined ? row.pay_to_json : patch.pay_to_json,
      patch.rail === undefined ? row.rail : patch.rail,
      patch.split_part_count && patch.split_part_count > 0
        ? patch.split_part_count
        : row.split_part_count && row.split_part_count > 0
          ? row.split_part_count
          : 1,
      patch.fail_reason === undefined ? row.fail_reason ?? null : patch.fail_reason,
      id,
    ],
  );
}

export async function writeMeshPeerFavoritedUs(
  peerIdHex: string,
  favorited: boolean,
  npubHex: string | null,
): Promise<void> {
  const db = await openMeshDatabase();
  db.runSync(
    `INSERT OR REPLACE INTO mesh_peer_favorited_us (peer_id_hex, favorited, npub_hex, updated_ms)
     VALUES (?, ?, ?, ?)`,
    [peerIdHex.trim().toLowerCase(), favorited ? 1 : 0, npubHex, Date.now()],
  );
}

export async function listMeshDmMessages(peerIdHex: string): Promise<MeshDmMessage[]> {
  const db = await openMeshDatabase();
  return db.getAllSync<MeshDmMessage>(
    "SELECT * FROM mesh_dm_message WHERE peer_id_hex = ? ORDER BY timestamp_ms ASC, part_index ASC",
    [peerIdHex.trim().toLowerCase()],
  );
}

export async function listMeshDmDisplay(peerIdHex: string): Promise<MeshDmDisplay[]> {
  const rows = await listMeshDmMessages(peerIdHex);
  const receipts = await listMeshDmReceipts(peerIdHex);
  const byBase = new Map<string, MeshDmMessage[]>();
  for (const row of rows) {
    const list = byBase.get(row.base_id) ?? [];
    list.push(row);
    byBase.set(row.base_id, list);
  }
  const out: MeshDmDisplay[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.base_id)) continue;
    seen.add(row.base_id);
    const parts = (byBase.get(row.base_id) ?? []).slice().sort((a, b) => a.part_index - b.part_index);
    const contiguous =
      parts.length > 0 &&
      parts.every((part, idx) => part.part_index === idx + 1) &&
      new Set(parts.map((part) => part.part_index)).size === parts.length;
    const head = parts[0] ?? row;
    out.push({
      ...head,
      displayBody: contiguous ? parts.map((part) => part.body ?? "").join("") : head.body ?? "",
      pendingParts: !contiguous,
      delivered:
        head.direction === "out" && (head.split_part_count ?? 1) > 1
          ? meshOutboundSplitDelivered(head.wire_id, head.split_part_count ?? 1, receipts)
          : meshSplitReceiptComplete(parts, receipts, "delivered"),
      read:
        head.direction === "out" && (head.split_part_count ?? 1) > 1
          ? meshOutboundSplitReceiptComplete(head.wire_id, head.split_part_count ?? 1, receipts, "read")
          : meshSplitReceiptComplete(parts, receipts, "read"),
    });
  }
  return out;
}

export async function listMeshDmReceipts(peerIdHex: string): Promise<
  { peer_id_hex: string; message_id: string; kind: string; at_ms: number }[]
> {
  const db = await openMeshDatabase();
  return db.getAllSync(
    "SELECT peer_id_hex, message_id, kind, at_ms FROM mesh_dm_receipt WHERE peer_id_hex = ?",
    [peerIdHex.trim().toLowerCase()],
  );
}

export async function hasMeshDmDelivered(peerIdHex: string, messageId: string): Promise<boolean> {
  const db = await openMeshDatabase();
  const row = db.getFirstSync<{ message_id: string }>(
    "SELECT message_id FROM mesh_dm_receipt WHERE peer_id_hex = ? AND message_id = ? AND kind = 'delivered' LIMIT 1",
    [peerIdHex.trim().toLowerCase(), messageId],
  );
  return !!row;
}

export async function insertMeshDmReceipt(
  peerIdHex: string,
  messageId: string,
  kind: string,
  atMs: number,
): Promise<void> {
  const db = await openMeshDatabase();
  db.runSync(
    "INSERT OR IGNORE INTO mesh_dm_receipt (peer_id_hex, message_id, kind, at_ms) VALUES (?, ?, ?, ?)",
    [peerIdHex.trim().toLowerCase(), messageId, kind, atMs],
  );
}

export async function bumpMeshDmUnread(peerIdHex: string): Promise<void> {
  const db = await openMeshDatabase();
  const id = peerIdHex.trim().toLowerCase();
  const row = db.getFirstSync<{ unread_count: number }>(
    "SELECT unread_count FROM mesh_dm_unread WHERE peer_id_hex = ?",
    [id],
  );
  db.runSync(
    "INSERT OR REPLACE INTO mesh_dm_unread (peer_id_hex, unread_count) VALUES (?, ?)",
    [id, (row?.unread_count ?? 0) + 1],
  );
}

export async function clearMeshDmUnread(peerIdHex: string): Promise<void> {
  const db = await openMeshDatabase();
  db.runSync("DELETE FROM mesh_dm_unread WHERE peer_id_hex = ?", [peerIdHex.trim().toLowerCase()]);
}

export async function listMeshDmInbox(): Promise<MeshInboxRow[]> {
  const db = await openMeshDatabase();
  const rows = db.getAllSync<{
    peer_id_hex: string;
    timestamp_ms: number;
    body: string | null;
    kind: string;
    base_id: string;
    part_index: number;
  }>(
    `SELECT peer_id_hex, timestamp_ms, body, kind, base_id, part_index
     FROM mesh_dm_message ORDER BY timestamp_ms DESC, part_index DESC`,
  );
  const latest = new Map<
    string,
    { peer_id_hex: string; timestamp_ms: number; body: string | null; kind: string; base_id: string }
  >();
  for (const row of rows) {
    if (!latest.has(row.peer_id_hex)) latest.set(row.peer_id_hex, row);
  }
  const unread = db.getAllSync<{ peer_id_hex: string; unread_count: number }>(
    "SELECT peer_id_hex, unread_count FROM mesh_dm_unread",
  );
  const unreadMap = new Map(unread.map((row) => [row.peer_id_hex, row.unread_count]));
  return [...latest.values()].map((row) => {
    const parts = rows
      .filter((part) => part.peer_id_hex === row.peer_id_hex && part.base_id === row.base_id)
      .slice()
      .sort((a, b) => a.part_index - b.part_index);
    const preview = parts.map((part) => part.body ?? "").join("") || (row.body ?? "");
    return {
      peer_id_hex: row.peer_id_hex,
      preview,
      kind: row.kind,
      timestamp_ms: row.timestamp_ms,
      unread_count: unreadMap.get(row.peer_id_hex) ?? 0,
    };
  });
}

export async function listMeshDmUnreadTotal(): Promise<number> {
  const db = await openMeshDatabase();
  const row = db.getFirstSync<{ total: number }>(
    "SELECT COALESCE(SUM(unread_count), 0) AS total FROM mesh_dm_unread",
  );
  return row?.total ?? 0;
}

export async function listOutboundMeshFilePeerIds(): Promise<string[]> {
  const db = await openMeshDatabase();
  return db
    .getAllSync<{ peer_id_hex: string }>(
      "SELECT DISTINCT peer_id_hex FROM mesh_dm_message WHERE direction = 'out' AND kind = 'file'",
    )
    .map((row) => row.peer_id_hex.trim().toLowerCase());
}

export async function listPendingOutboundMeshDm(): Promise<MeshDmMessage[]> {
  const db = await openMeshDatabase();
  return db.getAllSync<MeshDmMessage>(
    "SELECT * FROM mesh_dm_message WHERE direction = 'out' AND status = 'pending' ORDER BY timestamp_ms ASC",
  );
}

export async function listRetryableOutboundMeshDm(): Promise<MeshDmMessage[]> {
  const db = await openMeshDatabase();
  const rows = db.getAllSync<MeshDmMessage>(
    `SELECT m.* FROM mesh_dm_message m
     WHERE m.direction = 'out'
       AND m.kind IN ('text', 'pay', 'file')
       AND m.status IN ('pending', 'sent')
     ORDER BY m.timestamp_ms ASC`,
  );
  const receipts = db.getAllSync<{ peer_id_hex: string; message_id: string; kind: string }>(
    "SELECT peer_id_hex, message_id, kind FROM mesh_dm_receipt WHERE kind = 'delivered'",
  );
  return rows.filter((row) => {
    const partCount = row.split_part_count && row.split_part_count > 0 ? row.split_part_count : 1;
    const peerReceipts = receipts.filter((receipt) => receipt.peer_id_hex === row.peer_id_hex);
    return !meshOutboundSplitDelivered(row.wire_id, partCount, peerReceipts);
  });
}

export async function markOutboundMeshDmPending(): Promise<void> {
  const db = await openMeshDatabase();
  db.runSync(
    "UPDATE mesh_dm_message SET status = 'pending' WHERE direction = 'out' AND status = 'sending' AND kind != 'file'",
  );
}

export async function hasPlain22Consent(peerIdHex: string): Promise<boolean> {
  const db = await openMeshDatabase();
  const row = db.getFirstSync<{ peer_id_hex: string }>(
    "SELECT peer_id_hex FROM mesh_plain22_consent WHERE peer_id_hex = ?",
    [peerIdHex.trim().toLowerCase()],
  );
  return !!row;
}

export async function rememberPlain22Consent(peerIdHex: string): Promise<void> {
  const db = await openMeshDatabase();
  db.runSync(
    "INSERT OR REPLACE INTO mesh_plain22_consent (peer_id_hex, consented_at_ms) VALUES (?, ?)",
    [peerIdHex.trim().toLowerCase(), Date.now()],
  );
}

export async function readMeshBasicPeer(
  peerIdHex: string,
  npubHex: string,
): Promise<{ peer_id_hex: string; npub_hex: string; source: string } | null> {
  const db = await openMeshDatabase();
  return db.getFirstSync(
    "SELECT peer_id_hex, npub_hex, source FROM mesh_basic_peer WHERE peer_id_hex = ? AND npub_hex = ?",
    [peerIdHex.trim().toLowerCase(), npubHex.trim().toLowerCase()],
  );
}

export async function writeMeshBasicPeer(
  peerIdHex: string,
  npubHex: string,
  source: "kind0" | "contact_pin",
): Promise<void> {
  const db = await openMeshDatabase();
  db.runSync(
    `INSERT OR REPLACE INTO mesh_basic_peer (peer_id_hex, npub_hex, proven_at_ms, source)
     VALUES (?, ?, ?, ?)`,
    [peerIdHex.trim().toLowerCase(), npubHex.trim().toLowerCase(), Date.now(), source],
  );
}

export async function findMeshDmByRequestId(
  peerIdHex: string,
  requestId: string,
): Promise<MeshDmMessage | null> {
  const db = await openMeshDatabase();
  return db.getFirstSync<MeshDmMessage>(
    "SELECT * FROM mesh_dm_message WHERE peer_id_hex = ? AND request_id = ? LIMIT 1",
    [peerIdHex.trim().toLowerCase(), requestId],
  );
}

export async function insertMeshMedia(row: {
  message_id: string;
  peer_id_hex: string;
  path: string;
  file_name: string;
  mime: string;
  size: number;
  sha256_hex: string | null;
  direction: "in" | "out";
}): Promise<void> {
  const db = await openMeshDatabase();
  db.runSync(
    `INSERT OR REPLACE INTO mesh_media
      (message_id, peer_id_hex, path, file_name, mime, size, sha256_hex, direction)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.message_id,
      row.peer_id_hex,
      row.path,
      row.file_name,
      row.mime,
      row.size,
      row.sha256_hex,
      row.direction,
    ],
  );
}

export async function readMeshMedia(
  peerIdHex: string,
  messageId: string,
): Promise<{ path: string; file_name: string; mime: string; size: number } | null> {
  const db = await openMeshDatabase();
  return db.getFirstSync(
    "SELECT path, file_name, mime, size FROM mesh_media WHERE peer_id_hex = ? AND message_id = ?",
    [peerIdHex.trim().toLowerCase(), messageId],
  );
}

export async function deleteMeshDmMessage(peerIdHex: string, messageId: string): Promise<string[]> {
  const db = await openMeshDatabase();
  const id = peerIdHex.trim().toLowerCase();
  const rows = db.getAllSync<{ id: string; wire_id: string }>(
    "SELECT id, wire_id FROM mesh_dm_message WHERE peer_id_hex = ? AND (id = ? OR wire_id = ? OR base_id = ?)",
    [id, messageId, messageId, messageId],
  );
  const media = db.getAllSync<{ path: string }>(
    "SELECT path FROM mesh_media WHERE peer_id_hex = ? AND message_id = ?",
    [id, messageId],
  );
  db.execSync("BEGIN IMMEDIATE");
  try {
    for (const row of rows) {
      db.runSync("DELETE FROM mesh_dm_message WHERE id = ?", [row.id]);
      db.runSync("DELETE FROM mesh_dm_receipt WHERE peer_id_hex = ? AND message_id = ?", [id, row.wire_id]);
    }
    db.runSync("DELETE FROM mesh_media WHERE peer_id_hex = ? AND message_id = ?", [id, messageId]);
    db.execSync("COMMIT");
  } catch (error) {
    try {
      db.execSync("ROLLBACK");
    } catch {
      /* rollback */
    }
    throw error;
  }
  return media.map((row) => row.path);
}

export async function deleteMeshDmThread(peerIdHex: string): Promise<string[]> {
  const db = await openMeshDatabase();
  const id = peerIdHex.trim().toLowerCase();
  const media = db.getAllSync<{ path: string }>(
    "SELECT path FROM mesh_media WHERE peer_id_hex = ?",
    [id],
  );
  db.execSync("BEGIN IMMEDIATE");
  try {
    db.runSync("DELETE FROM mesh_dm_message WHERE peer_id_hex = ?", [id]);
    db.runSync("DELETE FROM mesh_dm_receipt WHERE peer_id_hex = ?", [id]);
    db.runSync("DELETE FROM mesh_media WHERE peer_id_hex = ?", [id]);
    db.runSync("DELETE FROM mesh_dm_unread WHERE peer_id_hex = ?", [id]);
    db.execSync("COMMIT");
  } catch (error) {
    try {
      db.execSync("ROLLBACK");
    } catch {
      /* rollback */
    }
    throw error;
  }
  return media.map((row) => row.path);
}

export async function meshDmStorageWarningNeeded(): Promise<boolean> {
  const db = await openMeshDatabase();
  const count = db.getFirstSync<{ c: number }>("SELECT count(*) AS c FROM mesh_dm_message")?.c ?? 0;
  if (count <= MESH_DM_ROW_CAP) return false;
  const bit = await readMeshSetting("dmStorageWarningShown");
  return bit !== "1" || !dmStorageWarningShownThisSession;
}

async function enforceMeshDmCap(): Promise<void> {
  const db = await openMeshDatabase();
  const count = db.getFirstSync<{ c: number }>("SELECT count(*) AS c FROM mesh_dm_message")?.c ?? 0;
  if (count <= MESH_DM_ROW_CAP) return;
  const bit = await readMeshSetting("dmStorageWarningShown");
  if (bit !== "1") {
    await writeMeshSetting("dmStorageWarningShown", "1");
    return;
  }
  if (!dmStorageWarningShownThisSession) return;
  const { deleteMeshMediaFile } = await import("./meshMediaStore");
  while ((db.getFirstSync<{ c: number }>("SELECT count(*) AS c FROM mesh_dm_message")?.c ?? 0) > MESH_DM_ROW_CAP) {
    const oldest = db.getFirstSync<{ peer_id_hex: string }>(
      "SELECT peer_id_hex FROM mesh_dm_message ORDER BY timestamp_ms ASC LIMIT 1",
    );
    if (!oldest) break;
    const { meshDmFilePorts } = await import("./meshDmRuntime");
    const { deleteMeshFileThreadState, meshFileThreadSentUnbound } = await import("./meshFileOutbound");
    const sentUnbound = await meshFileThreadSentUnbound(meshDmFilePorts(), oldest.peer_id_hex);
    const paths = await deleteMeshDmThread(oldest.peer_id_hex);
    await deleteMeshFileThreadState(meshDmFilePorts(), oldest.peer_id_hex, sentUnbound);
    for (const path of paths) {
      try {
        await deleteMeshMediaFile(path);
      } catch {
        /* leftover media is cleaned on the next successful delete */
      }
    }
  }
}
