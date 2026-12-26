/** Pins, npub links, public messages, and mesh settings in basic-mesh.db. */

import { applyMeshRetention, openMeshDatabase } from "./meshDb";

export type MeshPublicMessage = {
  id: string;
  peer_id_hex: string;
  nickname: string;
  body: string;
  timestamp_ms: number;
  direction: "in" | "out";
  message_key: string;
};

export type MeshTofuPin = {
  peer_id_hex: string;
  signing_pub_hex: string;
  noise_pub_hex: string;
  nickname: string;
};

export async function readMeshSetting(key: string): Promise<string | null> {
  const db = await openMeshDatabase();
  const row = db.getFirstSync<{ v: string }>("SELECT v FROM mesh_settings WHERE k = ?", [key]);
  return row?.v ?? null;
}

export async function writeMeshSetting(key: string, value: string): Promise<void> {
  const db = await openMeshDatabase();
  db.runSync("INSERT OR REPLACE INTO mesh_settings (k, v) VALUES (?, ?)", [key, value]);
}

export async function readMeshEnabled(): Promise<boolean> {
  return (await readMeshSetting("enabled")) === "1";
}

export async function writeMeshEnabled(enabled: boolean): Promise<void> {
  await writeMeshSetting("enabled", enabled ? "1" : "0");
}

export async function listTofuPins(): Promise<MeshTofuPin[]> {
  const db = await openMeshDatabase();
  return db.getAllSync<MeshTofuPin>(
    "SELECT peer_id_hex, signing_pub_hex, noise_pub_hex, nickname FROM mesh_tofu_pin",
  );
}

export async function upsertTofuPin(pin: MeshTofuPin, nowMs: number): Promise<void> {
  const db = await openMeshDatabase();
  const existing = db.getFirstSync<{ first_seen_ms: number }>(
    "SELECT first_seen_ms FROM mesh_tofu_pin WHERE peer_id_hex = ?",
    [pin.peer_id_hex],
  );
  db.runSync(
    `INSERT OR REPLACE INTO mesh_tofu_pin
      (peer_id_hex, signing_pub_hex, noise_pub_hex, nickname, first_seen_ms, last_seen_ms)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      pin.peer_id_hex,
      pin.signing_pub_hex,
      pin.noise_pub_hex,
      pin.nickname,
      existing?.first_seen_ms ?? nowMs,
      nowMs,
    ],
  );
}

export async function upsertNpubLink(peerIdHex: string, npubHex: string, nowMs: number): Promise<void> {
  const db = await openMeshDatabase();
  db.runSync(
    "INSERT OR REPLACE INTO mesh_npub_link (peer_id_hex, npub_hex, verified_ms) VALUES (?, ?, ?)",
    [peerIdHex, npubHex, nowMs],
  );
}

export async function deleteTofuPin(peerIdHex: string): Promise<void> {
  const db = await openMeshDatabase();
  db.runSync("DELETE FROM mesh_tofu_pin WHERE peer_id_hex = ?", [peerIdHex]);
}

export async function deleteNpubLink(peerIdHex: string): Promise<void> {
  const db = await openMeshDatabase();
  db.runSync("DELETE FROM mesh_npub_link WHERE peer_id_hex = ?", [peerIdHex]);
}

export async function insertPublicMessage(msg: MeshPublicMessage): Promise<void> {
  const db = await openMeshDatabase();
  db.runSync(
    `INSERT OR IGNORE INTO mesh_public_message
      (id, peer_id_hex, nickname, body, timestamp_ms, direction, message_key)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [msg.id, msg.peer_id_hex, msg.nickname, msg.body, msg.timestamp_ms, msg.direction, msg.message_key],
  );
  applyMeshRetention(db, Date.now());
}

export async function listPublicMessages(): Promise<MeshPublicMessage[]> {
  const db = await openMeshDatabase();
  applyMeshRetention(db, Date.now());
  return db.getAllSync<MeshPublicMessage>(
    "SELECT id, peer_id_hex, nickname, body, timestamp_ms, direction, message_key FROM mesh_public_message ORDER BY timestamp_ms ASC",
  );
}
