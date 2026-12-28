# Implementation plan: anti-spam blocking, message deletion, archive confirmation, haptic feedback

Status: planning only. No implementation, branch, PR, or repository edit is part of this document.
Base: `feat/messenger-first` at `3b4046d96e21eb07bdd9d45da98eec7ed09028b7`.
Authority: David Coen's decisions recorded at the end of `BRIEF.md` on 2026-12-26 13:19 CET override earlier brief proposals and the critic's Q9 recommendation.
Revision: plan review round 5 (`PLAN-REVIEW-R5.md`). Earlier findings stay resolved. MOD-PR-20 is resolved by treating a missing owner key as first persist, not as an identity change. David's Q1 to Q20 decisions stay unchanged.

Classification already confirmed by David (do not rewrite these lines):

```
exemption: any-other
risk: security-sensitive
data collection: yes
account system: yes
flow: classic
```

This plan does not add human-only approval lines.

## 0. Plan review round 1 resolution

Each finding was checked against `feat/messenger-first` at `3b4046d`.

| Finding | Code check | Plan change |
|---|---|---|
| MOD-PR-01 | `storeNostrKeyPair` is the only SecureStore write. `importAndStoreNsec` and `generateAndStoreNostrIdentity` call it. Passkey create and restore call `storeNostrKeyPair` from `WalletProvider.tsx` lines 3180 and 3329. `PasskeyProgressScreen` calls `provisionFromPasskeyEntropy`. | Wipe on identity change inside `storeNostrKeyPair`. Do not edit `WalletProvider.tsx` or restore screens. Round 2 changes the wipe order in MOD-PR-16. |
| MOD-PR-02 | `handleWrap` enqueues contact-share offers with no `hasSeenChatWrap` check. Inbox dedupe is the AsyncStorage seen set. `markSeen` is private. Update-install offers store only payload `fromPubkey`. `isOffer` requires `fromPubkey`. `parseContactShareMessage` does not compare payload pubkey to the rumor sender. | Persist rumor pubkey on new offers. Keep that field optional for legacy rows. On Block, dismiss by rumor pubkey when present; for a legacy offer, dismiss when stored `fromPubkey` equals the blocked lowercase 64-hex value and mark the wrap seen. Never dismiss a new offer whose rumor pubkey differs from the blocked pubkey. Round 2 tightens this further in section 0.1. |
| MOD-PR-03 | `resolvePushContactId` uses `findMessageByNostrEventId`, then a single unread thread. Q3 stores no ordinary blocked row, so the event lookup misses. | After catch-up, unwrap the tapped event and read the sender pubkey even when no row exists. Blocked sender goes to Blocked senders. No single-unread fallback in that case. |
| MOD-PR-04 | `check-mesh.ts` `FORBIDDEN` includes `app/src/account/accountDb.ts`. `changedFiles()` diffs against `feat/messenger-first`. | Allow a narrow `check-mesh.ts` edit that permits the additive `accountDb.ts` migration. Keep `check:mesh` in post-change acceptance. |
| MOD-PR-05 | `executeChatLightningPay` is called from `ChatThreadScreen` and `ChatAmountScreen`. It was missing from the allow list. | Allow `executeChatLightningPay.ts` and refuse Lightning chat pay to a blocked contact inside that function. Keep receipt publish for in-flight funds. |
| MOD-PR-06 | `ingestChatEnvelope`, `ingestBitchat1`, and `ingestPlaintextRumor` call `resolveContactId` and `ensureChatThread` before insert. `resolveContactId` can call `ensureInboundPeerContact`. PayHub lists every thread that has a contact. | For ordinary blocked envelopes, check the block list before contact or thread creation. Payment envelopes may still create a hidden thread. |
| MOD-PR-07 | Payment and request cards render in `ChatThreadScreen`. Q3 and Q9 hide payment data while blocked. | Read-only blocked thread shows Unblock and hides payment, request, reply, and decline cards. Those rows stay in the database and appear after unblock. |
| MOD-PR-08 | Mesh clear was specified as separate insert and delete steps. Mesh DB exposes `execSync`, so a transaction is possible. | Tombstone insert and public-message delete run in one mesh transaction. Failure rolls back and surfaces the error. |
| MOD-PR-09 | Contacts can be NIP-05 only. `resolveContactPeerPubkey` is async. `chat_thread.peer_pubkey` can be null. | Resolve a lowercase 64-hex pubkey before writing `chat_nostr_block`. Failed resolve refuses Block and writes nothing. |
| MOD-PR-10 | Device upgrades run `accountDb.ts` `migrate()`. Node checks cannot import `chatStore.ts`. Importing `accountDb.ts` from `tsx` fails on `expo-sqlite`. `meshDb.ts` loads Expo SecureStore through `meshDbKey.ts`. M3 chat tables include later `ALTER` columns. | Shared new-table SQL lives in node-safe modules. `migrate()` and mesh open execute those constants. The fixture imports the constants and applies them twice. Round 2 tightens this further in section 0.1. |
| MOD-PR-11 | Home credit and payment ingest are security acceptance items. Factory reset and identity replace are destructive on a live phone. | David device proof adds the blocked-receipt credit check. Reset and identity-replace wipe are covered by automated tests and disposable test data. David is never asked to reset or replace identity on his phones. |
| MOD-PR-12 | PayHub main list is unarchived threads. Archived threads stay in the Archived section. | Conversation delete keeps the current `archived` flag. A payment-only thread stays reachable from Archived or the main list according to that flag. |
| MOD-PR-13 | Mesh history is local `mesh_public_message` rows, not Nostr catch-up. | Mesh clear uses mesh-specific copy. Nostr chat deletes keep the relay-rebuild sentence. |
| MOD-PR-14 | Q16 requires a success pulse after confirmed delete. Mesh clear is a local delete. | Success pulse after confirmed mesh history clear. Cancel stays silent. |
| MOD-PR-15 | `ChatThreadScreen` calls `clearThreadUnread` in `reloadLight`, the store subscription, and the focus effect, including the post-interaction callback. | Skip `clearThreadUnread` on every blocked-thread path. The four call sites are named in section 5.2. |

## 0.1 Plan review round 2 resolution

Each open or new finding was checked against `feat/messenger-first` at `3b4046d`.

| Finding | Code check | Plan change |
|---|---|---|
| MOD-PR-02 | `ContactShareOffer` has no rumor field. `isOffer` requires `fromPubkey`. Legacy inbox rows from an update install store only payload `from.pubkey`. `parseContactShareMessage` accepts any string `from.pubkey`. `ContactShareReminder` lists `listPendingContactShares()`. | New offers persist the authenticated rumor pubkey. The rumor field stays optional on read so legacy rows are not dropped. Block dismisses by rumor pubkey when present. A legacy offer with no rumor pubkey is dismissed when stored `fromPubkey` equals the blocked lowercase 64-hex value, and that wrap id is marked seen. A new offer whose rumor pubkey differs from the blocked pubkey is never dismissed, even if payload `from.pubkey` matches. |
| MOD-PR-10 | `accountDb.ts` imports `expo-sqlite` through `sqliteCipher.ts`. A `tsx` import of `accountDb.ts` fails with `Cannot find module 'expo-sqlite'`. `meshDb.ts` imports `meshDbKey.ts`, which imports Expo modules. A `tsx` import of `meshDb.ts` fails with `Cannot find module 'expo-crypto'`. | Put account SQL in `chatModerationSql.ts` and mesh SQL in `meshModerationSql.ts`. Neither module imports `expo-sqlite`, `expo-secure-store`, `expo-crypto`, or `chatStore.ts`. `migrate()` and mesh open execute those constants. The fixture imports the same constants. Source-scan that `migrate()` executes the shared account constant. Widen the `accountDb.ts` diff assertion to allow the shared import plus the additive `migrate()` call. |
| MOD-PR-16 | `storeNostrKeyPair` is the only SecureStore nsec write. `readPublicIdentity` returns null when the nsec is missing or unreadable. `hasNostrIdentity` is true for any non-empty stored nsec. `getAccountDb` throws until `ensureAccountDbKey`. Chat tables live in the mainnet account DB. `wipeAccountTables` uses the selected network and leaves chat tables in place. First-time identity create can run before the account DB file exists. | Round 3 replaces wipe-before-store with identity-scoped records. See section 0.2. |
| MOD-PR-17 | `catchUpGiftWrapByEventId` queries one wrap by id with `maxWait: 1_500` and always `pool.close(urls)` in `finally`. `resolvePushContactId` already calls that helper. | `resolveGiftWrapSenderPubkey` uses the same by-id query, wait bound, and `finally` pool close. It does not start a live subscription and does not store a chat row. Blocked-sender routing from MOD-PR-03 stays. |

## 0.2 Plan review round 3 resolution

MOD-PR-18 was checked against `feat/messenger-first` at `3b4046d`. The snapshot and pending-marker design is discarded.

