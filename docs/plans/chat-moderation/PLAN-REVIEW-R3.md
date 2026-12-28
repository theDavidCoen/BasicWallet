# Plan review round 3: anti-spam blocking, message deletion, archive confirmation, haptic feedback

Reviewer role: independent plan reviewer, cascade-dev-flow README at `2db34ad`.
Plan: `/cursor/stores/bot/antispam-ref/PLAN.md` (revised after round 2; attached copy matches the store copy)
Brief: `/cursor/stores/bot/antispam-ref/BRIEF.md`
Previous reviews: `PLAN-REVIEW-R1.md`, `PLAN-REVIEW-R2.md`
Code: `feat/messenger-first` at `3b4046d96e21eb07bdd9d45da98eec7ed09028b7`

David Coen's classification and Q1 to Q20 decisions are treated as closed. This review does not reopen them. Destructive reset and identity replacement stay on automated tests and disposable data. David is not asked to reset or replace identity on his own phones.

Fix bar for this round: critical, high, and medium findings, plus every security finding.

## Verdict

REQUEST CHANGES

The revision closes the four round 2 items. Contact-share Block dismiss now covers legacy update-install offers. Shared migration SQL lives in node-safe modules. Identity change wipes the mainnet moderation tables before the SecureStore write. The push unwrap helper keeps the existing by-id query, wait bound, and pool close.

The new pending-marker recovery is not safe to execute. After a successful identity store, a leftover marker tells recovery to wipe again, which can delete the new identity's block list. Recovery is also placed on the first `chatStore.ts` open, and every current `chatStore` reader is synchronous. Factory reset does not clear the marker, so a later first-time identity can inherit a restored snapshot.

## Scope checked

The four open round 2 findings, plus any hole introduced by the revision. Code re-checked includes `identityStore.ts`, `contactShareInbox.ts`, `contactShare.ts`, `contactShareWatch.ts`, `accountDb.ts`, `meshDb.ts`, `meshDbKey.ts`, `chatStore.ts`, `appReset.ts`, `ResetAppScreen.tsx`, and `check-mesh.ts`.

## Round 2 finding status

| Finding | Status | Notes |
|---|---|---|
| MOD-PR-02 | Resolved. | New offers persist `rumorPubkey`. `isOffer` keeps that field optional, matching current `fromPubkey` rows. Block dismisses by rumor pubkey when present, dismisses a legacy row when stored `fromPubkey` equals the blocked hex, and never dismisses a new offer whose rumor pubkey differs. Check cases cover those three paths. |
| MOD-PR-10 | Resolved. | Account SQL lives in `chatModerationSql.ts`. Mesh SQL lives in `meshModerationSql.ts`. Neither module may import Expo SQLite, SecureStore, `accountDb.ts`, `meshDb.ts`, or `chatStore.ts`. The fixture imports those constants. `migrate()` and mesh open execute the same constants. The `accountDb.ts` diff assertion allows the shared import. |
| MOD-PR-16 | Resolved in wipe order. New hole MOD-PR-18. | Wipe now runs on the mainnet account DB before the new key is stored. Wipe failure refuses the identity write. Unreadable previous nsec is treated as an identity change. First-time store skips wipe and does not open the account DB. The added pending-marker recovery is unsafe. |
| MOD-PR-17 | Resolved. | `resolveGiftWrapSenderPubkey` uses the same by-id `querySync`, `maxWait: 1_500`, and `finally` `pool.close(urls)` as `catchUpGiftWrapByEventId`. It starts no live subscription and stores no chat row. A source scan covers that contract. |

## Findings

### MOD-PR-18

- Severity: high
- Security finding: yes
- Status: new
- Plan: section 6 pending-marker steps 1 to 7; section 6 recovery rules; section 6 `ResetAppScreen` wipe; section 13.1 wipe and pubkey-change cases
- Code: `app/src/chat/chatStore.ts` `db()` is synchronous and every exported reader, including `listChatThreads`, `hasSeenChatWrap`, and `listUnreadChatThreads`, is synchronous; `identityStore.ts` `hasNostrIdentity` and SecureStore reads are async; `appReset.ts` `wipeAccountTables` deletes `account_kv` only for `getNetworkConfig().id`; chat tables live in the mainnet account DB; factory reset `clearAsyncPreservingLabels` drops AsyncStorage keys that start with `basic.wallet.`; `ResetAppScreen` currently calls `wipeMeshForFactoryReset` then `factoryResetWipeDevice`

