/**
 * Standalone fail-closed SQLCipher opener for basic-mesh.db.
 * Reads only basic.mesh.db.key.v1. Opens SQLCipher without the account DB helper.
 */

import { ensureMeshDbKey, requireMeshDbKeyHex } from "./meshDbKey";

export const MESH_DB_NAME = "basic-mesh.db";

export const RETENTION_MAX_ROWS = 500;
export const RETENTION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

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
`;

type MeshSqliteDb = {
  execSync: (sql: string) => void;
  getFirstSync: <T>(sql: string, params?: unknown[]) => T | null;
  getAllSync: <T>(sql: string, params?: unknown[]) => T[];
  runSync: (sql: string, params?: unknown[]) => void;
  closeSync: () => void;
};

type SqliteModule = {
  openDatabaseSync: (name: string) => MeshSqliteDb;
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

function openWithKey(keyHex: string): MeshSqliteDb {
  const db = sqlite().openDatabaseSync(MESH_DB_NAME);
  db.execSync(pragmaKeySql(keyHex));
  assertCipherEngaged(db);
  applyCommonPragmas(db);
  db.execSync("CREATE TABLE IF NOT EXISTS __mesh_cipher_probe (i INTEGER PRIMARY KEY);");
  db.execSync("INSERT OR IGNORE INTO __mesh_cipher_probe (i) VALUES (1);");
  db.execSync(SCHEMA);
  return db;
}

let meshDb: MeshSqliteDb | null = null;

export async function openMeshDatabase(): Promise<MeshSqliteDb> {
  if (meshDb) return meshDb;
  await ensureMeshDbKey();
  const keyHex = requireMeshDbKeyHex();
  try {
    meshDb = openWithKey(keyHex);
  } catch {
    try {
      sqlite().deleteDatabaseSync(MESH_DB_NAME);
    } catch {
      /* ok */
    }
    meshDb = openWithKey(keyHex);
  }
  applyMeshRetention(meshDb, Date.now());
  return meshDb;
}

export function getOpenMeshDatabase(): MeshSqliteDb | null {
  return meshDb;
}

export function closeMeshDatabase(): void {
  try {
    meshDb?.closeSync();
  } catch {
    /* ok */
  }
  meshDb = null;
}

export function deleteMeshDatabase(): void {
  closeMeshDatabase();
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
}

/** Pure retention helper for contract tests. */
export function retainPublicMessages<T extends { timestamp_ms: number }>(
  rows: T[],
  nowMs: number,
): T[] {
  const kept = rows
    .filter((r) => nowMs - r.timestamp_ms <= RETENTION_MAX_AGE_MS)
    .sort((a, b) => a.timestamp_ms - b.timestamp_ms);
  if (kept.length <= RETENTION_MAX_ROWS) return kept;
  return kept.slice(kept.length - RETENTION_MAX_ROWS);
}