| Finding | Code check | Plan change |
|---|---|---|
| MOD-PR-18 | `chatStore.ts` `db()` and every exported reader, including `listChatThreads`, `hasSeenChatWrap`, and `listUnreadChatThreads`, are synchronous. Identity reads are async SecureStore calls. `wipeAccountTables` deletes `account_kv` only for `getNetworkConfig().id`. Chat lives in the mainnet account DB. Factory reset `clearAsyncPreservingLabels` drops `basic.wallet.` AsyncStorage keys. `chat_seen_wrap` currently keys only `nostr_event_id`. | Associate Nostr block rows with the owning identity pubkey. Round 4 replaces the in-memory owner cache and the `chat_seen_wrap.owner_pubkey` column. See section 0.3. |

## 0.3 Plan review round 4 resolution

MOD-PR-19 was checked against `feat/messenger-first` at `3b4046d`. The reviewer's cache-and-backfill fix is not used. The simpler design below is the one this plan executes.

| Finding | Code check | Plan change |
|---|---|---|
| MOD-PR-19 | `chat_seen_wrap` primary key is only `nostr_event_id`. `hasSeenChatWrap` and `markChatWrapSeen` are synchronous, and `markChatWrapSeen` uses `INSERT OR IGNORE`. `chatIngest.ts` calls `hasSeenChatWrap` before storing a row. `PayHubScreen.tsx` initializes threads with synchronous `listChatThreads` before `hasNostrIdentity` resolves. `hasNostrIdentity` returns no pubkey. `account_kv` is already a synchronous mainnet key-value table. `wipeAccountTables` deletes `account_kv` only on the selected network. `App.tsx` opens the account DB at boot through `failStaleOutboundPayments`. Gift-wrap watch loads the key pair before `handleWrap`. | Keep current `chat_seen_wrap` behavior: any stored wrap id still counts as seen, including update-install rows. Do not add `owner_pubkey` to `chat_seen_wrap`. Persist one current-owner pubkey in mainnet `account_kv`. Synchronous block reads use that stored owner. Round 5 splits first persist from identity-change reconcile. See section 0.4. |

## 0.4 Plan review round 5 resolution

MOD-PR-20 was checked against `feat/messenger-first` at `3b4046d`. The owner-key design stays. Only the reconcile rule changes.

| Finding | Code check | Plan change |
|---|---|---|
| MOD-PR-20 | `account_kv` has no `chat.moderation.owner_pubkey.v1` key today. `chat_seen_wrap` already stores wrap ids with no owner. `readPublicIdentity` and `loadNostrKeyPairForCrypto` run on ordinary boot paths, including gift-wrap watch and `meshRuntime.ts`. Factory reset deletes the owner key. A missing key is not equal to the current identity pubkey. | `ensureChatModerationOwner()` uses one rule set everywhere. Missing owner key: write the current identity pubkey and keep `chat_seen_wrap` and `chat_nostr_block`. Owner key equals current identity: keep that identity's records. Owner key exists and differs: write the new owner, delete other owners' block rows, and delete every `chat_seen_wrap` row. `storeNostrKeyPair` still runs that identity-change wipe after a successful different-nsec store, even if the owner key was never written. |

## 1. Goal and user-visible behavior

The user can archive and unarchive with confirmation, delete chat content on this device, block and unblock Nostr senders and `#bluetooth` peers, review blocked senders, and feel a short haptic pulse when a long-press action surface opens and after a confirmed moderation action succeeds.

### 1.1 Chat list (`PayHubScreen`)

- Long press (350 ms) on a human chat row in the main list opens an action sheet with Archive, Delete conversation, and Block sender (or Unblock if already blocked). The Ask Cursor bot row keeps no list long press.
- Long press on a row inside Archived opens the same sheet with Unarchive instead of Archive.
- Each sheet action then asks for confirmation. Cancel leaves state unchanged and plays no confirmation haptic.
- Confirmed Archive moves the chat to Archived. Confirmed Unarchive returns it to the main list. History stays.
- Confirmed Delete conversation follows section 4. If kept payment rows remain, the thread row stays, including its current `archived` flag. A payment-only thread remains reachable from Archived if it was archived, or from the main list if it was not. If no rows remain, the chat leaves both lists.
- Confirmed Block hides the thread from the main list and from Archived, including the Archived count.
- A Blocked senders entry is reachable from Chats and opens the Blocked senders screen.
- Mesh hub preview uses the same blocked-peer filter as the `#bluetooth` room, so a blocked peer's last public message does not appear as the preview.

### 1.2 Thread (`ChatThreadScreen`)

- Header Archive / Unarchive still confirms, using localized strings shared with the list flow. After a confirmed archive from the thread, the screen still goes back.
- Header or overflow actions for a human thread: Clear messages, Delete conversation, Block or Unblock.
- The Ask Cursor bot thread keeps New session. It is excluded from block, conversation delete, and list archive.
- Long press on a text, file, or ordinary system message opens an action sheet with Copy (text only) and Delete (when the row is deletable). Payment, request, and payment-linked system rows have no Delete action.
- Pending invite card keeps Add and Deny. It gains Block. Deny still means keep chatting without listing the contact. Invite copy states that Block is the action that stops messages.
- While the sender is blocked, the Contacts read-only view shows Unblock and does not show payment, request, reply, or decline cards. Those rows stay in the database and become visible after unblock. The composer, Request / Send, Pay, and Decline stay hidden. Opening that view does not bump or clear unread.
- After unblock, ordinary Nostr messages received while blocked stay hidden. Payment, request, reply, and decline rows from the blocked period become visible. Unblock does not clear wrap tombstones.

### 1.3 `#bluetooth` (`MeshBluetoothChatScreen`)

- Long press on a mesh message opens Copy, and Block sender when the message has a blockable `peer_id_hex`.
- Block hides that peer's public messages in the room and in the hub preview. Local outbound messages (`peer_id_hex = "local"`) stay visible.
- The user can still post in `#bluetooth` after blocking a mesh peer.
- Clear history asks for confirmation, deletes local public messages on this device, and keeps 7-day tombstones so a re-delivery does not restore the room.
- Mesh block does not change relay, verification, TOFU pins, npub links, or native dedupe.

### 1.4 Blocked senders screen

- Lists blocked Nostr senders (contact name or shortened npub) and blocked mesh peers (short `peer_id_hex`).
- Each row has Unblock, which asks for confirmation.
- Empty state when nothing is blocked.

### 1.5 Confirmations and copy

Every Nostr chat delete confirmation (conversation, clear messages, single message) says all of the following:

- Deletion is local to this device.
- The peer keeps their copy.
- Messages can return after reinstall, restore, or identity import, because tombstones are local and chat history is rebuilt from relays.
- If payment records remain, payment records stay. The copy must not claim that payment data is gone.

Mesh history clear uses separate copy:

- Clear is local to this device.
- Nearby peers keep their copies.
- A later mesh re-delivery must not restore cleared messages during the 7-day tombstone window.
- Do not use the Nostr relay-rebuild sentence on mesh clear.

Archive copy still says history is kept. A new inbound message still does not unarchive a thread. That remains known behavior.

### 1.6 Known limitations to document in the PR

- A blocked Nostr sender can still produce a generic Android tray notification while the app is backgrounded or killed. In-app unread, banners, badges, and tap routing are suppressed. Do not claim tray silence.
- Archived chats with unread still count in the Home banner, tab badge, and push unread fallback, except blocked senders never count.
- Mesh block is best-effort for the current `peer_id_hex`. A peer who returns with a new mesh id is not blocked. Nickname is never the block key.
- Current mesh retention (7 days or 500 rows) still counts stored messages from blocked peers. Hidden blocked messages can cause visible history to drop sooner. This PR keeps that retention rule.
- Deny still does not stop messages.

## 2. Decision map (David, 2026-12-26 13:19 CET)

