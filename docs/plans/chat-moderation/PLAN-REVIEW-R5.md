# Plan review round 5: anti-spam blocking, message deletion, archive confirmation, haptic feedback

Reviewer role: independent plan reviewer, cascade-dev-flow README at `2db34ad`.
Plan: `/cursor/stores/bot/antispam-ref/PLAN.md` (revised after round 4; attached copy matches the store copy)
Brief: `/cursor/stores/bot/antispam-ref/BRIEF.md`
Previous reviews: `PLAN-REVIEW-R1.md`, `PLAN-REVIEW-R2.md`, `PLAN-REVIEW-R3.md`, `PLAN-REVIEW-R4.md`
Code: `feat/messenger-first` at `3b4046d96e21eb07bdd9d45da98eec7ed09028b7`

David Coen's classification and Q1 to Q20 decisions are treated as closed. This review does not reopen them. Destructive reset and identity replacement stay on automated tests and disposable data. David is not asked to reset or replace identity on his own phones.

Fix bar for this round: critical and high findings, plus every security finding of any severity.

## Verdict

REQUEST CHANGES

MOD-PR-19 is only partly closed. Keeping `chat_seen_wrap` unscoped preserves update-install tombstones on first paint, and a mainnet `account_kv` owner key can be read synchronously after it exists. Ingest is told to persist that owner from the loaded key pair before block checks.

The new reconcile rule is not safe. `ensureChatModerationOwner()` treats a missing owner key as different from the current identity. On the update install that introduces this feature, the owner key is missing and an identity already exists. The first identity read, PayHub reconcile, or gift-wrap load would then delete every `chat_seen_wrap` row. Deleted messages can return from catch-up on the same identity.

## Scope checked

MOD-PR-19, the replacement owner-key design, Q7 isolation, and consistency with ingest, deletion, boot, factory reset, and the rest of the plan. Code re-checked includes `identityStore.ts`, `accountDb.ts` `account_kv` and `chat_seen_wrap`, `chatStore.ts` `hasSeenChatWrap` and `markChatWrapSeen`, `chatIngest.ts`, `contactShareWatch.ts`, `PayHubScreen.tsx`, `ChatUnreadBanner.tsx`, `MainTabBar.tsx`, `appReset.ts` `wipeAccountTables`, and `ResetAppScreen.tsx`.

## MOD-PR-19 status

Partly resolved. The remaining hole is MOD-PR-20.

Closed parts:

- `chat_seen_wrap` stays the current two-column table. `hasSeenChatWrap` still treats any stored wrap id as seen. Update-install tombstones keep suppressing deleted messages, including on PayHub first paint.
- The in-memory owner cache is gone. Synchronous block reads use mainnet `account_kv`. `accountKvGet` and `accountKvSet` are already synchronous and take an explicit network id, so the owner key can live on mainnet even when the selected wallet network is mutinynet.
- Ingest and catch-up persist the owner from the loaded key pair before `isNostrPeerBlocked`. A missing owner key is not treated as permission to ingest a blocked sender.
- PayHub, the Home banner, and the tab badge reconcile the owner key before applying the visible block filter or unread count.
- Factory reset deletes the mainnet owner key as well as the moderation rows. A mutinynet `wipeAccountTables` would otherwise leave that mainnet key in place.

Open part: the first persist of a missing owner key is specified as a reconcile that deletes every `chat_seen_wrap` row.

## Findings

### MOD-PR-20

- Severity: high
- Security finding: yes
- Status: new
- Plan: section 0.3; section 5.1 PayHub `ensureChatModerationOwner()`; section 6 owner persistence, `storeNostrKeyPair` rules, and the reconcile rule; section 13.1 owner-key and tombstone cases
- Code: `app/src/account/accountDb.ts` `account_kv` has no `chat.moderation.owner_pubkey.v1` key today; `chat_seen_wrap` already stores wrap ids with no owner; `identityStore.ts` `readPublicIdentity` and `loadNostrKeyPairForCrypto` run on ordinary boot paths, including gift-wrap watch and `meshRuntime.ts`; `PayHubScreen.tsx` first paint is synchronous and current identity reads happen after that paint; `wipeAccountTables` deletes `account_kv` only on the selected network

