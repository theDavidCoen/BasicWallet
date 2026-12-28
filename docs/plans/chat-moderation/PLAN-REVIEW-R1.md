# Plan review round 1: anti-spam blocking, message deletion, archive confirmation, haptic feedback

Reviewer role: independent plan reviewer, cascade-dev-flow README at `2db34ad`.
Plan: `/cursor/stores/bot/antispam-ref/PLAN.md`
Brief: `/cursor/stores/bot/antispam-ref/BRIEF.md`
Critic: `/cursor/stores/bot/antispam-ref/CRITIC-REPORT.md`
Code: `feat/messenger-first` at `3b4046d96e21eb07bdd9d45da98eec7ed09028b7`

David Coen's classification and Q1 to Q20 decisions are treated as closed. This review does not reopen them.

## Verdict

REQUEST CHANGES

The plan is close to executable. It keeps payment rows, refuses the current payment-unsafe clear helpers, uses additive migrations, documents the tray-wake limit, and picks a haptic API that can follow system settings without adding `VIBRATE` to `app.json`. It is not safe to execute yet. Identity replacement can skip the Q7 wipe, contact-share catch-up can resurrect blocked offers, push taps can miss a blocked ordinary wrap, `check:mesh` will fail on the allowed `accountDb.ts` edit, and Lightning chat pay is outside the allow list.

## Scope checked

Payment preservation, deletion and sync resurrection, blocking, reset and identity isolation, update-install migrations, haptics and Android permissions, forbidden paths, and testability. Code inspected includes `chatStore.ts`, `chatIngest.ts`, `chatActions.ts`, `chatInboundPrefer.ts`, `reconcilePaidRequests.ts`, `accountDb.ts`, `sqliteCipher.ts`, `appReset.ts`, `ResetAppScreen.tsx`, `identityStore.ts`, `WalletProvider.tsx`, `pushBootstrap.ts`, `contactShareWatch.ts`, `contactShareInbox.ts`, mesh store and schema, `check-mesh.ts`, `app.json`, `package.json`, and `scripts/build-release-apk.sh`.

## Findings

### MOD-PR-01

- Severity: high
- Security finding: yes
- Plan: section 6, call sites 2; section 11.3 fallback
- Code: `app/src/nostr/identityStore.ts` `storeNostrKeyPair`, `importAndStoreNsec`, `generateAndStoreNostrIdentity`; `app/src/wallet/WalletProvider.tsx` lines 3180 and 3329; `app/src/screens/PasskeyProgressScreen.tsx` `provisionFromPasskeyEntropy`

Problem: Q7 requires wiping Nostr block lists and chat tombstones when a different nsec is stored. The plan wipes only inside `importAndStoreNsec` and `generateAndStoreNostrIdentity`. Passkey create and passkey restore write the identity through `storeNostrKeyPair` and never call those two functions. `WalletProvider.tsx` is forbidden, and `PasskeyProgressScreen.tsx` is not on the allow list. A passkey identity change can therefore keep the previous identity's `chat_nostr_block` rows. Peer pubkeys are global, so the next identity inherits the previous block list.

Required fix: Put the pubkey-change wipe in `storeNostrKeyPair`, the single write path. Read the previous pubkey before overwrite. If a previous pubkey exists and differs, wipe `chat_nostr_block` and `chat_seen_wrap` after the new key is stored. Same-pubkey rewrite keeps the block list. Do not edit `WalletProvider.tsx` or restore screens. Add a `check:chat-moderation` source scan that `storeNostrKeyPair` performs this wipe.

### MOD-PR-02

- Severity: high
- Security finding: yes
- Plan: section 5.1 step 1; section 13.1 contact-share case
- Code: `app/src/contacts/contactShareWatch.ts` `handleWrap` lines 110 to 114; `app/src/contacts/contactShareInbox.ts` `enqueueContactShareOffer` and the AsyncStorage seen set; `chat_seen_wrap` is not consulted on this path

Problem: Q10 drops contact-share offers from blocked senders and marks those wraps seen. Contact-share ingest does not use `hasSeenChatWrap` or `markChatWrapSeen`. Dedupe is the inbox seen set in AsyncStorage. If the executor only calls `markChatWrapSeen`, the next gift-wrap catch-up still calls `enqueueContactShareOffer` and the home reminder returns. The plan also dismisses a reminder for the current wrap on inbound, and it does not say that the Block action itself must dismiss already pending offers from that pubkey.

Required fix: In `handleWrap`, before enqueue, if the rumor peer is blocked, do not enqueue, mark the contact-share wrap seen in the inbox seen set, and `markChatWrapSeen`. On confirmed Block, dismiss every pending inbox offer whose authenticated sender pubkey is blocked. Catch-up after that must not raise the home reminder. Add a check case for blocked contact-share catch-up.

