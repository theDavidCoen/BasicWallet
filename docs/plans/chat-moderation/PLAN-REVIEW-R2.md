# Plan review round 2: anti-spam blocking, message deletion, archive confirmation, haptic feedback

Reviewer role: independent plan reviewer, cascade-dev-flow README at `2db34ad`.
Plan: `/cursor/stores/bot/antispam-ref/PLAN.md` (revised after round 1; attached copy matches the store copy)
Brief: `/cursor/stores/bot/antispam-ref/BRIEF.md`
Critic: `/cursor/stores/bot/antispam-ref/CRITIC-REPORT.md`
Previous review: `/cursor/stores/bot/antispam-ref/PLAN-REVIEW-R1.md`
Code: `feat/messenger-first` at `3b4046d96e21eb07bdd9d45da98eec7ed09028b7`

David Coen's classification and Q1 to Q20 decisions are treated as closed. This review does not reopen them. Destructive reset and identity replacement stay on automated tests and disposable data. David is not asked to reset or replace identity on his own phones.

## Verdict

REQUEST CHANGES

The revision closes the passkey wipe call-site hole, contact-share seen-set drop for new offers, Lightning chat pay allow-list, `check:mesh` denylist, ordinary blocked ingest order, read-only card hiding, mesh clear atomicity, pubkey resolve, archived payment-only reachability, mesh copy, mesh clear haptic, and the four `clearThreadUnread` sites. Device proof no longer asks David to reset or replace identity.

The plan is still not safe to execute. Identity replacement stores the new nsec before the wipe, so a failed wipe leaves the previous block list on the new identity. The node fixture is told to import SQL exported from `accountDb.ts`, and that module cannot load outside Expo. Block dismiss cannot see the authenticated sender of contact-share offers already sitting in the inbox after an update install. The new push unwrap helper does not keep the existing by-id fetch contract that always closes the relay pool.

## Scope checked

Payment preservation, deletion and sync resurrection, blocking, reset and identity isolation, update-install migrations, haptics and Android permissions, forbidden paths, and testability. Code re-checked includes `identityStore.ts`, `WalletProvider.tsx` passkey writes, `appReset.ts`, `ResetAppScreen.tsx`, `accountDb.ts`, `sqliteCipher.ts`, `accountDbKey.ts`, `App.tsx` boot, `chatStore.ts`, `chatIngest.ts`, `chatActions.ts`, `executeChatPay.ts`, `executeChatLightningPay.ts`, `chatInboundPrefer.ts`, `reconcilePaidRequests.ts`, `contactShareWatch.ts`, `contactShareInbox.ts`, `contactShare.ts`, `ContactShareReminder.tsx`, `ContactShareOfferScreen.tsx`, `pushBootstrap.ts`, `ChatThreadScreen.tsx`, `PayHubScreen.tsx`, `ContactsListScreen.tsx`, mesh schema and store, and `check-mesh.ts`. `node:sqlite` is available on Node v22.24.0. Importing `accountDb.ts` from the node check fails because that module loads `expo-sqlite` through `sqliteCipher.ts`.

## Round 1 finding status

