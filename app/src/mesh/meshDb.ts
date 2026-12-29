/**
 * Standalone fail-closed SQLCipher opener for basic-mesh.db.
 * Reads only basic.mesh.db.key.v1. Opens SQLCipher without the account DB helper.
 * Concurrent first opens share one operation. Open failures never delete the file.
 */

import { ensureMeshDbKey, isMeshDbWipeInProgress, requireMeshDbKeyHex } from "./meshDbKey";
import { createMeshDbSession } from "./meshDbOpen";
import {
  MESH_CLEARED_RETENTION_MS,
  MESH_MODERATION_SCHEMA_SQL,
} from "./meshModerationSql";
import {
  RETENTION_MAX_AGE_MS,
  RETENTION_MAX_ROWS,
  retainPublicMessages,
} from "./meshRetention";

export const MESH_DB_NAME = "basic-mesh.db";

export { RETENTION_MAX_AGE_MS, RETENTION_MAX_ROWS, retainPublicMessages };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS mesh_meta (
  k TEXT PRIMARY KEY NOT NULL,
  v TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mesh_tofu_pin (
  peer_id_hex TEXT PRIMARY KEY NOT NULL,
  signing_pub_hex TEXT NOT NULL,
  noise_pub_hex TEXT NOT NULL,
  nickname TEXT NOT NULL,
  first_seen_ms INTEGER NOT NULL,
  last_seen_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mesh_npub_link (
  peer_id_hex TEXT PRIMARY KEY NOT NULL,
  npub_hex TEXT NOT NULL,
  verified_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mesh_public_message (
  id TEXT PRIMARY KEY NOT NULL,
  peer_id_hex TEXT NOT NULL,
  nickname TEXT NOT NULL,
  body TEXT NOT NULL,
  timestamp_ms INTEGER NOT NULL,
  direction TEXT NOT NULL,
  message_key TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS mesh_settings (
  k TEXT PRIMARY KEY NOT NULL,
  v TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mesh_dm_message (
  id TEXT PRIMARY KEY NOT NULL,
  peer_id_hex TEXT NOT NULL,
  wire_id TEXT NOT NULL,
  base_id TEXT NOT NULL,
  part_index INTEGER NOT NULL,
  kind TEXT NOT NULL,
  direction TEXT NOT NULL,
  body TEXT,
  status TEXT NOT NULL,
  timestamp_ms INTEGER NOT NULL,
  request_id TEXT,
  payment_id TEXT,
  amount_sats INTEGER,
  asset TEXT,
  pay_to_json TEXT,
  rail TEXT,
  split_part_count INTEGER NOT NULL DEFAULT 1,
  fail_reason TEXT,
  UNIQUE (peer_id_hex, wire_id)
);
CREATE TABLE IF NOT EXISTS mesh_peer_favorited_us (
  peer_id_hex TEXT PRIMARY KEY NOT NULL,
  favorited INTEGER NOT NULL,
  npub_hex TEXT,
  updated_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mesh_dm_receipt (
  peer_id_hex TEXT NOT NULL,
  message_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  at_ms INTEGER NOT NULL,
  PRIMARY KEY (peer_id_hex, message_id, kind)
);
CREATE TABLE IF NOT EXISTS mesh_media (
  message_id TEXT NOT NULL,
  peer_id_hex TEXT NOT NULL,
  path TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256_hex TEXT,
  direction TEXT NOT NULL,
  PRIMARY KEY (peer_id_hex, message_id)
);
CREATE TABLE IF NOT EXISTS mesh_dm_unread (
  peer_id_hex TEXT PRIMARY KEY NOT NULL,
  unread_count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mesh_plain22_consent (
  peer_id_hex TEXT PRIMARY KEY NOT NULL,
  consented_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mesh_basic_peer (
  peer_id_hex TEXT NOT NULL,
  npub_hex TEXT NOT NULL,
  proven_at_ms INTEGER NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (peer_id_hex, npub_hex)
);
${MESH_MODERATION_SCHEMA_SQL}
`;

type MeshSqliteDb = {
  execSync: (sql: string) => void;
  getFirstSync: <T>(sql: string, params?: unknown[]) => T | null;
  getAllSync: <T>(sql: string, params?: unknown[]) => T[];
  runSync: (sql: string, params?: unknown[]) => void;
  closeSync: () => void;
};

type SqliteOpenOptions = {
  useNewConnection?: boolean;
};

type SqliteModule = {
  openDatabaseSync: (name: string, options?: SqliteOpenOptions) => MeshSqliteDb;
  deleteDatabaseSync: (name: string) => void;
};

function sqlite(): SqliteModule {
  // Lazy require keeps retention helpers importable from node contract tests.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("expo-sqlite") as SqliteModule;
}

function pragmaKeySql(keyHex: string): string {
  return `PRAGMA key = "x'${keyHex}'"`;
}

function assertCipherEngaged(db: MeshSqliteDb): void {
  const ver = db.getFirstSync<{ cipher_version: string | null }>("PRAGMA cipher_version");
  if (!ver?.cipher_version) {
    throw new Error("SQLCipher not available for mesh DB");
  }
  db.getFirstSync<{ c: number }>("SELECT count(*) AS c FROM sqlite_master");
}

function applyCommonPragmas(db: MeshSqliteDb): void {
  db.execSync("PRAGMA journal_mode = WAL;");
  db.execSync("PRAGMA foreign_keys = ON;");
  db.execSync("PRAGMA busy_timeout = 5000;");
}

function closeQuiet(db: MeshSqliteDb): void {
  try {
    db.closeSync();
  } catch {
    /* closed or already released */
  }
}

function ensureMeshDmSplitPartCount(db: MeshSqliteDb): void {
  const cols = db.getAllSync<{ name: string }>("PRAGMA table_info(mesh_dm_message)");
  if (cols.some((col) => col.name === "split_part_count")) return;
  db.execSync("ALTER TABLE mesh_dm_message ADD COLUMN split_part_count INTEGER NOT NULL DEFAULT 1");
}

function ensureMeshDmFailReason(db: MeshSqliteDb): void {
  const cols = db.getAllSync<{ name: string }>("PRAGMA table_info(mesh_dm_message)");
  if (cols.some((col) => col.name === "fail_reason")) return;
  db.execSync("ALTER TABLE mesh_dm_message ADD COLUMN fail_reason TEXT");
}

function openWithKey(keyHex: string, useNewConnection: boolean): MeshSqliteDb {
  const db = sqlite().openDatabaseSync(
    MESH_DB_NAME,
    useNewConnection ? { useNewConnection: true } : undefined,
  );
  try {
    db.execSync(pragmaKeySql(keyHex));
    assertCipherEngaged(db);
    applyCommonPragmas(db);
    db.execSync("CREATE TABLE IF NOT EXISTS __mesh_cipher_probe (i INTEGER PRIMARY KEY);");
    db.execSync("INSERT OR IGNORE INTO __mesh_cipher_probe (i) VALUES (1);");
    db.execSync(SCHEMA);
    ensureMeshDmSplitPartCount(db);
    ensureMeshDmFailReason(db);
    return db;
  } catch (error) {
    closeQuiet(db);
    throw error;
  }
}

function openExistingEncrypted(keyHex: string): MeshSqliteDb {
  try {
    return openWithKey(keyHex, false);
  } catch (firstError) {
    // Reopen the existing encrypted file on a second native connection.
    // Never delete or recreate the database to recover from an open error.
    try {
      return openWithKey(keyHex, true);
    } catch {
      throw firstError;
    }
  }
}

function probeMeshDb(db: MeshSqliteDb): void {
  db.getFirstSync<{ ok: number }>("SELECT 1 AS ok");
}

const session = createMeshDbSession<MeshSqliteDb>({
  ensureKey: ensureMeshDbKey,
  openWithKey: (keyHex) => openExistingEncrypted(keyHex || requireMeshDbKeyHex()),
  close: closeQuiet,
  probe: probeMeshDb,
});

export async function openMeshDatabase(): Promise<MeshSqliteDb> {
  if (isMeshDbWipeInProgress()) {
    throw new Error("Mesh database wipe is in progress");
  }
  const db = await session.open();
  applyMeshRetention(db, Date.now());
  return db;
}

export function getOpenMeshDatabase(): MeshSqliteDb | null {
  return session.getCurrent();
}

export function closeMeshDatabase(): void {
  session.close();
}

export async function waitMeshDatabaseIdle(): Promise<void> {
  await session.waitForIdle();
}

export async function deleteMeshDatabase(): Promise<void> {
  closeMeshDatabase();
  await waitMeshDatabaseIdle();
  try {
    sqlite().deleteDatabaseSync(MESH_DB_NAME);
  } catch {
    /* ok */
  }
}

export function applyMeshRetention(db: MeshSqliteDb, nowMs: number): void {
  db.runSync("DELETE FROM mesh_public_message WHERE timestamp_ms < ?", [nowMs - RETENTION_MAX_AGE_MS]);
  const row = db.getFirstSync<{ c: number }>("SELECT count(*) AS c FROM mesh_public_message");
  const extra = (row?.c ?? 0) - RETENTION_MAX_ROWS;
  if (extra > 0) {
    db.runSync(
      `DELETE FROM mesh_public_message WHERE id IN (
         SELECT id FROM mesh_public_message ORDER BY timestamp_ms ASC, id ASC LIMIT ?
       )`,
      [extra],
    );
  }
  try {
    db.runSync("DELETE FROM mesh_cleared_message WHERE cleared_at < ?", [
      nowMs - MESH_CLEARED_RETENTION_MS,
    ]);
  } catch {
    /* tombstone table may be absent on a failed open retry */
  }
}
