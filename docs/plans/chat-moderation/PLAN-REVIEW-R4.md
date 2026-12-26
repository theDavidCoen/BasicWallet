# Plan review round 4: anti-spam blocking, message deletion, archive confirmation, haptic feedback

Reviewer role: independent plan reviewer, cascade-dev-flow README at `2db34ad`.
Plan: `/cursor/stores/bot/antispam-ref/PLAN.md` (revised after round 3; attached copy matches the store copy)
Brief: `/cursor/stores/bot/antispam-ref/BRIEF.md`
Previous reviews: `PLAN-REVIEW-R1.md`, `PLAN-REVIEW-R2.md`, `PLAN-REVIEW-R3.md`
Code: `feat/messenger-first` at `3b4046d96e21eb07bdd9d45da98eec7ed09028b7`

David Coen's classification and Q1 to Q20 decisions are treated as closed. This review does not reopen them. Destructive reset and identity replacement stay on automated tests and disposable data. David is not asked to reset or replace identity on his own phones.

Fix bar for this round: critical, high, and medium findings, plus every security finding.

## Verdict

REQUEST CHANGES

MOD-PR-18 is resolved. The snapshot and pending-marker design is gone. Identity-scoped records can satisfy Q7: a failed identity write leaves the previous nsec and its rows in place, a successful different-nsec store hides the previous owner's rows immediately, and factory reset deletes every mainnet moderation row.

The new design is not yet safe to execute. The plan makes an empty owner cache and a NULL `chat_seen_wrap.owner_pubkey` fail open for blocking and deletion. PayHub currently reads threads synchronously on first paint, before any async identity read. `chat_seen_wrap` still keys only `nostr_event_id`, and current `markChatWrapSeen` uses `INSERT OR IGNORE`, so an update-install tombstone can keep a NULL owner and stop counting.

## Scope checked

MOD-PR-18, Q7 isolation, and consistency of the identity-scoped design with ingest, deletion, migrations, boot, and the rest of the plan. Code re-checked includes `identityStore.ts`, `chatStore.ts` `hasSeenChatWrap` and `markChatWrapSeen`, `accountDb.ts` `chat_seen_wrap` schema, `chatIngest.ts`, `contactShareWatch.ts`, `PayHubScreen.tsx`, `ContactShareReminder.tsx`, `App.tsx` boot, and `appReset.ts`.

## MOD-PR-18 status

Resolved.

The revision discards the pending marker, snapshot restore, and recovery on the synchronous `chatStore.ts` open path. `chatStore.ts` readers stay synchronous through an in-memory owner cache. Factory reset deletes every mainnet `chat_nostr_block` and `chat_seen_wrap` row, including when the selected wallet network is mutinynet. A leftover marker can no longer wipe the new identity's list or restore a snapshot after reset.

Q7 isolation holds for a completed identity change once owner-scoped reads work: the new identity does not see the previous owner's blocks or tombstones, even if the later delete of those rows has not finished. Same-nsec rewrite keeps that identity's records. First-time store does not inherit another owner's rows.

## Findings

### MOD-PR-19

- Severity: high
- Security finding: yes
- Status: new
- Plan: section 3.1 `chat_seen_wrap.owner_pubkey` and NULL backfill; section 6 owner cache; section 5.1 block reads; section 4.2 tombstone writes; section 13.1 owner-scope cases
- Code: `app/src/account/accountDb.ts` `chat_seen_wrap` primary key is only `nostr_event_id`; `app/src/chat/chatStore.ts` `hasSeenChatWrap` and `markChatWrapSeen` are synchronous, and `markChatWrapSeen` uses `INSERT OR IGNORE`; `chatIngest.ts` calls `hasSeenChatWrap` before storing a row; `contactShareWatch.ts` loads the key pair, then `handleWrap`; `PayHubScreen.tsx` initializes thread state with synchronous `listChatThreads` before `hasNostrIdentity` resolves; `hasNostrIdentity` does not return a pubkey; `App.tsx` opens the account DB at boot through `failStaleOutboundPayments` before UI

Problem: The identity-scoped design is consistent with Q7 only when every block read, tombstone read, and tombstone write knows the current owner. The plan does not guarantee that.