| Finding | Status | Notes |
|---|---|---|
| MOD-PR-01 | Resolved in call-site coverage. New hole MOD-PR-16. | Wipe now lives in `storeNostrKeyPair`, which covers nsec import, generate, passkey create at `WalletProvider.tsx` line 3180, and passkey child create at line 3329. The specified store-then-wipe order can skip the wipe after a failed attempt. |
| MOD-PR-02 | Open. See below. | New inbound offers are dropped and marked in the inbox seen set. Pending offers already stored on an update install still lack the authenticated rumor pubkey. |
| MOD-PR-03 | Resolved in routing rule. New hole MOD-PR-17. | Plan unwraps the tapped wrap when no row exists, routes a blocked sender to Blocked senders, and keeps the single-unread fallback only when the sender cannot be resolved. The new helper omits the existing always-close pool contract. |
| MOD-PR-04 | Resolved. | `check-mesh.ts` is allowed for one narrow denylist edit. Post-change `check:mesh` stays required. Remaining M3 isolation assertions stay in force. |
| MOD-PR-05 | Resolved. | `executeChatLightningPay.ts` is allowed. The refuse sits after `assertBasicJsonPeer` and before `beginOutboundSend` at line 71. Callers are `ChatThreadScreen` and `ChatAmountScreen`. Receipt publish stays allowed. |
| MOD-PR-06 | Resolved. | Ordinary blocked ingest marks the wrap seen and returns before `resolveContactId`, `ensureInboundPeerContact`, and `ensureChatThread`. Payment envelopes may still create a hidden thread. |
| MOD-PR-07 | Resolved. | Contacts read-only view shows Unblock and hides payment, request, reply, and decline cards. Rows stay in the database and appear after unblock. |
| MOD-PR-08 | Resolved. | Mesh clear uses one `BEGIN IMMEDIATE` transaction. Mesh DB exposes `execSync`. Failure rolls back. `insertPublicMessage` skips cleared keys. |
| MOD-PR-09 | Resolved. | Block resolves a lowercase 64-hex pubkey from thread `peer_pubkey`, then `resolveContactPeerPubkey`. Failed resolve writes nothing. |
| MOD-PR-10 | Open. See below. | The fixture now starts from the real M3 chat schema, including `ALTER` columns, and runs the new SQL twice. The same-string rule still points at `accountDb.ts`, which the node check cannot import. |
| MOD-PR-11 | Resolved. | David device proof adds blocked-receipt Home credit. Reset and identity-replace wipe are automated, with optional disposable proof. David is never asked to reset or replace identity on his phones. |
| MOD-PR-12 | Resolved. | Conversation delete keeps the current `archived` flag. An archived payment-only thread stays in Archived. |
| MOD-PR-13 | Resolved. | Mesh clear uses mesh-specific copy. Nostr deletes keep the relay-rebuild sentence. |
| MOD-PR-14 | Resolved. | Success pulse after confirmed mesh history clear. Cancel stays silent. |
| MOD-PR-15 | Resolved. | The four `clearThreadUnread` sites are named: `reloadLight` line 191, store subscription line 280, `useFocusEffect` line 316, and the `InteractionManager` callback line 322. |

## Findings

### MOD-PR-02

- Severity: medium
- Security finding: yes
- Status: open
- Plan: section 5.1 step 1; section 5.1 Block dismiss; section 13.1 contact-share cases
- Code: `app/src/contacts/contactShareInbox.ts` `ContactShareOffer`, `isOffer`, `enqueueContactShareOffer` lines 136 to 144; `app/src/contacts/contactShare.ts` `parseContactShareMessage` stores payload `from.pubkey` and does not compare it to the rumor pubkey; `app/src/contacts/contactShareWatch.ts` `handleWrap` already has authenticated `peer`; `ContactShareReminder.tsx` shows `listPendingContactShares()`

Problem: Q10 drops contact-share offers from blocked senders and their home reminders. The revision records the rumor pubkey on new enqueue, drops a blocked rumor before enqueue, and dismisses pending offers by authenticated rumor pubkey. Update install is the brief's device path, so phones can already hold pending offers. Those rows store only payload `from.pubkey`. `parseContactShareMessage` accepts any string `from.pubkey` and never checks it against the rumor sender. A dismiss that matches only the new rumor field leaves those reminders in place. A dismiss that falls back to payload `from.pubkey` can hide the wrong offer, or miss a spoofed payload. `isOffer` currently requires `fromPubkey`. Making the new rumor field required would drop legacy offers on read.

Required fix: Persist the authenticated rumor pubkey on every new offer, and keep that field optional when reading older inbox rows. On confirmed Block, dismiss offers whose stored rumor pubkey equals the blocked pubkey. For a legacy offer with no rumor pubkey, dismiss it when stored `fromPubkey` equals the blocked lowercase 64-hex value, and mark that wrap id seen. Never dismiss a new offer whose rumor pubkey differs from the blocked pubkey, even if payload `from.pubkey` matches. Catch-up after that dismiss must not raise the home reminder. Add a check case for a pending legacy offer.