Problem: Q7 requires the previous identity's block list and chat tombstones to disappear on identity change, and the current identity's list to stay intact until that change succeeds. The revision correctly wipes before store. It then adds a durable pending marker and two recovery rules that can undo isolation or drop a live block list.

The recovery rule "if a pending marker exists and the current pubkey already equals the intended new pubkey, wipe again" treats a leftover marker as proof that wipe never finished. After a successful store, the new identity is current. If marker clear fails, or the process dies after store and before clear, the next `storeNostrKeyPair` or chat open wipes again. Any sender the new identity already blocked is unblocked. That is a fail-open of the block list.

Recovery is also required at the first chat moderation DB open in `chatStore.ts`. Those opens are synchronous. A marker in SecureStore or AsyncStorage cannot be read there without turning the store API async. A marker in mainnet `account_kv` can be read synchronously, and factory reset deletes `account_kv` only on the selected network. A mutinynet reset would leave a mainnet marker in place.

Factory reset is not told to clear the marker. After reset, `clearNostrIdentity` removes the nsec, and the next identity store is a first-time store that skips wipe. If recovery then restores the snapshot because the current pubkey is neither the old identity nor the intended new pubkey, or if the plan leaves that third-pubkey case unspecified, the previous block list can return after reset. Chat rows survive factory reset today, so a restored `chat_nostr_block` snapshot would take effect immediately.

The plan also leaves the marker store unnamed. A snapshot of `chat_seen_wrap` can be large, because Q18 does not prune seen wraps. The marker must live outside the two wiped tables, survive a crash, and be cleared by factory reset on the mainnet chat database.

Required fix: Keep wipe-before-store, wipe-failure refuse, mainnet wipe, and snapshot restore when the old identity is still current. Name the durable marker store and keep it outside `chat_nostr_block` and `chat_seen_wrap`. Record previous pubkey, intended new pubkey, snapshot, and whether wipe and store have completed. Recover only on async allowed paths: the start of `storeNostrKeyPair`, and `ResetAppScreen` before the moderation wipe. Leave `chatStore.ts` readers synchronous. Recovery rules:

- Current pubkey is still the old identity: restore the snapshot, then clear the marker.
- Current pubkey equals the intended new pubkey: clear the marker. Do not wipe again. Isolation already happened before the successful store.
- Current pubkey is absent, or is neither the old nor the intended new pubkey: drop the marker and do not restore the snapshot.
- Factory reset clears the marker on the mainnet chat database, including when the selected wallet network is mutinynet.

Add check cases for leftover marker after successful store, factory reset with a leftover marker, and a third current pubkey. Keep David off reset and identity replace on his phones.

## Closed items that the revised plan handles

These earlier risks stay specified well enough to implement, provided MOD-PR-18 is fixed:

- MOD-PR-02 legacy and rumor-keyed contact-share dismiss.
- MOD-PR-10 node-safe shared SQL constants.
- MOD-PR-16 wipe-before-store, mainnet wipe, unreadable previous nsec, and first-time store that skips wipe.
- MOD-PR-17 by-id push unwrap with bounded wait and pool close.
- User delete does not reuse the payment-unsafe clear helpers. Payment rows and kept payment wrap ids stay.
- `listChatThreads` stays unfiltered. UI and unread readers hide blocked senders.
- Blocked ordinary wraps are marked seen before contact or thread creation. Blocked payment envelopes still ingest, with unread forced off.
- Q19 newest-window UI reader and dedicated payment queries.
- Mesh clear is one transaction. Mesh block is by `peer_id_hex`.
- `check:mesh` stays in post-change acceptance after the narrow denylist edit.
- David device proof never asks him to reset or replace identity on his phones.

## Required plan updates before execution

1. Make pending-marker recovery restore only while the old identity is still current, and never wipe again after the intended new identity is already stored.
2. Keep recovery off the synchronous `chatStore.ts` open path, name the marker store, and clear that marker on factory reset of the mainnet chat database.

No implementation, branch, PR, or repository edit was made in this review.

CHANGES REQUESTED