| Id | Decision used by this plan |
|---|---|
| Q1 | Chat-list long press opens Archive or Unarchive, Delete conversation, Block or Unblock. Each action confirms. |
| Q2 | Deleting a conversation keeps payment and payment request cards in the database and visible in a payment-only thread. The confirmation says payment records stay. |
| Q3 | Ordinary text, file, and system messages from blocked Nostr senders are not stored; their wraps are marked seen. Payment data is still fully ingested and stored, but hidden while blocked. |
| Q4 | After unblock, ordinary Nostr messages received while blocked stay hidden. Payment, request, reply, and decline rows from the blocked period become visible. |
| Q5 | Archived unread counting stays unchanged, except blocked senders never count. |
| Q6 | Accepted limitation: a blocked sender can still produce a generic Android tray notification while the app is backgrounded or killed. In-app unread, banners, badges, and tap routing are suppressed. Document this limitation. |
| Q7 | Wipe Nostr block lists and chat tombstones on factory reset and when a different nsec is imported. Mesh blocks are wiped with the existing mesh database wipe. A narrow wipe call is allowed for this purpose. |
| Q8 | Deletion removes only unsent text and file outbox rows. Payment, request, reply, decline, and receipt outbox rows remain until sent or failed. Refuse deletion while an outbound payment in that conversation is converting or sending, or an inbound payment is arriving or converting. |
| Q9 | Store payment requests from blocked senders, but hide them completely while the sender is blocked, including from banners, badges, and unread counts. They become visible after unblock. This overrides the critic recommendation to surface those requests in the banner. |
| Q10 | Drop contact-share offers from blocked senders and their home reminders, and mark those wraps seen. |
| Q11 | Contacts may open a blocked thread as read-only with Unblock, no composer, and no unread bump. A push tap for a blocked sender goes to the Blocked senders list or Chat hub. |
| Q12 | Refuse outbound chat messages, requests, and payments to a blocked Nostr sender until unblock. Funds already in flight still settle. Mesh blocking does not stop the user from posting in #bluetooth. |
| Q13 | Keep storing verified public mesh messages and hide blocked mesh peers in the room and hub previews. After unblock, still-retained messages reappear. Avoid letting hidden blocked messages evict visible history if practical; otherwise keep current retention and document it. Keep mesh clear tombstones in a separate table for 7 days. |
| Q14 | Block mesh peers by current peer_id_hex, never by nickname. Accept that a peer returning with a new mesh id is not blocked. Ignore empty peer ids and the local id. Show the short peer id in the Blocked senders list. |
| Q15 | Add expo-haptics, with no new VIBRATE permission. Respect system haptic settings. |
| Q16 | Haptic pulse when any chat or mesh long-press action surface opens, and after confirmed archive, unarchive, delete, block, or unblock succeeds. No pulse on Cancel. |
| Q17 | Treat any row with requestId, paymentId, or payToJson as a payment record and preserve it. |
| Q18 | Use chat_seen_wrap for wrap-id tombstones. Do not tombstone kept payment rows. Do not prune seen wraps in this PR. |
| Q19 | Keep the current listChatMessages window unless deletion plus kept payment rows makes a tested thread hide new messages. If a change is needed, specify it in the plan with separate payment queries and checks. Section 8 records that the change is needed. |
| Q20 | Invite card copy keeps Deny as today and explains that Block is the action that stops messages. |

## 3. Data model and additive migrations

Chat and Nostr moderation stay in the mainnet account database. Mesh moderation stays in `basic-mesh.db`. Block lists and tombstones are not added to the wallet backup and are not synced to Nostr. One Nostr identity and one chat database are shared across Arkade wallets, so block and delete are identity-level.

### 3.1 Account database (`app/src/account/accountDb.ts`)

Add only new tables in `migrate()`, using `CREATE TABLE IF NOT EXISTS`. Do not DROP, do not rewrite `chat_message`, and do not change existing payment columns.

Put the new-table SQL in node-safe `app/src/chat/chatModerationSql.ts` as a named constant, for example `CHAT_NOSTR_BLOCK_TABLE_SQL`. That module must not import `expo-sqlite`, `expo-secure-store`, `accountDb.ts`, or `chatStore.ts`. `accountDb.ts` `migrate()` imports and executes that same constant. The node fixture imports the constant from `chatModerationSql.ts` and must not import `accountDb.ts`.

```sql
CREATE TABLE IF NOT EXISTS chat_nostr_block (
  owner_pubkey TEXT NOT NULL,
  peer_pubkey TEXT NOT NULL,
  contact_id TEXT,
  blocked_at INTEGER NOT NULL,
  PRIMARY KEY (owner_pubkey, peer_pubkey)
);
```

- `owner_pubkey` is the lowercase 64-hex pubkey of the local Nostr identity that created the block.
- `peer_pubkey` is the blocked sender, also lowercase 64-hex. Never a contact id, npub string, or NIP-05 string.
- `contact_id` is a convenience for UI labels. Blocking never deletes the contact.
- Do not add a `blocked` column on `chat_thread`. A separate table avoids NULL defaults on `ensureChatThread` inserts and keeps `listChatThreads` payment-safe.
- Reads and writes use only rows whose `owner_pubkey` equals the persisted current owner. A different identity never sees the previous identity's blocks.

Keep existing `chat_seen_wrap` unchanged. Do not add an owner column. `hasSeenChatWrap` and `markChatWrapSeen` keep current behavior: a wrap id already stored in `chat_message` or `chat_seen_wrap` counts as seen, and `markChatWrapSeen` stays `INSERT OR IGNORE` on `nostr_event_id`. Update-install tombstones therefore keep suppressing deleted messages on first paint after upgrade.

Persist the current owner pubkey in mainnet `account_kv` under `chat.moderation.owner_pubkey.v1`. `accountKvGet` and `accountKvSet` are already synchronous. Chat moderation readers use `getAccountDb("mainnet")` and that key. They do not use an in-memory owner cache.

Migration rules:

- New `chat_nostr_block` table only. Do not DROP, do not rewrite `chat_message`, and do not alter `chat_seen_wrap`.
- A missing new table must not throw out of `migrate()`.
- `CREATE TABLE IF NOT EXISTS` is enough because this PR ships one schema shape.
- `getAccountDb` runs `migrate()` after open. A throwing migrate bricks chat open. Account DB open failure is a separate path that deletes the database file and retries. The new statements must be idempotent and non-throwing.
- `migrate()` cannot read the async Nostr identity. The owner key is written later by identity load or store, not inside `migrate()`.

### 3.2 Mesh database (`app/src/mesh/meshDb.ts`)

Put the new-table SQL in node-safe `app/src/mesh/meshModerationSql.ts`. That module must not import `expo-sqlite`, `expo-secure-store`, `meshDb.ts`, or `meshDbKey.ts`. `meshDb.ts` appends those same constants to `SCHEMA`, which already runs on every `openMeshDatabase()`. The node fixture imports the constants from `meshModerationSql.ts` and must not import `meshDb.ts`.

```sql
CREATE TABLE IF NOT EXISTS mesh_blocked_peer (
  peer_id_hex TEXT PRIMARY KEY NOT NULL,
  blocked_at INTEGER NOT NULL,
  nickname TEXT
);
CREATE TABLE IF NOT EXISTS mesh_cleared_message (
  message_key TEXT PRIMARY KEY NOT NULL,
  cleared_at INTEGER NOT NULL
);
```

- Mesh open failure currently deletes `basic-mesh.db` and retries. New `CREATE TABLE IF NOT EXISTS` statements must stay non-throwing.
- `applyMeshRetention` continues to delete only `mesh_public_message` rows by age and 500-row cap. It must also delete `mesh_cleared_message` rows older than 7 days. Tombstones must not live in `mesh_public_message`.
- Factory reset already deletes the mesh database file through `wipeMeshForFactoryReset`. Mesh block and tombstone tables disappear with that file. No mesh wipe change is required if the new tables live in `basic-mesh.db`.

### 3.3 Pure helpers (node-importable, no expo-sqlite)

Create modules that contract tests can import:

- `app/src/chat/chatModeration.ts`: payment-record predicate, blockable mesh peer id, outbox payload class (text/file vs payment envelope), UI visibility helpers, blocked-thread display filter.
- `app/src/chat/chatModerationSql.ts`: account new-table SQL strings and pure functions that operate on a minimal sqlite adapter, so `check:chat-moderation` can run the M3 schema, the new migration, delete, tombstone, and block filters without opening the device SQLCipher database.
- `app/src/mesh/meshModerationSql.ts`: mesh new-table SQL strings only.
- `app/src/chat/chatPushResolve.ts`: pure push-target decision from `{ eventId, senderPubkey, senderBlocked, messageContactId, unreadContactIds }`.

Payment-record predicate (Q17):

```
kind === "payment" OR kind === "request"
OR requestId is non-empty
OR paymentId is non-empty
OR payToJson is non-empty
```

Single-message delete is allowed only for `text`, `file`, and `system` rows that fail this predicate.

## 4. Deletion, tombstones, and payment preservation

### 4.1 Do not reuse the current clear helpers

`clearChatMessagesLocal` and `deleteChatThreadLocal` delete every `chat_message` row for the contact, including payment cards, and they swallow errors. User delete must not call them. Ask Cursor New session and bot disable keep using the current helpers unchanged.

### 4.2 New transactional delete API

Add `deleteChatContentLocal` in a new helper that uses the account DB directly:

Inputs: `contactId`, mode `conversation` | `clear` | `message`, optional `messageId`.

Refuse, with a localized explanation, when that conversation has:

- an outbound payment with status `converting` or `sending`, or
- an inbound payment with status `arriving` or `converting`.

Add `hasConversationPayInFlight(contactId)`. Do not reuse global `hasOutboundPayInFlight`.

One `BEGIN IMMEDIATE` transaction:

1. Load candidate rows.
2. Skip payment records.
3. For each deleted row with a `nostr_event_id`, `INSERT OR IGNORE` that wrap id into `chat_seen_wrap` before deleting the row.
4. Do not tombstone wrap ids of kept payment rows. A kept receipt must still merge `arriving` to `paid` on later catch-up.
5. Delete `chat_attachment` rows for deleted message ids.
6. Delete outbox rows for that contact only when the payload is text or file, or when `local_message_id` points at a deleted text or file message. Keep `pay_request`, `pay_request_reply`, `pay_decline`, and `payment_receipt` outbox rows until they send or fail.
7. Delete the non-payment `chat_message` rows.
8. Recompute thread metadata:
   - Clear messages: keep the thread row and the current `archived` flag, set `unread_count = 0`, set `last_message_at` to the newest remaining row or NULL.
   - Delete conversation with kept payment rows: keep the thread row, keep the current `archived` flag, and keep the payment cards in the database. Update `last_message_at` from remaining rows. If the thread was archived, it stays reachable from Archived. If it was not archived, it stays reachable from the main list.
   - Delete conversation with no remaining rows: delete the thread row. The contact stays.
9. `COMMIT`. On any failure, `ROLLBACK` and throw. The UI shows the error. Do not swallow.

Single-message delete of a `pending_out` text or file also drops that message's outbox row so a queued send cannot leave after the bubble is gone.

Late file download: `ChatFileBubble` must no-op `replaceChatAttachmentBytes` and `updateChatMessage` when `getChatMessage(messageId)` is already gone.

### 4.3 Catch-up and resurrection

- Ordinary inbound dedupe today depends on the stored `chat_message` row. After delete, `chat_seen_wrap` is the durable seen record.
- `pay_request` is also deduped by `findMessageByRequestId`. Request rows stay, so that path stays closed. No request-id tombstone table is added.
- Own outbound wraps are ignored on ingest when `peer === ourPubkey`, so deleted outbound text usually does not return from catch-up. Still tombstone any deleted row that has a wrap id.
- After reinstall, restore, or identity import, local tombstones are gone and catch-up can rebuild history. Nostr delete confirmation copy must say this.

### 4.4 Mesh clear

`clearMeshPublicHistoryLocal` runs on the open mesh database:

1. `BEGIN IMMEDIATE`.
2. Read current `mesh_public_message.message_key` values.
3. Insert those keys into `mesh_cleared_message`.
4. Delete `mesh_public_message` rows.
5. `COMMIT`.
6. Reload the runtime snapshot only after commit.

On any failure, `ROLLBACK` and throw. The UI shows the error. Do not leave a partial tombstone set.

`insertPublicMessage` returns without inserting when `message_key` is in `mesh_cleared_message`. Native in-memory dedupe is not a durable tombstone.

## 5. Blocking across Nostr and `#bluetooth`

### 5.1 Nostr block checks

Block is local and silent. The sender is not told.

Resolve the block key before any write (MOD-PR-09):

1. If `chat_thread.peer_pubkey` is a valid lowercase 64-hex value, use it.
2. Otherwise call `resolveContactPeerPubkey(contact)`, which accepts npub or NIP-05 and returns a 64-hex pubkey.
3. If resolve fails, refuse Block with a localized error and write nothing.
4. Persist the current owner key, then write `chat_nostr_block` with `owner_pubkey` set to that owner and `peer_pubkey` set to the resolved sender.
5. Ingest continues to key off the rumor pubkey, never the contact id.

On inbound gift-wrap handling, after decrypt and after the loaded key pair has persisted the current owner to mainnet `account_kv`:

1. Contact-share (`classification === "other_json"`): `handleWrap` already has the authenticated rumor pubkey as `peer`. Inbox offers currently store payload `message.from.pubkey`, which is not the block key. If `peer` is blocked, do not call `enqueueContactShareOffer`. Mark that wrap id in the contact-share inbox seen set, `markChatWrapSeen`, and return. Export `markContactShareWrapSeen(wrapEventId)` from `contactShareInbox.ts` because `markSeen` is private. On enqueue of an unblocked offer, persist `rumorPubkey` as the authenticated `peer`. Keep `rumorPubkey` optional in `isOffer` so update-install rows that lack it are still read. Catch-up uses the same `handleWrap` path, so a later catch-up must not raise the home reminder.
2. Ordinary chat envelopes (text, including remote-media file markers), bitchat1 private message, bitchat1 file, bitchat1 group notice, and plaintext: if the rumor peer is blocked, `markChatWrapSeen` and return before `resolveContactId`, before `ensureInboundPeerContact`, and before `ensureChatThread`. Do not insert a row, do not bump unread, do not update a visible preview. Return success so catch-up does not retry.
3. Payment envelopes (`pay_request`, `pay_request_reply`, `pay_decline`, `payment_receipt`) from a blocked sender: run the current payment path, including contact and thread creation when a `contactId` is needed, `silentlyUpsertContactArkFromChat`, Home credit, request matching, and receipt merge. Store the rows. Force `bumpUnread: false`. Do not surface the thread in Chats, Archived, banners, or badges. Hide the stored cards in every thread view while blocked.
4. Home tour deferral still returns false without marking seen. A blocked drop must not copy that pattern.

On confirmed Block of a Nostr sender, dismiss pending contact-share inbox offers with these rules:

- If the offer has a stored rumor pubkey, dismiss it only when that rumor pubkey equals the blocked lowercase 64-hex value. Do not dismiss a new offer whose rumor pubkey differs from the blocked pubkey, even if payload `from.pubkey` matches.
- If the offer is a legacy update-install row with no rumor pubkey, dismiss it when stored `fromPubkey` equals the blocked lowercase 64-hex value, and mark that wrap id seen in the inbox seen set.
- Do not match a copied nickname.

After that dismiss, catch-up must not restore those offers or raise the home reminder.

`ensureInboundPeerContact` may still create a provisional contact when a blocked payment envelope needs a `contactId`. The thread stays hidden from Chats while blocked. Ordinary blocked spam must not create a contact or thread.

Do not filter blocked threads inside `listChatThreads`. Payment matching, classic-toast suppression, and inbound prefer all read that function. Add UI readers:

- `listVisibleChatThreads({ archived })`
- `countVisibleArchivedChatThreads()`
- `isNostrPeerBlocked(pubkey)`, true only when mainnet `account_kv` has a current owner and `chat_nostr_block` has that peer for that owner
- `isContactBlocked(contactId)` after resolving the contact or thread pubkey

PayHub list, Archived list, and Archived count use the visible readers. Current PayHub first paint calls `listChatThreads` synchronously, before `hasNostrIdentity` resolves. Before applying the visible block filter, PayHub awaits `ensureChatModerationOwner()`, then reloads the visible lists. That helper uses the same owner rules as section 6. After an update install, the first persist of a missing owner key keeps existing `chat_seen_wrap` rows, so deleted messages stay suppressed. After the owner key is stored, later cold starts can apply the visible block filter synchronously from mainnet `account_kv`.

`listUnreadChatThreads` is used by the Home banner, tab badge, banner dismiss watermark, and push unread fallback. Exclude blocked senders there, using the same persisted owner key as `isNostrPeerBlocked`. Payment readers do not use `listUnreadChatThreads`. This is the unread suppression point. Home banner and tab badge run `ensureChatModerationOwner()` before counting unread, using the same owner rules as section 6.

`ensureChatInboundBubble` must also skip unread bump when the contact's peer is blocked. Home credit still runs.

### 5.2 Opening paths

- Contacts (`ContactsListScreen` `selectForChat`) may open a blocked thread. `ChatThreadScreen` detects block and renders the read-only view in section 1.2.
- Skip `clearThreadUnread` on every blocked-thread path in `ChatThreadScreen.tsx`:
  1. `reloadLight` (current line 191)
  2. `subscribeChatStore` callback (current line 280)
  3. `useFocusEffect` before catch-up (current line 316)
  4. the `InteractionManager.runAfterInteractions` callback inside that focus effect (current line 322)
- Contact Edit stays reachable. It does not send chat.
- Push tap resolve, after `catchUpGiftWrapByEventId` and force catch-up:
  1. If the tapped event id is present, unwrap that gift wrap and read the rumor sender pubkey even when `findMessageByNostrEventId` returns null. Add `resolveGiftWrapSenderPubkey(eventId)` next to `catchUpGiftWrapByEventId`. It uses the same by-id `querySync` with `maxWait: 1_500`, unwraps the matching wrap, and returns the lowercase rumor pubkey or null. It always `pool.close(urls)` in `finally`. It does not start a second long-lived subscription and does not store a chat row.
  2. If that sender is blocked, navigate to Blocked senders. Do not use the single-unread fallback.
  3. If a stored message row exists and its contact is blocked, navigate to Blocked senders.
  4. Keep the current single-unread fallback only when the sender cannot be resolved.
  5. If the sender cannot be resolved and there is no single unread thread, open the Chat hub.
  6. Never open a silent blocked thread from a tray tap.