Problem: The revision correctly keeps `chat_seen_wrap` identity-agnostic so upgrade tombstones still count. It then adds a reconcile rule that can erase those tombstones on the same upgrade.

Section 6 says: if the stored identity pubkey differs from the mainnet owner key, write the new owner key, delete other owners' block rows, and delete every `chat_seen_wrap` row before ingest, catch-up, or visible block reads. A missing owner key is not equal to the current identity pubkey. On the first launch after this PR, every existing install has a current nsec, existing `chat_seen_wrap` rows, and no owner key. `ensureChatModerationOwner()` is called from `readPublicIdentity`, `loadNostrKeyPairForCrypto`, PayHub, and gift-wrap handling. Any of those first calls matches the written reconcile rule and wipes the seen-wrap table.

After that wipe, `hasSeenChatWrap` no longer suppresses deleted messages. Catch-up can reinsert them. That is the deletion fail-open MOD-PR-19 required the plan to prevent. Section 0.3 and section 5.1 say update-install `chat_seen_wrap` rows still suppress deleted messages on first paint. The reconcile rule undoes that as soon as the owner key is written.

The same missing-key path also runs after factory reset, because the wipe deletes the owner key. A first persist after reset must write the new owner and must not be treated as an identity change that needs a second tombstone wipe. Q7 identity change is the case where a stored owner key exists and differs from the current identity.

Required fix: Keep unscoped `chat_seen_wrap`, the mainnet owner key, owner-filtered block reads, and the Q7 delete of other owners' block rows. Split first persist from identity-change reconcile:

- If the owner key is missing, write the current identity pubkey. Do not delete `chat_seen_wrap`. Do not delete `chat_nostr_block` rows.
- If the owner key exists and equals the current identity, keep that identity's block rows and every `chat_seen_wrap` row.
- If the owner key exists and differs from the current identity, write the new owner key, delete other owners' block rows, and delete every `chat_seen_wrap` row. That is the Q7 identity-change wipe.
- Add check cases: first `ensureChatModerationOwner()` after upgrade with a missing owner key keeps existing `chat_seen_wrap` rows and still suppresses a deleted wrap; a later different-nsec store still clears `chat_seen_wrap`; factory reset still deletes the owner key and the seen-wrap rows.

Keep David off reset and identity replace on his phones.

## Closed items that the revised plan handles

These earlier risks stay specified well enough to implement, provided MOD-PR-20 is fixed:

- MOD-PR-19 tombstone survival on upgrade, once first persist of a missing owner key does not wipe `chat_seen_wrap`.
- MOD-PR-18 snapshot and pending-marker recovery.
- MOD-PR-02 legacy and rumor-keyed contact-share dismiss.
- MOD-PR-10 node-safe shared SQL constants.
- MOD-PR-16 and Q7 block-list isolation through owner-filtered reads, once the owner key is persisted.
- MOD-PR-17 by-id push unwrap with bounded wait and pool close.
- User delete does not reuse the payment-unsafe clear helpers. Payment rows and kept payment wrap ids stay.
- `listChatThreads` stays unfiltered. UI and unread readers hide blocked senders.
- Blocked ordinary wraps are marked seen before contact or thread creation. Blocked payment envelopes still ingest, with unread forced off.
- Q19 newest-window UI reader and dedicated payment queries.
- Mesh clear is one transaction. Mesh block is by `peer_id_hex`. Mesh moderation stays device-scoped and is wiped with `basic-mesh.db`.
- Factory reset wipe runs on `ResetAppScreen` against the mainnet chat DB and the mainnet owner key.
- `check:mesh` stays in post-change acceptance after the narrow denylist edit.
- David device proof never asks him to reset or replace identity on his phones.

## Required plan updates before execution

1. Make a missing owner key a first persist that writes the current identity and keeps `chat_seen_wrap`.
2. Run the Q7 tombstone wipe only when a stored owner key exists and differs from the current identity.

No implementation, branch, PR, or repository edit was made in this review.

CHANGES REQUESTED
