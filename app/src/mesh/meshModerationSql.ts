/**
 * Node-safe mesh moderation SQL. No Expo, sqlite, or meshDb imports.
 */

export const MESH_BLOCKED_PEER_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS mesh_blocked_peer (
  peer_id_hex TEXT PRIMARY KEY NOT NULL,
  blocked_at INTEGER NOT NULL,
  nickname TEXT
);
`;

export const MESH_CLEARED_MESSAGE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS mesh_cleared_message (
  message_key TEXT PRIMARY KEY NOT NULL,
  cleared_at INTEGER NOT NULL
);
`;

export const MESH_MODERATION_SCHEMA_SQL = `${MESH_BLOCKED_PEER_TABLE_SQL}\n${MESH_CLEARED_MESSAGE_TABLE_SQL}`;

export const MESH_CLEARED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