- Home unread banner uses `summarizeUnreadChatActivity`, which reads `listUnreadChatThreads`. Blocked threads drop out once unread listing excludes them.

### 5.3 Outbound refuse (Q12)

Refuse, with a localized error, until unblock:

- `sendChatText` to a blocked human contact
- `sendPayRequest`
- `executeChatPay` for that contact
- `executeChatLightningPay` for that contact, checked inside that function after `assertBasicJsonPeer` and before `beginOutboundSend`
- `declinePayRequest` and `replyPayRequestWithAddress` if they would publish a new envelope to the blocked peer

Funds already in flight still settle. `publishPaymentReceipt` stays allowed. Payment outbox flush stays allowed. Receipt ingest and outbound reconcile stay unchanged. Mesh posting in `#bluetooth` stays allowed.

`flushChatOutbox` must not publish queued text or file rows to a blocked recipient. Drop or fail those text/file outbox rows on block. Keep payment outbox rows so in-flight payment envelopes can still send.

### 5.4 Invite card

Block on the invite card resolves the peer pubkey, writes `chat_nostr_block`, dismisses pending contact-share offers from that pubkey, and does not change invite state. Deny keeps current meaning. After Block, the thread leaves Chats.

### 5.5 Mesh block

- Blockable id: non-empty, not `"local"`, not the local device peer id.
- Store `peer_id_hex` and last seen nickname for display only. Matching uses `peer_id_hex`.
- Filter at display time in `MeshBluetoothChatScreen` and PayHub `latestMeshMessage`. Keep `listPublicMessages` unfiltered so retention and storage stay current.
- After unblock, still-retained messages reappear.
- Blocking does not stop verify or relay. Native mesh paths stay untouched.
- Empty `peer_id_hex` messages stay visible and cannot be blocked, so one empty key cannot hide every unidentified message.

## 6. Reset and identity replacement

`app/src/security/**` stays frozen. `wipeAccountTables` currently leaves chat tables in place. Q7 allows a narrow wipe call.

Chosen design: persist one current-owner pubkey in the mainnet database, scope block rows to that owner, and keep existing `chat_seen_wrap` behavior.

Why this design:

- Q7 requires the previous identity's block list to stop applying when a different nsec is imported, and requires block lists and chat tombstones to be wiped on factory reset.
- `chatStore.ts` readers are synchronous. A mainnet `account_kv` owner key can be read on first paint. An in-memory cache cannot be filled by `hasNostrIdentity`.
- Adding `owner_pubkey` to `chat_seen_wrap` would make update-install tombstones stop counting until a backfill finished. Keeping current seen-wrap behavior preserves deletion after upgrade.
- A failed identity write leaves the previous nsec, the previous owner key, and the previous block rows in place.

Owner persistence:

- Store the current identity pubkey in mainnet `account_kv` key `chat.moderation.owner_pubkey.v1`.
- `ensureChatModerationOwner()` reads the current identity and applies the owner rules below. Call it from `loadNostrKeyPairForCrypto`, `readPublicIdentity`, `storeNostrKeyPair`, PayHub before the visible block filter, Home banner and tab badge before unread counts, and gift-wrap handling after the key pair is loaded.
- Synchronous block reads use only that stored owner. They stay synchronous.
- If the owner key is missing, block reads match no rows until first persist finishes. On the update install that introduces this feature, the new block table is empty, so first paint does not hide chats.
- Do not treat a missing owner key as permission to ingest a blocked sender. Ingest and catch-up run `ensureChatModerationOwner()` before `isNostrPeerBlocked`.
- `chat_seen_wrap` stays identity-agnostic. A stored wrap id still counts as seen.

Owner rules, used by every caller of `ensureChatModerationOwner()`:

1. No current identity: leave the owner key and moderation rows unchanged.
2. Owner key missing: write the current identity pubkey. Do not delete `chat_seen_wrap`. Do not delete `chat_nostr_block` rows. This is first persist after upgrade or after factory reset.
3. Owner key exists and equals the current identity: keep that identity's block rows and every `chat_seen_wrap` row.
4. Owner key exists and differs from the current identity: write the new owner key, delete other owners' block rows, and delete every `chat_seen_wrap` row. That is the Q7 identity-change wipe.

`storeNostrKeyPair` rules:

1. Read the previous nsec from SecureStore before overwrite. Do not use only `readPublicIdentity()`. That helper returns null both when no nsec exists and when the stored nsec is unreadable. `hasNostrIdentity()` is true for any non-empty stored nsec.
2. First-time store: no previous nsec. Store the new key pair. Persist the owner key if the mainnet account DB can open. If the DB file does not exist yet, persist the owner on the next identity read after the DB exists. A missing account DB file does not fail first-time store. Leftover block rows with another owner stay invisible. Do not delete `chat_seen_wrap` on this first persist.
3. Same-pubkey rewrite: previous pubkey is readable and equals the new pubkey. Store the new key pair. If the owner key is missing, first-persist it. Keep that identity's block rows and `chat_seen_wrap` rows.
4. Different nsec, previous pubkey readable:
   - Store the new key pair.
   - If the SecureStore write fails, leave the previous nsec, owner key, block rows, and `chat_seen_wrap` rows unchanged, and throw.
   - After a successful store, write the owner key to the new pubkey. The new identity immediately sees no previous blocks.
   - Then delete mainnet `chat_nostr_block` rows whose `owner_pubkey` is not the new pubkey, and delete every `chat_seen_wrap` row. That is the Q7 wipe. Run this wipe even if the owner key was missing before the store.
   - If that delete fails, block isolation still holds because reads filter by the new owner. Retry the delete once more before `storeNostrKeyPair` returns. If it still fails, leftover `chat_seen_wrap` rows stay in force and keep deleted messages suppressed. They do not restore the previous block list. Factory reset still clears them.
5. Previous nsec exists and the pubkey cannot be read: treat as an identity change. After a successful store of the new key, write the new owner key and delete every mainnet Nostr block row and every `chat_seen_wrap` row. If the store fails, leave the unreadable nsec and existing rows unchanged.

Upgrade edge case: an upgraded install replaces its identity before the owner key was first written. `storeNostrKeyPair` still sees the previous nsec and the new pubkey, so it runs the Q7 wipe after the successful store, writes the new owner key, deletes other owners' block rows, and deletes every `chat_seen_wrap` row. The new identity starts with an empty block list and an empty seen-wrap table. Deleted messages may return after that identity import, which the confirmation copy already states. A later `ensureChatModerationOwner()` then sees the matching new owner key and keeps those empty tables. It does not treat the earlier missing key as a reason to skip the wipe, and it does not wipe again.

If that identity-change wipe fails after the new owner key was written, leftover `chat_seen_wrap` rows stay in force and keep deleted messages suppressed. They do not restore the previous block list. Factory reset still clears them.

Do not treat a missing owner key as an identity change.

Do not wipe before store. Do not snapshot. Do not write a pending marker. Do not keep an in-memory owner cache.

Factory reset:

- `ResetAppScreen` calls `wipeNostrChatModerationLocal()` beside the existing `wipeMeshForFactoryReset()` call, before `factoryResetWipeDevice()`.
- That helper deletes every `chat_nostr_block` row, every `chat_seen_wrap` row, and the mainnet `chat.moderation.owner_pubkey.v1` key on `basic-account-mainnet.db`.
- Do not copy `wipeAccountTables` network selection. Chat and the owner key are always mainnet, even when the selected wallet network is mutinynet. A mutinynet reset currently deletes `account_kv` only on mutinynet, so the mainnet owner key would otherwise survive.
- If the mainnet account DB file does not exist, or the moderation tables are absent, the wipe is a successful no-op.
- Mesh blocks disappear with the mesh database file.
- `factoryResetWipeDevice` already calls `clearNostrIdentity`.

This covers `importAndStoreNsec`, `generateAndStoreNostrIdentity`, passkey create, and passkey restore, because those paths all write through `storeNostrKeyPair`. Do not edit `WalletProvider.tsx`, `PasskeyProgressScreen.tsx`, `RestoreWalletContent.tsx`, `App.tsx`, or other restore screens.

Mesh blocks stay device-scoped across Nostr identity replace. They are wiped only by factory reset.

Because `chat_seen_wrap` has no reason column, factory reset and identity-change delete clear every seen wrap, including bitchat1 receipt and verify marks. Remaining `chat_message` rows still dedupe through `nostr_event_id`. Deleted messages can return after reset or identity import, which the Nostr confirmation copy already states.

Do not edit `app/src/security/appReset.ts`.

## 7. Payment preservation

Payment state lives in `chat_message`. These readers must keep seeing payment rows, including rows from blocked senders and payment-only threads:

- `findMessageByRequestId`, `markPayRequestPaid`
- `listInboundPaymentsByStatus` (Fiat Mode and WalletProvider phantom-ack heal)
- `listOutboundPaymentsByStatus` and `reconcileOutboundChatPayments`
- `findMessageByPaymentId`, `findRecentInboundPaymentByAmount`
- `ensureChatInboundHomeCredit`, `ensureChatInboundBubble`
- `listChatThreads` (unfiltered)