### MOD-PR-03

- Severity: high
- Security finding: yes
- Plan: section 5.2 push tap; Q3; Q11
- Code: `app/src/notifications/pushBootstrap.ts` `resolvePushContactId` lines 149 to 163; `findMessageByNostrEventId`; Q3 ordinary blocked messages are not stored

Problem: Q11 sends a push tap for a blocked sender to Blocked senders or the Chat hub. Current resolve looks up `findMessageByNostrEventId`, then falls back to a single unread thread, then the hub. Under Q3, an ordinary blocked wrap is marked seen and no `chat_message` row is stored, so the event id lookup misses. If exactly one unblocked thread has unread, the tap opens that other thread. The plan says to route when the wrap belongs to a blocked sender, and it does not say how resolve learns the sender after a Q3 drop. Payment wraps are stored, so this hole is specific to ordinary blocked messages.

Required fix: After catch-up of the tapped event id, resolve the unwrapped sender pubkey even when no message row exists. If that sender is blocked, navigate to Blocked senders. If the event id was present and the sender is blocked, do not use the single-unread fallback. Keep the hub fallback only when the sender cannot be resolved. Add a check or source scan for this resolve rule.

### MOD-PR-04

- Severity: high
- Security finding: no
- Plan: section 13 acceptance commands; section 13.1 last paragraph; section 11.1 allow list
- Code: `app/scripts/check-mesh.ts` `FORBIDDEN` includes `app/src/account/accountDb.ts`; `changedFiles()` diffs against `feat/messenger-first`

Problem: Brief acceptance requires `check:mesh` to pass after the change. This PR must edit `accountDb.ts` for the additive `chat_nostr_block` table. Current `check:mesh` fails if that file changed versus `feat/messenger-first`. The plan says the executor may run `check:mesh` only on the baseline, or teach the new check to own the forbidden-path scan. Baseline-only does not satisfy post-change acceptance. `app/scripts/check-mesh.ts` is not on the allow list, so the executor cannot update the M3 denylist without leaving the plan.

Required fix: Add `app/scripts/check-mesh.ts` to the allow list for one narrow change: permit the additive `accountDb.ts` migration in this PR, and keep security, backup, wallet, restore, `chatEnvelope.ts`, pair-gatt, and Rust mesh forbidden. Keep `check:mesh` in the post-change acceptance commands. Do not weaken the remaining M3 isolation assertions.

### MOD-PR-05

- Severity: high
- Security finding: yes
- Plan: section 5.3; section 11.1
- Code: `app/src/chat/executeChatLightningPay.ts` `executeChatLightningPay`; callers in `ChatThreadScreen.tsx` and `ChatAmountScreen.tsx`

Problem: Q12 refuses outbound chat messages, requests, and payments to a blocked Nostr sender. The plan names Lightning chat pay. `executeChatPay.ts` and `ChatAmountScreen.tsx` are allowed. `executeChatLightningPay.ts` is not. A screen-only gate can be bypassed by the other caller, and a stale amount screen can still start a Lightning pay. Receipt publish must stay allowed so in-flight funds still settle.

Required fix: Add `app/src/chat/executeChatLightningPay.ts` to the allow list. Refuse Lightning chat pay to a blocked contact inside that function, matching the `executeChatPay` refuse. Keep `publishPaymentReceipt` and payment outbox flush working for funds already in flight.

### MOD-PR-06

- Severity: medium
- Security finding: yes
- Plan: section 5.1 opening paragraph; section 5.1 "Ordinary blocked spam must not create a visible thread"
- Code: `chatIngest.ts` `resolveContactId` and `ensureChatThread` run before insert; `ensureInboundPeerContact` creates a pending contact; `PayHubScreen.tsx` lists every thread that has a contact

Problem: Current ingest creates a provisional contact and thread before it stores a row. The plan places the block check after decrypt and before unread bump. If ordinary blocked ingest still calls `ensureInboundPeerContact` and `ensureChatThread`, a deleted conversation can reappear as an empty thread. PayHub currently lists any thread with a contact. A missed visible-list filter would then show spam the user already blocked.

Required fix: For ordinary blocked text, file, bitchat1, and plaintext, check the block list before contact creation and before `ensureChatThread`. Mark the wrap seen and return. Keep contact and thread creation for blocked payment envelopes that need a `contactId`, and keep those threads hidden while blocked.

### MOD-PR-07