### MOD-PR-10

- Severity: medium
- Security finding: yes
- Status: open
- Plan: section 3.1 export from `accountDb.ts`; section 3.2 export from `meshDb.ts`; section 3.3 `chatModerationSql.ts`; section 11.3 `accountDb.ts` diff assertion; section 13.1 "Do not import `chatStore.ts` or `expo-sqlite`" and "apply the new table SQL from the same exported strings `migrate()` uses"
- Code: `app/src/account/accountDb.ts` line 10 `import * as SQLite from "expo-sqlite"`; `sqliteCipher.ts` also imports `expo-sqlite`; `app/src/mesh/meshDb.ts` imports `meshDbKey.ts`, which imports `expo-secure-store`; `node:sqlite` works in this runtime; importing `accountDb.ts` from `tsx` fails on the Expo SQLite module

Problem: MOD-PR-10 required the fixture to apply the same `CREATE TABLE IF NOT EXISTS` strings that `migrate()` runs, without importing `expo-sqlite` or `chatStore.ts`. The revision puts the account SQL export on `accountDb.ts` and the mesh SQL export on `meshDb.ts`. The node check cannot import either module. `accountDb.ts` loads `expo-sqlite` at top level. `meshDb.ts` loads Expo SecureStore through `meshDbKey.ts`. Section 3.3 already creates `chatModerationSql.ts` for node-importable SQL, and section 3.1 still tells the fixture to use the `accountDb.ts` export. An executor who imports `accountDb.ts` cannot run `check:chat-moderation`. An executor who copies the SQL by hand can pass a fixture that drifted from `migrate()`. Section 11.3 also limits the `accountDb.ts` diff to the exported SQL and the `migrate()` call, which would reject a correct import of a shared node-safe constant.

Required fix: Put the shared new-table SQL strings in node-safe modules that do not import `expo-sqlite`, `expo-secure-store`, or `chatStore.ts`. `chatModerationSql.ts` can hold the account SQL. Mesh SQL needs the same kind of node-safe export. `migrate()` and mesh open execute those same constants. The fixture imports those constants and applies them twice. Source-scan that `migrate()` executes the shared account constant. Widen the `check-mesh.ts` `accountDb.ts` diff assertion to allow that shared import plus the additive `migrate()` call. Keep the ban on importing `expo-sqlite` and `chatStore.ts` in the node check.

### MOD-PR-16

- Severity: high
- Security finding: yes
- Status: new
- Plan: section 6 call site 2; section 13.1 pubkey-change helper and `storeNostrKeyPair` source scan
- Code: `app/src/nostr/identityStore.ts` `storeNostrKeyPair` lines 96 to 98 is the only SecureStore nsec write; `readPublicIdentity` returns null when the stored nsec is missing or unreadable; `getAccountDb` throws until `ensureAccountDbKey` has run; chat tables live in the mainnet account DB (`chatStore.ts` `CHAT_NETWORK = "mainnet"`); `wipeAccountTables` uses `getNetworkConfig().id` and leaves chat tables in place

Problem: Q7 wipes Nostr block lists and chat tombstones when a different nsec is stored. The revision reads the previous pubkey, stores the new key pair, then wipes if the pubkeys differ. `storeNostrKeyPair` writes SecureStore first. If the wipe then throws, the new identity is already stored. A retry, or the next launch, reads the new pubkey as the previous pubkey, sees no change, and skips the wipe. The previous identity's `chat_nostr_block` rows stay in force. Peer pubkeys are global, so the new identity inherits the old block list. The same leak happens if a previous nsec exists and `readPublicIdentity` returns null, because the plan wipes only when a previous pubkey exists and differs. The wipe helper also has to open the mainnet chat database. Copying `wipeAccountTables` network selection would miss that file while the selected network is mutinynet. Round 1 asked for wipe after store. That order is what creates the retry leak.