Display filtering belongs in the thread screen and hub lists. Store readers used by reconciliation stay unfiltered.

While a sender is blocked, payment cards stay in the database and stay hidden in Chats, Archived, banners, badges, unread, and the Contacts read-only thread. After unblock they become visible, including Pay / Decline on stored requests.

Wallet balances, wallet activity, and transaction records are never changed by delete or block.

`chatInboundFiat.ts` and `WalletProvider.tsx` stay unread-filter consumers only through existing store functions. Do not edit `app/src/wallet/**`.

## 8. Q19 definite choice: `listChatMessages` window

Current `listChatMessages` is `ORDER BY created_at ASC LIMIT 200`, so it returns the oldest 200 rows. The thread UI, `reconcilePaidPayRequests`, and the bot working-ack scan use that window. `findOpenPayRequestForAmount` uses the oldest 40.

Q2 keeps payment rows after conversation delete. A tested thread with 200 kept payment rows plus one later text message hides the new text under the current UI window. The same shape also hides a later paid outbound payment from `reconcilePaidPayRequests` and a later open outbound request from the oldest-40 scan. Deletion plus kept payment rows therefore makes a tested thread hide new messages. The Q19 condition for a change is met.

Definite choice:

1. Leave `listChatMessages(contactId, limit)` as the oldest-first reader so any missed caller keeps current behavior.
2. Add `listChatMessagesNewest(contactId, limit = 200)` that returns the newest `limit` rows in ascending `created_at` order.
3. Switch every `ChatThreadScreen` message load, including the sending reconcile tick and the bot working-ack scan, to `listChatMessagesNewest`. While the thread is blocked, the screen still loads rows for payment logic if needed, then hides payment, request, reply, and decline cards in the rendered list.
4. Change `reconcilePaidPayRequests` to `listPaymentRecordsForContact(contactId)`, an unbounded query of rows that match the payment-record predicate.
5. Change `findOpenPayRequestForAmount` to a dedicated query: outbound `kind = 'request'` rows in the last 24 hours whose status is not paid, declined, or expired, matching amount within 1 sat. Scan `listChatThreads` as today, including archived and blocked threads, so a blocked sender's stored request can still match an inbound amount for bubble merge. The request stays hidden in the UI while blocked.
6. Add `check:chat-moderation` cases:
   - 200 payment rows plus one newer text: UI reader returns the text; oldest reader does not.
   - paid outbound payment and pending request both older than 200 newer filler rows: dedicated reconcile query still marks the request paid.
   - open outbound request older than 40 filler rows: dedicated open-request query still finds it.

This is payment-sensitive. Do not change WalletProvider, Fiat Mode, or receipt ingest matching beyond the unread skip in `ensureChatInboundBubble`.

## 9. Haptics

### 9.1 Compatibility check

- App Expo version: `expo ~57.0.22`.
- Expo SDK 57 bundled native module pin: `expo-haptics ~57.0.3`.
- `expo-haptics@57.0.3` declares `peerDependencies.expo = "*"` and lists `expo 57.0.22` as a devDependency. It is compatible with this project.
- Install with `npx expo install expo-haptics` so the lockfile records `~57.0.3`.
- The project has no haptic helper today. Nothing can be reused.
- `expo-haptics@57.0.3` includes the main-thread fix for `performAndroidHapticsAsync` (`.runOnQueue(Queues.MAIN)`).

### 9.2 Permission check

Inspected artifacts:

- `app/app.json` `android.permissions` does not include `android.permission.VIBRATE`.
- `expo-haptics@57.0.3` `android/src/main/AndroidManifest.xml` and the published AAR manifest both declare `<uses-permission android:name="android.permission.VIBRATE"/>`.
- Adding the package therefore introduces `VIBRATE` into the merged manifest unless it is stripped.
- React Native 0.86 `ReactAndroid` manifest does not declare `VIBRATE`. The current app does not declare it either.
- Expo SDK 57 documents `android.blockedPermissions`, which writes `tools:node="remove"` into the merged manifest.

Required implementation:

1. Add `expo-haptics` and do not add `VIBRATE` to `app.json` `android.permissions`.
2. Set `expo.android.blockedPermissions` to `["android.permission.VIBRATE"]`. This removes a library permission. It does not add a permission.
3. On Android, call only `Haptics.performAndroidHapticsAsync`. Do not call `impactAsync`, `notificationAsync`, or `selectionAsync`. Those use `Vibrator` and need `VIBRATE`.
4. `performAndroidHapticsAsync` uses `View.performHapticFeedback`, follows the system touch-feedback setting, and does not need `VIBRATE`.
5. After prebuild, assert the merged `AndroidManifest.xml` and the release APK do not contain `android.permission.VIBRATE`. If a long-lived gitignored `android/` tree ignores `blockedPermissions`, add the same `tools:node="remove"` strip in a small release patch script. That script is allowed. Do not add `VIBRATE`.

### 9.3 Helper and timing

Add `app/src/ui/haptics.ts`:

- `pulseLongPressSurface()`: `AndroidHaptics.Long_Press`
- `pulseConfirmSuccess()`: `AndroidHaptics.Confirm`
- Catch and ignore haptic failures so a missing engine never blocks the action.
- No-op on non-Android.

Timing:

- Fire the open pulse when a chat-list, message, or mesh long-press action surface opens, before any write.
- Fire the success pulse only after the confirmed archive, unarchive, delete, block, or unblock write succeeds.
- Fire the success pulse after a confirmed mesh history clear succeeds.
- Cancel plays nothing.
- Header Archive confirmation is not a long press. Still play the success pulse after the write succeeds.
- Invite Block is a button. Confirm, then success pulse after the write. No open pulse is required.
- Message Copy may use the same open pulse because copy moves into the message action surface.
- Do not treat `Alert.alert` itself as haptic feedback.

## 10. Localization (en, it, pt)

Add every new string to `app/src/i18n/locales/{en,it,pt}/chat.json`. Keep key sets identical across the three files.

Localize at least:

- Action sheet: Archive, Unarchive, Delete conversation, Clear messages, Block sender, Unblock, Copy, Cancel
- Archive / Unarchive titles and bodies, including the current hard-coded thread dialog
- Nostr delete confirmations with local-only, peer copy, restore return, and payment-records-stay sentences
- Mesh clear confirmation with local-only, peer copy, and tombstone-window sentences
- In-flight payment refusal
- Block / Unblock confirmations
- Block resolve failure
- Blocked senders title, empty state, mesh short peer id label
- Read-only blocked thread and Unblock
- Invite Block button and updated invite body (Q20)
- Outbound blocked error
- Current hard-coded `"Copied"` / `"Message copied."` alerts if message long press becomes an action sheet
- PIN copied alerts on the same bubble if they remain user-visible

`check:chat-moderation` asserts every new key exists in en, it, and pt.

Optional reset bullet: factory reset also clears the local block list. If added, update en, it, and pt `reset.json` and the Reset screen bullet list. This is copy only.

## 11. Allowed paths, forbidden paths, and exceptions

### 11.1 Allowed

- `app/src/screens/PayHubScreen.tsx`
- `app/src/screens/ChatThreadScreen.tsx`
- `app/src/screens/MeshBluetoothChatScreen.tsx`
- `app/src/screens/BlockedSendersScreen.tsx` (new)
- `app/src/screens/ContactsListScreen.tsx` (open path only)
- `app/src/screens/ResetAppScreen.tsx` (narrow wipe call)
- `app/src/screens/ChatAmountScreen.tsx` (outbound refuse only)
- `app/src/components/chat/*`
- `app/src/chat/chatStore.ts`, `chatIngest.ts`, `chatActions.ts`, `executeChatPay.ts`, `executeChatLightningPay.ts`, `chatInboundPrefer.ts`, `reconcilePaidRequests.ts`
- new `app/src/chat/chatModeration.ts`, `chatModerationSql.ts`, `chatDelete.ts`, `chatBlock.ts`, `chatPushResolve.ts`
- `app/src/account/accountDb.ts` additive `chat_nostr_block` table only, including the import of the shared account SQL constant
- `app/src/mesh/meshStore.ts`, `meshDb.ts`, new `meshModerationSql.ts`, and a narrow `meshRuntime.ts` reload after local clear or block
- `app/src/contacts/contactShareWatch.ts`, `contactShareInbox.ts`
- `app/src/notifications/pushBootstrap.ts`
- `app/src/navigation/ChatUnreadBanner.tsx`, `MainTabBar.tsx`, `RootNavigator.tsx`, `types.ts`
- `app/src/chat/chatBannerDismiss.ts` only if unread listing is not already filtered in `listUnreadChatThreads`
- `app/src/nostr/identityStore.ts` owner-key persist, reconcile, and identity-change delete of other owners' block rows and all `chat_seen_wrap` rows
- `app/src/i18n/locales/{en,it,pt}/chat.json` and optional `reset.json`
- `app/src/ui/haptics.ts` (new)
- `app/package.json`, `app/package-lock.json`, `app/app.json` (`blockedPermissions` only)
- `app/scripts/check-chat-moderation.ts` (new)
- `app/scripts/check-mesh.ts` for one narrow change: permit the additive `accountDb.ts` migration in this PR
- `scripts/build-release-apk.sh` only if a merged-manifest VIBRATE strip is required after prebuild

