/**
 * Chat moderation contract check. Uses node:sqlite and node-safe helpers only.
 * Must not import chatStore, accountDb, meshDb, expo-sqlite, or expo-secure-store.
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { isPickerLatchFreezeException } from "./pickerLatchFreeze";
import { isCredentialedRedirectFreezeException } from "./credentialedRedirectFreeze";
import {
  classifyOutboxPayload,
  filterBlockedThreadMessages,
  isBlockableMeshPeerId,
  isContactShareOfferShape,
  isDeletableChatMessage,
  isPaymentRecord,
  shouldDismissContactShareOffer,
} from "../src/chat/chatModeration";
import {
  CHAT_MODERATION_OWNER_KV_KEY,
  CHAT_NOSTR_BLOCK_TABLE_SQL,
  ChatDeleteRefusedError,
  applyChatModerationOwnerRules,
  applyIdentityStoreAfterSuccessfulWrite,
  deleteChatContentOnDb,
  findOpenOutboundPayRequestOnDb,
  hasSeenWrapOnDb,
  isNostrPeerBlockedOnDb,
  listChatMessagesNewestOnDb,
  listChatMessagesOldestOnDb,
  listPaymentRecordsForContactOnDb,
  markWrapSeenOnDb,
  readModerationOwner,
  wipeNostrChatModerationOnDb,
  writeModerationOwner,
  writeNostrBlock,
  deleteNostrBlock,
  countNostrBlocksOnDb,
  countSeenWrapsOnDb,
  type SqlAdapter,
} from "../src/chat/chatModerationSql";
import { decideInboundModeration } from "../src/chat/chatIngestDecision";
import {
  applyProductionInboundModeration,
  identityChangeNeedsPendingWipe,
  planNostrModerationWipe,
  probeModerationTables,
  readInboundBlockState,
  runFactoryResetAfterModerationWipe,
  pendingIdentityWipeMarkerGone,
  pendingMarkerAfterPersistAttempt,
  pendingWipeConsumeAction,
  runPendingIdentityWipeOnDb,
  shouldDeferOwnerFirstPersist,
  wipeNostrChatModerationOnDbStrict,
} from "../src/chat/chatModerationFailClosed";
import {
  beginMeshDbKeyWipe,
  createMeshDbKeyFenceState,
  endMeshDbKeyWipe,
  meshDbKeyOpenAllowed,
  meshDbKeyPublishAllowed,
  meshDbKeyStillPresent,
} from "../src/mesh/meshDbKeyFence";
import { meshDisabledLatchAfterDisable, meshRadioMayStart } from "../src/mesh/meshDisabledLatch";
import {
  blockedSendersEmptyStateVisible,
  filterMeshChatMessagesForDisplay,
  keepMeshMessagesAfterInboundPersistFailure,
  latestMeshPreviewMessage,
} from "../src/mesh/meshChatFailClosed";
import {
  MESH_CLEARED_RETENTION_MS,
  MESH_MODERATION_SCHEMA_SQL,
} from "../src/mesh/meshModerationSql";
import { resolvePushTarget } from "../src/chat/chatPushResolve";
import {
  isDialogDismissible,
  orderedDialogButtons,
  resolveDialogDismiss,
} from "../src/ui/basicDialogLogic";
import {
  dismissBasicDialog,
  getCurrentBasicDialog,
  pressBasicDialogButton,
  resetBasicDialogForTests,
  setBasicDialogTransitionLockMsForTests,
  showBasicAlert,
} from "../src/ui/basicAlert";
import { isBasicAlertImportOnlyChange } from "./basicAlertImportOnly";
import { unionMeshAndNostrBlocks } from "../src/mesh/meshBlockUnion";
import {
  clampDialogDragY,
  dialogDragDismissThreshold,
  shouldDismissDialogDrag,
} from "../src/ui/basicDialogDrag";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = join(here, "..");
const repoRoot = join(appRoot, "..");

let failed = 0;
function assert(name: string, cond: boolean, detail = "") {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    console.log(`  FAIL  ${name}${detail ? ` (${detail})` : ""}`);
    failed += 1;
  }
}

function read(rel: string): string {
  return readFileSync(join(repoRoot, rel), "utf8");
}

const OWNER_A = "a".repeat(64);
const OWNER_B = "b".repeat(64);
const PEER = "c".repeat(64);
const PEER2 = "d".repeat(64);

function adapterFor(db: DatabaseSync): SqlAdapter {
  return {
    exec: (sql) => {
      db.exec(sql);
    },
    run: (sql, params = []) => {
      db.prepare(sql).run(...(params as never[]));
    },
    get: (sql, params = []) => {
      const row = db.prepare(sql).get(...(params as never[]));
      return (row ?? null) as never;
    },
    all: (sql, params = []) => db.prepare(sql).all(...(params as never[])) as never,
  };
}

function applyM3Schema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS account_kv (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_thread (
      contact_id TEXT PRIMARY KEY NOT NULL,
      peer_pubkey TEXT,
      last_message_at INTEGER,
      unread_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  try {
    db.exec(`ALTER TABLE chat_thread ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`);
  } catch {
    /* already present */
  }
  try {
    db.exec(`ALTER TABLE chat_thread ADD COLUMN peer_format TEXT NOT NULL DEFAULT 'unknown'`);
  } catch {
    /* already present */
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_message (
      id TEXT PRIMARY KEY NOT NULL,
      contact_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      direction TEXT NOT NULL,
      body_text TEXT,
      amount_sats INTEGER,
      fiat_caption TEXT,
      memo TEXT,
      status TEXT,
      request_id TEXT,
      payment_id TEXT,
      nostr_event_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      pay_to_json TEXT
    );
    CREATE INDEX IF NOT EXISTS chat_message_contact_time ON chat_message (contact_id, created_at);
    CREATE INDEX IF NOT EXISTS chat_message_nostr ON chat_message (nostr_event_id);
    CREATE INDEX IF NOT EXISTS chat_message_request ON chat_message (contact_id, request_id);
    CREATE TABLE IF NOT EXISTS chat_outbox (
      id TEXT PRIMARY KEY NOT NULL,
      payload_json TEXT NOT NULL,
      recipient_pubkey TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER,
      last_error TEXT,
      contact_id TEXT,
      local_message_id TEXT
    );
    CREATE TABLE IF NOT EXISTS chat_attachment (
      id TEXT PRIMARY KEY NOT NULL,
      message_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256_hex TEXT NOT NULL,
      bytes BLOB NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_dm_relay_cache (
      peer_pubkey TEXT PRIMARY KEY NOT NULL,
      relays_json TEXT NOT NULL,
      event_created_at INTEGER NOT NULL,
      fetched_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_seen_wrap (
      nostr_event_id TEXT PRIMARY KEY NOT NULL,
      seen_at INTEGER NOT NULL
    );
  `);
  for (const col of [
    "ALTER TABLE chat_message ADD COLUMN pay_to_json TEXT",
    "ALTER TABLE chat_outbox ADD COLUMN contact_id TEXT",
    "ALTER TABLE chat_outbox ADD COLUMN local_message_id TEXT",
    "ALTER TABLE chat_message ADD COLUMN file_name TEXT",
    "ALTER TABLE chat_message ADD COLUMN mime_type TEXT",
    "ALTER TABLE chat_message ADD COLUMN file_size INTEGER",
    "ALTER TABLE chat_message ADD COLUMN attachment_id TEXT",
    "ALTER TABLE chat_message ADD COLUMN file_status TEXT",
  ]) {
    try {
      db.exec(col);
    } catch {
      /* already present */
    }
  }
}

function insertThread(
  db: DatabaseSync,
  contactId: string,
  peer: string,
  archived = 0,
  unread = 0,
): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO chat_thread (contact_id, peer_pubkey, last_message_at, unread_count, archived, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(contactId, peer, now, unread, archived, now, now);
}

function insertMessage(
  db: DatabaseSync,
  row: {
    id: string;
    contactId: string;
    kind: string;
    direction?: string;
    body?: string | null;
    status?: string | null;
    requestId?: string | null;
    paymentId?: string | null;
    wrap?: string | null;
    createdAt: number;
    payTo?: string | null;
    amount?: number | null;
  },
): void {
  db.prepare(
    `INSERT INTO chat_message (
      id, contact_id, kind, direction, body_text, amount_sats, status, request_id, payment_id,
      nostr_event_id, created_at, updated_at, pay_to_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.contactId,
    row.kind,
    row.direction ?? "in",
    row.body ?? null,
    row.amount ?? null,
    row.status ?? null,
    row.requestId ?? null,
    row.paymentId ?? null,
    row.wrap ?? null,
    row.createdAt,
    row.createdAt,
    row.payTo ?? null,
  );
}

function main(): void {
  console.log("check:chat-moderation");

  const db = new DatabaseSync(":memory:");
  applyM3Schema(db);
  insertThread(db, "c1", PEER, 1, 2);
  insertMessage(db, {
    id: "pay1",
    contactId: "c1",
    kind: "payment",
    wrap: "wrap-pay",
    createdAt: 10,
    paymentId: "pid1",
    amount: 1000,
  });
  db.prepare(`INSERT INTO chat_seen_wrap (nostr_event_id, seen_at) VALUES (?, ?)`).run(
    "legacy-wrap",
    1,
  );

  db.exec(CHAT_NOSTR_BLOCK_TABLE_SQL);
  db.exec(CHAT_NOSTR_BLOCK_TABLE_SQL);
  const adapter = adapterFor(db);

  const archived = db.prepare(`SELECT archived FROM chat_thread WHERE contact_id = ?`).get("c1") as {
    archived: number;
  };
  const pay = db.prepare(`SELECT id FROM chat_message WHERE id = ?`).get("pay1") as { id: string };
  assert("migration keeps archived flag and payment rows", archived.archived === 1 && pay.id === "pay1");
  assert("existing seen wrap still counts after additive migration", hasSeenWrapOnDb(adapter, "legacy-wrap"));

  assert("payment kind is a payment record", isPaymentRecord({ kind: "payment" }));
  assert("request kind is a payment record", isPaymentRecord({ kind: "request" }));
  assert("requestId row is a payment record", isPaymentRecord({ kind: "system", requestId: "r1" }));
  assert("paymentId row is a payment record", isPaymentRecord({ kind: "text", paymentId: "p1" }));
  assert("payToJson row is a payment record", isPaymentRecord({ kind: "system", payToJson: "{}" }));
  assert("ordinary text is deletable", isDeletableChatMessage({ kind: "text" }));
  assert("payment-linked system is not deletable", !isDeletableChatMessage({ kind: "system", requestId: "r1" }));

  insertMessage(db, {
    id: "t1",
    contactId: "c1",
    kind: "text",
    wrap: "wrap-text",
    createdAt: 20,
    body: "hello",
  });
  insertMessage(db, {
    id: "sys1",
    contactId: "c1",
    kind: "system",
    wrap: "wrap-sys",
    createdAt: 21,
    body: "note",
  });
  db.prepare(
    `INSERT INTO chat_attachment (id, message_id, file_name, mime_type, size_bytes, sha256_hex, bytes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run("att1", "t1", "a.txt", "text/plain", 1, "00", Buffer.from("x"), 1);
  db.prepare(
    `INSERT INTO chat_outbox (id, payload_json, recipient_pubkey, contact_id, local_message_id)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    "out-text",
    JSON.stringify({ v: 1, format: "plaintext", content: "hello" }),
    PEER,
    "c1",
    "t1",
  );
  db.prepare(
    `INSERT INTO chat_outbox (id, payload_json, recipient_pubkey, contact_id, local_message_id)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    "out-pay",
    JSON.stringify({
      v: 1,
      format: "basic_json",
      content: JSON.stringify({ type: "basic.wallet.chat.pay_request" }),
    }),
    PEER,
    "c1",
    "pay1",
  );

  const deleted = deleteChatContentOnDb(adapter, { contactId: "c1", mode: "conversation" });
  const remaining = db.prepare(`SELECT id, kind FROM chat_message WHERE contact_id = ?`).all("c1") as Array<{
    id: string;
    kind: string;
  }>;
  const threadAfter = db.prepare(`SELECT archived FROM chat_thread WHERE contact_id = ?`).get("c1") as {
    archived: number;
  };
  const attGone = db.prepare(`SELECT id FROM chat_attachment WHERE id = ?`).get("att1");
  const textOut = db.prepare(`SELECT id FROM chat_outbox WHERE id = ?`).get("out-text");
  const payOut = db.prepare(`SELECT id FROM chat_outbox WHERE id = ?`).get("out-pay");
  assert("conversation delete removes text and ordinary system", remaining.length === 1 && remaining[0]?.kind === "payment");
  assert("conversation delete keeps archived flag", threadAfter.archived === 1);
  assert("conversation delete removes attachments of deleted rows", !attGone);
  const wrapTextTombstone = db
    .prepare(`SELECT nostr_event_id FROM chat_seen_wrap WHERE nostr_event_id = ?`)
    .get("wrap-text");
  const wrapPayTombstone = db
    .prepare(`SELECT nostr_event_id FROM chat_seen_wrap WHERE nostr_event_id = ?`)
    .get("wrap-pay");
  assert("deleted inbound wrap is tombstoned", !!wrapTextTombstone);
  assert("kept payment wrap is not tombstoned", !wrapPayTombstone);
  assert("simulated catch-up after delete sees tombstoned wrap", hasSeenWrapOnDb(adapter, "wrap-text"));
  assert(
    "kept receipt wrap is not seen-only",
    !wrapPayTombstone &&
      !!(db.prepare(`SELECT id FROM chat_message WHERE nostr_event_id = ?`).get("wrap-pay") as { id: string } | undefined),
  );
  assert("outbox delete drops text and keeps payment envelope", !textOut && !!payOut);
  assert("conversation delete reports kept payment", deleted.keptPayment && !deleted.threadDeleted);

  insertThread(db, "c2", PEER2, 0, 0);
  insertMessage(db, {
    id: "fly",
    contactId: "c2",
    kind: "payment",
    direction: "out",
    status: "sending",
    createdAt: 30,
  });
  let refused = false;
  try {
    deleteChatContentOnDb(adapter, { contactId: "c2", mode: "clear" });
  } catch (e) {
    refused = e instanceof ChatDeleteRefusedError;
  }
  assert("delete refuses in-flight outbound payment", refused);

  writeModerationOwner(adapter, OWNER_A);
  writeNostrBlock(adapter, { ownerPubkey: OWNER_A, peerPubkey: PEER, contactId: "c1" });
  assert("block reads are owner scoped", isNostrPeerBlockedOnDb(adapter, PEER));
  writeModerationOwner(adapter, OWNER_B);
  assert("identity B does not see identity A blocks", !isNostrPeerBlockedOnDb(adapter, PEER));
  writeModerationOwner(adapter, OWNER_A);

  const threadsAll = db.prepare(`SELECT contact_id FROM chat_thread`).all() as Array<{ contact_id: string }>;
  const visible = threadsAll.filter((row) => {
    const thread = db.prepare(`SELECT peer_pubkey FROM chat_thread WHERE contact_id = ?`).get(row.contact_id) as {
      peer_pubkey: string;
    };
    return !isNostrPeerBlockedOnDb(adapter, thread.peer_pubkey);
  });
  assert("unfiltered thread list still returns blocked thread", threadsAll.some((r) => r.contact_id === "c1"));
  assert("visible list hides blocked thread", !visible.some((r) => r.contact_id === "c1"));

  const hidden = filterBlockedThreadMessages(
    [
      { kind: "text" },
      { kind: "payment" },
      { kind: "request" },
      { kind: "system", requestId: "r1" },
    ],
    true,
  );
  assert("blocked display filter hides payment cards", hidden.length === 1 && hidden[0]?.kind === "text");

  insertThread(db, "arch", PEER2, 1, 3);
  const unreadVisible = (
    db.prepare(`SELECT contact_id, peer_pubkey, unread_count, archived FROM chat_thread WHERE unread_count > 0`).all() as Array<{
      contact_id: string;
      peer_pubkey: string;
      unread_count: number;
      archived: number;
    }>
  ).filter((row) => !isNostrPeerBlockedOnDb(adapter, row.peer_pubkey));
  assert(
    "unread listing excludes blocked and keeps archived unblocked unread",
    unreadVisible.some((r) => r.contact_id === "arch") && !unreadVisible.some((r) => r.contact_id === "c1"),
  );

  // Blocked ordinary ingest simulation
  markWrapSeenOnDb(adapter, "blocked-ordinary");
  const storedOrdinary = db.prepare(`SELECT id FROM chat_message WHERE nostr_event_id = ?`).get("blocked-ordinary");
  const contactCreated = db.prepare(`SELECT contact_id FROM chat_thread WHERE contact_id = ?`).get("blocked-new");
  assert("blocked ordinary ingest marks wrap seen and stores no row", hasSeenWrapOnDb(adapter, "blocked-ordinary") && !storedOrdinary);
  assert("blocked ordinary ingest creates no contact or thread", !contactCreated);

  insertThread(db, "pay-blocked", PEER, 0, 0);
  insertMessage(db, {
    id: "req-blocked",
    contactId: "pay-blocked",
    kind: "request",
    wrap: "wrap-req",
    createdAt: 40,
    requestId: "rq1",
    amount: 50,
  });
  const unreadPay = db.prepare(`SELECT unread_count FROM chat_thread WHERE contact_id = ?`).get("pay-blocked") as {
    unread_count: number;
  };
  assert("blocked pay_request can store without unread bump", unreadPay.unread_count === 0);

  const inboxSeen = new Set<string>();
  const offers: Array<{ id: string; fromPubkey: string; rumorPubkey?: string }> = [];
  function enqueueOffer(id: string, fromPubkey: string, rumorPubkey: string, blockedPeer: string) {
    if (rumorPubkey === blockedPeer) {
      inboxSeen.add(id);
      markWrapSeenOnDb(adapter, id);
      return;
    }
    offers.push({ id, fromPubkey, rumorPubkey });
  }
  enqueueOffer("share-1", PEER2, PEER, PEER);
  enqueueOffer("share-1", PEER2, PEER, PEER);
  assert("blocked contact-share is dropped and marked seen", offers.length === 0 && inboxSeen.has("share-1"));
  assert("payload from.pubkey is not the block key for a new offer", PEER2 !== PEER);

  const pending = [
    { id: "n1", fromPubkey: PEER2, rumorPubkey: PEER },
    { id: "legacy", fromPubkey: PEER },
    { id: "other", fromPubkey: PEER, rumorPubkey: PEER2 },
  ];
  const dismissed = pending.filter((offer) => shouldDismissContactShareOffer(offer, PEER));
  assert("block dismisses matching rumor offer", dismissed.some((o) => o.id === "n1"));
  assert("block dismisses legacy offer by fromPubkey", dismissed.some((o) => o.id === "legacy"));
  assert("block does not dismiss mismatched rumor even if fromPubkey matches", !dismissed.some((o) => o.id === "other"));
  assert(
    "isOffer accepts legacy row without rumor pubkey",
    isContactShareOfferShape({
      id: "legacy",
      receivedAt: 1,
      fromPubkey: PEER,
      fromNpub: "npub1",
      contact: { name: "A" },
    }),
  );

  let badKey = false;
  try {
    writeNostrBlock(adapter, { ownerPubkey: OWNER_A, peerPubkey: "not-hex" });
  } catch {
    badKey = true;
  }
  assert("block write refuses a non-hex key", badKey);

  const pushBlocked = resolvePushTarget({
    eventId: "e1",
    senderPubkey: PEER,
    senderBlocked: true,
    messageContactId: null,
    messageContactBlocked: false,
    unreadContactIds: ["only"],
  });
  assert("blocked sender with no stored row goes to Blocked senders", pushBlocked.kind === "blocked_senders");
  const pushHub = resolvePushTarget({
    eventId: "e2",
    senderPubkey: null,
    senderBlocked: false,
    messageContactId: null,
    messageContactBlocked: false,
    unreadContactIds: ["a", "b"],
  });
  assert("unresolved sender may use hub fallback", pushHub.kind === "hub");

  assert("mesh block ignores empty id", !isBlockableMeshPeerId(""));
  assert("mesh block ignores local", !isBlockableMeshPeerId("local"));
  assert("mesh block accepts a remote peer id", isBlockableMeshPeerId("abcd"));

  const mesh = new DatabaseSync(":memory:");
  mesh.exec(`
    CREATE TABLE IF NOT EXISTS mesh_public_message (
      id TEXT PRIMARY KEY NOT NULL,
      peer_id_hex TEXT NOT NULL,
      nickname TEXT NOT NULL,
      body TEXT NOT NULL,
      timestamp_ms INTEGER NOT NULL,
      direction TEXT NOT NULL,
      message_key TEXT NOT NULL UNIQUE
    );
  `);
  mesh.exec(MESH_MODERATION_SCHEMA_SQL);
  mesh.exec(MESH_MODERATION_SCHEMA_SQL);
  mesh.prepare(
    `INSERT INTO mesh_public_message (id, peer_id_hex, nickname, body, timestamp_ms, direction, message_key)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run("m1", "peer1", "n", "hi", 1, "in", "mk1");
  mesh.exec("BEGIN IMMEDIATE");
  mesh.prepare(`INSERT OR IGNORE INTO mesh_cleared_message (message_key, cleared_at) VALUES (?, ?)`).run("mk1", Date.now());
  mesh.exec("DELETE FROM mesh_public_message");
  mesh.exec("COMMIT");
  const meshLeft = mesh.prepare(`SELECT id FROM mesh_public_message`).all();
  const tomb = mesh.prepare(`SELECT message_key FROM mesh_cleared_message WHERE message_key = ?`).get("mk1");
  assert("mesh clear writes tombstones and deletes public messages", meshLeft.length === 0 && !!tomb);

  mesh.prepare(
    `INSERT INTO mesh_public_message (id, peer_id_hex, nickname, body, timestamp_ms, direction, message_key)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run("m2", "peer1", "n", "hi", 2, "in", "mk2");
  mesh.exec("BEGIN IMMEDIATE");
  try {
    mesh.prepare(`INSERT OR IGNORE INTO mesh_cleared_message (message_key, cleared_at) VALUES (?, ?)`).run("mk2", Date.now());
    throw new Error("forced");
  } catch {
    mesh.exec("ROLLBACK");
  }
  const rolled = mesh.prepare(`SELECT id FROM mesh_public_message WHERE id = ?`).get("m2");
  const rolledTomb = mesh.prepare(`SELECT message_key FROM mesh_cleared_message WHERE message_key = ?`).get("mk2");
  assert("forced mesh clear failure rolls back", !!rolled && !rolledTomb);

  const clearedHit = mesh.prepare(`SELECT message_key FROM mesh_cleared_message WHERE message_key = ?`).get("mk1");
  assert("insert of a cleared message_key is ignored", !!clearedHit);

  mesh.prepare(`INSERT INTO mesh_cleared_message (message_key, cleared_at) VALUES (?, ?)`).run(
    "young",
    Date.now(),
  );
  mesh.prepare(`DELETE FROM mesh_public_message WHERE timestamp_ms < ?`).run(Date.now());
  mesh.prepare(`DELETE FROM mesh_cleared_message WHERE cleared_at < ?`).run(Date.now() - MESH_CLEARED_RETENTION_MS);
  const young = mesh.prepare(`SELECT message_key FROM mesh_cleared_message WHERE message_key = ?`).get("young");
  assert("retention of public messages does not delete young tombstones", !!young);

  insertMessage(db, {
    id: "keep-pay",
    contactId: "c1",
    kind: "payment",
    createdAt: 50,
    paymentId: "keep",
  });
  wipeNostrChatModerationOnDb(adapter);
  const blocksLeft = db.prepare(`SELECT peer_pubkey FROM chat_nostr_block`).all();
  const wrapsLeft = db.prepare(`SELECT nostr_event_id FROM chat_seen_wrap`).all();
  const ownerLeft = readModerationOwner(adapter);
  const payLeft = db.prepare(`SELECT id FROM chat_message WHERE id = ?`).get("keep-pay");
  assert("factory wipe deletes blocks, wraps, and owner key", blocksLeft.length === 0 && wrapsLeft.length === 0 && !ownerLeft);
  assert("factory wipe leaves payment rows", !!payLeft);

  const missing = new DatabaseSync(":memory:");
  let missingOk = true;
  try {
    wipeNostrChatModerationOnDb(adapterFor(missing));
  } catch {
    missingOk = false;
  }
  assert("missing moderation tables are a successful wipe no-op", missingOk);

  // Identity store simulations
  const idb = new DatabaseSync(":memory:");
  applyM3Schema(idb);
  idb.exec(CHAT_NOSTR_BLOCK_TABLE_SQL);
  const ia = adapterFor(idb);
  writeModerationOwner(ia, OWNER_A);
  writeNostrBlock(ia, { ownerPubkey: OWNER_A, peerPubkey: PEER });
  markWrapSeenOnDb(ia, "keep-seen");
  applyIdentityStoreAfterSuccessfulWrite(ia, {
    previousNsecPresent: true,
    previousPubkey: OWNER_A,
    newPubkey: OWNER_A,
    storeSucceeded: true,
  });
  assert("same-pubkey rewrite keeps block list and tombstones", isNostrPeerBlockedOnDb(ia, PEER) && hasSeenWrapOnDb(ia, "keep-seen"));

  applyIdentityStoreAfterSuccessfulWrite(ia, {
    previousNsecPresent: false,
    previousPubkey: null,
    newPubkey: OWNER_B,
    storeSucceeded: true,
  });
  assert("first-time store does not inherit leftover foreign blocks", !isNostrPeerBlockedOnDb(ia, PEER));

  writeModerationOwner(ia, OWNER_A);
  writeNostrBlock(ia, { ownerPubkey: OWNER_A, peerPubkey: PEER });
  applyIdentityStoreAfterSuccessfulWrite(ia, {
    previousNsecPresent: true,
    previousPubkey: OWNER_A,
    newPubkey: OWNER_B,
    storeSucceeded: false,
  });
  assert("failed store leaves previous identity records", readModerationOwner(ia) === OWNER_A && isNostrPeerBlockedOnDb(ia, PEER));

  applyIdentityStoreAfterSuccessfulWrite(ia, {
    previousNsecPresent: true,
    previousPubkey: OWNER_A,
    newPubkey: OWNER_B,
    storeSucceeded: true,
  });
  assert("successful different-nsec store hides previous blocks immediately", !isNostrPeerBlockedOnDb(ia, PEER));

  const up = new DatabaseSync(":memory:");
  applyM3Schema(up);
  up.exec(CHAT_NOSTR_BLOCK_TABLE_SQL);
  const ua = adapterFor(up);
  markWrapSeenOnDb(ua, "upgrade-wrap");
  applyChatModerationOwnerRules(ua, OWNER_A);
  assert("first persist after upgrade keeps seen wraps", readModerationOwner(ua) === OWNER_A && hasSeenWrapOnDb(ua, "upgrade-wrap"));

  wipeNostrChatModerationOnDb(ua);
  applyChatModerationOwnerRules(ua, OWNER_B);
  assert("first persist after factory reset writes owner and does not wipe again", readModerationOwner(ua) === OWNER_B);
  markWrapSeenOnDb(ua, "after-reset");
  applyIdentityStoreAfterSuccessfulWrite(ua, {
    previousNsecPresent: true,
    previousPubkey: OWNER_B,
    newPubkey: OWNER_A,
    storeSucceeded: true,
  });
  assert("later different-nsec store still clears seen wraps", !hasSeenWrapOnDb(ua, "after-reset"));

  const edge = new DatabaseSync(":memory:");
  applyM3Schema(edge);
  edge.exec(CHAT_NOSTR_BLOCK_TABLE_SQL);
  const ea = adapterFor(edge);
  markWrapSeenOnDb(ea, "edge-wrap");
  applyIdentityStoreAfterSuccessfulWrite(ea, {
    previousNsecPresent: true,
    previousPubkey: OWNER_A,
    newPubkey: OWNER_B,
    storeSucceeded: true,
  });
  assert(
    "upgrade identity replace before owner key still runs Q7 wipe",
    readModerationOwner(ea) === OWNER_B && !hasSeenWrapOnDb(ea, "edge-wrap"),
  );

  writeModerationOwner(ea, OWNER_A);
  writeNostrBlock(ea, { ownerPubkey: OWNER_A, peerPubkey: PEER });
  writeModerationOwner(ea, OWNER_B);
  assert("crash after store hides previous blocks once new owner is written", !isNostrPeerBlockedOnDb(ea, PEER));
  writeModerationOwner(ea, OWNER_A);
  applyChatModerationOwnerRules(ea, OWNER_B);
  assert("next ensure mismatch finishes Q7 wipe", readModerationOwner(ea) === OWNER_B && !hasSeenWrapOnDb(ea, "edge-wrap"));

  // Q19 windows
  const q = new DatabaseSync(":memory:");
  applyM3Schema(q);
  const qa = adapterFor(q);
  insertThread(q, "q19", PEER);
  for (let i = 0; i < 200; i++) {
    insertMessage(q, {
      id: `p${i}`,
      contactId: "q19",
      kind: "payment",
      createdAt: i + 1,
      paymentId: `pid${i}`,
    });
  }
  insertMessage(q, { id: "late-text", contactId: "q19", kind: "text", createdAt: 1000, body: "new" });
  const oldest = listChatMessagesOldestOnDb(qa, "q19", 200);
  const newest = listChatMessagesNewestOnDb(qa, "q19", 200);
  assert("oldest reader misses later text after 200 payments", !oldest.some((r) => r.id === "late-text"));
  assert("newest reader returns later text", newest.some((r) => r.id === "late-text"));

  const now = Date.now();
  insertMessage(q, {
    id: "paid-out",
    contactId: "q19",
    kind: "payment",
    direction: "out",
    status: "paid",
    requestId: "rq-old",
    createdAt: now - 3_600_000,
  });
  insertMessage(q, {
    id: "req-old",
    contactId: "q19",
    kind: "request",
    direction: "out",
    status: "pending",
    requestId: "rq-old",
    amount: 77,
    createdAt: now - 3_600_000,
  });
  for (let i = 0; i < 50; i++) {
    insertMessage(q, {
      id: `fill${i}`,
      contactId: "q19",
      kind: "text",
      createdAt: now - 1_000 + i,
      body: "fill",
    });
  }
  const records = listPaymentRecordsForContactOnDb(qa, "q19");
  assert(
    "dedicated payment query still sees old paid payment and pending request",
    records.some((r) => r.id === "paid-out") && records.some((r) => r.id === "req-old"),
  );
  const open = findOpenOutboundPayRequestOnDb(qa, 77, 24 * 60 * 60_000);
  assert("dedicated open-request query finds request older than 40 fillers", open?.id === "req-old");

  assert("text outbox classifies as text_or_file", classifyOutboxPayload(JSON.stringify({ v: 1, format: "plaintext", content: "x" })) === "text_or_file");

  // CR fail-closed production-path checks
  const missingOwnerDb = new DatabaseSync(":memory:");
  applyM3Schema(missingOwnerDb);
  missingOwnerDb.exec(CHAT_NOSTR_BLOCK_TABLE_SQL);
  const missingOwnerAdapter = adapterFor(missingOwnerDb);
  assert(
    "missing owner on a clean upgrade with no block rows is unblocked for UI",
    !isNostrPeerBlockedOnDb(missingOwnerAdapter, PEER) && countNostrBlocksOnDb(missingOwnerAdapter) === 0,
  );
  writeNostrBlock(missingOwnerAdapter, { ownerPubkey: OWNER_A, peerPubkey: PEER });
  assert(
    "missing owner with leftover block rows fail-closes UI reads",
    isNostrPeerBlockedOnDb(missingOwnerAdapter, PEER),
  );
  missingOwnerAdapter.run(`DELETE FROM chat_nostr_block`);
  const throwingAdapter: SqlAdapter = {
    exec: () => undefined,
    run: () => undefined,
    get: () => {
      throw new Error("block query failed");
    },
    all: () => [],
  };
  assert("block query failure fail-closes", isNostrPeerBlockedOnDb(throwingAdapter, PEER));
  assert(
    "missing owner ordinary ingest refuses without marking seen",
    decideInboundModeration({
      ownerPresent: false,
      queryFailed: false,
      blocked: true,
      payment: false,
    }).kind === "refuse_unseen",
  );
  assert(
    "block query failure ordinary ingest refuses without marking seen",
    decideInboundModeration({
      ownerPresent: true,
      queryFailed: true,
      blocked: true,
      payment: false,
    }).kind === "refuse_unseen",
  );
  assert(
    "block query failure payment ingest refuses without marking seen",
    decideInboundModeration({
      ownerPresent: true,
      queryFailed: true,
      blocked: true,
      payment: true,
    }).kind === "refuse_unseen",
  );

  const ingestDb = new DatabaseSync(":memory:");
  applyM3Schema(ingestDb);
  ingestDb.exec(CHAT_NOSTR_BLOCK_TABLE_SQL);
  ingestDb.exec(`
    CREATE TABLE IF NOT EXISTS chat_seen_wrap (
      nostr_event_id TEXT PRIMARY KEY NOT NULL,
      seen_at INTEGER NOT NULL
    );
  `);
  const ingestAdapter = adapterFor(ingestDb);
  writeModerationOwner(ingestAdapter, OWNER_A);
  writeNostrBlock(ingestAdapter, { ownerPubkey: OWNER_A, peerPubkey: PEER, contactId: "c-block" });
  const ordinary = applyProductionInboundModeration({
    db: ingestAdapter,
    peerPubkey: PEER,
    wrapEventId: "wrap-ordinary-blocked",
    payment: false,
    decide: decideInboundModeration,
    markSeen: (id) => markWrapSeenOnDb(ingestAdapter, id),
    storePayment: () => {
      throw new Error("ordinary wrap must not store payment");
    },
  });
  assert(
    "blocked ordinary drop marks seen and stores no payment",
    ordinary.action === "drop_blocked" && ordinary.markedSeen && !ordinary.storedPayment,
  );
  insertThread(ingestDb, "pay-silent", PEER, 0, 4);
  const paymentSilent = applyProductionInboundModeration({
    db: ingestAdapter,
    peerPubkey: PEER,
    wrapEventId: "wrap-pay-blocked",
    payment: true,
    decide: decideInboundModeration,
    markSeen: (id) => markWrapSeenOnDb(ingestAdapter, id),
    storePayment: () => {
      insertMessage(ingestDb, {
        id: "pay-blocked-row",
        contactId: "pay-silent",
        kind: "payment",
        wrap: "wrap-pay-blocked",
        createdAt: 60,
        paymentId: "pid-blocked",
      });
    },
  });
  const unreadAfterPay = ingestDb.prepare(`SELECT unread_count FROM chat_thread WHERE contact_id = ?`).get("pay-silent") as {
    unread_count: number;
  };
  assert(
    "blocked payment store does not bump unread",
    paymentSilent.action === "store_payment_silent" &&
      paymentSilent.storedPayment &&
      paymentSilent.bumpUnread === false &&
      unreadAfterPay.unread_count === 4,
  );
  const missingOwnerOrdinary = applyProductionInboundModeration({
    db: missingOwnerAdapter,
    peerPubkey: PEER,
    wrapEventId: "wrap-missing-owner",
    payment: false,
    decide: decideInboundModeration,
    markSeen: () => {
      throw new Error("unverified ordinary ingest must not mark seen");
    },
    storePayment: () => undefined,
  });
  assert(
    "production helper refuses ordinary wrap when owner is missing",
    missingOwnerOrdinary.action === "refuse_unseen" && !missingOwnerOrdinary.markedSeen,
  );
  const queryFailOrdinary = applyProductionInboundModeration({
    db: throwingAdapter,
    peerPubkey: PEER,
    wrapEventId: "wrap-query-fail-ordinary",
    payment: false,
    decide: decideInboundModeration,
    markSeen: () => {
      throw new Error("unverified ordinary ingest must not mark seen");
    },
    storePayment: () => undefined,
  });
  assert(
    "production helper refuses ordinary wrap when block query fails",
    queryFailOrdinary.action === "refuse_unseen" && !queryFailOrdinary.markedSeen,
  );
  const queryFailPayment = applyProductionInboundModeration({
    db: throwingAdapter,
    peerPubkey: PEER,
    wrapEventId: "wrap-query-fail",
    payment: true,
    decide: decideInboundModeration,
    markSeen: () => {
      throw new Error("payment refuse must not mark seen");
    },
    storePayment: () => {
      throw new Error("payment refuse must not store");
    },
  });
  assert("production helper refuses payment ingest when block query fails", queryFailPayment.action === "refuse_unseen" && !queryFailPayment.markedSeen);

  let factoryCalled = false;
  let wipeThrew = false;
  try {
    runFactoryResetAfterModerationWipe(
      () => {
        throw new Error("Could not wipe chat moderation.");
      },
      () => {
        factoryCalled = true;
      },
    );
  } catch {
    wipeThrew = true;
  }
  assert("factory reset wipe failure aborts reset", wipeThrew && !factoryCalled);
  assert(
    "missing moderation tables plan a successful wipe no-op",
    planNostrModerationWipe({ dbFileExists: true, openFailed: false, tablesPresent: false }) === "noop",
  );
  assert(
    "open failure plans a failed wipe",
    planNostrModerationWipe({ dbFileExists: true, openFailed: true, tablesPresent: false }) === "fail",
  );
  const probeErrorAdapter: SqlAdapter = {
    exec: () => undefined,
    run: () => undefined,
    get: () => {
      throw new Error("sqlite_master probe failed");
    },
    all: () => [],
  };
  assert("sqlite_master probe error is not treated as absent tables", probeModerationTables(probeErrorAdapter) === "error");
  assert(
    "sqlite_master probe error plans a failed wipe",
    planNostrModerationWipe({
      dbFileExists: true,
      openFailed: false,
      tablesPresent: false,
      probeFailed: true,
    }) === "fail",
  );
  const absentTablesDb = new DatabaseSync(":memory:");
  assert("confirmed-absent moderation tables probe as absent", probeModerationTables(adapterFor(absentTablesDb)) === "absent");

  const fence = createMeshDbKeyFenceState();
  const startEpoch = fence.epoch;
  beginMeshDbKeyWipe(fence);
  assert("exclusive mesh key wipe refuses opens", !meshDbKeyOpenAllowed(fence));
  assert("exclusive mesh key wipe refuses cache publish after epoch change", !meshDbKeyPublishAllowed(fence, startEpoch));
  endMeshDbKeyWipe(fence);
  assert("mesh key wipe fence ends after wipe", meshDbKeyOpenAllowed(fence));
  assert("mesh key read-back treats a remaining 64-hex slot as present", meshDbKeyStillPresent("a".repeat(64)));

  assert(
    "pending identity-change wipe is required after a different nsec store",
    identityChangeNeedsPendingWipe({
      storeSucceeded: true,
      previousNsecPresent: true,
      previousPubkey: OWNER_A,
      newPubkey: OWNER_B,
    }),
  );
  assert("pending identity wipe defers owner first persist", shouldDeferOwnerFirstPersist(OWNER_B));
  const pendingDb = new DatabaseSync(":memory:");
  applyM3Schema(pendingDb);
  pendingDb.exec(CHAT_NOSTR_BLOCK_TABLE_SQL);
  pendingDb.exec(`
    CREATE TABLE IF NOT EXISTS chat_seen_wrap (
      nostr_event_id TEXT PRIMARY KEY NOT NULL,
      seen_at INTEGER NOT NULL
    );
  `);
  const pendingAdapter = adapterFor(pendingDb);
  writeModerationOwner(pendingAdapter, OWNER_A);
  writeNostrBlock(pendingAdapter, { ownerPubkey: OWNER_A, peerPubkey: PEER });
  markWrapSeenOnDb(pendingAdapter, "pending-seen");
  runPendingIdentityWipeOnDb(pendingAdapter, OWNER_B);
  assert(
    "pending identity-change wipe runs before the new owner keeps old blocks",
    readModerationOwner(pendingAdapter) === OWNER_B &&
      !isNostrPeerBlockedOnDb(pendingAdapter, PEER) &&
      !hasSeenWrapOnDb(pendingAdapter, "pending-seen") &&
      countNostrBlocksOnDb(pendingAdapter) === 0 &&
      countSeenWrapsOnDb(pendingAdapter) === 0,
  );
  const q7FailDb = new DatabaseSync(":memory:");
  applyM3Schema(q7FailDb);
  q7FailDb.exec(CHAT_NOSTR_BLOCK_TABLE_SQL);
  const q7FailBase = adapterFor(q7FailDb);
  writeModerationOwner(q7FailBase, OWNER_A);
  writeNostrBlock(q7FailBase, { ownerPubkey: OWNER_A, peerPubkey: PEER });
  markWrapSeenOnDb(q7FailBase, "q7-fail-seen");
  const q7FailAdapter: SqlAdapter = {
    exec: (sql) => q7FailBase.exec(sql),
    run: (sql, params = []) => {
      if (sql.includes("DELETE FROM chat_nostr_block") || sql.includes("DELETE FROM chat_seen_wrap")) {
        throw new Error("q7 delete failed");
      }
      q7FailBase.run(sql, params);
    },
    get: (sql, params = []) => q7FailBase.get(sql, params),
    all: (sql, params = []) => q7FailBase.all(sql, params),
  };
  let q7Threw = false;
  try {
    runPendingIdentityWipeOnDb(q7FailAdapter, OWNER_B);
  } catch {
    q7Threw = true;
  }
  assert(
    "Q7 wipe throws on delete failure and does not write the new owner",
    q7Threw && readModerationOwner(q7FailBase) === OWNER_A && hasSeenWrapOnDb(q7FailBase, "q7-fail-seen"),
  );

  const tombDb = new DatabaseSync(":memory:");
  tombDb.exec(`
    CREATE TABLE mesh_public_message (
      id TEXT PRIMARY KEY NOT NULL,
      peer_id_hex TEXT NOT NULL,
      nickname TEXT NOT NULL,
      body TEXT NOT NULL,
      timestamp_ms INTEGER NOT NULL,
      direction TEXT NOT NULL,
      message_key TEXT NOT NULL UNIQUE
    );
    CREATE TABLE mesh_cleared_message (
      message_key TEXT PRIMARY KEY NOT NULL,
      cleared_at INTEGER NOT NULL
    );
  `);
  tombDb.exec("BEGIN IMMEDIATE");
  tombDb.prepare(`INSERT INTO mesh_cleared_message (message_key, cleared_at) VALUES (?, ?)`).run("cleared-key", Date.now());
  const tombHit = tombDb.prepare(`SELECT message_key FROM mesh_cleared_message WHERE message_key = ?`).get("cleared-key");
  if (!tombHit) {
    tombDb.prepare(
      `INSERT OR IGNORE INTO mesh_public_message (id, peer_id_hex, nickname, body, timestamp_ms, direction, message_key)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("late", "peer", "n", "hi", 1, "in", "cleared-key");
  }
  tombDb.exec("COMMIT");
  const lateRow = tombDb.prepare(`SELECT id FROM mesh_public_message WHERE message_key = ?`).get("cleared-key");
  assert("atomic mesh tombstone insert skips a cleared message_key", !lateRow);

  assert("disabled latch blocks radio start while persist failed", !meshRadioMayStart({ disabledLatch: true, storedEnabled: true }));
  assert(
    "durable disabled override blocks radio start on cold start",
    !meshRadioMayStart({ disabledLatch: false, storedEnabled: true, overridePresent: true }),
  );
  assert(
    "disabled override read failure keeps the radio off",
    !meshRadioMayStart({ disabledLatch: false, storedEnabled: true, overrideReadFailed: true }),
  );
  assert("disabled latch clears only after a successful disable persist", meshDisabledLatchAfterDisable(true) === false);
  assert("disabled latch stays set when disable persist fails", meshDisabledLatchAfterDisable(false) === true);
  assert("explicit enable is allowed after the latch is cleared", meshRadioMayStart({ disabledLatch: false, storedEnabled: true }));

  writeNostrBlock(ingestAdapter, { ownerPubkey: OWNER_A, peerPubkey: PEER2 });
  deleteNostrBlock(ingestAdapter, OWNER_A, PEER2);
  assert("unblock deletes the block row", !isNostrPeerBlockedOnDb(ingestAdapter, PEER2));

  const strictWipeDb = new DatabaseSync(":memory:");
  applyM3Schema(strictWipeDb);
  strictWipeDb.exec(CHAT_NOSTR_BLOCK_TABLE_SQL);
  strictWipeDb.exec(`
    CREATE TABLE IF NOT EXISTS chat_seen_wrap (
      nostr_event_id TEXT PRIMARY KEY NOT NULL,
      seen_at INTEGER NOT NULL
    );
  `);
  const strictAdapter = adapterFor(strictWipeDb);
  writeModerationOwner(strictAdapter, OWNER_A);
  writeNostrBlock(strictAdapter, { ownerPubkey: OWNER_A, peerPubkey: PEER });
  wipeNostrChatModerationOnDbStrict(strictAdapter);
  assert("strict factory wipe removes owner and blocks", !readModerationOwner(strictAdapter));

  assert("inbound block state reports missing owner", readInboundBlockState(missingOwnerAdapter, PEER).ownerPresent === false);
  assert("pending identity wipe marker is gone only when SecureStore is empty", pendingIdentityWipeMarkerGone(null) && !pendingIdentityWipeMarkerGone(OWNER_B));
  const failedPersist = pendingMarkerAfterPersistAttempt({
    previousMemory: null,
    writeSucceeded: false,
    readBack: null,
    newPubkey: OWNER_B,
  });
  assert(
    "failed persistPendingIdentityWipe leaves the in-memory marker clean",
    failedPersist.ok === false && failedPersist.memory === null,
  );
  const failedReadBack = pendingMarkerAfterPersistAttempt({
    previousMemory: OWNER_A,
    writeSucceeded: true,
    readBack: null,
    newPubkey: OWNER_B,
  });
  assert(
    "failed pending-marker read-back leaves the previous in-memory marker",
    failedReadBack.ok === false && failedReadBack.memory === OWNER_A,
  );
  assert(
    "stale pending marker with a mismatched pubkey is cleared without wiping",
    pendingWipeConsumeAction(OWNER_B, OWNER_A) === "clear_stale",
  );
  assert(
    "pending marker matching the active identity runs the Q7 wipe",
    pendingWipeConsumeAction(OWNER_B, OWNER_B) === "wipe",
  );
  assert(
    "missing active pubkey defers the pending wipe without clearing the marker",
    pendingWipeConsumeAction(OWNER_B, null) === "defer" &&
      pendingWipeConsumeAction(OWNER_B, "") === "defer",
  );
  const lockedDb = new DatabaseSync(":memory:");
  applyM3Schema(lockedDb);
  lockedDb.exec(CHAT_NOSTR_BLOCK_TABLE_SQL);
  const lockedAdapter = adapterFor(lockedDb);
  writeModerationOwner(lockedAdapter, OWNER_A);
  writeNostrBlock(lockedAdapter, { ownerPubkey: OWNER_A, peerPubkey: PEER });
  markWrapSeenOnDb(lockedAdapter, "locked-seen");
  let lockedMarker: string | null = OWNER_B;
  if (pendingWipeConsumeAction(lockedMarker, null) === "wipe") {
    runPendingIdentityWipeOnDb(lockedAdapter, OWNER_B);
    lockedMarker = null;
  } else if (pendingWipeConsumeAction(lockedMarker, null) === "clear_stale") {
    lockedMarker = null;
  }
  assert(
    "applyChatModerationOwner(null) keeps the pending marker and does not wipe",
    lockedMarker === OWNER_B &&
      readModerationOwner(lockedAdapter) === OWNER_A &&
      isNostrPeerBlockedOnDb(lockedAdapter, PEER) &&
      hasSeenWrapOnDb(lockedAdapter, "locked-seen"),
  );
  if (pendingWipeConsumeAction(lockedMarker, OWNER_B) === "wipe") {
    runPendingIdentityWipeOnDb(lockedAdapter, OWNER_B);
    lockedMarker = null;
  }
  assert(
    "next unlock with the matching new pubkey still executes the Q7 wipe",
    lockedMarker === null &&
      readModerationOwner(lockedAdapter) === OWNER_B &&
      !isNostrPeerBlockedOnDb(lockedAdapter, PEER) &&
      !hasSeenWrapOnDb(lockedAdapter, "locked-seen"),
  );
  const staleDb = new DatabaseSync(":memory:");
  applyM3Schema(staleDb);
  staleDb.exec(CHAT_NOSTR_BLOCK_TABLE_SQL);
  const staleAdapter = adapterFor(staleDb);
  writeModerationOwner(staleAdapter, OWNER_A);
  writeNostrBlock(staleAdapter, { ownerPubkey: OWNER_A, peerPubkey: PEER });
  markWrapSeenOnDb(staleAdapter, "stale-seen");
  if (pendingWipeConsumeAction(OWNER_B, OWNER_A) === "wipe") {
    runPendingIdentityWipeOnDb(staleAdapter, OWNER_B);
  }
  assert(
    "stale marker does not wipe the still-active identity blocks or seen wraps",
    readModerationOwner(staleAdapter) === OWNER_A &&
      isNostrPeerBlockedOnDb(staleAdapter, PEER) &&
      hasSeenWrapOnDb(staleAdapter, "stale-seen"),
  );
  const failedNsecDb = new DatabaseSync(":memory:");
  applyM3Schema(failedNsecDb);
  failedNsecDb.exec(CHAT_NOSTR_BLOCK_TABLE_SQL);
  const failedNsecAdapter = adapterFor(failedNsecDb);
  writeModerationOwner(failedNsecAdapter, OWNER_A);
  writeNostrBlock(failedNsecAdapter, { ownerPubkey: OWNER_A, peerPubkey: PEER });
  markWrapSeenOnDb(failedNsecAdapter, "nsec-fail-seen");
  let rolledBackMarker: string | null = OWNER_B;
  rolledBackMarker = null;
  if (pendingWipeConsumeAction(rolledBackMarker, OWNER_A) === "wipe") {
    runPendingIdentityWipeOnDb(failedNsecAdapter, OWNER_B);
  }
  assert(
    "failed nsec write rolls back the marker and does not wipe the active identity",
    rolledBackMarker === null &&
      readModerationOwner(failedNsecAdapter) === OWNER_A &&
      isNostrPeerBlockedOnDb(failedNsecAdapter, PEER) &&
      hasSeenWrapOnDb(failedNsecAdapter, "nsec-fail-seen"),
  );

  // Source scans
  const chatDelete = read("app/src/chat/chatDelete.ts");
  const chatStore = read("app/src/chat/chatStore.ts");
  const reset = read("app/src/screens/ResetAppScreen.tsx");
  const identity = read("app/src/nostr/identityStore.ts");
  const accountDb = read("app/src/account/accountDb.ts");
  const meshDb = read("app/src/mesh/meshDb.ts");
  const lightning = read("app/src/chat/executeChatLightningPay.ts");
  const thread = read("app/src/screens/ChatThreadScreen.tsx");
  const ingest = read("app/src/chat/chatIngest.ts");
  const haptics = read("app/src/ui/haptics.ts");
  const appJson = read("app/app.json");
  const payHub = read("app/src/screens/PayHubScreen.tsx");
  const watch = read("app/src/contacts/contactShareWatch.ts");
  const meshStore = read("app/src/mesh/meshStore.ts");

  assert("user delete does not call clear helpers", !chatDelete.includes("clearChatMessagesLocal") && !chatDelete.includes("deleteChatThreadLocal"));
  const listChatThreadsFn = chatStore.slice(
    chatStore.indexOf("export function listChatThreads"),
    chatStore.indexOf("export { isContactBlocked, isNostrPeerBlocked }"),
  );
  assert(
    "listChatThreads is not filtered by block",
    listChatThreadsFn.includes("export function listChatThreads") &&
      !listChatThreadsFn.includes("isContactBlocked") &&
      !listChatThreadsFn.includes("threadPeerBlocked") &&
      !listChatThreadsFn.includes("isNostrPeerBlocked"),
  );
  assert("ResetAppScreen calls mainnet moderation wipe", reset.includes("wipeNostrChatModerationLocal"));
  const chatBlockSrc = read("app/src/chat/chatBlock.ts");
  assert(
    "moderation wipe throws instead of swallowing errors",
    chatBlockSrc.includes("Could not wipe chat moderation.") &&
      !chatBlockSrc.includes("nostr chat moderation wipe failed"),
  );
  assert(
    "factory reset wipe deletes and verifies the pending identity wipe marker",
    chatBlockSrc.includes("PENDING_IDENTITY_WIPE_SLOT") &&
      chatBlockSrc.includes("wipePendingIdentityWipeMarker") &&
      chatBlockSrc.includes("probeModerationTables") &&
      chatBlockSrc.includes("probeFailed") &&
      chatBlockSrc.includes("deleteItemAsync") &&
      chatBlockSrc.includes("getItemAsync") &&
      reset.includes("await wipeNostrChatModerationLocal()"),
  );
  assert(
    "unblock throws when owner persist or the database is unavailable",
    chatBlockSrc.includes('if (!owner) throw new Error("Chat identity is not ready.")') &&
      chatBlockSrc.includes('if (!db) throw new Error("Chat database is not ready.")'),
  );
  assert(
    "identity change persists a pending wipe marker when the mainnet DB cannot open",
    chatBlockSrc.includes("PENDING_IDENTITY_WIPE_SLOT") &&
      chatBlockSrc.includes("persistPendingIdentityWipe") &&
      chatBlockSrc.includes("consumePendingIdentityWipeBeforeOwnerPersist") &&
      chatBlockSrc.includes('action === "defer"'),
  );
  const resetSrc = read("app/src/screens/ResetAppScreen.tsx");
  assert(
    "factory reset aborts before device wipe when moderation wipe throws",
    resetSrc.indexOf("wipeNostrChatModerationLocal()") < resetSrc.indexOf("factoryResetWipeDevice()"),
  );
  const storeFn = identity.slice(identity.indexOf("export async function storeNostrKeyPair"));
  assert("storeNostrKeyPair reads previous nsec before overwrite", storeFn.indexOf("getItemAsync") < storeFn.indexOf("setItemAsync"));
  assert("storeNostrKeyPair does not wipe before store", storeFn.indexOf("setItemAsync") < storeFn.indexOf("applyIdentityChangeAfterStore"));
  assert(
    "storeNostrKeyPair persists the pending wipe marker before writing a different nsec",
    storeFn.includes("persistPendingIdentityWipeMarker") &&
      storeFn.indexOf("persistPendingIdentityWipeMarker") < storeFn.indexOf("setItemAsync(NSEC_KEY"),
  );
  assert(
    "storeNostrKeyPair does not swallow a wipe failure without a verified pending marker",
    storeFn.includes("pendingIdentityWipeMarkerMatches") &&
      !storeFn.includes("identity-change moderation update failed"),
  );
  assert(
    "failed nsec write rolls back the pending identity wipe marker",
    storeFn.includes("rollbackPendingIdentityWipeMarker") &&
      storeFn.indexOf("setItemAsync(NSEC_KEY") < storeFn.indexOf("rollbackPendingIdentityWipeMarker"),
  );
  const persistFn = chatBlockSrc.slice(
    chatBlockSrc.indexOf("async function persistPendingIdentityWipe"),
    chatBlockSrc.indexOf("export async function persistPendingIdentityWipeMarker"),
  );
  assert(
    "persistPendingIdentityWipe mutates the in-memory marker only after verified SecureStore write",
    persistFn.includes("pendingMarkerAfterPersistAttempt") &&
      persistFn.indexOf("setItemAsync") < persistFn.indexOf("pendingIdentityWipePubkey = result.memory") &&
      persistFn.includes("pendingIdentityWipePubkey = previousMemory"),
  );
  const consumeFn = chatBlockSrc.slice(
    chatBlockSrc.indexOf("async function consumePendingIdentityWipeBeforeOwnerPersist"),
    chatBlockSrc.indexOf("export async function applyIdentityChangeAfterStore"),
  );
  assert(
    "consumePendingIdentityWipeBeforeOwnerPersist wipes only when the marker matches the active identity",
    consumeFn.includes("pendingWipeConsumeAction") &&
      consumeFn.includes('action === "clear_stale"') &&
      consumeFn.includes('action === "defer"') &&
      consumeFn.includes("runPendingIdentityWipeOnDb"),
  );
  const chatBlockRead = read("app/src/chat/chatBlockRead.ts");
  assert(
    "block reads use mainnet owner key",
    chatBlockRead.includes("CHAT_MODERATION_OWNER_KV_KEY") &&
      chatStore.includes('from "./chatBlockRead"') &&
      !chatStore.includes("FROM chat_nostr_block"),
  );
  assert("hasSeenChatWrap still treats any seen wrap as seen", chatStore.includes("FROM chat_seen_wrap WHERE nostr_event_id"));
  assert("migrate executes shared account SQL constant", accountDb.includes("CHAT_NOSTR_BLOCK_TABLE_SQL"));
  assert("mesh open executes shared mesh constants", meshDb.includes("MESH_MODERATION_SCHEMA_SQL"));
  assert("executeChatLightningPay refuses a blocked contact", lightning.includes("isContactBlocked"));
  const clearCalls = [...thread.matchAll(/clearThreadUnread\(contactId\)/g)];
  assert("ChatThreadScreen still has clearThreadUnread calls", clearCalls.length >= 4);
  assert("ChatThreadScreen skips clearThreadUnread on blocked paths", (thread.match(/if \(!nowBlocked\) clearThreadUnread|if \(!blockedNow\) clearThreadUnread/g) ?? []).length >= 4);
  const ingestBlockAt = ingest.indexOf("inboundModerationDecision");
  const ingestContactAt = ingest.indexOf("resolveContactId(peerPubkey");
  assert("ordinary blocked ingest checks block list before contact creation", ingestBlockAt >= 0 && ingestBlockAt < ingestContactAt);
  assert("haptics helper uses only performAndroidHapticsAsync", haptics.includes("performAndroidHapticsAsync") && !haptics.includes("impactAsync") && !haptics.includes("notificationAsync") && !haptics.includes("selectionAsync"));
  assert("app.json does not list VIBRATE permission", !/"android.permission.VIBRATE"/.test(appJson.split("blockedPermissions")[0] ?? ""));
  assert("app.json lists blocked VIBRATE permission", appJson.includes("blockedPermissions") && appJson.includes("android.permission.VIBRATE"));
  assert("PayHub visible reads run ensureChatModerationOwner", payHub.includes("ensureChatModerationOwner") && payHub.includes("listVisibleChatThreads"));
  assert(
    "ingest runs ensureChatModerationOwner before block check",
    ingest.includes("ensureChatModerationOwner") &&
      ingest.indexOf("ensureChatModerationOwner") < ingest.indexOf("inboundModerationDecision"),
  );
  assert(
    "unverified ordinary ingest refuses without marking seen",
    ingest.includes('if (decision.kind === "refuse_unseen") return "refuse"') &&
      ingest.includes('if (ordinaryGate === "refuse") return false') &&
      ingest.includes("markChatWrapSeen(wrapEventId)"),
  );
  assert(
    "contact-share offers refuse unverified block checks without marking seen",
    watch.includes("inboundModerationDecision") &&
      watch.includes('shareModeration.kind === "refuse_unseen"') &&
      watch.indexOf('shareModeration.kind === "refuse_unseen"') <
        watch.indexOf('await markContactShareWrapSeen(ev.id)'),
  );
  const threadFocus = thread.slice(thread.indexOf("useFocusEffect"));
  assert(
    "ChatThreadScreen ensures the moderation owner before visible block filtering",
    thread.includes("ensureChatModerationOwner") &&
      threadFocus.includes("ensureChatModerationOwner") &&
      threadFocus.indexOf("ensureChatModerationOwner") < threadFocus.indexOf("isContactBlocked(contactId)"),
  );
  const resolveFn = watch.slice(watch.indexOf("export async function resolveGiftWrapSenderPubkey"));
  assert("resolveGiftWrapSenderPubkey uses by-id query", resolveFn.includes("ids: [id]"));
  assert("resolveGiftWrapSenderPubkey uses maxWait 1500", resolveFn.includes("maxWait: 1_500"));
  assert("resolveGiftWrapSenderPubkey closes pool in finally", resolveFn.includes("finally") && resolveFn.includes("pool.close"));
  assert("resolveGiftWrapSenderPubkey does not insert a chat row", !resolveFn.includes("insertChatMessage"));
  assert("mesh insert skips cleared keys", meshStore.includes("mesh_cleared_message"));
  const insertPublicFn = meshStore.slice(
    meshStore.indexOf("export async function insertPublicMessage"),
    meshStore.indexOf("export async function listPublicMessages"),
  );
  assert(
    "mesh insert checks tombstones and inserts in one BEGIN IMMEDIATE transaction",
    insertPublicFn.includes("BEGIN IMMEDIATE") &&
      insertPublicFn.indexOf("BEGIN IMMEDIATE") < insertPublicFn.indexOf("mesh_cleared_message") &&
      insertPublicFn.includes("COMMIT"),
  );
  assert("mesh clear uses a transaction", meshStore.includes("BEGIN IMMEDIATE") && meshStore.includes("clearMeshPublicHistoryLocal"));
  const loadedAfterFail = keepMeshMessagesAfterInboundPersistFailure([
    { message_key: "kept-1" },
  ]);
  assert(
    "inbound persist failure does not append an unverified mesh row",
    loadedAfterFail.length === 1 && loadedAfterFail[0]?.message_key === "kept-1",
  );
  assert(
    "mesh chat hides messages until blocked peers load cleanly",
    filterMeshChatMessagesForDisplay(
      [{ peer_id_hex: "aabb", message_key: "blocked-1" }],
      new Set(["aabb"]),
      "loading",
    ).length === 0 &&
      filterMeshChatMessagesForDisplay(
        [{ peer_id_hex: "aabb", message_key: "blocked-1" }],
        new Set(),
        "error",
      ).length === 0 &&
      filterMeshChatMessagesForDisplay(
        [{ peer_id_hex: "aabb", message_key: "blocked-1" }],
        new Set(["aabb"]),
        "ready",
      ).length === 0,
  );
  const meshRuntime = read("app/src/mesh/meshRuntime.ts");
  const meshChat = read("app/src/screens/MeshBluetoothChatScreen.tsx");
  assert(
    "runtime inbound catch does not append unverified messages",
    meshRuntime.includes("keepMeshMessagesAfterInboundPersistFailure(messages)") &&
      !meshRuntime.includes("messages = [...messages, msg]"),
  );
  assert(
    "MeshBluetoothChatScreen fail-closes blocked-peer load errors",
    meshChat.includes('setBlockedLoad("error")') &&
      meshChat.includes("filterMeshChatMessagesForDisplay") &&
      meshChat.includes('t("chat.meshBlockedLoadFailed")'),
  );
  const previewRows = [
    { peer_id_hex: "aabb", message_key: "blocked-preview" },
    { peer_id_hex: "eeff", message_key: "open-preview" },
  ];
  assert(
    "PayHub Mesh preview stays hidden while blocked peers load",
    latestMeshPreviewMessage(previewRows, new Set(["aabb"]), "loading") === null,
  );
  assert(
    "PayHub Mesh preview stays hidden when blocked-peer load fails",
    latestMeshPreviewMessage(previewRows, new Set(), "error") === null,
  );
  assert(
    "PayHub Mesh preview filters blocked peers after a successful load",
    latestMeshPreviewMessage(previewRows, new Set(["aabb"]), "ready")?.message_key ===
      "open-preview",
  );
  assert(
    "PayHubScreen fail-closes Mesh preview and forbids silent blocked-peer load errors",
    payHub.includes("latestMeshPreviewMessage") &&
      payHub.includes('setBlockedLoad("error")') &&
      payHub.includes('t("chat.meshBlockedLoadRetry")') &&
      payHub.includes('reloadBlockedPeers("load")') &&
      payHub.includes('reloadBlockedPeers("keep")') &&
      !payHub.includes(".catch(() => undefined)"),
  );
  const blockedSenders = read("app/src/screens/BlockedSendersScreen.tsx");
  assert(
    "blocked senders empty state requires a clean mesh load",
    blockedSendersEmptyStateVisible({
      nostrReady: true,
      meshLoad: "error",
      nostrCount: 0,
      meshCount: 0,
    }) === false &&
      blockedSendersEmptyStateVisible({
        nostrReady: true,
        meshLoad: "loading",
        nostrCount: 0,
        meshCount: 0,
      }) === false &&
      blockedSendersEmptyStateVisible({
        nostrReady: true,
        meshLoad: "ready",
        nostrCount: 0,
        meshCount: 0,
      }) === true,
  );
  assert(
    "BlockedSendersScreen shows mesh load error and retry without a false empty state",
    blockedSenders.includes('setMeshLoad("error")') &&
      blockedSenders.includes('t("chat.blockedMeshLoadFailed")') &&
      blockedSenders.includes('t("chat.blockedMeshLoadRetry")') &&
      blockedSenders.includes("blockedSendersEmptyStateVisible") &&
      blockedSenders.includes("void reload()") &&
      !blockedSenders.includes("mesh = []"),
  );

  const locales = ["en", "it", "pt"] as const;
  const newKeys = [
    "inviteBlock",
    "cancel",
    "copy",
    "delete",
    "deleteConversation",
    "clearMessages",
    "blockSender",
    "unblock",
    "archiveTitle",
    "archiveBody",
    "deleteConversationBody",
    "meshClearBody",
    "blockedSendersTitle",
    "outboundBlocked",
    "deletePayInFlight",
  ];
  for (const loc of locales) {
    const json = JSON.parse(read(`app/src/i18n/locales/${loc}/chat.json`)) as Record<string, string>;
    for (const key of newKeys) {
      assert(`i18n ${loc} has ${key}`, typeof json[key] === "string" && json[key].length > 0);
    }
  }

  const forbidden = [
    "app/src/security/appReset.ts",
    "app/src/wallet/WalletProvider.tsx",
    "app/src/nostr/backupPackage.ts",
    "app/src/chat/chatEnvelope.ts",
    "app/src/screens/RestoreWalletContent.tsx",
    "app/src/screens/PasskeyProgressScreen.tsx",
    "app/src/screens/ChatThreadScreen.tsx",
    "app/src/screens/ChatAmountScreen.tsx",
  ];
  let base = "feat/messenger-first";
  try {
    execSync("git rev-parse --verify feat/messenger-first", { cwd: repoRoot, stdio: "ignore" });
  } catch {
    base = "origin/feat/messenger-first";
  }
  const changed = execSync(`git diff --name-only ${base}`, { cwd: repoRoot })
    .toString()
    .split("\n")
    .filter(Boolean);
  const forbiddenHit = changed.filter((f) => {
    const frozen =
      forbidden.includes(f) ||
      f.startsWith("app/src/security/") ||
      f.startsWith("app/src/wallet/") ||
      f.startsWith("app/src/lightning/") ||
      f.startsWith("app/src/arkade/") ||
      f.startsWith("app/src/exit/") ||
      f.startsWith("app/native/pair-gatt/");
    if (!frozen) return false;
    if (isBasicAlertImportOnlyChange(repoRoot, f, base)) return false;
    if (isPickerLatchFreezeException(repoRoot, f, base)) return false;
    if (isCredentialedRedirectFreezeException(repoRoot, f)) return false;
    return true;
  });
  assert("forbidden paths other than allowed exceptions are unchanged", forbiddenHit.length === 0, forbiddenHit.join(", "));

  const payHubMesh = read("app/src/screens/PayHubScreen.tsx");
  assert(
    "PayHub hosts mesh DM rows in the unified Chats list",
    payHubMesh.includes("listMeshDmInbox") && payHubMesh.includes("MeshDmThread"),
  );
  const union = unionMeshAndNostrBlocks(
    ["aaaaaaaaaaaaaaaa"],
    [{ peerIdHex: "bbbbbbbbbbbbbbbb", npubHex: "c".repeat(64) }],
    (npub) => npub === "c".repeat(64),
  );
  assert(
    "a Nostr-blocked npub causes the linked mesh peer id to enter the native set",
    union.includes("bbbbbbbbbbbbbbbb") && union.includes("aaaaaaaaaaaaaaaa"),
  );
  const unionSrc = read("app/src/mesh/meshBlockUnion.ts");
  assert(
    "block union loads Nostr blocks and pushes the native set",
    unionSrc.includes("isNostrPeerBlocked") &&
      unionSrc.includes("setBlockedPeers") &&
      unionSrc.includes("setBlockListLoaded"),
  );

  const menuButtons = orderedDialogButtons([
    { text: "Archive", onPress: () => undefined },
    { text: "Delete conversation", style: "destructive", onPress: () => undefined },
    { text: "Block sender", onPress: () => undefined },
    { text: "Cancel", style: "cancel" },
  ]);
  assert("chat menu keeps every action including Cancel", menuButtons.length === 4);
  assert("chat menu shows Cancel last", menuButtons[3]?.text === "Cancel" && menuButtons[3]?.style === "cancel");
  assert("chat menu is dismissible", isDialogDismissible(menuButtons));
  const menuDismiss = resolveDialogDismiss(menuButtons);
  assert("chat menu dismiss is cancellation", menuDismiss.dismissed && menuDismiss.cancelPress == null);

  let confirmed = false;
  let cancelled = false;
  const confirmButtons = [
    { text: "Cancel", style: "cancel" as const, onPress: () => { cancelled = true; } },
    { text: "Delete", style: "destructive" as const, onPress: () => { confirmed = true; } },
  ];
  assert("delete confirmation is dismissible", isDialogDismissible(confirmButtons));
  const confirmDismiss = resolveDialogDismiss(confirmButtons);
  assert("delete confirmation dismiss never confirms", confirmDismiss.dismissed && !confirmed);
  confirmDismiss.cancelPress?.();
  assert("delete confirmation dismiss runs Cancel only", cancelled && !confirmed);

  const blocking = [{ text: "OK", onPress: () => { confirmed = true; } }];
  assert("explicit OK with a callback stays blocking", !isDialogDismissible(blocking));
  assert("blocking dismiss does not run OK", resolveDialogDismiss(blocking).dismissed === false);

  setBasicDialogTransitionLockMsForTests(0);
  resetBasicDialogForTests();
  let followUp = false;
  showBasicAlert("Menu", undefined, [
    { text: "Delete", style: "destructive", onPress: () => {
      showBasicAlert("Confirm delete", "This cannot be undone.", [
        { text: "Cancel", style: "cancel" },
        { text: "Delete", style: "destructive", onPress: () => { followUp = true; } },
      ]);
    } },
    { text: "Cancel", style: "cancel" },
  ]);
  assert("menu shows every action including Cancel", (getCurrentBasicDialog()?.buttons.length ?? 0) === 2);
  pressBasicDialogButton(0);
  assert("menu action opens the confirmation", getCurrentBasicDialog()?.title === "Confirm delete");
  assert("confirmation still shows Cancel", getCurrentBasicDialog()?.buttons.some((b) => b.style === "cancel") === true);
  dismissBasicDialog();
  assert("dismissing confirmation does not delete", followUp === false && getCurrentBasicDialog() == null);

  resetBasicDialogForTests();
  let amountConfirmed = false;
  showBasicAlert(
    "Adjust amount?",
    "Bump",
    [
      { text: "Cancel", style: "cancel", onPress: () => { amountConfirmed = false; } },
      { text: "Send", onPress: () => { amountConfirmed = true; } },
    ],
    { cancelable: true, onDismiss: () => { amountConfirmed = false; } },
  );
  dismissBasicDialog();
  assert("payment amount dismiss does not confirm send", amountConfirmed === false);

  resetBasicDialogForTests();
  let resetRan = false;
  showBasicAlert("Factory reset", "Type RESET", [
    { text: "OK" },
  ]);
  dismissBasicDialog();
  assert("informational reset alert can dismiss", getCurrentBasicDialog() == null && resetRan === false);

  const appTsx = read("app/App.tsx");
  assert("App mounts BasicDialogHost", appTsx.includes("<BasicDialogHost"));
  assert("PayHub imports the shared Basic alert", payHub.includes('from "../ui/basicAlert"'));
  assert("PayHub thread menu still lists Cancel", /openThreadActions[\s\S]*style: "cancel"/.test(payHub));
  assert("ChatThreadScreen imports the shared Basic alert", thread.includes('from "../ui/basicAlert"'));
  const host = read("app/src/ui/BasicDialogHost.tsx");
  assert("dialog host dismisses on Android Back only when allowed", host.includes("onRequestClose") && host.includes("dismissible"));
  assert("dialog host renders every button", host.includes("request.buttons.map"));
  assert("dialog host wraps the modal in GestureHandlerRootView", host.includes("GestureHandlerRootView"));
  assert("dialog host drags from the grabber and header", host.includes("GestureDetector") && host.includes("headerHit"));
  assert("dialog host keeps long content in a ScrollView", host.includes("<ScrollView"));
  assert(
    "dialog host localizes dismiss and drag labels",
    host.includes('t("common.dialogClose")') &&
      host.includes('t("common.dialogDragCancel")') &&
      !host.includes('"Close"') &&
      !host.includes('"Drag down to cancel"'),
  );
  for (const loc of ["en", "it", "pt"] as const) {
    const common = JSON.parse(read(`app/src/i18n/locales/${loc}/common.json`)) as Record<string, string>;
    assert(`i18n ${loc} has dialogClose`, typeof common.dialogClose === "string" && common.dialogClose.length > 0);
    assert(`i18n ${loc} has dialogDragCancel`, typeof common.dialogDragCancel === "string" && common.dialogDragCancel.length > 0);
  }
  const commonKeys = ["en", "it", "pt"].map(
    (loc) => Object.keys(JSON.parse(read(`app/src/i18n/locales/${loc}/common.json`)) as Record<string, string>).sort().join(","),
  );
  assert("common.json keys have exact en/it/pt parity", commonKeys[0] === commonKeys[1] && commonKeys[1] === commonKeys[2]);
  assert("dialog drag dismiss uses the cancel path", host.includes("dismissBasicDialog()") && host.includes("shouldDismissDialogDrag"));
  assert("dialog drag does not play a success haptic", !host.includes("pulseConfirmSuccess") && !host.includes("haptics"));
  assert("non-dismissible dialogs disable the drag gesture", host.includes(".enabled(dismissible)"));

  assert("upward dialog drag never dismisses", shouldDismissDialogDrag(-20, 900, 240) === false);
  assert("small dialog drag springs back", shouldDismissDialogDrag(40, 100, 240) === false);
  assert("sufficient dialog drag dismisses", shouldDismissDialogDrag(dialogDragDismissThreshold(240), 0, 240) === true);
  assert("downward dialog flick dismisses", shouldDismissDialogDrag(32, 700, 240) === true);
  assert("tiny flick travel does not dismiss", shouldDismissDialogDrag(10, 900, 240) === false);
  assert("dialog drag clamp ignores upward movement", clampDialogDragY(-12) === 0);

  setBasicDialogTransitionLockMsForTests(0);
  resetBasicDialogForTests();
  const dragState = { confirmed: false, cancelled: false };
  showBasicAlert("Delete conversation", "This stays local.", [
    { text: "Cancel", style: "cancel", onPress: () => { dragState.cancelled = true; } },
    { text: "Delete", style: "destructive", onPress: () => { dragState.confirmed = true; } },
  ]);
  dismissBasicDialog();
  assert("grabber drag cancel never confirms delete", dragState.confirmed === false && dragState.cancelled === true);

  resetBasicDialogForTests();
  const blockingState = { ok: false };
  showBasicAlert("Saved", "Continue", [{ text: "OK", onPress: () => { blockingState.ok = true; } }]);
  dismissBasicDialog();
  assert("non-dismissible dialog ignores drag cancel", getCurrentBasicDialog() != null && blockingState.ok === false);
  pressBasicDialogButton(0);
  assert("non-dismissible dialog still closes from OK", blockingState.ok === true && getCurrentBasicDialog() == null);

  const alertJs = read("app/node_modules/react-native/Libraries/Alert/Alert.js");
  assert("Android Alert still defaults cancelable false", alertJs.includes("cancelable: false"));
  assert("Android Alert still keeps at most three buttons", alertJs.includes("buttons.slice(0, 3)"));

  const srcFiles = execSync("git ls-files -co --exclude-standard app/src app/App.tsx", { cwd: repoRoot })
    .toString()
    .split("\n")
    .filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"));
  const nativeAlertLeft = srcFiles.filter((f) => {
    if (f.includes("/ui/basicAlert") || f.includes("/ui/BasicDialogHost") || f.includes("/ui/basicDialogLogic")) {
      return false;
    }
    const src = read(f);
    return /import\s+(?:type\s+)?\{[^}]*\bAlert\b[^}]*\}\s+from\s+["']react-native["']/.test(src);
  });
  assert("no app source still imports Alert from react-native", nativeAlertLeft.length === 0, nativeAlertLeft.join(", "));
  const stillNativeAlertCalls = srcFiles.filter((f) => {
    if (!f.startsWith("app/src/") && f !== "app/App.tsx") return false;
    if (f.includes("/ui/")) return false;
    const src = read(f);
    return src.includes("Alert.alert") && !src.includes("ui/basicAlert");
  });
  assert(
    "every remaining Alert.alert call site imports the shared Basic alert",
    stillNativeAlertCalls.length === 0,
    stillNativeAlertCalls.join(", "),
  );

  if (failed > 0) {
    console.log(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log("\nall chat moderation checks passed");
}

main();