- Severity: medium
- Security finding: yes
- Plan: section 1.2 read-only blocked thread; Q3; Q9; Q11
- Code: payment and request cards render in `ChatThreadScreen.tsx`; Q9 hides blocked requests completely until unblock

Problem: Q3 and Q9 hide payment data and payment requests while the sender is blocked. Q11 allows Contacts to open a read-only blocked thread with Unblock. The plan says that view shows "payment and remaining history that is allowed to be visible." That phrase does not decide whether stored payment and request cards appear. Showing a request card with Pay or Decline would also break Q9 and Q12.

Required fix: State the read-only rule in one sentence. Recommended: while blocked, the Contacts view shows Unblock and does not show payment, request, reply, or decline cards. Those rows stay in the database and become visible after unblock. Pay actions stay hidden. If David wants the read-only view to show stored payment cards, that needs a recorded decision. Until then, follow Q3 and Q9.

### MOD-PR-08

- Severity: medium
- Security finding: yes
- Plan: section 4.4 `clearMeshPublicHistoryLocal`
- Code: `meshStore.ts` `insertPublicMessage`; `meshDb.ts` public-message table

Problem: Mesh clear reads current keys, inserts tombstones, then deletes public messages. The plan does not require one mesh transaction. A crash after a partial tombstone write and a later delete can leave some cleared keys without tombstones. Re-delivery then restores those messages. Native in-memory dedupe is not a durable tombstone.

Required fix: Run tombstone insert and public-message delete in one mesh DB transaction. On failure, roll back and surface the error. `insertPublicMessage` still skips keys present in `mesh_cleared_message`.

### MOD-PR-09

- Severity: medium
- Security finding: yes
- Plan: section 3.1 block key; section 5.1 `isContactBlocked`
- Code: contacts may be identified by NIP-05; `resolveContactPeerPubkey` is async; `chat_thread.peer_pubkey` can be null

Problem: The block table key is a lowercase 64-hex pubkey. Block from the chat list, thread, or invite card can start from a contact whose thread `peer_pubkey` is empty and whose identifier is NIP-05. The plan does not say that Block resolves the peer pubkey before writing `chat_nostr_block`. A failed or skipped resolve can store a bad key, or block the contact id while ingest checks the rumor pubkey. The block would then fail open.

Required fix: Resolve the lowercase 64-hex pubkey before writing the block row. Use thread `peer_pubkey` when it is valid, otherwise the contact npub or resolved NIP-05. If resolve fails, refuse Block with a localized error and write nothing. Ingest continues to key off the rumor pubkey.

### MOD-PR-10

- Severity: medium
- Security finding: yes
- Plan: section 13.1 migration cases; section 3.3 `chatModerationSql.ts`
- Code: real upgrades run `accountDb.ts` `migrate()` on SQLCipher open; `chatStore.ts` cannot be imported from the node check

Problem: The node fixture is the right approach, and `node:sqlite` is available on this runtime. The plan does not require the fixture to apply the same `CREATE TABLE IF NOT EXISTS` statements that `migrate()` will run, or to start from the actual M3 `chat_thread`, `chat_message`, `chat_outbox`, `chat_attachment`, and `chat_seen_wrap` definitions, including later `ALTER` columns such as `archived`, `pay_to_json`, and file fields. A simplified fixture can pass while the device migration differs. Account DB open failure is a separate path from `migrate()` throw: `getAccountDb` runs `migrate()` after open, and a throwing migrate bricks chat open.

Required fix: Build the M3 fixture from the current `accountDb.ts` chat schema, including columns added by `ALTER`. Apply the new table SQL from the same strings `migrate()` uses. Run that migration twice. Keep the new statements non-throwing. Do not import `expo-sqlite` or `chatStore.ts` in the node check.

### MOD-PR-11

- Severity: medium
- Security finding: yes
- Plan: section 15 device proof; brief acceptance criterion 6; Q7
- Code: Home credit runs from receipt ingest and `ensureChatInboundBubble`; factory reset and identity replace are the Q7 isolation paths

Problem: Device proof covers hide-until-unblock for a payment request. It does not require a blocked sender payment receipt to update payment state and Home credit while the thread stays hidden. It also does not check factory reset or identity replace wipe of the Nostr block list. Those are security acceptance items, and automated checks cannot replace the identity-replace path on device if the wipe is wired through SecureStore.

Required fix: Add David device checks: blocked sender receipt still credits Home and updates payment state, with no unread bump; Reset app then a new identity does not keep the previous block list; importing a different nsec, including passkey restore if that path is used, does not keep the previous block list. Same-nsec reimport keeps the list.

### MOD-PR-12