Required fix: Read the previous identity before any overwrite. If a previous nsec exists and the pubkey cannot be read, or the previous pubkey differs from the new pubkey, call `wipeNostrChatModerationLocal()` on the mainnet account DB first. If that wipe fails, do not store the new key pair. Then store. Same-pubkey rewrite keeps the block list. First-time store with no previous nsec does not wipe. Source-scan that `storeNostrKeyPair` wipes before overwrite on pubkey change and refuses the write when wipe fails. Keep David off this path: prove it with the automated wipe and pubkey-change cases, plus optional disposable install proof.

### MOD-PR-17

- Severity: medium
- Security finding: no
- Status: new
- Plan: section 5.2 push tap step 1
- Code: `app/src/contacts/contactShareWatch.ts` `catchUpGiftWrapByEventId` lines 253 to 284 fetches one wrap by id and always `pool.close(urls)` in `finally`; `resolvePushContactId` already calls that helper before event lookup

Problem: Q3 stores no ordinary blocked row, so push resolve must unwrap the tapped event. The revision adds `resolveGiftWrapSenderPubkey(eventId)` next to the catch-up helper. It fetches the wrap, unwraps it, and returns the rumor pubkey. It does not say to reuse the existing by-id query, bound the wait, or close the pool. The current by-id helper exists because a push tap must not leave a relay pool open. A second unbounded fetch, or a live subscription, can leak sockets on every tray tap.

Required fix: Implement `resolveGiftWrapSenderPubkey` with the same by-id query, wait bound, and `finally` pool close as `catchUpGiftWrapByEventId`. Do not start a second long-lived subscription. Do not store a chat row. Keep the blocked-sender route and the no single-unread fallback from MOD-PR-03.

## Closed items that the revised plan handles

These round 1 and critic risks are specified well enough to implement, provided the open and new findings above are fixed:

- User delete does not reuse `clearChatMessagesLocal` or `deleteChatThreadLocal`.
- Payment, request, and rows with `requestId`, `paymentId`, or `payToJson` stay. Kept payment wrap ids are not tombstoned.
- Payment outbox rows stay. Text and file outbox rows go. In-flight refuse is per conversation.
- `listChatThreads` stays unfiltered. UI and unread readers hide blocked senders. Payment prefer and classic-toast suppression keep reading the unfiltered list.
- Blocked ordinary wraps are marked seen. Blocked payment envelopes still ingest, with unread forced off. Home credit still runs.
- Q9 stores blocked pay requests and hides them until unblock, including the Contacts read-only thread.
- Q19 switches the thread UI to the newest 200 and gives payment heals dedicated queries.
- Mesh block is by `peer_id_hex`, ignores empty and `local`, and filters room plus hub preview.
- Mesh clear tombstones live in a separate table, are written in one transaction, and are pruned after 7 days.
- Factory reset wipe is planned on `ResetAppScreen` without editing `app/src/security/**`. Mesh tables die with `basic-mesh.db`.
- Passkey create and restore write through `storeNostrKeyPair`, so one identity hook covers those paths once the wipe order is fail-closed.
- Haptics use `expo-haptics` `performAndroidHapticsAsync`, `blockedPermissions` for `VIBRATE`, and a merged-manifest assertion.
- Additive `CREATE TABLE IF NOT EXISTS` matches current account and mesh migration style.
- `check:mesh` stays in post-change acceptance after the narrow denylist edit.
- David device proof covers blocked receipt Home credit and never asks him to reset or replace identity on his phones. Isolation proof is automated, with optional disposable installs.

## Required plan updates before execution

1. Wipe moderation state on the mainnet chat DB before storing a changed identity, and refuse the identity write if that wipe fails.
2. Dismiss pending contact-share offers on Block for both new rumor-keyed rows and legacy update-install rows.
3. Make the migration fixture load shared SQL from node-safe modules that `migrate()` also executes.
4. Give `resolveGiftWrapSenderPubkey` the existing by-id fetch contract, including always closing the pool.

No implementation, branch, PR, or repository edit was made in this review.

CHANGES REQUESTED