The brief in-scope list omitted factory-reset wipe, Contacts open, contact-share ingest, push routing, outbound send gates, Lightning chat pay, and payment prefer/reconcile readers. Those files must be readable and, where listed above, changed. Otherwise the payment and isolation holes stay open.

### 11.2 Forbidden

- `app/src/security/**`
- wallet, Lightning, Arkade core trees, including `app/src/wallet/**` and `app/src/lightning/**`
- `app/src/nostr/backupPackage.ts`, `backupSync.ts`
- `app/src/chat/chatEnvelope.ts`
- `app/native/pair-gatt/**`
- `native/rust/**`, `app/native/bitchat-mesh/**`
- restore and backup screens, including `RestoreWalletContent.tsx` and `PasskeyProgressScreen.tsx`
- notifier service
- `main` and `theDavidCoen/Basic-Wallet-Desktop`
- mesh relay, verification, native dedupe, TOFU, and npub link behavior
- new telemetry, published block lists, network deletion events

`executeChatLightningPay.ts` lives under `app/src/chat/`, not under `app/src/lightning/**`. Gating that chat helper does not require editing the Lightning core tree.

### 11.3 Forbidden-path exceptions

No edit to a forbidden path is required.

- Factory reset wipe lives in `ResetAppScreen`, which already calls `wipeMeshForFactoryReset`. `appReset.ts` stays frozen.
- Identity-change isolation lives in `storeNostrKeyPair` and owner-scoped reads. Restore screens and `WalletProvider.tsx` stay frozen.
- `accountDb.ts` is allowed by this brief for additive migrations. M3 `check:mesh` treated it as frozen for the mesh PR. The narrow `check-mesh.ts` edit removes `accountDb.ts` from that denylist for this PR only, and adds an assertion that the `accountDb.ts` diff is limited to the shared node-safe SQL import, the additive `chat_nostr_block` table, and the `migrate()` call that applies it. Security, backup, wallet, restore, `chatEnvelope.ts`, pair-gatt, and Rust mesh stay forbidden. Remaining M3 isolation assertions stay in force.

## 12. Implementation sequence

1. Record baseline command output and device captures on `3b4046d` before any code change.
2. Add pure helpers, SQL fixture schema, and `check:chat-moderation` with failing cases first.
3. Add additive account and mesh migrations that execute the shared node-safe SQL constants the fixture imports.
4. Narrow-edit `check-mesh.ts` so post-change `check:mesh` can pass with the additive `accountDb.ts` change.
5. Implement block store, pubkey resolve, visible thread readers, unread exclusion, ingest gates, contact-share drop, outbound refuse including Lightning chat pay, and push/Contacts routing.
6. Implement transactional delete, tombstones, outbox rules, in-flight refuse, and late download guard.
7. Implement Q19 UI reader and dedicated payment queries.
8. Implement mesh block filter, transactional clear history, and tombstone skip on insert.
9. Implement UI: action sheets, confirmations, invite Block, Blocked senders screen, read-only blocked thread with payment cards hidden, localized archive dialogs.
10. Add `expo-haptics`, blocked `VIBRATE`, and the haptics helper.
11. Wire factory-reset wipe, mainnet owner-key persist and reconcile, and identity-change delete of other owners' block rows and all `chat_seen_wrap` rows.
12. Localize en, it, pt.
13. Run acceptance commands, rebuild the signed APK, compare with baseline, and hand device proof to David.

## 13. Tests and CI

The repository has no GitHub Actions workflows. CI means these commands, run by the executor and recorded on the PR.

From the repository root unless noted:

```
cd app && npm run typecheck
cd app && npm run check:wallet-guards
cd app && npm run check:bitchat1
cd app && npm run check:mesh
cd app && npm run check:chat-moderation
```

Add to `app/package.json`:

```
"check:chat-moderation": "npx tsx scripts/check-chat-moderation.ts"
```

`check:mesh` stays in the post-change acceptance commands. After the narrow denylist edit, it must pass on the PR head.

No Rust change is planned. Skip `cargo test` unless a Rust file is touched.

`scripts/build-release-apk.sh` builds the signed `arm64-v8a` release APK on the host that holds signing material.

### 13.1 `check:chat-moderation` coverage

Use `node:sqlite` (`node --experimental-sqlite` if the runtime still flags it) and an in-memory database. Do not import `chatStore.ts`, `accountDb.ts`, `meshDb.ts`, `expo-sqlite`, or `expo-secure-store`. Import the shared SQL constants from `chatModerationSql.ts` and `meshModerationSql.ts`.

Build the M3 fixture from the current `accountDb.ts` chat schema:

- `chat_thread` as created, then `archived`, then `peer_format`
- `chat_message` as created, then `pay_to_json`, `file_name`, `mime_type`, `file_size`, `attachment_id`, `file_status`
- `chat_outbox` as created, then `contact_id` and `local_message_id`
- `chat_attachment`, `chat_dm_relay_cache`, `chat_seen_wrap`
- the same indexes `migrate()` creates

Then apply the new table SQL from the same `chatModerationSql.ts` constant `migrate()` executes. Apply the mesh constants from `meshModerationSql.ts` the same way. Run each new-table migration twice. Keep the new statements non-throwing. Source-scan that `migrate()` executes the shared account constant and that mesh open executes the shared mesh constants. The fixture `chat_seen_wrap` table stays the current two-column schema.

Required cases:

- Existing `chat_thread.archived`, contacts-equivalent rows, and payment rows survive the migration.
- Payment-record predicate keeps `requestId`, `paymentId`, and `payToJson` rows, including payment-linked system rows.
- Conversation delete removes text/file/ordinary system rows and attachments, keeps payment rows, keeps the `archived` flag, writes wrap tombstones for deleted inbound rows, and does not tombstone kept payment wrap ids.
- Simulated catch-up after delete does not reinsert a tombstoned wrap.
- Kept receipt wrap is not seen-only, so a later receipt update can still match the payment row.
- Delete refuses when that conversation has converting/sending outbound or arriving/converting inbound payments.
- Outbox delete drops text/file rows and keeps payment envelope rows.
- Blocked ordinary ingest marks the wrap seen, stores no text row, and creates no contact or thread.
- Blocked `pay_request` stores the request row and does not bump unread.
- `listChatThreads` still returns a blocked thread; visible list readers hide it.
- Blocked-thread display filter hides payment, request, reply, and decline cards.
- Unread listing excludes blocked senders and still includes archived unblocked unread.
- Contact-share from a blocked rumor pubkey is dropped, marked in the inbox seen set, and a simulated catch-up does not enqueue it again. Payload `from.pubkey` is not the block key for a new offer.
- Confirmed Block dismisses a pending offer whose stored rumor pubkey equals the blocked pubkey.
- Confirmed Block dismisses a legacy pending offer with no rumor pubkey when stored `fromPubkey` equals the blocked lowercase 64-hex value, and marks that wrap id seen.
- Confirmed Block does not dismiss a new offer whose rumor pubkey differs from the blocked pubkey, even if payload `from.pubkey` matches.
- `isOffer` still accepts a legacy row that has `fromPubkey` and no rumor pubkey.
- Block write refuses a non-hex key. Resolve uses thread pubkey, then npub, then NIP-05.
- Push resolve: blocked sender with no stored row returns Blocked senders and does not use the single-unread fallback. Unresolved sender may use the hub fallback.
- Source-scan that `resolveGiftWrapSenderPubkey` uses the by-id query, `maxWait: 1_500`, and `pool.close` in `finally`, and that it does not insert a chat row.
- Mesh block ignores empty id and `"local"`.
- Mesh clear writes tombstones and deletes public messages in one transaction; a forced failure rolls back; insert of a cleared `message_key` is ignored; retention of public messages does not delete tombstones younger than 7 days.
- Factory-reset wipe deletes every mainnet `chat_nostr_block` row, every `chat_seen_wrap` row, and the mainnet owner key, and leaves `chat_message` payment rows in place. A missing mainnet DB is a successful no-op. The wipe does not use the selected wallet network.
- Block reads for identity B do not see identity A's block rows.
- Existing `chat_seen_wrap` rows still count as seen after the additive block-table migration.
- Same-pubkey rewrite keeps that identity's block list and tombstones.
- First-time store with no previous nsec does not inherit leftover block rows owned by another pubkey.
- A failed SecureStore write leaves the previous identity, owner key, and records in place.
- After a successful different-nsec store, the new identity sees an empty block list even if delete of the previous owner's rows has not finished.
- First `ensureChatModerationOwner()` after upgrade with a missing owner key writes the current identity and keeps existing `chat_seen_wrap` rows. A deleted wrap stays suppressed.
- First persist after factory reset writes the new owner key and does not run a second tombstone wipe.
- A later different-nsec store still clears `chat_seen_wrap`.
- Upgrade identity replace before the owner key was first written still runs the Q7 wipe from `storeNostrKeyPair`, then first persist is unnecessary because the new owner key is already written.
- A missing owner key does not make ingest treat a sender as unblocked. Ingest runs `ensureChatModerationOwner()` first.
- PayHub visible reads run `ensureChatModerationOwner()` before applying the block filter.
- Crash after a successful identity store and before delete still hides the previous identity's block rows from the new identity once the owner key is written. If the owner key still holds the previous identity, the next ensure sees a mismatch and finishes the Q7 wipe.
- Q19 window cases in section 8.
- Source scans: user delete does not call `clearChatMessagesLocal` or `deleteChatThreadLocal`; `listChatThreads` is not filtered by block; `ResetAppScreen` calls the mainnet moderation wipe; `storeNostrKeyPair` reads the previous nsec before overwrite and does not wipe before store; block reads use the mainnet owner key; `hasSeenChatWrap` still treats any `chat_seen_wrap` row as seen; `migrate()` executes the shared account SQL constant; `executeChatLightningPay` refuses a blocked contact; `ChatThreadScreen` skips `clearThreadUnread` on the four blocked-thread paths; ordinary blocked ingest checks the block list before `ensureInboundPeerContact` and `ensureChatThread`; haptics helper uses only `performAndroidHapticsAsync`; `app.json` does not list `VIBRATE` and does list the blocked permission; forbidden paths other than the allowed additive `accountDb.ts` change and the narrow `check-mesh.ts` edit are unchanged versus `feat/messenger-first`.
- i18n keys exist in en, it, and pt.