- Severity: medium
- Security finding: no
- Plan: section 1.1 payment-only thread; section 4.2 step 8; Q2
- Code: `PayHubScreen.tsx` main list is `listChatThreads({ archived: false })`; archived threads stay in the Archived section

Problem: Q2 keeps payment cards visible in a payment-only thread after conversation delete. The plan says the chat stays in the list if payment rows remain. It does not say whether an archived thread stays archived. An archived payment-only thread is absent from the main list. "Stays in the list" is then ambiguous.

Required fix: Specify archive state after conversation delete when payment rows remain. Keep the current `archived` flag, and say that a payment-only thread remains reachable from Archived if it was archived, or from the main list if it was not. Confirmation copy still says payment records stay.

### MOD-PR-13

- Severity: low
- Security finding: no
- Plan: section 1.5 delete confirmation copy; section 1.3 mesh clear
- Code: mesh history is local `mesh_public_message` rows, not Nostr relay catch-up

Problem: Section 1.5 applies one delete confirmation text to every delete, including the sentence that messages can return after reinstall because chat history is rebuilt from relays. Mesh clear does not rebuild from Nostr relays. Re-delivery of mesh packets is the resurrection path, which 7-day tombstones cover.

Required fix: Use mesh-specific clear copy: local to this device, peers keep their copies, and a later mesh re-delivery must not restore cleared messages during the tombstone window. Keep the relay-rebuild sentence on Nostr chat deletes.

### MOD-PR-14

- Severity: low
- Security finding: no
- Plan: section 9.3 timing
- Code: Q16 requires a pulse after confirmed delete; mesh clear is a delete of local history

Problem: Section 9.3 lists success pulse after confirmed archive, unarchive, delete, block, or unblock. Mesh history clear is a confirmed delete and is not named. An executor can omit that pulse.

Required fix: Play the success pulse after a confirmed mesh history clear succeeds. Cancel stays silent.

### MOD-PR-15

- Severity: low
- Security finding: no
- Plan: section 5.1 unread exclusion
- Code: `ChatThreadScreen.tsx` `clearThreadUnread` in `reloadLight`, store subscription, and focus effect

Problem: The plan says the blocked thread skips `clearThreadUnread`. The screen currently clears unread in three places. Missing one path would clear unread on a blocked thread opened from Contacts, which Q11 forbids.

Required fix: Skip `clearThreadUnread` on all three blocked-thread paths. Name those three call sites in the plan.

## Closed items that the plan handles

These critic and brief risks are specified well enough to implement, provided the findings above are fixed:

- User delete does not reuse `clearChatMessagesLocal` or `deleteChatThreadLocal`.
- Payment, request, and rows with `requestId`, `paymentId`, or `payToJson` stay. Kept payment wrap ids are not tombstoned.
- Payment outbox rows stay. Text and file outbox rows go. In-flight refuse is per conversation.
- `listChatThreads` stays unfiltered. UI and unread readers hide blocked senders.
- Blocked ordinary wraps are marked seen. Blocked payment envelopes still ingest, with unread forced off.
- Q9 stores blocked pay requests and hides them until unblock.
- Q19 switches the thread UI to the newest 200 and gives payment heals dedicated queries.
- Mesh block is by `peer_id_hex`, ignores empty and `local`, and filters room plus hub preview.
- Mesh clear tombstones live in a separate table and are pruned after 7 days.
- Factory reset wipe is planned on `ResetAppScreen` without editing `app/src/security/**`. Mesh tables die with `basic-mesh.db`.
- Haptics use `expo-haptics` `performAndroidHapticsAsync`, `blockedPermissions` for `VIBRATE`, and a merged-manifest assertion. `expo-haptics@57.0.3` declares `VIBRATE` in its Android manifest. Expo SDK 57 documents `android.blockedPermissions`. `scripts/build-release-apk.sh` uses a gitignored `android/` tree, and the plan already requires a strip if that tree ignores `blockedPermissions`.
- Additive `CREATE TABLE IF NOT EXISTS` matches current account and mesh migration style.

## Required plan updates before execution

1. Wipe moderation state on every identity write path, including `storeNostrKeyPair`.
2. Drop blocked contact-share offers through the inbox seen set, and dismiss pending offers on Block.
3. Route push taps for unstored blocked wraps without opening a different unread thread.
4. Allow a narrow `check-mesh.ts` update so post-change `check:mesh` can pass.
5. Allow and gate `executeChatLightningPay.ts`.
6. Tighten ordinary blocked ingest, read-only blocked thread visibility, mesh clear atomicity, block pubkey resolve, migration fixture fidelity, and device proof for payment ingest and identity wipe.

No implementation, branch, PR, or repository edit was made in this review.