Section 6 says that if the owner cache is empty, block reads match no rows and `chat_seen_wrap` tombstones do not count. That hides another identity's list. It also treats every sender as unblocked and every delete tombstone as absent. Blocked ordinary messages can be stored, and deleted messages can return from catch-up. The plan says to populate the cache before chat UI depends on the block list. Current PayHub first paint is synchronous and runs before `hasNostrIdentity` resolves. `hasNostrIdentity` cannot fill a pubkey cache. Gift-wrap watch and ingest start from async identity loads, and the plan never says those paths must finish cache population and NULL-owner backfill before `hasSeenChatWrap` or `isNostrPeerBlocked`.

Update install makes the tombstone hole concrete. `migrate()` adds `owner_pubkey` as NULL, and `migrate()` cannot read the async identity. Until backfill, a NULL owner does not equal the current identity, so existing delete tombstones stop counting. Current `markChatWrapSeen` is `INSERT OR IGNORE` on primary key `nostr_event_id`. A later mark of the same wrap id leaves the NULL owner in place. The plan tells `markChatWrapSeen` to write the current owner, and it does not require an upsert that repairs a NULL-owner row. Catch-up can then reinsert a deleted message on the same identity after upgrade.

These holes also make the plan internally inconsistent. Section 4.3 treats `chat_seen_wrap` as the durable seen record after delete. Section 3.1 makes that record invisible while `owner_pubkey` is NULL. Section 6 tells empty-cache reads to match no blocks, while Q3 and Q10 require blocked wraps to be dropped.

Required fix: Keep identity-scoped records, owner-filtered reads, and the Q7 delete of other owners' rows. Then close the boot and upgrade holes:

- Set the owner cache in `loadNostrKeyPairForCrypto`, `readPublicIdentity`, and `storeNostrKeyPair`. Clear it in `clearNostrIdentity`.
- Before ingest, catch-up, contact-share handling, or any visible block read, finish cache population and NULL-owner backfill for the current identity. PayHub must not apply the visible block filter from an empty cache. Do not edit `App.tsx`.
- While the cache is empty, defer ordinary ingest and catch-up without marking wraps seen, then catch up after the owner is known. Do not treat an empty cache as "nobody is blocked."
- `hasSeenChatWrap` counts a tombstone only for the current owner after backfill. Until that backfill finishes, do not run catch-up that could resurrect deleted messages.
- `markChatWrapSeen` and delete tombstone writes upsert `owner_pubkey` for the current identity, including when a NULL-owner row already exists for that wrap id. Keep the current `nostr_event_id` primary key unless a composite key is required for that upsert.
- Add check cases: empty cache does not ingest a blocked sender as unblocked; NULL-owner tombstones still suppress resurrection after upgrade once backfill runs; `INSERT` of a current-owner tombstone repairs a NULL-owner row for the same wrap id; PayHub visible reads wait for the owner cache.

Keep David off reset and identity replace on his phones.

## Closed items that the revised plan handles

These earlier risks stay specified well enough to implement, provided MOD-PR-19 is fixed:

- MOD-PR-18 snapshot and pending-marker recovery.
- MOD-PR-02 legacy and rumor-keyed contact-share dismiss.
- MOD-PR-10 node-safe shared SQL constants.
- MOD-PR-16 and Q7 identity isolation through owner-scoped reads, once the owner is known.
- MOD-PR-17 by-id push unwrap with bounded wait and pool close.
- User delete does not reuse the payment-unsafe clear helpers. Payment rows and kept payment wrap ids stay.
- `listChatThreads` stays unfiltered. UI and unread readers hide blocked senders.
- Blocked ordinary wraps are marked seen before contact or thread creation. Blocked payment envelopes still ingest, with unread forced off.
- Q19 newest-window UI reader and dedicated payment queries.
- Mesh clear is one transaction. Mesh block is by `peer_id_hex`. Mesh moderation stays device-scoped and is wiped with `basic-mesh.db`.
- Factory reset wipe runs on `ResetAppScreen` against the mainnet chat DB.
- `check:mesh` stays in post-change acceptance after the narrow denylist edit.
- David device proof never asks him to reset or replace identity on his phones.

## Required plan updates before execution

1. Make owner-cache population and NULL-owner backfill finish before ingest, catch-up, and visible block reads.
2. Stop empty-cache and NULL-owner tombstone reads from failing open for blocking and deletion.
3. Upsert the current owner onto existing `chat_seen_wrap` rows, including update-install NULL-owner tombstones.

No implementation, branch, PR, or repository edit was made in this review.

CHANGES REQUESTED
