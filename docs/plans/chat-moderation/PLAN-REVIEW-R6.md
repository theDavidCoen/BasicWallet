# Plan review round 6: anti-spam blocking, message deletion, archive confirmation, haptic feedback

Reviewer role: independent plan reviewer, cascade-dev-flow README at `2db34ad`.
Plan: `/cursor/stores/bot/antispam-ref/PLAN.md` (revised after round 5; attached copy matches the store copy)
Brief: `/cursor/stores/bot/antispam-ref/BRIEF.md`
Previous reviews: `PLAN-REVIEW-R1.md`, `PLAN-REVIEW-R2.md`, `PLAN-REVIEW-R3.md`, `PLAN-REVIEW-R4.md`, `PLAN-REVIEW-R5.md`
Code: `feat/messenger-first` at `3b4046d96e21eb07bdd9d45da98eec7ed09028b7`

David Coen's classification and Q1 to Q20 decisions are treated as closed. This review does not reopen them. Destructive reset and identity replacement stay on automated tests and disposable data. David is not asked to reset or replace identity on his own phones.

Fix bar for this round: critical and high findings, plus every security finding of any severity.

## Verdict

ACCEPT

MOD-PR-20 is resolved. A missing owner key is first persist. It writes the current identity and keeps `chat_seen_wrap` and `chat_nostr_block`. The Q7 tombstone wipe runs after a successful different-nsec store, including when the owner key was never written, and on later ensure only when a stored owner key exists and differs from the current identity.

The revision does not reopen the earlier fail-open holes. Update-install tombstones still count. Block reads stay owner-filtered. Ingest still persists or reconciles the owner before `isNostrPeerBlocked`. Factory reset still deletes the mainnet owner key and the moderation rows.

No open finding meets the fix bar.

## Scope checked

MOD-PR-20, the revised owner rules, Q7 isolation, and consistency with ingest, deletion, boot, factory reset, and the rest of the plan. Code re-checked includes `identityStore.ts`, `accountDb.ts` `account_kv` and `chat_seen_wrap`, `chatStore.ts` `hasSeenChatWrap` and `markChatWrapSeen`, `contactShareWatch.ts`, `PayHubScreen.tsx`, `appReset.ts` `wipeAccountTables`, and `ResetAppScreen.tsx`.

## MOD-PR-20 status

Resolved.

Section 6 now uses one owner-rule set for every `ensureChatModerationOwner()` caller:

- No current identity: leave the owner key and moderation rows unchanged.
- Owner key missing: write the current identity pubkey. Do not delete `chat_seen_wrap`. Do not delete `chat_nostr_block` rows.
- Owner key equals the current identity: keep that identity's records.
- Owner key exists and differs: write the new owner, delete other owners' block rows, and delete every `chat_seen_wrap` row.

That matches the current code facts. `account_kv` has no owner key today. `chat_seen_wrap` already stores wrap ids with no owner. `hasSeenChatWrap` treats any stored wrap id as seen. `readPublicIdentity` and `loadNostrKeyPairForCrypto` run on ordinary boot paths. Factory reset deletes the owner key. A missing key is no longer treated as an identity change, so the first launch after upgrade keeps update-install tombstones.

The upgrade identity-replace path is also covered. If the owner key was never written, `storeNostrKeyPair` still sees the previous nsec and the new pubkey, then runs the Q7 wipe after the successful store. A later ensure sees the matching new owner and does not wipe again.

Check cases now include first persist after upgrade, first persist after factory reset, a later different-nsec store that still clears `chat_seen_wrap`, and upgrade identity replace before the owner key was first written.

## Findings

None that meet the fix bar.

The remaining identity-change failure mode is specified and does not fail open for blocking. If the Q7 delete fails after the new owner key is written, the new identity still sees no previous blocks, leftover `chat_seen_wrap` rows keep deleted messages suppressed, and factory reset still clears them. A crash that leaves the previous owner key in place is recovered by the next ensure mismatch wipe.

## Closed items that the revised plan handles

- MOD-PR-20 missing owner key is first persist and keeps `chat_seen_wrap`.
- MOD-PR-19 unscoped `chat_seen_wrap` and mainnet owner key.
- MOD-PR-18 snapshot and pending-marker recovery.
- MOD-PR-02 legacy and rumor-keyed contact-share dismiss.
- MOD-PR-10 node-safe shared SQL constants.
- MOD-PR-16 and Q7 block-list isolation through owner-filtered reads.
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

None.

No implementation, branch, PR, or repository edit was made in this review.

ACCEPT