### 13.2 Destructive reset and identity replacement

Do not require David to Reset app or replace the Nostr identity on his own phones.

Cover Q7 isolation with:

- the automated wipe, pubkey-change, and source-scan cases above
- optional disposable proof on an emulator or a spare test install that is not one of David's phones: block a sender, replace the identity with a different nsec or passkey-derived key, confirm the previous block list is gone; same-nsec rewrite keeps the list; factory reset on that disposable install clears the list, including when the selected wallet network is mutinynet

If disposable hardware is unavailable, the automated cases are the isolation proof. Record that on the PR.

## 14. Baseline and real-app comparison

Before any change, on `feat/messenger-first` at `3b4046d96e21eb07bdd9d45da98eec7ed09028b7`:

- Record the output of `typecheck`, `check:wallet-guards`, `check:bitchat1`, and `check:mesh`.
- Capture screenshots or a short recording on a phone with the baseline APK: long press archives with no dialog; long press in Archived unarchives with no dialog; no delete action; no block action; Deny on a pending invite.
- Record chat list, archived list, one thread with payment cards, wallet balance, and wallet activity.
- Snapshot chat tables, archive flags, contacts, wallet registry, and mesh identity if a debug query path is available. Update-install proof needs those values, not only screenshots.

After the change, repeat the same captures on the new APK and compare. Wallet screens and balances must match the baseline apart from normal activity. Long press must now open the action sheet. Delete and block actions must exist. Deny must still leave chat open.

## 15. Device proof

Device proof is human. David installs the signed APK with `adb install -r` only when he asks. No fresh install on his phones. Do not ask David to Reset app, import a different nsec, or replace a passkey identity on those phones.

David checks:

- Update install keeps existing chats, archive state, contacts, wallet, mesh identity, and settings.
- Long-press action sheet, archive confirmation, unarchive confirmation, Cancel leaves the chat in place.
- Thread-header archive confirmation in the current language.
- Delete conversation with and without payment cards; clear messages; delete one text, file, or ordinary system message. An archived payment-only thread stays in Archived.
- After delete, restart and wait for catch-up: deleted text stays gone; payment cards remain.
- Block and unblock a Nostr sender from the other phone. New ordinary messages stay hidden. A payment request from the blocked sender stays hidden until unblock, then appears.
- A payment receipt from a blocked sender still updates payment state and Home credit, with no unread bump and with the thread still hidden.
- Blocked sender while the app is backgrounded: tray wake may still appear; tapping it does not open a silent thread or a different unread thread; in-app badge does not count the blocked sender.
- Contacts open of a blocked thread is read-only with Unblock and shows no payment, request, reply, or decline cards.
- `#bluetooth` sender block, hub preview hide, unblock reappearance, and history clear. Relay still works. Mesh clear success plays a haptic pulse when system touch feedback is on.
- Haptics with system touch feedback on, then off. Off means no pulse, and the action still works.
- Wallet regression: balance, activity, send and receive screens, Basic Pay in Chat.

Record the APK SHA-256 on the PR. David reports the result in chat.

## 16. Critic holes and how this plan closes them

| Hole | Plan rule |
|---|---|
| Reusing payment-unsafe clear helpers | New transactional delete. Bot helpers stay for Ask Cursor only. |
| Tombstoning kept payment wraps | Tombstone only deleted non-payment wrap ids. |
| Filtering inside `listChatThreads` | UI readers only. Payment readers stay unfiltered. |
| Claiming block stops tray wakes | Document Q6. Suppress in-app paths only. |
| New tables surviving factory reset | Wipe from `ResetAppScreen`. Mesh tables die with `basic-mesh.db`. |
| Passkey identity write skipping wipe | Persist one mainnet owner key. A different identity never reads the previous identity's blocks. Factory reset deletes every mainnet moderation row and the owner key. |
| No existing haptics | Add `expo-haptics`, Android `performAndroidHapticsAsync` only. |
| Blocked drop without `markChatWrapSeen` | Always mark seen before return. |
| Contact-share from blocked senders | Drop offer, mark inbox seen set and `chat_seen_wrap`, dismiss new offers by rumor pubkey and legacy offers by stored `fromPubkey`. |
| Contacts / push opening blocked threads | Read-only Contacts path with payment cards hidden. Push unwraps the sender and goes to Blocked senders or hub. |
| Hub mesh preview leak | Same display filter as the room. |
| Empty or `"local"` mesh ids | Not blockable. |
| Payment outbox drop | Keep payment envelopes. Drop text/file only. |
| Global in-flight check | Per-conversation in-flight query. |
| Oldest-200 window | Q19 change in section 8. |
| Late file download rewrite | No-op if the message row is gone. |
| Migration throw wiping the DB | Additive `IF NOT EXISTS` only, same SQL in the fixture. |
| Node check cannot open SQLCipher | Pure helpers plus `node:sqlite` M3 fixture. Shared SQL lives in node-safe modules, not in `accountDb.ts` or `meshDb.ts`. |
| `expo-haptics` adds `VIBRATE` | `blockedPermissions` plus permission-free Android API. |
| `check:mesh` forbids `accountDb.ts` | Narrow denylist edit; post-change `check:mesh` still required. |

## 17. Remaining conflicts and accepted limits

These are closed as implementation constraints. They are not open product questions.

1. Q9: David overrode the critic. Pay requests from blocked senders are stored and fully hidden until unblock, including banners, badges, and the Contacts read-only thread.
2. Q15 versus the package manifest: adding `expo-haptics` introduces `VIBRATE` unless `android.blockedPermissions` strips it. The plan strips it and uses only `performAndroidHapticsAsync`.
3. Q13 retention: changing the 500-row rule would violate the brief freeze on retention. The plan keeps current retention and documents that blocked messages still occupy the store.
4. Q7 tombstone wipe: `chat_seen_wrap` cannot distinguish delete tombstones from other seen wraps, so factory reset and identity-change delete clear the whole table. Confirmation copy already allows deleted messages to return after reset or identity import.
5. Brief acceptance criterion 6 over-claims alerts if alerts includes the OS tray. The PR text must use the Q6 limitation.
6. Brief in-scope file list is incomplete. Section 11 is the executable allow list.
7. MOD-PR-11 device reset: David is not asked to reset or replace identity on his phones. Isolation is proved by automated tests and optional disposable installs.
8. MOD-PR-18: the snapshot and pending-marker design is discarded. Identity-scoped block rows keep the previous list intact until a different nsec is actually stored, and they hide that list from the new identity even if the later delete has not finished.
9. MOD-PR-19: `chat_seen_wrap` keeps current unscoped behavior so update-install tombstones still suppress deleted messages. The current owner lives in mainnet `account_kv`, not in an in-memory cache.
10. MOD-PR-20: a missing owner key is first persist and keeps `chat_seen_wrap`. The Q7 tombstone wipe runs only after a successful different-nsec store, or when a stored owner key exists and differs from the current identity.

No remaining conflict requires a forbidden-path edit.
