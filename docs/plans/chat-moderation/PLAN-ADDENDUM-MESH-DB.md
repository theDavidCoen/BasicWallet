# Addendum: mesh database open regression

Status: implementation addendum. This note does not rewrite `PLAN.md`.
Branch: `cursor/chat-moderation-c58f`.
Date: 2026-12-26.

## Device report

David updated a Xiaomi phone to `dab784cb8d783971053f55f05d454048b5a41a5e` and reported that nearby mesh could not be disabled, Clear history failed, and Basic could not send. Screenshots showed "Could not save the mesh nickname." and "Could not send the nearby message." with `Hai` still in the composer. Clear history showed this native error:

```
Could not delete.
Call to function 'NativeDatabase.execSync' has been rejected.
Caused by: java.lang.NullPointerException: java.lang.NullPointerException
```

Sonar on a Samsung phone received messages from "David Xiaomi", including `Hai`. Basic on the Xiaomi showed no messages from Sonar. The previous M3 version worked. Device logs were not available because the PC was offline.

## Verified cause

This PR added `listBlockedMeshPeers()` to PayHub reload. That call opens `basic-mesh.db`. HomeTabsScreen starts `startMeshRuntime()` on mount, which also opens the same database. `openMeshDatabase()` checked the cached handle, then awaited `ensureMeshDbKey()`, then opened without rechecking.

The installed `expo-sqlite` version is 57.0.3. On Android, `NativeDatabase` is cached by path. A second `openDatabaseSync` for the same path returns the cached native object and increments its ref count. Expo then registers the new JavaScript wrapper against that same native shared object and overwrites `sharedObjectId`. When the discarded wrapper is released, `sharedObjectDidRelease()` calls `NativeDatabaseBinding.close()`, which resets the JNI `HybridData` without setting `isClosed`. The surviving wrapper then calls `execSync`. `maybeThrowForClosedDatabase` still sees an open database, and the JNI call throws `NullPointerException`. That matches the Clear history error.

The previous open catch path deleted `basic-mesh.db` on any open error and retried. That path is unsafe for concurrent opens and transient native errors. It is removed. Factory reset still deletes the file after the runtime is stopped and any in-flight open has settled.

The account database opener is synchronous and caches one handle per network, so it does not have this await gap. `sqliteCipher.ts` still wipes and retries the account database on open failure. That path is frozen and is not the mesh failure reported here.

## Remaining uncertainty

There are no device logs for the Xiaomi session. The concurrent-open sequence is the verified code path that produces this `execSync` NullPointerException on expo-sqlite 57.0.3. The exact interleaving on the phone is not confirmed. Other contributors that match the report are handled in the same change: a successful Bluetooth send followed by a failed local save was reported as send failure, inbound persistence errors were uncaught, and disable wrote the setting before stopping the radio.

## Fix

Concurrent first opens share one in-flight operation. A failed open closes any partial handle and leaves the encrypted file and key in place so a later retry can reopen them. Close, factory reset, and identity-safe reopen bump a generation so a late open cannot publish a stale handle. If a cached connection fails a probe, the opener closes that handle and reopens the existing encrypted database. Recovery never deletes or recreates `basic-mesh.db`.

A successful Bluetooth send stays successful if the local save fails. The composer can clear. The message is not sent again. Inbound persistence failures are logged without message contents or secrets. The unverified inbound row is not appended to in-memory messages, so a tombstoned or otherwise unverified message cannot reappear. Already loaded messages stay as they were. Disable stops the radio even if saving the setting fails. Clear history and mesh toggle errors use plain language instead of raw native text.

The `#bluetooth` screen starts with blocked-peer loading in progress and does not render public messages until `listBlockedMeshPeers()` succeeds. If that load fails, the screen shows a plain-language error and a retry action, and it keeps messages hidden.

PayHub Mesh preview uses the same fail-closed load state. The preview stays hidden until `listBlockedMeshPeers()` succeeds. On failure the preview stays hidden and PayHub offers retry. Blocked senders keeps Nostr rows visible if the mesh block list fails, shows a localized error and retry, and shows the empty state only when both lists loaded cleanly and both are empty.

## Checks

`check:mesh` covers concurrent first opens, a failed open followed by retry, close or reset during an in-flight open, and reopen after an invalidated handle. `check:mesh` and `check:chat-moderation` also cover fail-closed inbound persistence and fail-closed blocked-peer loading. Plan CI plus a Metro Android export remain the automated proof. This environment has no emulator or device, so the addendum does not claim a phone test.
