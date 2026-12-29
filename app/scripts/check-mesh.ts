/**
 * M3 mesh gate: forbidden paths, attribution, isolation, i18n, and contract tests.
 */
import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { isBasicAlertImportOnlyChange } from "./basicAlertImportOnly";
import { isPickerLatchFreezeException } from "./pickerLatchFreeze";
import { isCredentialedRedirectFreezeException } from "./credentialedRedirectFreeze";
import { defaultMeshNickname, nicknameByteLength } from "../src/mesh/meshNickname";
import {
  createMeshDbSession,
  MeshDbOpenCancelledError,
} from "../src/mesh/meshDbOpen";
import {
  filterMeshChatMessagesForDisplay,
  keepMeshMessagesAfterInboundPersistFailure,
  latestMeshPreviewMessage,
} from "../src/mesh/meshChatFailClosed";
import {
  beginMeshDbKeyWipe,
  createMeshDbKeyFenceState,
  endMeshDbKeyWipe,
  meshDbKeyOpenAllowed,
  meshDbKeyPublishAllowed,
  meshDbKeyStillPresent,
} from "../src/mesh/meshDbKeyFence";
import {
  MESH_DISABLED_OVERRIDE_SLOT,
  meshDisablePersistOutcome,
  meshDisabledLatchAfterDisable,
  meshDisabledOverridePresent,
  meshRadioMayStart,
} from "../src/mesh/meshDisabledLatch";
import {
  RETENTION_MAX_AGE_MS,
  RETENTION_MAX_ROWS,
  retainPublicMessages,
} from "../src/mesh/meshRetention";
import {
  acquirePairReason,
  clearDevice1GattClient,
  hasOpenDevice1GattClient,
  heldPairReasons,
  markDevice1GattDisconnected,
  releasePairReason,
  releasePairScanIfClientGone,
  resetMeshRadioMutexForTests,
  setMeshEnabledFlag,
  setMeshPairReleaseHandler,
  setMeshRadioMutexHooks,
  setMeshStartingFlag,
  trackDevice1GattClient,
} from "../src/mesh/meshRadioMutex";
import { classifySendCap, linkFrameCap, originateCapBytes } from "../src/mesh/meshTxCap";
import { isLocalMeshPeer } from "../src/mesh/meshSelf";
import {
  getPayHubChatFilter,
  resetPayHubChatFilter,
  setPayHubChatFilter,
} from "../src/navigation/payHubChatFilterStore";
import {
  canonicalPathInsideRoot,
  galleryPathHasForbiddenChars,
  gallerySavePathAccepted,
  normalizeGalleryMime,
  stripGalleryFileScheme,
  symlinkComponentRejectsSave,
} from "../src/media/gallerySavePath";
import { gallerySaveFailCode } from "../src/media/gallerySaveLog";
import {
  galleryReadPermissionForApi,
  gallerySavePermissionForApi,
} from "../src/media/galleryPermissionPolicy";
import { previewSaveKeepsRoute } from "../src/components/chat/chatPreviewSaveGuard";
import { meshFileFailCode } from "../src/mesh/meshFileLog";
import {
  createMeshFileProgressState,
  reduceMeshFileProgress,
} from "../src/mesh/meshFileProgress";
import {
  MESH_FILE_RETRY_MAX,
  createMeshFileRetryRecord,
  meshFileRetryBegin,
  meshFileRetryCanStart,
  meshFileRetryDelayMs,
  meshFileRetryNoteTransfer,
  meshFileRetryOnFailure,
} from "../src/mesh/meshFileRetry";
import { resolveMeshSendMime, sanitizeChatMime } from "../src/mesh/meshFileSanitize";
import {
  meshCanonicalInsideRoot,
  meshRawPrefixWouldRejectAlias,
} from "../src/mesh/meshPathJail";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = join(here, "..");
const repoRoot = join(appRoot, "..");

let failed = 0;
function assert(name: string, cond: boolean, detail = "") {
  if (cond) {
    console.log(`  PASS  ${name}`);
  } else {
    console.log(`  FAIL  ${name}${detail ? ` (${detail})` : ""}`);
    failed += 1;
  }
}

function read(rel: string): string {
  return readFileSync(join(repoRoot, rel), "utf8");
}

function walk(dir: string, acc: string[] = []): string[] {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, acc);
    else acc.push(p);
  }
  return acc;
}

const FORBIDDEN = [
  "app/src/security/AppLockGate.tsx",
  "app/src/security/UserPresenceHost.tsx",
  "app/src/security/accountDbKey.ts",
  "app/src/security/appLockEvents.ts",
  "app/src/security/appPin.ts",
  "app/src/security/appReset.ts",
  "app/src/security/mnemonicStore.ts",
  "app/src/security/onboardingSecurityGate.ts",
  "app/src/security/osBiometrics.ts",
  "app/src/security/osShareSheet.ts",
  "app/src/security/presencePinRequest.ts",
  "app/src/security/presencePrompt.ts",
  "app/src/security/privacySettings.ts",
  "app/src/security/shareSafe.ts",
  "app/src/security/userPresence.ts",
  "app/src/nostr/backupPackage.ts",
  "app/src/nostr/backupSync.ts",
  "app/src/nostr/backupBroadcast.ts",
  "app/src/screens/AdvancedBackupScreen.tsx",
  "app/src/screens/NostrBackupScreen.tsx",
  "app/src/screens/HomeServerBackupScreen.tsx",
  "app/src/screens/BackupRecapScreen.tsx",
  "app/src/screens/BackupEnabledSuccessScreen.tsx",
  "app/src/screens/RestoreWalletScreen.tsx",
  "app/src/screens/RestoreWalletContent.tsx",
  "app/src/chat/chatEnvelope.ts",
  "app/src/account/sqliteCipher.ts",
  "app/src/screens/SettingsScreen.tsx",
  "app/src/wallet/WalletProvider.tsx",
  "app/src/chat/bitchat1Codec.ts",
  "app/src/buildInfo.ts",
  "app/src/screens/ChatThreadScreen.tsx",
  "app/src/screens/ChatAmountScreen.tsx",
];

const FORBIDDEN_PREFIXES = [
  "app/src/security/",
  "app/src/wallet/",
  "app/src/lightning/",
  "app/src/arkade/",
  "app/src/exit/",
  "app/native/pair-gatt/",
];

function resolveBaseRef(): string {
  try {
    execSync("git rev-parse --verify feat/messenger-first", { cwd: repoRoot, stdio: "ignore" });
    return "feat/messenger-first";
  } catch {
    return "origin/feat/messenger-first";
  }
}

function changedFiles(): string[] {
  const base = resolveBaseRef();
  const mergeBase = execSync(`git merge-base HEAD ${base}`, { cwd: repoRoot }).toString().trim();
  const diff = execSync(`git diff --name-only ${mergeBase}`, { cwd: repoRoot })
    .toString()
    .split("\n")
    .filter(Boolean);
  const untracked = execSync("git ls-files --others --exclude-standard", { cwd: repoRoot })
    .toString()
    .split("\n")
    .filter(Boolean);
  return [...new Set([...diff, ...untracked])];
}

async function runMutexContracts(): Promise<void> {
  resetMeshRadioMutexForTests();
  let pauseCalls = 0;
  let resumeCalls = 0;
  let pauseShouldFail = false;
  setMeshEnabledFlag(true);
  setMeshRadioMutexHooks({
    pauseForPair: async () => {
      pauseCalls += 1;
      if (pauseShouldFail) throw new Error("pause failed");
    },
    resumeAfterPair: async () => {
      resumeCalls += 1;
    },
    isMeshEnabled: () => true,
    isNativePresent: () => true,
  });

  await acquirePairReason("pair-scan");
  await acquirePairReason("pair-scan");
  assert("mutex acquire is idempotent", pauseCalls === 1 && heldPairReasons().includes("pair-scan"));

  trackDevice1GattClient("dev-1");
  await releasePairReason("pair-scan");
  assert(
    "Device 1 hold stays until GATT client disconnects",
    heldPairReasons().includes("pair-scan") && hasOpenDevice1GattClient(),
  );
  markDevice1GattDisconnected();
  clearDevice1GattClient();
  await releasePairScanIfClientGone();
  assert("pair-scan releases after Device 1 disconnect", heldPairReasons().length === 0);

  await acquirePairReason("pair-gatt-server");
  await acquirePairReason("pair-gatt-server");
  assert("Device 2 acquire is idempotent", heldPairReasons().includes("pair-gatt-server"));
  await releasePairReason("pair-gatt-server");
  await releasePairReason("pair-gatt-server");
  assert("Device 2 ACK release is idempotent", heldPairReasons().length === 0);

  pauseShouldFail = true;
  let threw = false;
  try {
    await acquirePairReason("pair-scan");
  } catch {
    threw = true;
  }
  assert("pause failure throws to fail pair start closed", threw);
  assert("pause failure releases the acquired pair reason", !heldPairReasons().includes("pair-scan"));
  assert("pause failure resumes mesh", resumeCalls > 0);

  pauseShouldFail = false;
  resetMeshRadioMutexForTests();
  setMeshEnabledFlag(false);
  setMeshRadioMutexHooks({
    pauseForPair: async () => {
      throw new Error("should not pause when mesh is off");
    },
    resumeAfterPair: async () => undefined,
    isMeshEnabled: () => false,
    isNativePresent: () => false,
  });
  await acquirePairReason("pair-scan");
  await releasePairScanIfClientGone();
  assert("pauseForPair is a no-op when mesh is off or native is absent", heldPairReasons().length === 0);
  await acquirePairReason("pair-gatt-server");
  await releasePairReason("pair-gatt-server");
  assert("cancelPairBle can release pair-scan when no Device 1 client exists", !hasOpenDevice1GattClient());

  resetMeshRadioMutexForTests();
  let starting = true;
  let pausedAfterStart = false;
  setMeshEnabledFlag(true);
  setMeshRadioMutexHooks({
    pauseForPair: async () => {
      pausedAfterStart = !starting;
    },
    resumeAfterPair: async () => undefined,
    isMeshEnabled: () => true,
    isNativePresent: () => true,
    isMeshStarting: () => starting,
  });
  const pending = acquirePairReason("pair-scan");
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert("pair pause waits while mesh enable is in flight", !pausedAfterStart && heldPairReasons().includes("pair-scan"));
  starting = false;
  await pending;
  assert("pair pause runs after mesh start settles", pausedAfterStart);
  await releasePairScanIfClientGone();

  resetMeshRadioMutexForTests();
  let pauseDuringPreStart = false;
  setMeshStartingFlag(true);
  setMeshEnabledFlag(true);
  setMeshRadioMutexHooks({
    pauseForPair: async () => {
      pauseDuringPreStart = true;
    },
    resumeAfterPair: async () => undefined,
    isMeshEnabled: () => true,
    isNativePresent: () => true,
    isMeshStarting: () => true,
  });
  const preStartAcquire = acquirePairReason("pair-scan");
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert(
    "M3-CR-05 pair acquire waits during startMeshRuntime pre-start window",
    !pauseDuringPreStart && heldPairReasons().includes("pair-scan"),
  );
  setMeshRadioMutexHooks({
    pauseForPair: async () => {
      pauseDuringPreStart = true;
    },
    resumeAfterPair: async () => undefined,
    isMeshEnabled: () => true,
    isNativePresent: () => true,
    isMeshStarting: () => false,
  });
  setMeshStartingFlag(false);
  await preStartAcquire;
  assert("M3-CR-05 pair pause runs after the pre-start window settles", pauseDuringPreStart);
  await releasePairScanIfClientGone();

  resetMeshRadioMutexForTests();
  setMeshEnabledFlag(false);
  setMeshRadioMutexHooks({
    pauseForPair: async () => undefined,
    resumeAfterPair: async () => undefined,
    isMeshEnabled: () => false,
    isNativePresent: () => true,
  });
  await acquirePairReason("pair-gatt-server");
  assert(
    "M3-CR-05 pair reason stays held so mesh enable can defer radio start",
    heldPairReasons().includes("pair-gatt-server") && heldPairReasons().length > 0,
  );
  await releasePairReason("pair-gatt-server");

  resetMeshRadioMutexForTests();
  let deferredStarts = 0;
  setMeshPairReleaseHandler(async () => {
    deferredStarts += 1;
  });
  setMeshEnabledFlag(false);
  await acquirePairReason("pair-scan");
  await releasePairScanIfClientGone();
  assert("M3-CR-05 last pair release resumes deferred mesh start", deferredStarts === 1);
}

type FakeMeshDb = {
  id: number;
  closed: boolean;
  closeSync: () => void;
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function runMeshDbOpenContracts() {
  let nextId = 0;
  let opens = 0;
  let closes = 0;
  const handles: FakeMeshDb[] = [];

  function makeHandle(): FakeMeshDb {
    nextId += 1;
    const handle: FakeMeshDb = {
      id: nextId,
      closed: false,
      closeSync: () => {
        if (!handle.closed) {
          handle.closed = true;
          closes += 1;
        }
      },
    };
    handles.push(handle);
    return handle;
  }

  const concurrent = createMeshDbSession<FakeMeshDb>({
    ensureKey: async () => {
      await delay(20);
      return "aa".repeat(32);
    },
    openWithKey: () => {
      opens += 1;
      return makeHandle();
    },
    close: (db) => db.closeSync(),
    probe: (db) => {
      if (db.closed) throw new Error("closed");
    },
  });
  const [first, second] = await Promise.all([concurrent.open(), concurrent.open()]);
  assert("concurrent first opens share one handle", first === second && first.id === second.id);
  assert("concurrent first opens call openWithKey once", opens === 1);
  concurrent.close();

  opens = 0;
  let failOnce = true;
  const retry = createMeshDbSession<FakeMeshDb>({
    ensureKey: async () => "bb".repeat(32),
    openWithKey: () => {
      opens += 1;
      if (failOnce) {
        failOnce = false;
        throw new Error("transient open failure");
      }
      return makeHandle();
    },
    close: (db) => db.closeSync(),
    probe: (db) => {
      if (db.closed) throw new Error("closed");
    },
  });
  let openFailed = false;
  try {
    await retry.open();
  } catch {
    openFailed = true;
  }
  assert("failed first open rejects", openFailed);
  assert("failed first open does not keep a handle", retry.getCurrent() === null);
  const retried = await retry.open();
  assert("retry after failed open succeeds", retried.closed === false && opens === 2);
  retry.close();

  opens = 0;
  closes = 0;
  let releaseKey: () => void = () => undefined;
  const keyGate = new Promise<void>((resolve) => {
    releaseKey = resolve;
  });
  const closing = createMeshDbSession<FakeMeshDb>({
    ensureKey: async () => {
      await keyGate;
      return "cc".repeat(32);
    },
    openWithKey: () => {
      opens += 1;
      return makeHandle();
    },
    close: (db) => db.closeSync(),
    probe: (db) => {
      if (db.closed) throw new Error("closed");
    },
  });
  const inFlight = closing.open();
  closing.close();
  releaseKey();
  let cancelled = false;
  try {
    await inFlight;
  } catch (error) {
    cancelled = error instanceof MeshDbOpenCancelledError;
  }
  await closing.waitForIdle();
  assert("close during in-flight open cancels the stale open", cancelled);
  assert("close during in-flight open publishes no handle", closing.getCurrent() === null);
  const afterClose = await closing.open();
  assert("open after close during in-flight succeeds", afterClose.closed === false && opens === 1);

  opens = 0;
  let releaseResetKey: () => void = () => undefined;
  const resetKeyGate = new Promise<void>((resolve) => {
    releaseResetKey = resolve;
  });
  const resetDuringOpen = createMeshDbSession<FakeMeshDb>({
    ensureKey: async () => {
      await resetKeyGate;
      return "dd".repeat(32);
    },
    openWithKey: () => {
      opens += 1;
      return makeHandle();
    },
    close: (db) => db.closeSync(),
    probe: (db) => {
      if (db.closed) throw new Error("closed");
    },
  });
  const resetFlight = resetDuringOpen.open();
  resetDuringOpen.close();
  releaseResetKey();
  let resetCancelled = false;
  try {
    await resetFlight;
  } catch (error) {
    resetCancelled = error instanceof MeshDbOpenCancelledError;
  }
  await resetDuringOpen.waitForIdle();
  assert("reset during in-flight open cancels the stale open", resetCancelled);
  assert("reset during in-flight open publishes no handle", resetDuringOpen.getCurrent() === null);
  const afterReset = await resetDuringOpen.open();
  assert("open after reset during in-flight succeeds", afterReset.closed === false && opens === 1);

  let probes = 0;
  const recover = createMeshDbSession<FakeMeshDb>({
    ensureKey: async () => "ee".repeat(32),
    openWithKey: () => makeHandle(),
    close: (db) => db.closeSync(),
    probe: (db) => {
      probes += 1;
      if (db.closed) throw new Error("closed");
      if (probes === 2) {
        db.closed = true;
        throw new Error("invalidated");
      }
    },
  });
  const live = await recover.open();
  const reopened = await recover.open();
  assert("invalidated connection reopens without keeping the dead handle", live !== reopened && live.closed);
  recover.close();

  const loaded = [
    { peer_id_hex: "local", message_key: "out-1" },
    { peer_id_hex: "aabb", message_key: "cleared-1" },
  ];
  const inbound = { peer_id_hex: "ccdd", message_key: "in-unverified" };
  const afterInboundFail = keepMeshMessagesAfterInboundPersistFailure(loaded);
  assert(
    "inbound persist failure keeps loaded messages and does not append the unverified row",
    afterInboundFail.length === 2 &&
      afterInboundFail.every((row) => row.message_key !== inbound.message_key) &&
      afterInboundFail[1]?.message_key === "cleared-1",
  );

  const blocked = new Set(["aabb"]);
  const chatRows = [
    { peer_id_hex: "local", message_key: "out-1" },
    { peer_id_hex: "AABB", message_key: "blocked-1" },
    { peer_id_hex: "eeff", message_key: "open-1" },
  ];
  assert(
    "blocked-peer loading hides every public message",
    filterMeshChatMessagesForDisplay(chatRows, blocked, "loading").length === 0,
  );
  assert(
    "blocked-peer load failure hides every public message",
    filterMeshChatMessagesForDisplay(chatRows, new Set(), "error").length === 0,
  );
  const readyVisible = filterMeshChatMessagesForDisplay(chatRows, blocked, "ready");
  assert(
    "ready blocked-peer load hides blocked peers and keeps local plus unblocked rows",
    readyVisible.length === 2 &&
      readyVisible[0]?.message_key === "out-1" &&
      readyVisible[1]?.message_key === "open-1",
  );

  const previewRows = [
    {
      peer_id_hex: "aabb",
      message_key: "blocked-preview",
      nickname: "Blocked",
      body: "secret",
    },
    {
      peer_id_hex: "eeff",
      message_key: "open-preview",
      nickname: "Open",
      body: "hello",
    },
  ];
  assert(
    "PayHub Mesh preview stays hidden while blocked peers are loading",
    latestMeshPreviewMessage(previewRows, blocked, "loading") === null,
  );
  assert(
    "PayHub Mesh preview stays hidden when blocked-peer load fails",
    latestMeshPreviewMessage(previewRows, new Set(), "error") === null,
  );
  const readyPreview = latestMeshPreviewMessage(previewRows, blocked, "ready");
  assert(
    "PayHub Mesh preview filters blocked peers after a successful load",
    readyPreview?.message_key === "open-preview",
  );
}

async function main() {
  console.log("check:mesh");

  const changed = changedFiles();
  const mergeBase = execSync(`git merge-base HEAD ${resolveBaseRef()}`, { cwd: repoRoot })
    .toString()
    .trim();
  const forbiddenHit = changed.filter((f) => {
    const frozen = FORBIDDEN.includes(f) || FORBIDDEN_PREFIXES.some((p) => f.startsWith(p));
    if (!frozen) return false;
    if (isBasicAlertImportOnlyChange(repoRoot, f, mergeBase)) return false;
    if (isPickerLatchFreezeException(repoRoot, f, mergeBase)) return false;
    if (isCredentialedRedirectFreezeException(repoRoot, f)) return false;
    return true;
  });
  assert(
    "forbidden-path denylist is untouched except Basic dialog import swaps",
    forbiddenHit.length === 0,
    forbiddenHit.join(", "),
  );

  const accountDbDiff = execSync(
    `git diff ${resolveBaseRef()} -- app/src/account/accountDb.ts`,
    { cwd: repoRoot },
  ).toString();
  const accountDbAllowed =
    accountDbDiff.length === 0 ||
    (accountDbDiff.includes("CHAT_NOSTR_BLOCK_TABLE_SQL") &&
      accountDbDiff.includes("chatModerationSql") &&
      !accountDbDiff.includes("DROP TABLE") &&
      !accountDbDiff.includes("ALTER TABLE chat_message") &&
      !accountDbDiff.includes("ALTER TABLE chat_seen_wrap"));
  assert(
    "accountDb.ts diff is limited to the additive chat_nostr_block migration",
    accountDbAllowed,
  );

  const pairGatt = read("app/native/pair-gatt/PairGattServerModule.kt");
  assert(
    "pair GATT service UUID remains ba51c001-0000-4000-8000-00805f9b34fb",
    pairGatt.includes("ba51c001-0000-4000-8000-00805f9b34fb"),
  );
  const pairDiff = execSync(`git diff --name-only ${resolveBaseRef()} -- app/native/pair-gatt`, {
    cwd: repoRoot,
  })
    .toString()
    .trim();
  assert("app/native/pair-gatt is unchanged versus feat/messenger-first", pairDiff.length === 0);

  const notice = read("NOTICE");
  assert(
    "NOTICE records pin, Unlicense, and bitchat-protocol",
    notice.includes("2450290e05fe9cca199bed855719d7e6556391a2") &&
      notice.includes("Unlicense") &&
      notice.includes("bitchat-protocol"),
  );

  const crateToml = read("native/rust/bitchat-protocol/Cargo.toml");
  assert("vendored crate inlines edition 2021", crateToml.includes('edition = "2021"'));
  assert("vendored crate inlines rust-version 1.85", crateToml.includes('rust-version = "1.85"'));
  assert("vendored crate inlines hex 0.4", crateToml.includes('hex = "0.4"'));
  assert("vendored crate inlines thiserror 2", crateToml.includes('thiserror = "2"'));
  assert("vendored crate uses static libz-sys", crateToml.includes("libz-sys") && crateToml.includes("static"));
  assert("vendored crate has no workspace inheritance", !crateToml.includes(".workspace"));

  const lock = read("native/rust/Cargo.lock");
  assert(
    "Rust lockfile has no rusqlite, libsqlite3-sys, or sqlcipher",
    !/\brusqlite\b/.test(lock) && !/\blibsqlite3-sys\b/.test(lock) && !/\bsqlcipher\b/.test(lock),
  );

  const meshTs = walk(join(appRoot, "src/mesh")).filter((p) => p.endsWith(".ts"));
  const bannedImports = [
    "bitchat1Codec",
    "chatStore",
    "accountDb",
    "chatEnvelope",
    "sqliteCipher",
    "accountDbKey",
    "requireAccountDbKeyHex",
    "appReset",
    "backupPackage",
    "pairLoginPackage",
  ];
  for (const file of meshTs) {
    const text = readFileSync(file, "utf8");
    const rel = relative(repoRoot, file);
    for (const banned of bannedImports) {
      assert(`${rel} does not import ${banned}`, !text.includes(banned));
    }
  }

  const meshDb = read("app/src/mesh/meshDb.ts");
  const meshDbKey = read("app/src/mesh/meshDbKey.ts");
  assert("meshDbKey reads basic.mesh.db.key.v1", meshDbKey.includes("basic.mesh.db.key.v1"));
  assert("meshDb does not call requireAccountDbKeyHex", !meshDb.includes("requireAccountDbKeyHex"));
  assert("meshDb does not call openNetworkDatabase", !meshDb.includes("openNetworkDatabase"));
  assert("meshDb open uses a single-flight session", meshDb.includes("createMeshDbSession"));
  const meshDbOpenFn = meshDb.slice(
    meshDb.indexOf("export async function openMeshDatabase"),
    meshDb.indexOf("export function getOpenMeshDatabase"),
  );
  assert("meshDb open does not delete the database file", !meshDbOpenFn.includes("deleteDatabaseSync"));
  assert(
    "meshDb open failure path never deletes or recreates basic-mesh.db",
    !meshDb.includes("wipe + rematerialize") &&
      (meshDb.match(/sqlite\(\)\.deleteDatabaseSync/g) || []).length === 1 &&
      meshDb.includes("export async function deleteMeshDatabase"),
  );
  const meshDbKeySrc = read("app/src/mesh/meshDbKey.ts");
  assert("meshDbKey single-flights concurrent first key creation", meshDbKeySrc.includes("if (ensuring) return ensuring"));
  assert(
    "mesh key wipe waits for in-flight ensure and reads the slot back",
    meshDbKeySrc.includes("beginMeshDbWipeFence") &&
      meshDbKeySrc.includes("await inflight") &&
      meshDbKeySrc.includes("meshDbKeyStillPresent") &&
      meshDbKeySrc.includes("Mesh DB key is still stored."),
  );
  const meshWipeSrc = read("app/src/mesh/meshWipe.ts");
  assert(
    "mesh factory-reset wipe fences opens until wipe completes",
    meshWipeSrc.includes("beginMeshDbWipeFence") &&
      meshWipeSrc.includes("endMeshDbWipeFence") &&
      meshDb.includes("isMeshDbWipeInProgress"),
  );
  const fence = createMeshDbKeyFenceState();
  const startEpoch = fence.epoch;
  beginMeshDbKeyWipe(fence);
  assert("exclusive mesh key wipe refuses new opens", !meshDbKeyOpenAllowed(fence));
  assert("exclusive mesh key wipe refuses publish after epoch change", !meshDbKeyPublishAllowed(fence, startEpoch));
  endMeshDbKeyWipe(fence);
  assert("mesh key still present after a failed delete is detected", meshDbKeyStillPresent("b".repeat(64)));

  const meshKeys = [
    "meshEnable",
    "meshDisable",
    "meshStatusOff",
    "meshStatusStarting",
    "meshStatusActive",
    "meshStatusPausedPair",
    "meshStatusPermission",
    "meshStatusBtOff",
    "meshStatusNativeMissing",
    "meshStatusRadioError",
    "filterMeshEmptyTitle",
    "filterMeshEmptyBody",
    "filterMeshPreview",
    "filterMeshOpenA11y",
    "meshNicknameLabel",
    "meshNicknameSave",
    "meshRadarTitle",
    "meshRadarEmpty",
    "meshBadgeBitchat",
    "meshBadgeSonar",
    "meshBadgeBasic",
    "meshDmSessionUp",
    "meshDmSessionPending",
    "meshDmAttach",
    "meshNpubLabel",
    "meshRoomTitle",
    "meshPublicNotice",
    "meshChatOffBody",
    "meshChatEmptyBody",
    "meshOpenChannels",
    "meshOpenChat",
    "meshOpenChatA11y",
    "meshComposerPlaceholder",
    "meshSend",
    "meshSendTooLong",
    "meshSendNoReadyLink",
    "meshSendFailed",
    "meshNicknameTooLong",
    "meshNicknameSaved",
    "meshNicknameSaveFailed",
    "meshClearFailed",
    "meshEnableFailed",
    "meshDisableFailed",
    "meshBlockedLoadFailed",
    "meshBlockedLoadRetry",
    "blockedMeshLoadFailed",
    "blockedMeshLoadRetry",
    "transportMeshActive",
    "transportMeshStarting",
    "transportMeshPaused",
    "transportMeshOff",
    "transportMeshPermission",
    "transportMeshBtOff",
    "transportMeshRadioError",
    "transportMeshNativeMissing",
    "meshPeerIdLabel",
    "meshFgsChannel",
    "meshFgsTitle",
    "meshFgsBody",
    "meshFgsPausedPair",
    "meshPermissionTitle",
    "meshPermissionBody",
    "meshDmInboxTitle",
    "meshDmInboxEmpty",
    "meshDmOpenA11y",
    "meshDmPlaceholder",
    "meshDmSend",
    "meshDmNearbyOnly",
    "meshDmTooLong",
    "meshDmUnread",
    "meshDmOpenNostr",
    "meshDmRequest",
    "meshDmCompress",
    "meshDmCompressResend",
    "meshDmFileTooLarge",
    "meshDmNotImage",
    "meshDmPlaintextConsentTitle",
    "meshDmPlaintextConsentBody",
    "meshDmStorageWarning",
    "meshDmReceiptDelivered",
    "meshDmReceiptRead",
    "meshDmPendingParts",
    "meshDmBlock",
    "meshDmDeleteThread",
    "meshDmVerifiedNpub",
    "meshDmSaveError",
    "meshNotifyTitle",
    "meshNotifyBody",
    "meshTransportMesh",
    "meshChatsSectionTitle",
    "meshPreviewPayRequest",
    "meshPreviewPayDecline",
    "meshPreviewPayment",
    "meshPreviewFile",
    "meshRadarSweepA11y",
    "meshRadarOff",
    "meshPublicChannelsTitle",
    "meshPayPickWalletTitle",
    "meshPayNoArkadeWallet",
    "meshPayUseWallet",
    "requestSent",
    "meshTransportNostr",
    "meshNostrSectionTitle",
    "filterMeshPrivateEmptyTitle",
    "filterMeshPrivateEmptyBody",
    "meshPayRequestLine",
    "meshPayDeclinedLine",
    "meshPaySentLine",
    "meshPayCorruptDest",
    "meshPayWalletNotReady",
    "imageSave",
    "imageSaving",
    "imageSaved",
    "imageSaveFailed",
    "meshFileOpenFailed",
    "meshFileRetry",
    "meshFileProgressA11y",
    "meshFileProgressWaitingA11y",
    "meshFileProgressFailedA11y",
    "meshFavoriteAdded",
    "meshFavoriteRemoved",
    "meshImageCompressedNotice",
    "meshFileFragmentBudget",
    "meshFileMissingMedia",
    "meshMentionNotifyBody",
    "meshMentionSuggestionsA11y",
    "meshFileQueued",
  ];
  for (const loc of ["en", "it", "pt"] as const) {
    const chat = JSON.parse(read(`app/src/i18n/locales/${loc}/chat.json`)) as Record<string, string>;
    for (const key of meshKeys) {
      assert(`${loc} chat.json has ${key}`, typeof chat[key] === "string" && chat[key].length > 0);
    }
    const meshFilterCopy = `${chat.filterMeshEmptyTitle} ${chat.filterMeshEmptyBody}`.toLowerCase();
    assert(
      `${loc} Mesh filter copy is live and not coming soon`,
      !meshFilterCopy.includes("coming soon") &&
        !meshFilterCopy.includes("in arrivo") &&
        !meshFilterCopy.includes("em breve") &&
        !meshFilterCopy.includes("later update") &&
        !meshFilterCopy.includes("prossimo aggiornamento") &&
        !meshFilterCopy.includes("próxima atualização"),
    );
    const body = `${chat.channelsComingSoonTitle} ${chat.channelsComingSoonBody}`.toLowerCase();
    assert(
      `${loc} Channels copy drops location-channel promises`,
      !body.includes("location channels") &&
        !body.includes("canali per posizione") &&
        !body.includes("canais por localização"),
    );
    const reset = JSON.parse(read(`app/src/i18n/locales/${loc}/reset.json`)) as Record<string, string>;
    assert(`${loc} reset.json has bullet11`, typeof reset.bullet11 === "string" && reset.bullet11.length > 0);
  }

  const resetScreen = read("app/src/screens/ResetAppScreen.tsx");
  assert("ResetAppScreen lists reset.bullet11", resetScreen.includes('t("reset.bullet11")'));
  assert("ResetAppScreen wipes mesh before factory reset", resetScreen.includes("wipeMeshForFactoryReset"));
  assert(
    "ResetAppScreen clears the Chats filter store on factory reset",
    resetScreen.includes("resetPayHubChatFilter"),
  );

  const channels = read("app/src/screens/ChannelsMeshScreen.tsx");
  const payHub = read("app/src/screens/PayHubScreen.tsx");
  const meshChat = read("app/src/screens/MeshBluetoothChatScreen.tsx");
  const rootNav = read("app/src/navigation/RootNavigator.tsx");
  const navTypes = read("app/src/navigation/types.ts");
  const filterStore = read("app/src/navigation/payHubChatFilterStore.ts");
  assert("ChannelsMeshScreen does not read chat.transportMeshInactive", !channels.includes("chat.transportMeshInactive"));
  assert(
    "ChannelsMeshScreen shows nickname save feedback in the nickname card",
    channels.includes("nickFeedback") &&
      channels.includes("nickError") &&
      channels.includes("savingNick") &&
      channels.includes('t("chat.meshNicknameSaved")') &&
      channels.includes('t("chat.meshNicknameSaveFailed")') &&
      channels.includes('t("chat.meshNicknameTooLong")') &&
      !channels.includes('setSendError(t("chat.meshNicknameTooLong"))'),
  );
  assert(
    "ChannelsMeshScreen keeps mesh controls, nickname, radar, and opens the dedicated chat",
    channels.includes("setMeshEnabled") &&
      channels.includes('t("chat.meshNicknameLabel")') &&
      channels.includes('t("chat.meshRadarTitle")') &&
      channels.includes('navigation.navigate("MeshBluetoothChat"') &&
      channels.includes('returnTo: "channels"') &&
      channels.includes('t("chat.meshOpenChat")') &&
      !channels.includes("sendMeshPublic") &&
      !channels.includes("meshComposerPlaceholder"),
  );
  assert(
    "PayHubScreen mesh pill follows live mesh runtime status",
    payHub.includes("subscribeMeshRuntime") &&
      payHub.includes("getMeshRuntimeSnapshot") &&
      payHub.includes("chat.transportMeshActive") &&
      payHub.includes("meshSnap.status === \"active\"") &&
      payHub.includes("styles.transportDotOn") &&
      !payHub.includes('t("chat.transportMeshInactive")'),
  );
  assert(
    "PayHubScreen Mesh filter shows mesh private chats and keeps groups empty",
    payHub.includes('filterComingSoon = filter === "groups"') &&
      payHub.includes('filter === "mesh"') &&
      payHub.includes("listMeshDmInbox") &&
      payHub.includes("MeshDmThread") &&
      payHub.includes("filterUnifiedChats") &&
      payHub.includes('t("chat.filterMeshPrivateEmptyTitle")') &&
      payHub.includes('t("chat.filterMeshPrivateEmptyBody")') &&
      payHub.includes("openMeshBluetoothChat") &&
      payHub.includes('navigation.navigate("MeshBluetoothChat"') &&
      payHub.includes('returnTo: "chats-mesh"') &&
      payHub.includes('setPayHubChatFilter("mesh")') &&
      payHub.includes("latestMeshPreviewMessage") &&
      payHub.includes("meshSnap.messages") &&
      payHub.includes('t("chat.meshRoomTitle")') &&
      payHub.includes('t("chat.filterMeshEmptyTitle")') &&
      payHub.includes('t("chat.filterMeshPreview"') &&
      payHub.includes("meshStatusKey") &&
      payHub.includes('t("chat.filterGroupsEmptyTitle")') &&
      payHub.includes('"chat.filterAll"') &&
      payHub.includes('"chat.filterDirect"') &&
      !payHub.includes('requestMainTab("channels")') &&
      !payHub.includes("setMeshEnabled") &&
      !payHub.includes("sendMeshPublic") &&
      !payHub.includes("Mesh coming soon"),
  );
  assert(
    "dedicated #bluetooth chat reuses mesh send and storage without enabling mesh",
    meshChat.includes("sendMeshPublic") &&
      meshChat.includes("subscribeMeshRuntime") &&
      meshChat.includes("getMeshRuntimeSnapshot") &&
      meshChat.includes('t("chat.meshPublicNotice")') &&
      meshChat.includes('t("chat.meshSendNoReadyLink")') &&
      meshChat.includes('t("chat.meshSendTooLong")') &&
      meshChat.includes('t("chat.meshSendFailed")') &&
      meshChat.includes('t("chat.meshOpenChannels")') &&
      meshChat.includes("KeyboardAvoidingView") &&
      meshChat.includes("beforeRemove") &&
      meshChat.includes("isBackRemoval") &&
      meshChat.includes('actionType === "GO_BACK"') &&
      meshChat.includes('actionType === "POP"') &&
      meshChat.includes('setPayHubChatFilter("mesh")') &&
      meshChat.includes('requestMainTab("chat")') &&
      meshChat.includes("latestMessageKey") &&
      meshChat.includes("latestMessage.timestamp_ms") &&
      !meshChat.includes("snap.messages.length]);") &&
      !meshChat.includes("onLogoPress") &&
      !meshChat.includes("setMeshEnabled") &&
      !meshChat.includes("chatStore") &&
      !meshChat.includes("accountDb"),
  );
  const homeTabs = read("app/src/navigation/HomeTabsScreen.tsx");
  assert(
    "MeshBluetoothChat is registered and back restores Chats Mesh",
    rootNav.includes('name="MeshBluetoothChat"') &&
      navTypes.includes("MeshBluetoothChat") &&
      filterStore.includes("PayHubChatFilter") &&
      filterStore.includes("resetPayHubChatFilter") &&
      homeTabs.includes("resetPayHubChatFilter") &&
      meshChat.includes("leaveConversation") &&
      meshChat.includes("restoreReturnTarget") &&
      meshChat.includes('returnTo === "channels"'),
  );
  setPayHubChatFilter("mesh");
  assert("Chats filter store keeps Mesh during the session", getPayHubChatFilter() === "mesh");
  resetPayHubChatFilter();
  assert("Chats filter store resets to All", getPayHubChatFilter() === "all");
  assert(
    "PayHubScreen Mesh runtime subscription still cleans up",
    payHub.includes("return subscribeMeshRuntime(() => {"),
  );
  const meshRuntime = read("app/src/mesh/meshRuntime.ts");
  const meshSelf = read("app/src/mesh/meshSelf.ts");
  const meshStore = read("app/src/mesh/meshStore.ts");
  const engineRs = read("native/rust/bitchat-mesh-jni/src/engine.rs");
  const meshModule = read("app/native/bitchat-mesh/BitchatMeshModule.kt");
  assert(
    "local mesh peer is identified by peer ID or keys, never nickname",
    meshSelf.includes("peerIdHex") &&
      meshSelf.includes("noisePubHex") &&
      meshSelf.includes("signingPubHex") &&
      !meshSelf.includes("nickname") &&
      !meshSelf.toLowerCase().includes("nick"),
  );
  assert(
    "mesh runtime drops local peers and previously persisted self pins",
    meshRuntime.includes("isLocalMeshPeer") &&
      meshRuntime.includes("purgeLocalSelfPins") &&
      meshRuntime.includes("deleteTofuPin") &&
      meshStore.includes("DELETE FROM mesh_tofu_pin"),
  );
  assert(
    "Rust engine drops self packets and skips local TOFU import",
    engineRs.includes("self packet") &&
      engineRs.includes("self announce") &&
      engineRs.includes("is_local_pin") &&
      engineRs.includes("tofu_import"),
  );
  assert(
    "Kotlin peer events skip the local device by peer ID and keys",
    meshModule.includes("isLocalPeer") &&
      meshModule.includes("noisePubHex") &&
      meshModule.includes("signingPubHex"),
  );
  assert(
    "same nickname on a remote peer is not treated as self",
    isLocalMeshPeer(
      { peerIdHex: "aaaaaaaaaaaaaaaa" },
      { peerIdHex: "bbbbbbbbbbbbbbbb" },
    ) === false &&
      isLocalMeshPeer(
        { peerIdHex: "bbbbbbbbbbbbbbbb", noisePubHex: "11".repeat(32) },
        { peerIdHex: "bbbbbbbbbbbbbbbb" },
      ) === true,
  );

  const cargoCfg = read("native/rust/.cargo/config.toml");
  assert(
    "cargo config replaces crates.io with vendor",
    cargoCfg.includes('replace-with = "vendored-sources"') && cargoCfg.includes('directory = "vendor"'),
  );
  const repro = read("docs/reproducible-builds.md");
  assert(
    "reproducible-builds.md does not point CARGO_HOME at vendor/",
    !/CARGO_HOME.*=.*vendor/.test(repro) && repro.includes("never pointed at `vendor/`"),
  );

  assert("originate cap uses the maximum ready-link MTU", originateCapBytes([
    { mtu: 23, ready: true },
    { mtu: 512, ready: true },
  ]) === 509);
  assert("link cap for MTU 23 is 20", linkFrameCap(23) === 20);
  assert("no ready link classifies as NO_READY_LINK", classifySendCap(10, originateCapBytes([])) === "NO_READY_LINK");
  assert(
    "over-cap classifies as FRAME_TOO_LARGE only when a ready cap exists",
    classifySendCap(30, originateCapBytes([{ mtu: 23, ready: true }])) === "FRAME_TOO_LARGE",
  );
  assert(
    "nickname prefers saved value, then Nostr displayName, then mesh-xxxx",
    defaultMeshNickname("saved", "nostr", "abcd1234") === "saved" &&
      defaultMeshNickname("", "nostr", "abcd1234") === "nostr" &&
      defaultMeshNickname("", "", "abcd1234") === "mesh_abcd",
  );

  const retentionSrc = read("app/src/mesh/meshRetention.ts");
  assert("meshDb retention constants are 500 rows and 7 days", retentionSrc.includes("RETENTION_MAX_ROWS = 500") && retentionSrc.includes("7 * 24 * 60 * 60 * 1000"));
  assert("meshDb re-exports the production retention helper", meshDb.includes("meshRetention") && meshDb.includes("retainPublicMessages"));
  const now = 1_700_000_000_000;
  const rows = Array.from({ length: 520 }, (_, i) => ({ timestamp_ms: now - i * 1000 }));
  const retained = retainPublicMessages(rows, now);
  assert("retention keeps at most 500 rows", retained.length === RETENTION_MAX_ROWS);
  const old = retainPublicMessages(
    [{ timestamp_ms: now - RETENTION_MAX_AGE_MS - 1 }, { timestamp_ms: now }],
    now,
  );
  assert("retention drops rows older than 7 days", old.length === 1);

  await runMutexContracts();
  await runMeshDbOpenContracts();

  const pairTs = read("app/src/pair/pairBleTransport.ts");
  assert("pairBleTransport acquires pair-scan", pairTs.includes('acquirePairReason("pair-scan")'));
  assert("pairBleTransport acquires pair-gatt-server", pairTs.includes('acquirePairReason("pair-gatt-server")'));
  assert(
    "Device 1 post-connect hello failure disconnects before pair-scan release",
    pairTs.includes("disconnectDevice1Client") && pairTs.includes("cancelDeviceConnection"),
  );
  assert("cancelPairBle releases pair-scan when no Device 1 client exists", pairTs.includes("releasePairScanIfClientGone"));

  const radio = read("app/native/bitchat-mesh/BitchatMeshRadio.kt");
  const uuids = read("app/native/bitchat-mesh/BitchatMeshUuids.kt");
  assert("pair pause bound is 10 seconds", uuids.includes("PAUSE_BOUND_MS = 10_000L"));
  assert("max mesh GATT links is 6", uuids.includes("MAX_LINKS = 6"));
  assert(
    "central pause disconnect uses BluetoothGatt.disconnect then close",
    radio.includes("link.gatt?.disconnect()") && radio.includes("link.gatt?.close()"),
  );
  assert(
    "peripheral pause disconnect uses BluetoothGattServer.cancelConnection",
    radio.includes("gattServer?.cancelConnection"),
  );
  assert("pause closes mesh GATT server if a peripheral link stays up", radio.includes("serverClosedByPause = true"));
  assert(
    "resume reopens the mesh GATT server and waits for service ready",
    radio.includes("openServerAndRadio") && radio.includes("serviceReady"),
  );
  assert("pause fails closed if any mesh link remains up", radio.includes("meshLinksStillUp"));

  const moduleKt = read("app/native/bitchat-mesh/BitchatMeshModule.kt");
  assert(
    "pauseForPair waits while mesh start is in flight",
    moduleKt.includes("while (starting &&") && moduleKt.includes("mesh start did not settle before pause"),
  );
  const pauseFn = moduleKt.slice(moduleKt.indexOf("fun pauseForPair"), moduleKt.indexOf("fun resumeAfterPair"));
  assert(
    "M3-CR-05 pauseForPair never no-ops while starting or radio.running",
    pauseFn.includes("r.running") &&
      pauseFn.includes("if (r != null && r.running)") &&
      !pauseFn.includes("if (!started || r == null || !r.running)") &&
      pauseFn.includes("mesh radio is still starting or running"),
  );
  const startFn = moduleKt.slice(moduleKt.indexOf("fun start("), moduleKt.indexOf("fun stop("));
  const cleanupFn = moduleKt.slice(
    moduleKt.indexOf("private fun failStartCleanup"),
    moduleKt.indexOf("fun start("),
  );
  assert(
    "M3-CR-23 start cleanup stops radio, shuts down JNI, and stops the foreground service",
    cleanupFn.includes("radio?.stop()") &&
      cleanupFn.includes("nativeShutdown()") &&
      cleanupFn.includes("stopForeground()") &&
      cleanupFn.includes("started = false"),
  );
  assert(
    "M3-CR-23 post-radio start failures clean up before reject",
    startFn.includes("failStartCleanup()") &&
      startFn.indexOf("failStartCleanup()") < startFn.indexOf("promise.reject(\"PERMISSION\"") &&
      startFn.includes("} catch (e: SecurityException) {\n        failStartCleanup()") &&
      startFn.includes("} catch (e: Exception) {\n        failStartCleanup()") &&
      startFn.indexOf("failStartCleanup()") < startFn.lastIndexOf("starting = false"),
  );
  assert("pauseForPair fails closed if mesh links remain up", moduleKt.includes("r.meshLinksStillUp()"));
  assert("native start parses TOFU import and fails closed", moduleKt.includes("nativeTofuImport") && moduleKt.includes("TOFU_IMPORT"));
  assert("Kotlin zeros start secrets in finally", moduleKt.includes("noise.fill(0)") && moduleKt.includes("finally"));
  assert("relay completion decrements the native queue", radio.includes("nativeNoteRelaySent"));
  assert("FGS restart is not sticky", read("app/native/bitchat-mesh/BitchatMeshForegroundService.kt").includes("START_NOT_STICKY"));
  assert("nickname helper counts UTF-8 bytes", nicknameByteLength("mesh") === 4);

  const identity = read("app/src/mesh/meshIdentityStore.ts");
  const runtime = read("app/src/mesh/meshRuntime.ts");
  const enableFn = runtime.slice(runtime.indexOf("async function enableMeshInternal"));
  const startRuntimeFn = runtime.slice(
    runtime.indexOf("export async function startMeshRuntime"),
    runtime.indexOf("export async function stopMeshRuntime"),
  );
  const setEnabledFn = runtime.slice(
    runtime.indexOf("export async function setMeshEnabled"),
    runtime.indexOf("export async function saveMeshNickname"),
  );
  assert("runtime caches Nostr pubkey from unlock, not the 8s timer", runtime.includes("subscribeAppUnlocked") && !runtime.includes("maybeRefreshNostrPubkey"));
  assert("runtime attaches radio listeners before native start", enableFn.indexOf("attachEvents()") < enableFn.indexOf("await mod.start("));
  assert(
    "M3-CR-05 startMeshRuntime holds starting before the enabled flag is visible",
    startRuntimeFn.indexOf("setMeshStartingFlag(true)") >= 0 &&
      startRuntimeFn.indexOf("setMeshStartingFlag(true)") < startRuntimeFn.indexOf("setMeshEnabledFlag(true)") &&
      startRuntimeFn.indexOf("setMeshStartingFlag(true)") < startRuntimeFn.indexOf("await listPublicMessages()"),
  );
  assert(
    "M3-CR-05 setMeshEnabled(true) holds starting before the enabled flag is visible",
    setEnabledFn.indexOf("setMeshStartingFlag(true)") >= 0 &&
      setEnabledFn.indexOf("setMeshStartingFlag(true)") < setEnabledFn.indexOf("setMeshEnabledFlag(true)"),
  );
  assert(
    "disable stops the radio before persisting the mesh setting",
    setEnabledFn.indexOf("await stopMeshRuntime()") < setEnabledFn.indexOf("await writeMeshEnabled(false)") &&
      setEnabledFn.indexOf("await stopMeshRuntime()") < setEnabledFn.indexOf("await persistMeshDisabledOverride()"),
  );
  assert(
    "disable persists the SecureStore override and SQLite enabled=0 independently",
    setEnabledFn.includes("overrideOk") &&
      setEnabledFn.includes("sqliteOk") &&
      setEnabledFn.indexOf("await persistMeshDisabledOverride()") < setEnabledFn.indexOf("await writeMeshEnabled(false)") &&
      setEnabledFn.indexOf("await persistMeshDisabledOverride()") <
        setEnabledFn.indexOf("} catch {\n      overrideOk = false;") &&
      setEnabledFn.indexOf("} catch {\n      overrideOk = false;") <
        setEnabledFn.indexOf("await writeMeshEnabled(false)"),
  );
  const overrideThrow = meshDisablePersistOutcome({ overrideOk: false, sqliteOk: true });
  assert(
    "persistMeshDisabledOverride throw still stops the radio, writes enabled=0, keeps the latch, and throws",
    setEnabledFn.indexOf("await stopMeshRuntime()") < setEnabledFn.indexOf("await persistMeshDisabledOverride()") &&
      setEnabledFn.includes("disabledLatch = true") &&
      setEnabledFn.includes("disabledLatch = outcome.latch") &&
      setEnabledFn.includes('throw new Error("Could not save the mesh setting.")') &&
      overrideThrow.coldStartOff &&
      overrideThrow.latch &&
      overrideThrow.throwError &&
      overrideThrow.clearOverride,
  );
  const sqliteThrow = meshDisablePersistOutcome({ overrideOk: true, sqliteOk: false });
  assert(
    "writeMeshEnabled(false) throw still stops the radio and keeps the durable override so cold start stays off",
    setEnabledFn.indexOf("await stopMeshRuntime()") < setEnabledFn.indexOf("await writeMeshEnabled(false)") &&
      sqliteThrow.coldStartOff &&
      sqliteThrow.latch &&
      sqliteThrow.throwError &&
      !sqliteThrow.clearOverride &&
      !meshRadioMayStart({ disabledLatch: false, storedEnabled: true, overridePresent: true }),
  );
  assert(
    "successful disable persist clears the temporary override",
    meshDisablePersistOutcome({ overrideOk: true, sqliteOk: true }).clearOverride &&
      !meshDisablePersistOutcome({ overrideOk: true, sqliteOk: true }).latch,
  );
  const meshStoreSrc = read("app/src/mesh/meshStore.ts");
  const insertFn = meshStoreSrc.slice(
    meshStoreSrc.indexOf("export async function insertPublicMessage"),
    meshStoreSrc.indexOf("export async function listPublicMessages"),
  );
  assert(
    "mesh insert checks tombstones and inserts in one BEGIN IMMEDIATE transaction",
    insertFn.includes("BEGIN IMMEDIATE") &&
      insertFn.indexOf("BEGIN IMMEDIATE") < insertFn.indexOf("mesh_cleared_message") &&
      insertFn.includes("COMMIT"),
  );
  assert(
    "disabled latch keeps the radio off after a failed disable persist",
    runtime.includes("disabledLatch") &&
      runtime.includes("meshRadioMayStart") &&
      runtime.includes("meshDisablePersistOutcome"),
  );
  assert("disabled latch blocks start while stored enabled is still true", !meshRadioMayStart({ disabledLatch: true, storedEnabled: true }));
  assert("failed disable persist keeps the latch", meshDisabledLatchAfterDisable(false) === true);
  assert("durable disabled override slot is mesh.enabled.disabled_override.v1", MESH_DISABLED_OVERRIDE_SLOT === "mesh.enabled.disabled_override.v1");
  assert("durable disabled override is present only for value 1", meshDisabledOverridePresent("1") && !meshDisabledOverridePresent(null));
  assert(
    "durable disabled override blocks cold start even when stored enabled is true",
    !meshRadioMayStart({ disabledLatch: false, storedEnabled: true, overridePresent: true }),
  );
  assert(
    "startMeshRuntime and isMeshEnabled read the SecureStore disabled override first",
    runtime.includes("readMeshDisabledOverride") &&
      runtime.includes("export async function isMeshEnabled") &&
      runtime.includes("persistMeshDisabledOverride") &&
      runtime.includes("overrideReadFailed"),
  );
  assert(
    "factory reset clears the durable mesh disabled override",
    read("app/src/mesh/meshWipe.ts").includes("clearMeshDisabledOverride"),
  );
  const sendFn = runtime.slice(
    runtime.indexOf("export async function sendMeshPublic"),
    runtime.indexOf("export async function setMeshChannelsVisible"),
  );
  assert(
    "sendMeshPublic transmits before local save and does not retransmit after a save failure",
    sendFn.indexOf("await mod.sendPublic(body)") < sendFn.indexOf("await insertPublicMessage") &&
      sendFn.includes("mesh outbound local save failed") &&
      sendFn.includes('return "ok"'),
  );
  assert(
    "inbound persistence failures are logged without message contents",
    runtime.includes("mesh inbound local save failed") &&
      runtime.includes("keepMeshMessagesAfterInboundPersistFailure(messages)") &&
      !runtime.includes("messages = [...messages, msg]") &&
      !runtime.includes("console.warn(\"[basic] mesh inbound local save failed\", msg") &&
      !runtime.includes("console.warn(\"[basic] mesh inbound local save failed\", ev"),
  );
  const meshChatSrc = read("app/src/screens/MeshBluetoothChatScreen.tsx");
  assert(
    "bluetooth chat waits for a clean blocked-peer load before rendering messages",
    meshChatSrc.includes("filterMeshChatMessagesForDisplay") &&
      meshChatSrc.includes('useState<MeshBlockedPeerLoadState>("loading")') &&
      meshChatSrc.includes('setBlockedLoad("error")') &&
      meshChatSrc.includes('t("chat.meshBlockedLoadFailed")') &&
      meshChatSrc.includes("reloadBlocked") &&
      !meshChatSrc.includes(".catch(() => undefined)"),
  );
  assert(
    "PayHub Mesh preview fail-closes blocked-peer loading and offers retry",
    payHub.includes("latestMeshPreviewMessage") &&
      payHub.includes('useState<MeshBlockedPeerLoadState>("loading")') &&
      payHub.includes('setBlockedLoad("error")') &&
      payHub.includes('blockedLoad === "ready"') &&
      payHub.includes('t("chat.meshBlockedLoadFailed")') &&
      payHub.includes('t("chat.meshBlockedLoadRetry")') &&
      payHub.includes("onPress={retryBlockedLoad}") &&
      payHub.includes('reloadBlockedPeers("load")') &&
      payHub.includes('reloadBlockedPeers("keep")') &&
      payHub.includes('reloadBlockedPeers("retry")') &&
      !payHub.includes(".catch(() => undefined)") &&
      !payHub.includes("latestMeshMessage"),
  );
  assert(
    "clear history shows a clear error instead of raw native text",
    meshChatSrc.includes('t("chat.meshClearFailed")') &&
      !meshChatSrc.includes("e.message") &&
      !read("app/src/screens/BlockedSendersScreen.tsx").includes("e.message"),
  );
  assert(
    "M3-CR-05 mesh start defers radio while a pair mutex reason is held",
    enableFn.includes("heldPairReasons().length > 0") &&
      enableFn.indexOf("heldPairReasons().length > 0") < enableFn.indexOf("await mod.start(") &&
      runtime.includes("deferMeshStartForPair") &&
      runtime.includes("resumeDeferredMeshAfterPair") &&
      runtime.includes("setMeshPairReleaseHandler"),
  );
  assert("runtime maps missing native only when the module is absent", runtime.includes('status = "nativeMissing"') && runtime.includes("if (!meshNativePresent())"));
  assert("JS SecureStore owns mesh identity slots", identity.includes("basic.mesh.noise.sk.v1"));
  assert("handoff zeroizes JS byte copies", identity.includes("noiseBytes.fill(0)"));
  assert("runtime does not keep mesh secrets in React state", !runtime.includes("useState") && runtime.includes("handoff.zeroize()"));
  assert("runtime passes handoff hex directly into native start", runtime.includes("noiseSecretHex: handoff.noiseSecretHex") && runtime.includes("ed25519SeedHex: handoff.ed25519SeedHex"));
  assert("handoff zeroize clears returned hex fields", identity.includes("handoff.noiseSecretHex = \"\""));
  assert("Kotlin does not generate mesh secrets", !moduleKt.includes("SecureRandom") && !moduleKt.includes("getRandom"));

  const pkg = JSON.parse(read("app/package.json")) as { version: string };
  assert("app version remains 0.10.1", pkg.version === "0.10.1");

  const meshStartFn = runtime.slice(runtime.indexOf("export async function startMeshRuntime"));
  const startBody = meshStartFn.slice(0, meshStartFn.indexOf("export async function stopMeshRuntime"));
  assert(
    "startMeshRuntime calls startMeshLockLatch on its first line before any await",
    /export async function startMeshRuntime\(\): Promise<void> \{\n  startMeshLockLatch\(\);/.test(runtime) &&
      startBody.indexOf("startMeshLockLatch()") < startBody.indexOf("await "),
  );
  const enableTrue = runtime.slice(runtime.indexOf("export async function setMeshEnabled"));
  assert(
    "setMeshEnabled(true) calls startMeshLockLatch",
    enableTrue.includes("startMeshLockLatch()"),
  );
  const latch = read("app/src/mesh/meshLockLatch.ts");
  assert("meshLockLatch has a latchStarted guard", latch.includes("let latchStarted = false"));
  assert(
    "startMeshLockLatch returns early when already started",
    latch.includes("if (latchStarted) return"),
  );
  assert(
    "meshLockLatch contains exactly one readPrivacySettings call",
    (latch.match(/readPrivacySettings\(/g) || []).length === 1,
  );
  assert("meshLockLatch starts locked", latch.includes("let locked = true"));
  assert("meshLockLatch awaits readPrivacySettings", latch.includes("await readPrivacySettings"));
  assert("meshLockLatch stores mountLockEnabled from the start read", latch.includes("mountLockEnabled = privacy.biometricsLock"));
  assert(
    "meshLockLatch does not read biometricsLock off the promise",
    !latch.includes("readPrivacySettings().biometricsLock"),
  );
  const appStateHandler = latch.slice(
    latch.indexOf("AppState.addEventListener"),
    latch.indexOf("subscribeAppUnlocked(()"),
  );
  assert("latch AppState handler locks on background", appStateHandler.includes('"background"') && appStateHandler.includes("locked = true"));
  assert("latch AppState handler does not lock on inactive", !appStateHandler.includes("inactive"));
  const dmRuntime = read("app/src/mesh/meshDmRuntime.ts");
  assert(
    "sendRead call sites also check the mesh lock latch",
    dmRuntime.includes("sendRead") && dmRuntime.includes("meshLockLatch.isUnlocked()"),
  );
  assert(
    "tofuPinsJson includes noisePubHex",
    runtime.includes("noisePubHex: p.noise_pub_hex"),
  );
  const nativeTs = read("app/src/mesh/meshNative.ts");
  const moduleKtM4 = read("app/native/bitchat-mesh/BitchatMeshModule.kt");
  for (const method of [
    "setBlockedPeers",
    "setBlockListLoaded",
    "sendPrivateText",
    "sendDelivered",
    "sendRead",
    "sendPrivateFile",
    "proveCaps",
    "compressMeshImage",
    "dropSessions",
  ]) {
    assert(`meshNative exposes ${method}`, nativeTs.includes(method));
    assert(`BitchatMeshModule exposes ${method}`, moduleKtM4.includes(`fun ${method}`));
  }
  const sendFileKt = moduleKtM4.slice(moduleKtM4.indexOf("fun sendPrivateFile"), moduleKtM4.indexOf("fun proveCaps"));
  assert("sendPrivateFile does not call Thread.sleep", !sendFileKt.includes("Thread.sleep"));
  assert("sendPrivateFile does not hold onMesh across the proof wait", !sendFileKt.includes("onMesh"));
  assert(
    "PayHub hosts mesh DM rows in the unified Chats list",
    payHub.includes("listMeshDmInbox") && payHub.includes("MeshDmThread"),
  );
  assert(
    "PayHub still opens MeshBluetoothChat for the public room",
    payHub.includes('navigation.navigate("MeshBluetoothChat"'),
  );
  const envelopeDiff = execSync(`git diff ${resolveBaseRef()} -- app/src/chat/chatEnvelope.ts`, { cwd: repoRoot })
    .toString();
  assert("chatEnvelope.ts diff is empty", envelopeDiff.length === 0);
  const threadScreen = read("app/src/screens/MeshDmThreadScreen.tsx");
  const payEnvelope = read("app/src/screens/meshPayEnvelope.ts");
  assert(
    "MeshDmThreadScreen or meshPayEnvelope imports parseChatEnvelope",
    threadScreen.includes("parseChatEnvelope") || payEnvelope.includes("parseChatEnvelope"),
  );
  const settle = read("app/src/screens/meshPaySettle.ts");
  assert("settle source does not import executeChatPay", !settle.includes("executeChatPay"));
  assert("settle source does not import resolveChatPayTarget", !settle.includes("resolveChatPayTarget"));
  assert(
    "Arkade settle calls ensureSatsForPay with live spendable and quiet true",
    settle.includes("spendable") &&
      settle.includes("balance?.available ?? balanceSats") &&
      settle.includes("quiet: true") &&
      settle.includes("payWallet.wallet.getBalance()") &&
      !settle.includes("useWallet().spendable"),
  );
  assert(
    "Arkade settle uses plan.amount, plan.selectedVtxos, and plan.totalAvailable",
    settle.includes("plan.amount") && settle.includes("plan.selectedVtxos") && settle.includes("plan.totalAvailable"),
  );
  assert("Fiat Arkade settle holds auto inbound for 180000", settle.includes("holdAutoInboundForPay(180_000)"));
  const lightningFn = settle.slice(settle.indexOf("export async function settleMeshLightningPay"));
  assert("Lightning LND writes upsertLightningPayments", lightningFn.includes("upsertLightningPayments"));
  assert(
    "Lightning LND records ln-out payment hash",
    lightningFn.includes("recordSentFromThisDevice") && lightningFn.includes("ln-out-${paymentHash}"),
  );
  assert("Arkade corridor writes recordArkadeLnCorridorPay", lightningFn.includes("recordArkadeLnCorridorPay"));
  assert("Lightning settle does not call recordOptimisticArkadeSend", !lightningFn.includes("recordOptimisticArkadeSend"));
  assert(
    "Fiat Mode on Arkade refuses bolt11 and LNURL mesh pay",
    lightningFn.includes("fiatMode") && lightningFn.includes('payWallet.kind === "arkade"') && lightningFn.includes("bolt11"),
  );
  assert(
    "amountless LND bolt11 passes request amount and fixed invoices omit override",
    lightningFn.includes("invoiceAmt == null ? amount : undefined") &&
      lightningFn.includes("{ amountSats: amtOpt }"),
  );
  assert(
    "Arkade corridor calls payArkadeLightning with payWallet.wallet and walletId",
    lightningFn.includes("wallet: payWallet.wallet") && lightningFn.includes("walletId: payWallet.walletId"),
  );
  const onPaySrc = threadScreen.slice(
    threadScreen.indexOf("async function onPay"),
    threadScreen.indexOf("function renderBody"),
  );
  assert(
    "mesh Pay does not treat an attached lightningInvoice as Lightning when ark is present",
    !onPaySrc.includes("!fiat.fiatMode && !!dest?.lightningInvoice") &&
      !onPaySrc.includes("!!dest?.lightningInvoice"),
  );
  assert(
    "Lightning settle does not rewrite an ark dest to bolt11",
    !lightningFn.includes('dest.kind === "ark"') &&
      !lightningFn.includes("kind: \"bolt11\", value: dest.lightningInvoice"),
  );
  const focusEffectSrc = threadScreen.slice(
    threadScreen.indexOf("  useFocusEffect("),
    threadScreen.indexOf("  useEffect(() => {\n    threadAliveRef.current = true;"),
  );
  assert(
    "focus teardown does not delete the over-cap temp",
    !focusEffectSrc.includes("overCapTempRef") && !focusEffectSrc.includes("deleteMeshMediaFile"),
  );
  assert(
    "over-cap temp is deleted on real thread unmount",
    threadScreen.includes("threadAliveRef") &&
      /useEffect\(\(\) => \{\s*threadAliveRef\.current = true;/.test(threadScreen),
  );
  assert(
    "compress in flight blocks over-cap temp delete",
    threadScreen.includes("compressReadingRef") && threadScreen.includes("compressReadingRef.current"),
  );
  const amountScreen = read("app/src/screens/MeshDmAmountScreen.tsx");
  assert(
    "Fiat request uses depix or usdt and padded sats",
    amountScreen.includes('network.id === "mutinynet" ? "usdt" : "depix"') &&
      amountScreen.includes("padSatsForDepixSwap"),
  );
  const { meshPayEligible } = await import("../src/mesh/meshPayGate");
  assert(
    "no npub is not pay eligible",
    !meshPayEligible({
      sessionUp: true,
      npubHex: null,
      contactPinBasic: true,
      kind0Basic: true,
      storedProofMatchesLiveNpub: true,
      contactLookupThrew: false,
    }),
  );
  assert(
    "npub without Basic proof is not pay eligible",
    !meshPayEligible({
      sessionUp: true,
      npubHex: "a".repeat(64),
      contactPinBasic: false,
      kind0Basic: false,
      storedProofMatchesLiveNpub: false,
      contactLookupThrew: false,
    }),
  );
  assert(
    "contact lookup throw hides Pay when no other proof exists",
    !meshPayEligible({
      sessionUp: true,
      npubHex: "a".repeat(64),
      contactPinBasic: true,
      kind0Basic: false,
      storedProofMatchesLiveNpub: false,
      contactLookupThrew: true,
    }),
  );
  const checks = await import("../src/screens/meshPayChecks");
  assert("duplicate request id is detected", checks.duplicateInboundRequest(["req1"], "req1"));
  assert("expired request is detected", checks.payRequestExpired(10, 11));
  assert("unmatched reply is refused", !checks.relatedRequestPresent(["req1"], "req2"));
  assert("underpaid Arkade receipt is refused", !checks.arkadeReceiptMarksPaid(1000, 999, 330));
  assert(
    "Arkade receipt above request plus dust minus one is refused",
    !checks.arkadeReceiptMarksPaid(1000, 1000 + 330, 330),
  );
  assert(
    "dust-bumped Arkade receipt marks the request paid",
    checks.arkadeReceiptMarksPaid(1000, 1000 + 330 - 1, 330),
  );
  assert("Lightning receipt amount mismatch is refused", !checks.lightningReceiptAmountMatches(1000, 999));
  assert("bolt11 amount mismatch is refused", !checks.bolt11AmountMatchesRequest(900, 1000));
  assert(
    "ark preferredReceive with lightningInvoice stays Arkade pay",
    !checks.meshPayUsesLightningRail({
      kind: "ark",
      value: "ark1qqexample",
      lightningInvoice: "lnbc1example",
    }),
  );
  assert(
    "bolt11 destination uses Lightning settle",
    checks.meshPayUsesLightningRail({ kind: "bolt11", value: "lnbc1example" }),
  );
  assert(
    "lnurl destination uses Lightning settle",
    checks.meshPayUsesLightningRail({ kind: "lnurl", value: "lnurl1example" }),
  );
  assert(
    "lightningInvoice without an ark address uses Lightning settle",
    checks.meshPayUsesLightningRail({ lightningInvoice: "lnbc1example" }),
  );
  assert(
    "ark dest without a value and with lightningInvoice uses Lightning settle",
    checks.meshPayUsesLightningRail({ kind: "ark", lightningInvoice: "lnbc1example" }),
  );
  assert(
    "over-cap temp may be deleted on cancel, compress success, new pick, or unmount",
    checks.meshOverCapTempMayDelete({ reason: "cancel", compressReading: false }) &&
      checks.meshOverCapTempMayDelete({ reason: "compress_success", compressReading: false }) &&
      checks.meshOverCapTempMayDelete({ reason: "new_pick", compressReading: false }) &&
      checks.meshOverCapTempMayDelete({ reason: "unmount", compressReading: false }),
  );
  assert(
    "over-cap temp is not deleted while compress is reading it",
    !checks.meshOverCapTempMayDelete({ reason: "cancel", compressReading: true }) &&
      !checks.meshOverCapTempMayDelete({ reason: "unmount", compressReading: true }) &&
      !checks.meshOverCapTempMayDelete({ reason: "new_pick", compressReading: true }),
  );
  assert(
    "focus teardown is not a valid over-cap delete reason",
    !checks.meshOverCapTempMayDelete({ reason: "focus_teardown", compressReading: false }),
  );
  const sanitize = await import("../src/mesh/meshFileSanitize");
  assert("traversal message ids are rejected", !sanitize.meshMessageIdOk("../secret") && !sanitize.meshMessageIdOk("a/b"));
  assert("legacy split wire id id#2 is accepted", sanitize.meshMessageIdOk("id#2"));
  assert("legacy split wire id id#10 is accepted", sanitize.meshMessageIdOk("id#10"));
  assert("split ids with path metacharacters stay rejected", !sanitize.meshMessageIdOk("id#2/../x") && !sanitize.meshMessageIdOk("id#2\\x"));
  assert("peer ids must be 16 hex chars", sanitize.meshPeerIdOk("aabbccddeeff0011") && !sanitize.meshPeerIdOk("nope"));
  const split = await import("../src/mesh/meshDmSplit");
  assert(
    "split bubble is delivered only when every contiguous part has a delivered receipt",
    split.meshSplitReceiptComplete(
      [
        { wire_id: "id", part_index: 1 },
        { wire_id: "id#2", part_index: 2 },
      ],
      [
        { message_id: "id", kind: "delivered" },
        { message_id: "id#2", kind: "delivered" },
      ],
      "delivered",
    ) &&
      !split.meshSplitReceiptComplete(
        [
          { wire_id: "id", part_index: 1 },
          { wire_id: "id#2", part_index: 2 },
        ],
        [{ message_id: "id", kind: "delivered" }],
        "delivered",
      ),
  );
  assert(
    "legacy split part count matches 255-byte UTF-8 chunks",
    split.meshLegacySplitPartCount("a".repeat(255)) === 1 &&
      split.meshLegacySplitPartCount("a".repeat(256)) === 2 &&
      split.meshLegacySplitPartCount("a".repeat(300)) >= 2,
  );
  assert(
    "outbound split retry stays open until every split wire id is delivered",
    split.meshSplitWireIds("id", 2).join(",") === "id,id#2" &&
      !split.meshOutboundSplitDelivered("id", 2, [{ message_id: "id", kind: "delivered" }]) &&
      split.meshOutboundSplitDelivered("id", 2, [
        { message_id: "id", kind: "delivered" },
        { message_id: "id#2", kind: "delivered" },
      ]),
  );
  const settleSrc = read("app/src/screens/meshPaySettle.ts");
  assert("Arkade settle passes onLateSuccess", settleSrc.includes("onLateSuccess"));
  assert(
    "settle keeps payment_id after send has started",
    settleSrc.includes("sendStarted") && !/catch \(e\) \{\s*await updateMeshDmMessage\(row\.id, \{ status: \"pending\", payment_id: null \}\)/.test(settleSrc),
  );
  const runtimeSrc = read("app/src/mesh/meshDmRuntime.ts");
  assert(
    "inbound file reject paths delete the cache inbox file",
    runtimeSrc.includes("deleteInboundCacheFile") && runtimeSrc.includes("discardInboundCache"),
  );
  assert(
    "unlock sends read receipts for a focused mesh DM thread",
    runtimeSrc.includes("subscribeMeshLockUnlock") && runtimeSrc.includes("clearMeshDmUnread"),
  );
  const threadSrc = read("app/src/screens/MeshDmThreadScreen.tsx");
  assert("consent cancel fails the native transfer", threadSrc.includes("cancelPlaintextFile"));
  const flushSrc = read("app/src/mesh/meshDmRuntime.ts");
  const storeSrc = read("app/src/mesh/meshDmStore.ts");
  assert(
    "flushPendingMeshDm retries undelivered sent DMs until a receipt or retries exhaust",
    flushSrc.includes("listRetryableOutboundMeshDm") &&
      flushSrc.includes("MESH_DM_RETRY_MAX") &&
      (flushSrc.includes("delivered") || flushSrc.includes("applyMeshDmReceipt")) &&
      !flushSrc.includes('if (row.status === "sent") continue'),
  );
  assert(
    "retryable outbound mesh DMs include sent rows without a delivered receipt",
    storeSrc.includes("listRetryableOutboundMeshDm") && storeSrc.includes("mesh_dm_receipt"),
  );
  assert(
    "retryable outbound split DMs wait for every split wire id delivered receipt",
    storeSrc.includes("split_part_count") &&
      storeSrc.includes("meshOutboundSplitDelivered") &&
      storeSrc.includes("listRetryableOutboundMeshDm"),
  );
  const sendSrc = read("app/src/screens/meshDmSend.ts");
  const meshDbSrc = read("app/src/mesh/meshDb.ts");
  assert(
    "outbound mesh DM send persists expected split part count",
    sendSrc.includes("split_part_count") && sendSrc.includes("meshLegacySplitPartCount"),
  );
  assert(
    "mesh DM schema persists split_part_count for existing databases",
    meshDbSrc.includes("split_part_count") && meshDbSrc.includes("ALTER TABLE mesh_dm_message"),
  );
  const inboundDmFn = read("app/src/mesh/meshDmInbound.ts");
  const inboundFileFn = runtimeSrc.slice(
    runtimeSrc.indexOf("async function handleInboundFile"),
    runtimeSrc.indexOf("function retryBackoffMs"),
  );
  assert(
    "duplicate inbound DM text re-sends delivered and focused read receipts",
    inboundDmFn.includes("if (!inserted)") &&
      inboundDmFn.includes("sendDelivered") &&
      inboundDmFn.includes("sendReadIfFocused") &&
      !/if \(!inserted\) return;/.test(inboundDmFn),
  );
  assert(
    "duplicate inbound DM file re-sends delivered and focused read receipts",
    inboundFileFn.includes("if (!inserted)") &&
      inboundFileFn.includes("sendDeliveredIfAllowed") &&
      inboundFileFn.includes("sendMeshReadIfAllowed") &&
      !/if \(!inserted\) \{\s*await deleteMeshMediaFile\(copied\.path\);\s*destPath = null;\s*await discardInboundCache\(ev\.path\);\s*return;/.test(
        inboundFileFn,
      ),
  );
  const storeSrcForDupFile = read("app/src/mesh/meshDmStore.ts");
  const mediaStoreSrc = read("app/src/mesh/meshMediaStore.ts");
  const copyInboundFn = mediaStoreSrc.slice(
    mediaStoreSrc.indexOf("export async function copyInboundMeshFile"),
    mediaStoreSrc.indexOf("export async function deleteInboundCacheFile"),
  );
  const hasMeshIdx = inboundFileFn.indexOf("hasMeshDmMessage");
  const copyIdx = inboundFileFn.indexOf("copyInboundMeshFile");
  assert(
    "duplicate inbound file checks stored DM row before copying media",
    storeSrcForDupFile.includes("export async function hasMeshDmMessage") &&
      hasMeshIdx >= 0 &&
      copyIdx >= 0 &&
      hasMeshIdx < copyIdx &&
      inboundFileFn.includes("discardInboundCache") &&
      inboundFileFn.includes("sendDeliveredIfAllowed") &&
      inboundFileFn.includes("sendMeshReadIfAllowed"),
  );
  assert(
    "duplicate inbound file race does not delete media already owned by mesh_media",
    inboundFileFn.includes("readMeshMedia") &&
      !/if \(!inserted\) \{\s*await deleteMeshMediaFile\(copied\.path\);/.test(inboundFileFn),
  );
  assert(
    "inbound media copy does not overwrite an existing stored file",
    copyInboundFn.includes("getInfoAsync(dest)") && copyInboundFn.includes("destInfo.exists"),
  );
  const dmRuntimeSrc = read("app/src/mesh/meshDmRuntime.ts");
  const dmStoreSrc = read("app/src/mesh/meshDmStore.ts");
  const radioSrc = read("app/native/bitchat-mesh/BitchatMeshRadio.kt");
  const moduleSrc = read("app/native/bitchat-mesh/BitchatMeshModule.kt");
  const engineM4 = read("native/rust/bitchat-mesh-jni/src/engine_m4.rs");
  assert(
    "native emits dmEncoded part_count when a private text is actually encoded",
    engineM4.includes("DmEncoded") && engineM4.includes("part_count") && engineM4.includes("locked_dm_encoding"),
  );
  assert(
    "JS applies native dmEncoded part_count onto the outbound row",
    dmRuntimeSrc.includes("BasicBitchatMesh_onDmEncoded") &&
      dmRuntimeSrc.includes("split_part_count") &&
      dmStoreSrc.includes("split_part_count"),
  );
  assert(
    "retry passes the locked split part count back to native",
    dmRuntimeSrc.includes("sendPrivateText") &&
      dmRuntimeSrc.includes("split_part_count") &&
      moduleSrc.includes("expectedPartCount") &&
      radioSrc.includes("dmEncoded"),
  );
  const meshPayGate = await import("../src/mesh/meshPayGate");
  const { meshPeerDisplayBadge } = meshPayGate;
  const meshBasicProofSkipKind0Fetch = meshPayGate.meshBasicProofSkipKind0Fetch;
  assert(
    "Basic proof labels the peer Basic even after a verified sonar announce",
    meshPeerDisplayBadge({ basicProof: true, sonarVerified: true }) === "basic",
  );
  assert(
    "contact pin skips kind 0 relay fetch",
    typeof meshBasicProofSkipKind0Fetch === "function" &&
      meshBasicProofSkipKind0Fetch({
        contactPinBasic: true,
        storedProofMatchesLiveNpub: false,
        kind0NegativeCacheFresh: false,
      }),
  );
  assert(
    "stored Basic proof skips kind 0 relay fetch",
    typeof meshBasicProofSkipKind0Fetch === "function" &&
      meshBasicProofSkipKind0Fetch({
        contactPinBasic: false,
        storedProofMatchesLiveNpub: true,
        kind0NegativeCacheFresh: false,
      }),
  );
  assert(
    "fresh kind 0 negative cache skips relay fetch",
    typeof meshBasicProofSkipKind0Fetch === "function" &&
      meshBasicProofSkipKind0Fetch({
        contactPinBasic: false,
        storedProofMatchesLiveNpub: false,
        kind0NegativeCacheFresh: true,
      }),
  );
  assert(
    "kind 0 fetch still runs when no local proof or negative cache exists",
    typeof meshBasicProofSkipKind0Fetch === "function" &&
      !meshBasicProofSkipKind0Fetch({
        contactPinBasic: false,
        storedProofMatchesLiveNpub: false,
        kind0NegativeCacheFresh: false,
      }),
  );
  const proofSrc = read("app/src/screens/meshPayEligibility.ts");
  const proofFn = proofSrc.slice(
    proofSrc.indexOf("export async function evaluateMeshBasicProof"),
    proofSrc.indexOf("export async function evaluateMeshPayGate"),
  );
  const contactPinAt = proofFn.indexOf('peerFormat === "basic_json"');
  const storedProofAt = proofFn.indexOf("readMeshBasicPeer");
  const negativeCacheAt = proofFn.indexOf("hasFreshKind0NegativeCache");
  const kind0FetchAt = proofFn.indexOf("fetchVerifiedKind0BasicMarker");
  assert(
    "evaluateMeshBasicProof short-circuits on basic_json and stored proof before kind 0 fetch",
    contactPinAt >= 0 &&
      storedProofAt >= 0 &&
      kind0FetchAt >= 0 &&
      contactPinAt < kind0FetchAt &&
      storedProofAt < kind0FetchAt,
  );
  assert(
    "evaluateMeshBasicProof checks kind 0 negative cache before any relay query",
    negativeCacheAt >= 0 && kind0FetchAt >= 0 && negativeCacheAt < kind0FetchAt,
  );
  const channelsSrc = read("app/src/screens/ChannelsMeshScreen.tsx");
  assert(
    "ChannelsMeshScreen does not refetch Basic proof on every peers announce identity",
    channelsSrc.includes("peerProofKey") &&
      channelsSrc.includes("[peerProofKey]") &&
      !channelsSrc.includes("[snap.peers]"),
  );
  assert(
    "verified sonar announce without Basic proof stays Sonar",
    meshPeerDisplayBadge({ basicProof: false, sonarVerified: true }) === "sonar",
  );
  assert(
    "peer without Basic proof or sonar announce stays bitchat",
    meshPeerDisplayBadge({ basicProof: false, sonarVerified: false }) === "bitchat",
  );
  assert(
    "Mesh DM thread labels Basic from proof rather than raw sonar badge",
    threadSrc.includes("meshPeerDisplayBadge") &&
      threadSrc.includes("meshBadgeBasic") &&
      !threadSrc.includes('peer?.badge === "sonar" ? t("chat.meshBadgeSonar")'),
  );
  assert(
    "Mesh DM thread matches ChatThread keyboard, bubbles, overflow, and composer",
    threadSrc.includes("KeyboardAvoidingView") &&
      threadSrc.includes("androidComposerLift") &&
      threadSrc.includes("styles.thread") &&
      threadSrc.includes("flex: 1") &&
      threadSrc.includes("composerRow") &&
      threadSrc.includes("sendDraft") &&
      threadSrc.includes("threadActions") &&
      threadSrc.includes("actionBar") &&
      threadSrc.includes("payEligible && meshLockLatch.isUnlocked()") &&
      !threadSrc.includes("<Button onPress={() => void onSend()}") &&
      !threadSrc.includes("<Button onPress={() => void onPickImage()}") &&
      !threadSrc.includes("{t(\"chat.meshDmCompress\")}"),
  );
  const fileBubbleSrc = read("app/src/components/mesh/MeshFileBubble.tsx");
  assert(
    "Mesh DM file bubbles and payment cards keep per-message long-press delete",
    threadSrc.includes("confirmDeleteMeshMessage") &&
      threadSrc.includes("onLongPress={() => confirmDeleteMeshMessage(item)}") &&
      fileBubbleSrc.includes("onLongPress") &&
      threadSrc.includes("<ChatRequestCard") &&
      threadSrc.includes("<ChatPaymentCard") &&
      (threadSrc.match(/confirmDeleteMeshMessage\(item\)/g) ?? []).length >= 4,
  );
  const radioKt = read("app/native/bitchat-mesh/BitchatMeshRadio.kt");
  const gattKt = read("app/native/bitchat-mesh/BitchatMeshGattServer.kt");
  const txKt = read("app/native/bitchat-mesh/BitchatMeshTxQueue.kt");
  assert(
    "mesh radio logs BLE link and packet diagnostics without payloads",
    radioKt.includes('Log.d("BitchatMesh"') &&
      gattKt.includes('Log.d("BitchatMesh"') &&
      radioKt.includes("0x10") &&
      radioKt.includes("0x11"),
  );
  assert(
    "peripheral TX waits for CCCD subscribe before notify",
    radioKt.includes("subscribed") && gattKt.includes("onSubscribed"),
  );
  assert(
    "TX queue does not wipe the whole link on a single failure",
    !txKt.includes("q.clear()") && txKt.includes("retry"),
  );
  const onCompleteFn = txKt.slice(txKt.indexOf("fun onComplete"), txKt.indexOf("fun clearLink"));
  const pumpFn = txKt.slice(txKt.indexOf("private fun pump"), txKt.indexOf("private fun retryOrDrop"));
  assert(
    "TX queue resets the hung GATT link on a 2 s write timeout",
    pumpFn.includes("2_000") &&
      pumpFn.includes("onLinkTimeout") &&
      !txKt.includes("awaitingStaleCallback") &&
      !txKt.includes("discardNextCallback") &&
      !txKt.includes("onSoftTimeout") &&
      !txKt.includes("onHardTimeout") &&
      radioKt.includes("onLinkTimeout") &&
      radioKt.includes("gatt?.disconnect()") &&
      radioKt.includes("dropLink"),
  );
  assert(
    "TX onComplete ignores callbacks when the write is not in flight",
    onCompleteFn.includes("if (!inFlight.contains(linkId))") &&
      onCompleteFn.includes("return") &&
      onCompleteFn.includes("pollFirst") &&
      /if \(!success\) \{\s*retryOrDrop/.test(onCompleteFn) &&
      !onCompleteFn.includes("awaitingStaleCallback"),
  );
  assert(
    "radio discards write callbacks from a closed or replaced GATT link",
    radioKt.includes("links[link.id] !== link") && radioKt.includes("link.gatt !== gatt"),
  );
  assert(
    "peripheral notify completion is bound to the MeshLink that started the notify",
    radioKt.includes("peripheralNotifyOwner") &&
      radioKt.includes("current !== owner") &&
      !radioKt.includes("if (!links.containsKey(id)) return@post"),
  );
  assert(
    "peripheral timeout tracks the address until the stale notify drains",
    radioKt.includes("peripheralNotifyDrain") &&
      radioKt.includes("beginPeripheralNotifyDrain") &&
      radioKt.includes("cancelConnection"),
  );
  assert(
    "reconnected peripheral TX waits while a stale notify is draining",
    radioKt.includes("peripheralNotifyDrain.containsKey") &&
      radioKt.includes("peripheral wait stale notify"),
  );
  assert(
    "peripheral notify drain ends on callback, disconnect, or a bounded safety timeout",
    radioKt.includes("finishPeripheralNotifyDrain") &&
      radioKt.includes("onPeripheralNotifyDisconnected") &&
      radioKt.includes("PERIPHERAL_NOTIFY_DRAIN_MS"),
  );
  const bufferFn = radioKt.slice(
    radioKt.indexOf("private fun bufferUntilReady"),
    radioKt.indexOf("private fun flushPendingUntilReady"),
  );
  const radioStopFn = radioKt.slice(radioKt.indexOf("fun stop()"), radioKt.indexOf("fun pauseForPair"));
  const radioPauseFn = radioKt.slice(radioKt.indexOf("fun pauseForPair"), radioKt.indexOf("fun resumeAfterPair"));
  const radioResumeFn = radioKt.slice(radioKt.indexOf("fun resumeAfterPair"), radioKt.indexOf("fun meshLinksStillUp"));
  assert(
    "pendingUntilReady overflow fails the transfer instead of dropping silently",
    bufferFn.includes("onFail") || bufferFn.includes("failPendingTransfer"),
  );
  assert(
    "stop and pauseForPair clear pendingUntilReady and fail pending transfers",
    (radioStopFn.includes("clearPendingUntilReady") || radioStopFn.includes("pendingUntilReady.clear")) &&
      (radioPauseFn.includes("clearPendingUntilReady") || radioPauseFn.includes("pendingUntilReady.clear")) &&
      radioKt.includes("failPendingTransfer"),
  );
  assert(
    "stop and pause clear peripheral notify drain state",
    radioStopFn.includes("clearPeripheralNotifyDrain") &&
      radioPauseFn.includes("clearPeripheralNotifyDrain"),
  );
  const applyMtuFn = radioKt.slice(
    radioKt.indexOf("private fun applyMtu"),
    radioKt.indexOf("private fun publishLinkMtu"),
  );
  const subscribeCentralFn = radioKt.slice(
    radioKt.indexOf("private fun subscribeCentral"),
    radioKt.indexOf("private fun scheduleMtuFallback"),
  );
  const maybeConnectFn = radioKt.slice(
    radioKt.indexOf("private fun maybeConnect"),
    radioKt.indexOf("private fun onPeripheralConnected"),
  );
  const peripheralConnectedFn = radioKt.slice(
    radioKt.indexOf("private fun onPeripheralConnected"),
    radioKt.indexOf("private fun onPeripheralMtu"),
  );
  const peripheralSubscribedFn = radioKt.slice(
    radioKt.indexOf("private fun onPeripheralSubscribed"),
    radioKt.indexOf("private fun markPeripheralReady"),
  );
  const gattCallbackSrc = radioKt.slice(radioKt.indexOf("private fun gattCallback"));
  assert(
    "central link stays unready until CCCD descriptor write completes",
    gattCallbackSrc.includes("onDescriptorWrite") &&
      gattCallbackSrc.includes("BitchatMeshUuids.CCCD") &&
      gattCallbackSrc.includes("BluetoothGatt.GATT_SUCCESS") &&
      applyMtuFn.includes("subscribeCentral") &&
      !applyMtuFn.includes("link.ready = true") &&
      subscribeCentralFn.includes("subscribeStarted") &&
      radioKt.includes("dropLink(link)"),
  );
  assert(
    "central GATT setup times out and drops a hung unready link",
    uuids.includes("CENTRAL_SETUP_TIMEOUT_MS") &&
      radioKt.includes("central setup timeout") &&
      maybeConnectFn.includes("scheduleCentralSetupTimeout") &&
      radioKt.includes("CENTRAL_SETUP_TIMEOUT_MS") &&
      radioKt.includes("!link.ready"),
  );
  assert(
    "unsubscribed peripheral links time out and do not block central connect",
    uuids.includes("PERIPHERAL_SUBSCRIBE_TIMEOUT_MS") &&
      radioKt.includes("peripheral subscribe timeout") &&
      peripheralConnectedFn.includes("schedulePeripheralSubscribeTimeout") &&
      radioKt.includes("PERIPHERAL_SUBSCRIBE_TIMEOUT_MS") &&
      maybeConnectFn.includes("subscribed") &&
      maybeConnectFn.includes("releaseUnsubscribedPeripheral") &&
      peripheralSubscribedFn.includes("reserveSlot") &&
      !peripheralSubscribedFn.includes("cancelConnection"),
  );
  const connectionStateFn = gattCallbackSrc.slice(
    gattCallbackSrc.indexOf("onConnectionStateChange"),
    gattCallbackSrc.indexOf("onServicesDiscovered"),
  );
  const servicesDiscoveredFn = gattCallbackSrc.slice(
    gattCallbackSrc.indexOf("onServicesDiscovered"),
    gattCallbackSrc.indexOf("onMtuChanged"),
  );
  const mtuChangedFn = gattCallbackSrc.slice(
    gattCallbackSrc.indexOf("onMtuChanged"),
    gattCallbackSrc.indexOf("onCharacteristicWrite"),
  );
  const markCentralReadyFn = radioKt.slice(
    radioKt.indexOf("private fun markCentralReady"),
    radioKt.indexOf("private fun scheduleMtuFallback"),
  );
  const markPeripheralReadyFn = radioKt.slice(
    radioKt.indexOf("private fun markPeripheralReady"),
    radioKt.indexOf("private fun subscribeCentral"),
  );
  assert(
    "stale central GATT callbacks cannot mutate or drop a replacement link",
    connectionStateFn.includes("links[link.id] !== link") &&
      connectionStateFn.includes("link.gatt === gatt") &&
      connectionStateFn.includes("settleConnect(link)") &&
      connectionStateFn.includes("dropLink(link)") &&
      !connectionStateFn.includes("dropLink(link.id)") &&
      servicesDiscoveredFn.includes("links[link.id] !== link") &&
      servicesDiscoveredFn.includes("link.gatt !== gatt") &&
      mtuChangedFn.includes("links[link.id] !== link") &&
      mtuChangedFn.includes("link.gatt !== gatt") &&
      radioKt.includes("fun dropLink(link: MeshLink"),
  );
  assert(
    "nativeSetLinkMtu runs only after a mesh link is ready",
    !applyMtuFn.includes("nativeSetLinkMtu") &&
      markCentralReadyFn.includes("nativeSetLinkMtu") &&
      markPeripheralReadyFn.includes("nativeSetLinkMtu"),
  );
  assert(
    "maybeConnect gives a fresh unsubscribed peripheral a subscribe grace window",
    uuids.includes("PERIPHERAL_SUBSCRIBE_GRACE_MS") &&
      maybeConnectFn.includes("PERIPHERAL_SUBSCRIBE_GRACE_MS") &&
      radioKt.includes("createdAtMs"),
  );
  assert(
    "late peripheral subscribe drops an unready central instead of ignoring the peer",
    peripheralSubscribedFn.includes("dropLink(central)") &&
      peripheralSubscribedFn.includes("!central.ready") &&
      !peripheralSubscribedFn.includes("links.containsKey(\"c:${device.address}\")"),
  );
  const chatsHome = existsSync(join(repoRoot, "app/src/screens/ChatsHomeScreen.tsx"))
    ? read("app/src/screens/ChatsHomeScreen.tsx")
    : "";
  const previewSrc = existsSync(join(repoRoot, "app/src/mesh/meshDmPreview.ts"))
    ? read("app/src/mesh/meshDmPreview.ts")
    : "";
  const radarSrc = existsSync(join(repoRoot, "app/src/components/mesh/MeshRadar.tsx"))
    ? read("app/src/components/mesh/MeshRadar.tsx")
    : "";
  const radarLayout = existsSync(join(repoRoot, "app/src/mesh/meshRadarLayout.ts"))
    ? read("app/src/mesh/meshRadarLayout.ts")
    : "";
  const patchMesh = read("app/scripts/patch-bitchat-mesh.sh");
  const declineSrc = existsSync(join(repoRoot, "app/src/screens/meshPayDecline.ts"))
    ? read("app/src/screens/meshPayDecline.ts")
    : "";
  const walletPickSrc = existsSync(join(repoRoot, "app/src/screens/meshPayWalletPick.ts"))
    ? read("app/src/screens/meshPayWalletPick.ts")
    : "";
  const scannerKt = read("app/native/bitchat-mesh/BitchatMeshScanner.kt");
  const tabBar = read("app/src/navigation/MainTabBar.tsx");
  assert(
    "Chats tab hosts PayHub without a mesh or Nostr overlay header",
    homeTabs.includes("ChatsHomeScreen") &&
      chatsHome.includes("PayHubScreen") &&
      !chatsHome.includes("meshChatsSectionTitle") &&
      !chatsHome.includes("meshNostrSectionTitle") &&
      !chatsHome.includes("listMeshDmInbox") &&
      !chatsHome.includes("Nearby private chats") &&
      !channels.includes("meshDmInboxTitle") &&
      !channels.includes("listMeshDmInbox"),
  );
  assert(
    "PayHubScreen hosts mesh DMs in the unified Chats list",
    payHub.includes("listMeshDmInbox") &&
      payHub.includes("subscribeMeshDm") &&
      payHub.includes("listTofuPins") &&
      payHub.includes("subscribeMeshRuntime") &&
      payHub.includes("MeshDmThread") &&
      payHub.includes("peerIdHex") &&
      payHub.includes("meshDmPreviewText") &&
      payHub.includes("meshPeerLabel") &&
      payHub.includes("sortUnifiedChats") &&
      payHub.includes("filterUnifiedChats") &&
      payHub.includes("visibleMeshInboxRows") &&
      payHub.includes("blockedMeshIds") &&
      payHub.includes("blockedLoad"),
  );
  assert(
    "mesh DM inbox preview helper keeps short text and hides pay JSON",
    previewSrc.includes("export function meshDmPreviewText") &&
      previewSrc.includes("pay_request") &&
      previewSrc.includes("qwerty") === false,
  );
  assert(
    "MainTabBar unread count includes mesh DM unread",
    tabBar.includes("listMeshDmUnreadTotal") || tabBar.includes("subscribeMeshDm"),
  );
  assert(
    "notification tap updates MainActivity intent and JS re-consumes the mesh DM peer",
    patchMesh.includes("onNewIntent") &&
      patchMesh.includes("setIntent") &&
      moduleKtM4.includes("onNewIntent") &&
      moduleKtM4.includes("setIntent") &&
      dmRuntime.includes("BasicBitchatMesh_onMeshDmOpen"),
  );
  assert(
    "Mesh DM composer sends the latest committed draft, not a stale last character",
    threadScreen.includes("draftRef") &&
      threadScreen.includes("draftRef.current") &&
      threadScreen.includes("onChangeText"),
  );
  assert(
    "outbound mesh pay request keeps sent status and notifies listeners",
    !amountScreen.includes('status: "pending"') &&
      sendSrc.includes("notifyMeshDm") &&
      dmRuntime.includes("export function notifyMeshDm"),
  );
  assert(
    "MeshDmThreadScreen wires Decline and reclassifies inbound pay envelopes on reload",
    threadScreen.includes("onDecline") &&
      threadScreen.includes("declineMeshPayRequest") &&
      declineSrc.includes("pay_decline") &&
      threadScreen.includes("classifyInboundMeshDmText"),
  );
  assert(
    "mesh Pay selects an Arkade wallet inline when none is active",
    threadScreen.includes("meshArkadeWalletChoice") &&
      threadScreen.includes("selectWallet") &&
      walletPickSrc.includes("export function meshArkadeWalletChoice"),
  );
  assert(
    "Channels radar plots RSSI peers and opens MeshDmThread",
    channels.includes("MeshRadar") &&
      radarSrc.includes("Animated") &&
      radarSrc.includes("stopAnimation") &&
      radarLayout.includes("rssiToRadius") &&
      radarLayout.includes("peerAngle") &&
      scannerKt.includes("rssi") &&
      radioKt.includes("rssi") &&
      channels.includes('navigation.navigate("MeshDmThread"') &&
      channels.includes('t("chat.meshPublicChannelsTitle")'),
  );
  const serverDisconnectFn = radioKt.slice(
    radioKt.indexOf("onDisconnected = { device ->"),
    radioKt.indexOf("onNotifySent = { device, ok ->"),
  );
  const linkTimeoutFn = radioKt.slice(
    radioKt.indexOf("private fun onLinkTimeout"),
    radioKt.indexOf("private fun dropLink(link: MeshLink"),
  );
  const txQueueKt = read("app/native/bitchat-mesh/BitchatMeshTxQueue.kt");
  const inboxStore = read("app/src/mesh/meshDmStore.ts");
  const walletPickLive = existsSync(join(repoRoot, "app/src/screens/meshPayWalletPick.ts"))
    ? read("app/src/screens/meshPayWalletPick.ts")
    : "";
  const linkSimSrc = existsSync(join(repoRoot, "app/src/mesh/meshLinkGuardSim.ts"))
    ? read("app/src/mesh/meshLinkGuardSim.ts")
    : "";
  assert(
    "mesh Pay binds settlement to the chosen Arkade wallet id",
    threadScreen.includes("walletRef") &&
      threadScreen.includes("waitForMeshArkadeWalletBound") &&
      threadScreen.includes("selectedWallet?.id") &&
      walletPickLive.includes("export async function waitForMeshArkadeWalletBound") &&
      walletPickLive.includes("meshArkadeWalletBound"),
  );
  assert(
    "GATT server disconnect and TX timeout drop the captured MeshLink instance",
    serverDisconnectFn.includes("dropLink(link, fromOsDisconnect = true)") &&
      !serverDisconnectFn.includes('dropLink("p:') &&
      !serverDisconnectFn.includes("dropLink(link.id)") &&
      linkTimeoutFn.includes("dropLink(link") &&
      !linkTimeoutFn.includes("dropLink(linkId)") &&
      txQueueKt.includes("onLinkTimeout") &&
      (txQueueKt.includes("token") || radioKt.includes("txTimeoutTokens")),
  );
  assert(
    "open mesh thread never renders raw Pay-in-Chat JSON",
    threadScreen.includes("meshPayEnvelopeLine") &&
      !threadScreen.includes("body={item.body}") &&
      threadScreen.includes("payEligible") &&
      threadScreen.includes("meshPreviewPayment") &&
      threadScreen.includes("isChatEnvelopeJson(item.body)"),
  );
  const dropLinkIdFn = radioKt.slice(
    radioKt.indexOf("private fun dropLink(linkId: String"),
    radioKt.indexOf("private fun beginPeripheralNotifyDrain"),
  );
  assert(
    "OS peripheral disconnect does not re-arm the expected-disconnect token",
    radioKt.includes("fromOsDisconnect") &&
      dropLinkIdFn.includes("fromOsDisconnect") &&
      serverDisconnectFn.includes("fromOsDisconnect = true") &&
      !serverDisconnectFn.includes("enqueuePendingOsDisconnect") &&
      radioKt.includes("peripheralPendingOsDisconnects") &&
      !radioKt.includes("peripheralDisconnectExpected"),
  );
  assert(
    "proactive peripheral drop increments pending OS disconnects until stop",
    radioKt.includes("enqueuePendingOsDisconnect") &&
      radioKt.includes("cancelPeripheralConnection") &&
      serverDisconnectFn.includes("consumePendingOsDisconnect") &&
      !peripheralConnectedFn.includes("peripheralPendingOsDisconnects") &&
      !peripheralSubscribedFn.includes("peripheralPendingOsDisconnects") &&
      radioStopFn.includes("peripheralPendingOsDisconnects.clear"),
  );
  const releaseUnsubscribedFn = radioKt.slice(
    radioKt.indexOf("private fun releaseUnsubscribedPeripheral"),
    radioKt.indexOf("private fun onLinkTimeout"),
  );
  const sweepDownFn = radioKt.slice(
    radioKt.indexOf("private fun sweepVerifiedDownLinks"),
    radioKt.indexOf("private fun hasPeripheralLink"),
  );
  assert(
    "pending OS peripheral disconnects expire and enqueue only after cancelConnection",
    radioKt.includes("PENDING_OS_DISCONNECT_TTL_MS") &&
      radioKt.includes("ArrayDeque") &&
      dropLinkIdFn.includes("fromOsDisconnect") &&
      releaseUnsubscribedFn.includes("cancelPeripheralConnection") &&
      sweepDownFn.includes("onMesh") &&
      !sweepDownFn.includes("peripheralPendingOsDisconnects.remove") &&
      !radioPauseFn.includes("peripheralPendingOsDisconnects.clear"),
  );
  const linkTimeoutSrc = radioKt.slice(
    radioKt.indexOf("private fun onLinkTimeout"),
    radioKt.indexOf("private fun dropLink(link: MeshLink"),
  );
  const beginDisconnectFn = radioKt.slice(
    radioKt.indexOf("private fun beginDisconnectAll"),
    radioKt.indexOf("private fun forceCloseRemainingLinks"),
  );
  const forceCloseFn = radioKt.slice(
    radioKt.indexOf("private fun forceCloseRemainingLinks"),
    radioKt.indexOf("private fun closeServerForPause"),
  );
  const cancelPeripheralFn = radioKt.slice(
    radioKt.indexOf("private fun cancelPeripheralConnection"),
    radioKt.indexOf("private fun prunePendingOsDisconnects"),
  );
  assert(
    "cancelConnection always enqueues a pending OS disconnect token",
    cancelPeripheralFn.includes("cancelConnection") &&
      cancelPeripheralFn.includes("enqueuePendingOsDisconnect") &&
      linkTimeoutSrc.includes("cancelPeripheralConnection") &&
      !linkTimeoutSrc.includes("linkStillConnected") &&
      releaseUnsubscribedFn.includes("cancelPeripheralConnection") &&
      beginDisconnectFn.includes("cancelPeripheralConnection") &&
      forceCloseFn.includes("cancelPeripheralConnection"),
  );
  const pendingMapTouches = [
    "peripheralPendingOsDisconnects",
    "prunePendingOsDisconnects",
    "enqueuePendingOsDisconnect",
    "consumePendingOsDisconnect",
    "cancelPeripheralConnection",
    "stampPausedPendingOsDisconnects",
    "promotePausedPendingOsDisconnects",
  ];
  const pendingMapOnlyOnMesh = (fnSrc: string): boolean => {
    for (const name of pendingMapTouches) {
      let from = 0;
      while (from < fnSrc.length) {
        const idx = fnSrc.indexOf(name, from);
        if (idx < 0) break;
        const before = fnSrc.slice(0, idx);
        const lastOnMesh = before.lastIndexOf("onMesh");
        if (lastOnMesh < 0) return false;
        const between = before.slice(lastOnMesh);
        const opens = (between.match(/\{/g) ?? []).length;
        const closes = (between.match(/\}/g) ?? []).length;
        if (opens <= closes) return false;
        from = idx + name.length;
      }
    }
    return true;
  };
  assert(
    "pending OS disconnect map is touched only on the mesh executor",
    pendingMapOnlyOnMesh(sweepDownFn) &&
      pendingMapOnlyOnMesh(radioStopFn) &&
      pendingMapOnlyOnMesh(radioPauseFn) &&
      radioStopFn.includes("peripheralPendingOsDisconnects.clear") &&
      !radioPauseFn.includes("peripheralPendingOsDisconnects.clear") &&
      !sweepDownFn.includes("peripheralPendingOsDisconnects.remove") &&
      !sweepDownFn.includes("enqueuePendingOsDisconnect"),
  );
  assert(
    "pauseForPair cancel uses a TTL that covers PAUSE_BOUND_MS plus the normal pending TTL",
    radioPauseFn.includes("Long.MAX_VALUE") &&
      cancelPeripheralFn.includes("ttlMs") &&
      radioKt.includes("fun enqueuePendingOsDisconnect") &&
      radioStopFn.includes("beginDisconnectAll()") &&
      !radioKt.includes("PAUSE_PENDING_OS_DISCONNECT_TTL_MS"),
  );
  assert(
    "resumeAfterPair stamps paused pending OS disconnects only after radio is live",
    radioResumeFn.includes("onMesh") &&
      radioResumeFn.includes("stampPausedPendingOsDisconnects") &&
      radioKt.includes("Long.MAX_VALUE") &&
      radioKt.includes("stampPausedPendingOsDisconnects") &&
      radioResumeFn.indexOf("stampPausedPendingOsDisconnects") >
        radioResumeFn.indexOf("startAdvertiseAndScan") &&
      radioResumeFn.indexOf("stampPausedPendingOsDisconnects") > radioResumeFn.lastIndexOf("radioLive()") &&
      radioResumeFn.indexOf("stampPausedPendingOsDisconnects") >
        radioResumeFn.indexOf("openServerAndRadio") &&
      !radioResumeFn.slice(0, radioResumeFn.indexOf("openServerAndRadio")).includes("stampPausedPendingOsDisconnects") &&
      pendingMapOnlyOnMesh(radioResumeFn),
  );
  assert(
    "paused peripheral connect reject uses Long.MAX_VALUE pending tokens",
    peripheralConnectedFn.includes("if (!running || paused)") &&
      peripheralConnectedFn.includes("Long.MAX_VALUE") &&
      peripheralConnectedFn.includes("cancelPeripheralConnection") &&
      /if\s*\(\s*!running\s*\|\|\s*paused\s*\)[\s\S]*Long\.MAX_VALUE/.test(peripheralConnectedFn),
  );
  assert(
    "duplicate live central glare reject enqueues a pending OS disconnect token",
    peripheralConnectedFn.includes('links.containsKey("c:${device.address}")') &&
      /if\s*\(\s*links\.containsKey\("c:\$\{device\.address\}"\)\s*\)[\s\S]*cancelPeripheralConnection\(device/.test(
        peripheralConnectedFn,
      ) &&
      !peripheralConnectedFn.includes('links.containsKey(id) || links.containsKey("c:${device.address}")'),
  );
  assert(
    "duplicate live peripheral STATE_CONNECTED is ignored without canceling L1",
    /if\s*\(\s*links\.containsKey\(id\)\s*\)\s*return/.test(peripheralConnectedFn) &&
      !/if\s*\(\s*links\.containsKey\(id\)\s*\)[^\n]*cancelPeripheralConnection/.test(peripheralConnectedFn),
  );
  const promotePausedFn = radioKt.slice(
    radioKt.indexOf("private fun promotePausedPendingOsDisconnects"),
    radioKt.indexOf("private fun stampPausedPendingOsDisconnects"),
  );
  const stampPausedFn = radioKt.slice(
    radioKt.indexOf("private fun stampPausedPendingOsDisconnects"),
    radioKt.indexOf("private fun consumePendingOsDisconnect"),
  );
  assert(
    "pending OS disconnect ArrayDeque updates use deque operations instead of index access",
    promotePausedFn.includes("removeFirst") &&
      promotePausedFn.includes("addLast") &&
      stampPausedFn.includes("removeFirst") &&
      stampPausedFn.includes("addLast") &&
      !promotePausedFn.includes("queue[") &&
      !stampPausedFn.includes("queue[") &&
      !radioKt.includes("queue[i]"),
  );
  assert(
    "pauseForPair promotes already queued finite pending tokens to Long.MAX_VALUE",
    radioPauseFn.includes("onMesh") &&
      radioPauseFn.includes("Long.MAX_VALUE") &&
      (radioPauseFn.includes("promotePausedPendingOsDisconnects") ||
        radioPauseFn.includes("prunePendingOsDisconnects")) &&
      radioKt.includes("fun promotePausedPendingOsDisconnects") &&
      pendingMapOnlyOnMesh(radioPauseFn),
  );
  assert(
    "slot-full peripheral subscribe cancels the connection and enqueues a pending token",
    peripheralSubscribedFn.includes("if (!reserveSlot())") &&
      /if\s*\(\s*!reserveSlot\(\)\s*\)[\s\S]*cancelPeripheralConnection\(device\)/.test(peripheralSubscribedFn),
  );
  assert(
    "PayHubScreen chat rows show Nostr and Mesh transport tags",
    payHub.includes("chatTransportBadge") &&
      payHub.includes('chatTransportBadge("nostr")') &&
      payHub.includes('chatTransportBadge("mesh")') &&
      payHub.includes("labelKey") &&
      !chatsHome.includes("meshNostrSectionTitle"),
  );
  assert(
    "mesh inbox rows carry kind so file previews stay labeled",
    inboxStore.includes("kind: row.kind") &&
      payHub.includes("row.kind") &&
      payHub.includes("meshDmPreviewText"),
  );
  assert(
    "multi-wallet Arkade picker is a modal",
    threadScreen.includes("<Modal") &&
      threadScreen.includes("walletChoices") &&
      threadScreen.includes("chat.cancel"),
  );
  assert(
    "mesh Pay parses pay_to_json through a guarded helper",
    threadScreen.includes("meshPayDestinationFromJson") &&
      !threadScreen.includes("JSON.parse(row.pay_to_json)"),
  );
  assert(
    "BLE link-replacement guard sim exists",
    linkSimSrc.includes("export class MeshLinkGuardSim") &&
      linkSimSrc.includes("dropLinkInstance") &&
      linkSimSrc.includes("PERIPHERAL_SUBSCRIBE_GRACE_MS"),
  );
  if (previewSrc) {
    const { meshDmPreviewText } = await import("../src/mesh/meshDmPreview");
    assert("preview keeps qwerty", meshDmPreviewText("qwerty") === "qwerty");
    assert("preview keeps hi", meshDmPreviewText("hi") === "hi");
    assert("preview keeps Qwer", meshDmPreviewText("Qwer") === "Qwer");
    assert("preview keeps a", meshDmPreviewText("a") === "a");
    assert(
      "preview hides pay request JSON",
      !meshDmPreviewText(
        '{"v":1,"type":"basic.wallet.chat.pay_request","requestId":"r","amountSats":21,"asset":"btc","expiresAt":1,"sentAt":1}',
      ).includes("pay_request"),
    );
  } else {
    assert("meshDmPreview helper exists", false);
  }
  if (radarLayout) {
    const { rssiToRadius, peerAngle, separatePeerAngles } = await import("../src/mesh/meshRadarLayout");
    assert("strong RSSI sits near the radar center", rssiToRadius(-45, 100) < rssiToRadius(-95, 100));
    assert("RSSI radius stays inside the radar", rssiToRadius(-20, 100) >= 8 && rssiToRadius(-120, 100) <= 100);
    const a1 = peerAngle("aabbccddeeff0011");
    const a2 = peerAngle("aabbccddeeff0011");
    assert("peer angle is deterministic", a1 === a2);
    const separated = separatePeerAngles([
      { id: "aa", angle: 10 },
      { id: "bb", angle: 12 },
    ]);
    assert("colliding radar angles separate", Math.abs(separated[0]!.angle - separated[1]!.angle) >= 8);
  } else {
    assert("meshRadarLayout helper exists", false);
  }
  if (walletPickSrc) {
    const { meshArkadeWalletChoice } = await import("../src/screens/meshPayWalletPick");
    const ark = { id: "w1", kind: "arkade" as const, label: "Personal", networkId: "mutinynet" as const, createdAt: 1, sortOrder: 0, tag: "main", meta: null };
    const ln = { id: "w2", kind: "lightning" as const, label: "LN", networkId: "mutinynet" as const, createdAt: 1, sortOrder: 1, tag: null, meta: null };
    assert("active Arkade wallet pays immediately", meshArkadeWalletChoice([ark], ark).kind === "ready");
    assert("single Arkade wallet auto-selects", meshArkadeWalletChoice([ark, ln], ln).kind === "auto");
    assert("no Arkade wallet is explicit", meshArkadeWalletChoice([ln], ln).kind === "none");
    const ark2 = { ...ark, id: "w3", label: "Savings" };
    assert("multiple Arkade wallets need a picker", meshArkadeWalletChoice([ark, ark2], ln).kind === "pick");
    const walletBind = await import("../src/screens/meshPayWalletPick");
    if (
      typeof walletBind.meshArkadeWalletBound !== "function" ||
      typeof walletBind.waitForMeshArkadeWalletBound !== "function"
    ) {
      assert("wallet-id binding helpers exist", false);
    } else {
      assert(
        "stale Lightning selection is not bound to Arkade wallet B",
        walletBind.meshArkadeWalletBound({
          chosenId: "w3",
          selectedId: "w2",
          openWalletId: "w2",
          walletOpen: true,
        }) === false,
      );
      let live = {
        selectedId: "w2" as string | null,
        openWalletId: "w2" as string | null,
        walletOpen: true,
      };
      let ticks = 0;
      const bound = await walletBind.waitForMeshArkadeWalletBound("w3", () => live, {
        timeoutMs: 200,
        intervalMs: 10,
        sleep: async () => {
          ticks += 1;
          if (ticks >= 2) {
            live = { selectedId: "w3", openWalletId: "w3", walletOpen: true };
          }
        },
      });
      assert("wallet-id binding waits until Arkade wallet B is open", bound === true && ticks >= 2);
      const timedOut = await walletBind.waitForMeshArkadeWalletBound(
        "w3",
        () => ({ selectedId: "w2", openWalletId: "w2", walletOpen: true }),
        { timeoutMs: 30, intervalMs: 10, sleep: async () => undefined },
      );
      assert("wallet-id binding fails closed when the chosen wallet never opens", timedOut === false);
    }
  } else {
    assert("meshPayWalletPick helper exists", false);
  }
  if (previewSrc) {
    const { meshDmPreviewText } = await import("../src/mesh/meshDmPreview");
    assert("file kind preview uses File label", meshDmPreviewText("", undefined, "file") === "File");
  }
  if (existsSync(join(repoRoot, "app/src/mesh/meshPayEnvelopeLine.ts"))) {
    const { meshPayEnvelopeLine } = await import("../src/mesh/meshPayEnvelopeLine");
    assert(
      "pay request envelope line hides JSON",
      meshPayEnvelopeLine(
        { type: "basic.wallet.chat.pay_request", amountSats: 21 },
        { request: "Payment request", declined: "Payment declined", sent: "Payment sent" },
      ) === "Payment request · 21 sats",
    );
    assert(
      "pay decline envelope line hides JSON",
      meshPayEnvelopeLine(
        { type: "basic.wallet.chat.pay_decline" },
        { request: "Payment request", declined: "Payment declined", sent: "Payment sent" },
      ) === "Payment declined",
    );
    const envelopeLine = await import("../src/mesh/meshPayEnvelopeLine");
    if (typeof envelopeLine.meshPayEnvelopeDisplay !== "function") {
      assert("unparseable envelope JSON uses Payment label", false);
    } else {
      const unparsed = envelopeLine.meshPayEnvelopeDisplay(null, {
        request: "Payment request",
        declined: "Payment declined",
        sent: "Payment sent",
        payment: "Payment",
      });
      assert(
        "unparseable envelope JSON uses Payment label",
        unparsed === "Payment" && !unparsed.includes("{") && !unparsed.includes("basic.wallet.chat"),
      );
    }
  } else {
    assert("meshPayEnvelopeLine helper exists", false);
  }
  const payChecks = await import("../src/screens/meshPayChecks");
  if (typeof payChecks.meshPayDestinationFromJson !== "function") {
    assert("guarded pay dest parser exists", false);
  } else {
    assert(
      "guarded pay dest parser accepts ark JSON",
      payChecks.meshPayDestinationFromJson('{"kind":"ark","value":"tark1qq"}')?.kind === "ark",
    );
    assert(
      "guarded pay dest parser rejects corrupt JSON",
      payChecks.meshPayDestinationFromJson("{nope") === null,
    );
  }
  if (existsSync(join(repoRoot, "app/src/mesh/meshLinkGuardSim.ts"))) {
    const { MeshLinkGuardSim } = await import("../src/mesh/meshLinkGuardSim");
    const staleDisc = new MeshLinkGuardSim();
    const l1 = staleDisc.addLink("c:aa", true);
    staleDisc.markReady(l1);
    staleDisc.dropLinkInstance(l1);
    const l2 = staleDisc.addLink("c:aa", true);
    staleDisc.markReady(l2);
    staleDisc.onDisconnected(l1);
    assert(
      "stale DISCONNECTED after replacement keeps L2",
      staleDisc.live("c:aa") === l2 && staleDisc.slotCount() === 1 && staleDisc.nativeReadyCount() === 1,
    );
    const staleMtu = new MeshLinkGuardSim();
    const m1 = staleMtu.addLink("c:bb", true);
    staleMtu.dropLinkInstance(m1);
    const m2 = staleMtu.addLink("c:bb", true);
    staleMtu.markReady(m2);
    staleMtu.onMtuChanged(m1, 512);
    assert(
      "stale onMtuChanged after replacement keeps L2",
      staleMtu.live("c:bb") === m2 && staleMtu.slotCount() === 1 && staleMtu.nativeReadyCount() === 1,
    );
    const lateSub = new MeshLinkGuardSim();
    const unready = lateSub.addLink("c:cc", true);
    lateSub.onPeripheralSubscribed("cc");
    assert(
      "late peripheral subscribe drops unready central",
      lateSub.live("c:cc") == null &&
        lateSub.live("p:cc") != null &&
        lateSub.live("p:cc") !== unready &&
        lateSub.slotCount() === 1,
    );
    const grace = new MeshLinkGuardSim();
    const peripheral = grace.addLink("p:dd", false);
    grace.nowMs = peripheral.createdAtMs + 500;
    grace.onScanHit("dd");
    assert(
      "scan hit inside subscribe grace keeps the peripheral",
      grace.live("p:dd") === peripheral && grace.live("c:dd") == null && grace.slotCount() === 1,
    );
    const timeout = new MeshLinkGuardSim();
    const t1 = timeout.addLink("c:ee", true);
    timeout.markReady(t1);
    timeout.queueTxTimeout(t1);
    timeout.dropLinkInstance(t1);
    const t2 = timeout.addLink("c:ee", true);
    timeout.markReady(t2);
    timeout.fireQueuedTxTimeout();
    assert(
      "queued TX timeout for L1 does not drop replacement L2",
      timeout.live("c:ee") === t2 && timeout.slotCount() === 1 && timeout.nativeReadyCount() === 1,
    );
    const peri = new MeshLinkGuardSim();
    if (typeof peri.onOsPeripheralDisconnected !== "function") {
      assert("peripheral OS disconnect reconnect then second disconnect frees the slot", false);
    } else {
      const p1 = peri.addLink("p:ff", false);
      peri.markReady(p1);
      peri.onOsPeripheralDisconnected("ff");
      const firstDropped = peri.live("p:ff") == null && peri.slotCount() === 0;
      const p2 = peri.addLink("p:ff", false);
      peri.markReady(p2);
      peri.onOsPeripheralDisconnected("ff");
      assert(
        "peripheral OS disconnect reconnect then second disconnect frees the slot",
        firstDropped && peri.live("p:ff") == null && peri.slotCount() === 0 && peri.nativeReadyCount() === 0,
      );
      const late = new MeshLinkGuardSim();
      const late1 = late.addLink("p:gg", false);
      late.markReady(late1);
      late.dropLinkInstance(late1, false, true);
      const late2 = late.addLink("p:gg", false);
      late.markReady(late2);
      late.onOsPeripheralDisconnected("gg");
      const survived = late.live("p:gg") === late2 && late.slotCount() === 1 && late.nativeReadyCount() === 1;
      late.onOsPeripheralDisconnected("gg");
      assert(
        "late OS disconnect after proactive drop keeps replacement then real disconnect drops it",
        survived && late.live("p:gg") == null && late.slotCount() === 0 && late.nativeReadyCount() === 0,
      );
      if (
        typeof peri.releaseUnsubscribedPeripheral !== "function" ||
        typeof peri.sweepVerifiedDownLinks !== "function" ||
        typeof peri.pauseForPair !== "function" ||
        typeof peri.cancelPeripheralConnection !== "function" ||
        typeof peri.resumeAfterPair !== "function" ||
        typeof peri.startResumeAfterPair !== "function" ||
        typeof peri.completeResumeAfterPair !== "function" ||
        typeof peri.failResumeAfterPair !== "function" ||
        typeof peri.onPeripheralConnected !== "function"
      ) {
        assert("subscribe timeout drop reconnect then real L2 disconnect drops L2", false);
        assert("sweep verified-down drop without OS callback lets later L2 disconnect drop L2", false);
        assert("lost OS callback expires after TTL so later L2 disconnect drops L2", false);
        assert("pauseForPair keeps pending tokens so late L1 disconnect keeps L2 then real L2 disconnect drops it", false);
        assert("verified-down drop without callback expires then later L2 disconnect drops L2", false);
        assert("pause longer than 2.5s still keeps L2 across late L1 disconnect", false);
        assert("pause longer than 12.5s keeps L2 across late L1 disconnect after resume", false);
        assert("post-resume missing pause callback expires so later L2 disconnect drops L2", false);
        assert("pause callback during pause lets later L2 disconnect drop L2", false);
        assert("resume wait longer than 2.5s keeps L2 across late L1 disconnect after resume completes", false);
        assert("failed resume keeps Infinity tokens until a later successful resume", false);
        assert("paused rejected peripheral connect keeps L2 across late disconnect after resume", false);
        assert("duplicate live central reject keeps later peripheral L2 across late OS disconnect", false);
        assert("pre-pause 2.5s token survives 60s pause so late L1 disconnect keeps L2", false);
        assert("slot-full subscribe reject keeps later L2 across late OS disconnect", false);
        assert("duplicate live peripheral STATE_CONNECTED keeps L1 until its real disconnect", false);
      } else {
        const grace = new MeshLinkGuardSim();
        const g1 = grace.addLink("p:hh", false);
        grace.nowMs = g1.createdAtMs + 2_500;
        grace.releaseUnsubscribedPeripheral(g1);
        const g2 = grace.addLink("p:hh", false);
        grace.markReady(g2);
        grace.onOsPeripheralDisconnected("hh");
        const lateKept = grace.live("p:hh") === g2 && grace.slotCount() === 1;
        grace.onOsPeripheralDisconnected("hh");
        assert(
          "subscribe timeout drop reconnect then real L2 disconnect drops L2",
          lateKept && grace.live("p:hh") == null && grace.slotCount() === 0 && grace.nativeReadyCount() === 0,
        );
        const swept = new MeshLinkGuardSim();
        const s1 = swept.addLink("p:ii", false);
        swept.markReady(s1);
        swept.cancelPeripheralConnection("ii");
        swept.sweepVerifiedDownLinks(s1);
        const s2 = swept.addLink("p:ii", false);
        swept.markReady(s2);
        swept.onOsPeripheralDisconnected("ii");
        const sweepKept = swept.live("p:ii") === s2 && swept.slotCount() === 1;
        swept.onOsPeripheralDisconnected("ii");
        assert(
          "sweep verified-down drop without OS callback lets later L2 disconnect drop L2",
          sweepKept && swept.live("p:ii") == null && swept.slotCount() === 0 && swept.nativeReadyCount() === 0,
        );
        const expiredSweep = new MeshLinkGuardSim();
        const es1 = expiredSweep.addLink("p:il", false);
        expiredSweep.markReady(es1);
        expiredSweep.cancelPeripheralConnection("il");
        expiredSweep.sweepVerifiedDownLinks(es1);
        expiredSweep.nowMs += 3_000;
        const es2 = expiredSweep.addLink("p:il", false);
        expiredSweep.markReady(es2);
        expiredSweep.onOsPeripheralDisconnected("il");
        assert(
          "verified-down drop without callback expires then later L2 disconnect drops L2",
          expiredSweep.live("p:il") == null && expiredSweep.slotCount() === 0 && expiredSweep.nativeReadyCount() === 0,
        );
        const expired = new MeshLinkGuardSim();
        const e1 = expired.addLink("p:jj", false);
        expired.markReady(e1);
        expired.dropLinkInstance(e1, false, true);
        expired.nowMs += 3_000;
        const e2 = expired.addLink("p:jj", false);
        expired.markReady(e2);
        expired.onOsPeripheralDisconnected("jj");
        assert(
          "lost OS callback expires after TTL so later L2 disconnect drops L2",
          expired.live("p:jj") == null && expired.slotCount() === 0 && expired.nativeReadyCount() === 0,
        );
        const paused = new MeshLinkGuardSim();
        const pPause = paused.addLink("p:kk", false);
        paused.markReady(pPause);
        paused.cancelPeripheralConnection("kk");
        paused.dropLinkInstance(pPause, false, false);
        paused.pauseForPair();
        const pResume = paused.addLink("p:kk", false);
        paused.markReady(pResume);
        paused.onOsPeripheralDisconnected("kk");
        const pauseKept = paused.live("p:kk") === pResume && paused.slotCount() === 1;
        paused.onOsPeripheralDisconnected("kk");
        assert(
          "pauseForPair keeps pending tokens so late L1 disconnect keeps L2 then real L2 disconnect drops it",
          pauseKept && paused.live("p:kk") == null && paused.slotCount() === 0 && paused.nativeReadyCount() === 0,
        );
        const longPause = new MeshLinkGuardSim();
        const lp1 = longPause.addLink("p:mm", false);
        longPause.markReady(lp1);
        longPause.cancelPeripheralConnection("mm", 12_500);
        longPause.dropLinkInstance(lp1, false, false);
        longPause.pauseForPair();
        longPause.nowMs += 6_000;
        longPause.sweepVerifiedDownLinks(lp1);
        const lp2 = longPause.addLink("p:mm", false);
        longPause.markReady(lp2);
        longPause.onOsPeripheralDisconnected("mm");
        const longPauseKept6s = longPause.live("p:mm") === lp2 && longPause.slotCount() === 1;
        longPause.onOsPeripheralDisconnected("mm");
        const longPauseDropped6s =
          longPause.live("p:mm") == null && longPause.slotCount() === 0 && longPause.nativeReadyCount() === 0;
        const longPauseBound = new MeshLinkGuardSim();
        const lb1 = longPauseBound.addLink("p:mn", false);
        longPauseBound.markReady(lb1);
        longPauseBound.cancelPeripheralConnection("mn", 12_500);
        longPauseBound.dropLinkInstance(lb1, false, false);
        longPauseBound.pauseForPair();
        longPauseBound.nowMs += 10_000;
        longPauseBound.sweepVerifiedDownLinks(lb1);
        const lb2 = longPauseBound.addLink("p:mn", false);
        longPauseBound.markReady(lb2);
        longPauseBound.onOsPeripheralDisconnected("mn");
        const longPauseKept10s = longPauseBound.live("p:mn") === lb2 && longPauseBound.slotCount() === 1;
        longPauseBound.onOsPeripheralDisconnected("mn");
        assert(
          "pause longer than 2.5s still keeps L2 across late L1 disconnect",
          longPauseKept6s &&
            longPauseDropped6s &&
            longPauseKept10s &&
            longPauseBound.live("p:mn") == null &&
            longPauseBound.slotCount() === 0 &&
            longPauseBound.nativeReadyCount() === 0,
        );
        const pausedLong = new MeshLinkGuardSim();
        const pl1 = pausedLong.addLink("p:mp", false);
        pausedLong.markReady(pl1);
        pausedLong.cancelPeripheralConnection("mp", Number.POSITIVE_INFINITY);
        pausedLong.dropLinkInstance(pl1, false, false);
        pausedLong.pauseForPair();
        pausedLong.nowMs += 60_000;
        pausedLong.resumeAfterPair();
        const pl2 = pausedLong.addLink("p:mp", false);
        pausedLong.markReady(pl2);
        pausedLong.onOsPeripheralDisconnected("mp");
        const pausedLongKept = pausedLong.live("p:mp") === pl2 && pausedLong.slotCount() === 1;
        pausedLong.onOsPeripheralDisconnected("mp");
        assert(
          "pause longer than 12.5s keeps L2 across late L1 disconnect after resume",
          pausedLongKept &&
            pausedLong.live("p:mp") == null &&
            pausedLong.slotCount() === 0 &&
            pausedLong.nativeReadyCount() === 0,
        );
        const pausedExpire = new MeshLinkGuardSim();
        const px1 = pausedExpire.addLink("p:mq", false);
        pausedExpire.markReady(px1);
        pausedExpire.cancelPeripheralConnection("mq", Number.POSITIVE_INFINITY);
        pausedExpire.dropLinkInstance(px1, false, false);
        pausedExpire.pauseForPair();
        pausedExpire.nowMs += 60_000;
        pausedExpire.resumeAfterPair();
        pausedExpire.nowMs += 2_501;
        const px2 = pausedExpire.addLink("p:mq", false);
        pausedExpire.markReady(px2);
        pausedExpire.onOsPeripheralDisconnected("mq");
        assert(
          "post-resume missing pause callback expires so later L2 disconnect drops L2",
          pausedExpire.live("p:mq") == null && pausedExpire.slotCount() === 0 && pausedExpire.nativeReadyCount() === 0,
        );
        const pausedDuring = new MeshLinkGuardSim();
        const pd1 = pausedDuring.addLink("p:mr", false);
        pausedDuring.markReady(pd1);
        pausedDuring.cancelPeripheralConnection("mr", Number.POSITIVE_INFINITY);
        pausedDuring.dropLinkInstance(pd1, false, false);
        pausedDuring.pauseForPair();
        pausedDuring.onOsPeripheralDisconnected("mr");
        pausedDuring.resumeAfterPair();
        const pd2 = pausedDuring.addLink("p:mr", false);
        pausedDuring.markReady(pd2);
        pausedDuring.onOsPeripheralDisconnected("mr");
        assert(
          "pause callback during pause lets later L2 disconnect drop L2",
          pausedDuring.live("p:mr") == null && pausedDuring.slotCount() === 0 && pausedDuring.nativeReadyCount() === 0,
        );
        const slowResume = new MeshLinkGuardSim();
        const sr1 = slowResume.addLink("p:ms", false);
        slowResume.markReady(sr1);
        slowResume.cancelPeripheralConnection("ms", Number.POSITIVE_INFINITY);
        slowResume.dropLinkInstance(sr1, false, false);
        slowResume.pauseForPair();
        slowResume.nowMs += 60_000;
        slowResume.startResumeAfterPair();
        slowResume.nowMs += 6_000;
        slowResume.completeResumeAfterPair();
        const sr2 = slowResume.addLink("p:ms", false);
        slowResume.markReady(sr2);
        slowResume.nowMs += 1_000;
        slowResume.onOsPeripheralDisconnected("ms");
        const slowResumeKept = slowResume.live("p:ms") === sr2 && slowResume.slotCount() === 1;
        slowResume.onOsPeripheralDisconnected("ms");
        assert(
          "resume wait longer than 2.5s keeps L2 across late L1 disconnect after resume completes",
          slowResumeKept &&
            slowResume.live("p:ms") == null &&
            slowResume.slotCount() === 0 &&
            slowResume.nativeReadyCount() === 0,
        );
        const failedResume = new MeshLinkGuardSim();
        const fr1 = failedResume.addLink("p:mt", false);
        failedResume.markReady(fr1);
        failedResume.cancelPeripheralConnection("mt", Number.POSITIVE_INFINITY);
        failedResume.dropLinkInstance(fr1, false, false);
        failedResume.pauseForPair();
        failedResume.startResumeAfterPair();
        failedResume.nowMs += 4_000;
        failedResume.failResumeAfterPair();
        failedResume.nowMs += 20_000;
        failedResume.startResumeAfterPair();
        failedResume.completeResumeAfterPair();
        const fr2 = failedResume.addLink("p:mt", false);
        failedResume.markReady(fr2);
        failedResume.onOsPeripheralDisconnected("mt");
        const failedResumeKept = failedResume.live("p:mt") === fr2 && failedResume.slotCount() === 1;
        failedResume.onOsPeripheralDisconnected("mt");
        const failedResumeDropped =
          failedResume.live("p:mt") == null && failedResume.slotCount() === 0 && failedResume.nativeReadyCount() === 0;
        const failedResumeExpire = new MeshLinkGuardSim();
        const fe1 = failedResumeExpire.addLink("p:mu", false);
        failedResumeExpire.markReady(fe1);
        failedResumeExpire.cancelPeripheralConnection("mu", Number.POSITIVE_INFINITY);
        failedResumeExpire.dropLinkInstance(fe1, false, false);
        failedResumeExpire.pauseForPair();
        failedResumeExpire.startResumeAfterPair();
        failedResumeExpire.nowMs += 4_000;
        failedResumeExpire.failResumeAfterPair();
        failedResumeExpire.nowMs += 20_000;
        failedResumeExpire.startResumeAfterPair();
        failedResumeExpire.completeResumeAfterPair();
        failedResumeExpire.nowMs += 2_501;
        const fe2 = failedResumeExpire.addLink("p:mu", false);
        failedResumeExpire.markReady(fe2);
        failedResumeExpire.onOsPeripheralDisconnected("mu");
        assert(
          "failed resume keeps Infinity tokens until a later successful resume",
          failedResumeKept &&
            failedResumeDropped &&
            failedResumeExpire.live("p:mu") == null &&
            failedResumeExpire.slotCount() === 0 &&
            failedResumeExpire.nativeReadyCount() === 0,
        );
        const pausedReject = new MeshLinkGuardSim();
        pausedReject.pauseForPair();
        pausedReject.onPeripheralConnected("mv");
        pausedReject.nowMs += 20_000;
        pausedReject.resumeAfterPair();
        const pv2 = pausedReject.addLink("p:mv", false);
        pausedReject.markReady(pv2);
        pausedReject.onOsPeripheralDisconnected("mv");
        const pausedRejectKept = pausedReject.live("p:mv") === pv2 && pausedReject.slotCount() === 1;
        pausedReject.onOsPeripheralDisconnected("mv");
        assert(
          "paused rejected peripheral connect keeps L2 across late disconnect after resume",
          pausedRejectKept &&
            pausedReject.live("p:mv") == null &&
            pausedReject.slotCount() === 0 &&
            pausedReject.nativeReadyCount() === 0,
        );
        const dupCentral = new MeshLinkGuardSim();
        const dc1 = dupCentral.addLink("c:mw", true);
        dupCentral.markReady(dc1);
        dupCentral.onPeripheralConnected("mw");
        dupCentral.dropLinkInstance(dc1);
        const dc2 = dupCentral.addLink("p:mw", false);
        dupCentral.markReady(dc2);
        dupCentral.onOsPeripheralDisconnected("mw");
        const dupCentralKept = dupCentral.live("p:mw") === dc2 && dupCentral.slotCount() === 1;
        dupCentral.onOsPeripheralDisconnected("mw");
        assert(
          "duplicate live central reject keeps later peripheral L2 across late OS disconnect",
          dupCentralKept &&
            dupCentral.live("p:mw") == null &&
            dupCentral.slotCount() === 0 &&
            dupCentral.nativeReadyCount() === 0,
        );
        const prePause = new MeshLinkGuardSim();
        const pp1 = prePause.addLink("p:mx", false);
        prePause.markReady(pp1);
        prePause.cancelPeripheralConnection("mx");
        prePause.dropLinkInstance(pp1, false, false);
        prePause.pauseForPair();
        prePause.nowMs += 60_000;
        prePause.resumeAfterPair();
        const pp2 = prePause.addLink("p:mx", false);
        prePause.markReady(pp2);
        prePause.onOsPeripheralDisconnected("mx");
        const prePauseKept = prePause.live("p:mx") === pp2 && prePause.slotCount() === 1;
        prePause.onOsPeripheralDisconnected("mx");
        assert(
          "pre-pause 2.5s token survives 60s pause so late L1 disconnect keeps L2",
          prePauseKept &&
            prePause.live("p:mx") == null &&
            prePause.slotCount() === 0 &&
            prePause.nativeReadyCount() === 0,
        );
        const slotFull = new MeshLinkGuardSim();
        for (let i = 0; i < 6; i += 1) {
          const filled = slotFull.addLink(`c:s${i}`, true);
          slotFull.markReady(filled);
        }
        slotFull.onPeripheralSubscribed("my");
        const slotFullRejected = slotFull.live("p:my") == null && slotFull.slotCount() === 6;
        const freed = slotFull.live("c:s0");
        if (freed) slotFull.dropLinkInstance(freed);
        const sy2 = slotFull.addLink("p:my", false);
        slotFull.markReady(sy2);
        slotFull.onOsPeripheralDisconnected("my");
        const slotFullKept = slotFull.live("p:my") === sy2 && slotFull.slotCount() === 6;
        slotFull.onOsPeripheralDisconnected("my");
        assert(
          "slot-full subscribe reject keeps later L2 across late OS disconnect",
          slotFullRejected &&
            slotFullKept &&
            slotFull.live("p:my") == null &&
            slotFull.slotCount() === 5 &&
            slotFull.nativeReadyCount() === 5,
        );
        const dupPeri = new MeshLinkGuardSim();
        const dp1 = dupPeri.addLink("p:aa", false);
        dupPeri.markReady(dp1);
        dupPeri.onPeripheralConnected("aa");
        const dupPeriKept = dupPeri.live("p:aa") === dp1 && dupPeri.slotCount() === 1;
        dupPeri.onOsPeripheralDisconnected("aa");
        assert(
          "duplicate live peripheral STATE_CONNECTED keeps L1 until its real disconnect",
          dupPeriKept &&
            dupPeri.live("p:aa") == null &&
            dupPeri.slotCount() === 0 &&
            dupPeri.nativeReadyCount() === 0,
        );
      }
    }
  } else {
    assert("meshLinkGuardSim helper exists", false);
  }

  const cancelJni = read("native/rust/bitchat-mesh-jni/src/lib.rs");
  const cancelFn = cancelJni.slice(
    cancelJni.indexOf("nativeCancelLegacyFile"),
    cancelJni.indexOf("nativeSetCacheInbox"),
  );
  assert(
    "cancel JNI returns top-level actions_json like dropSessions",
    cancelFn.includes("Ok(actions_json(actions))") && !cancelFn.includes('"actions": actions_json'),
  );
  const relaySrc = read("native/rust/bitchat-mesh-jni/src/engine.rs");
  assert(
    "relay forbid list does not treat inner TLV decode as frame decode",
    !relaySrc.includes('r.contains("decode failed")') ||
      relaySrc.includes("private message decode failed"),
  );
  const appJson = read("app/app.json");
  assert(
    "app.json gained no broad storage permission",
    !appJson.includes("READ_MEDIA_") &&
      !appJson.includes("READ_EXTERNAL_STORAGE") &&
      !appJson.includes("WRITE_EXTERNAL_STORAGE"),
  );
  const builds = read("docs/reproducible-builds.md");
  assert(
    "reproducible builds records the picker modules",
    builds.includes("expo-image-picker") &&
      builds.includes("expo-document-picker") &&
      builds.includes("expo-file-system"),
  );

  const unifiedHelperPath = join(repoRoot, "app/src/chat/unifiedChatsList.ts");
  assert("unified Chats list helper exists", existsSync(unifiedHelperPath));
  if (existsSync(unifiedHelperPath)) {
    const unified = await import("../src/chat/unifiedChatsList");
    const mixed = unified.sortUnifiedChats([
      { id: "nostr-old", transport: "nostr" as const, activityAt: 10 },
      { id: "mesh-new", transport: "mesh" as const, activityAt: 30 },
      { id: "nostr-mid", transport: "nostr" as const, activityAt: 20 },
    ]);
    assert(
      "unified Chats list sorts Nostr and Mesh rows by latest activity",
      mixed.map((row) => row.id).join(",") === "mesh-new,nostr-mid,nostr-old",
    );
    assert(
      "All filter keeps Nostr and Mesh private chats together",
      unified.filterUnifiedChats(mixed, "all").map((row) => row.id).join(",") ===
        "mesh-new,nostr-mid,nostr-old",
    );
    assert(
      "Direct filter keeps Nostr direct chats and Mesh private DMs",
      unified.filterUnifiedChats(mixed, "direct").map((row) => row.transport).join(",") ===
        "mesh,nostr,nostr",
    );
    assert(
      "Groups filter hides private Nostr and Mesh chats",
      unified.filterUnifiedChats(mixed, "groups").length === 0,
    );
    assert(
      "Mesh filter keeps only Mesh private chats",
      unified.filterUnifiedChats(mixed, "mesh").map((row) => row.id).join(",") === "mesh-new",
    );
    assert(
      "Mesh filter returns an empty list when no Mesh private chats exist",
      unified.filterUnifiedChats(
        [{ id: "nostr-only", transport: "nostr" as const, activityAt: 1 }],
        "mesh",
      ).length === 0,
    );
    assert(
      "visibleMeshInboxRows helper exists",
      typeof unified.visibleMeshInboxRows === "function",
    );
    if (typeof unified.visibleMeshInboxRows === "function") {
      const inbox = [
        { peer_id_hex: "AABBCCDD", preview: "blocked" },
        { peer_id_hex: "11223344", preview: "open" },
      ];
      const blocked = new Set(["aabbccdd"]);
      assert(
        "blocked mesh peer IDs are hidden from the unified inbox when block load is ready",
        unified
          .visibleMeshInboxRows(inbox, blocked, "ready")
          .map((row: { peer_id_hex: string }) => row.peer_id_hex)
          .join(",") === "11223344",
      );
      assert(
        "mesh inbox fails closed while blocked peers are loading",
        unified.visibleMeshInboxRows(inbox, blocked, "loading").length === 0,
      );
      assert(
        "mesh inbox fails closed when blocked-peer load errors",
        unified.visibleMeshInboxRows(inbox, blocked, "error").length === 0,
      );
    }
  }

  const latchSrc = read("app/src/security/osPickerLatch.ts");
  assert(
    "osPickerLatch exports the picker latch API and 30000 ms bound",
    latchSrc.includes("export function beginOsPickerLatch") &&
      latchSrc.includes("export function endOsPickerLatch") &&
      latchSrc.includes("export function noteOsPickerBackground") &&
      latchSrc.includes("export function noteOsPickerActive") &&
      latchSrc.includes("export function readOsPickerLatchView") &&
      latchSrc.includes("export function clearOsPickerLockRequired") &&
      latchSrc.includes("export function isOsPickerExemptionOpen") &&
      latchSrc.includes("export const PICKER_EXEMPTION_MS") &&
      /PICKER_EXEMPTION_MS\s*=\s*30000/.test(latchSrc),
  );
  assert(
    "osPickerLatch does not import React Native or use JS timers",
    !latchSrc.includes('from "react-native"') &&
      !latchSrc.includes("from 'react-native'") &&
      !latchSrc.includes("setTimeout") &&
      !latchSrc.includes("setInterval"),
  );

  const picker = await import("../src/security/osPickerLatch");
  function resetPickerLatch(): void {
    picker.endOsPickerLatch(Date.now());
    picker.clearOsPickerLockRequired();
  }
  resetPickerLatch();
  picker.beginOsPickerLatch();
  assert("begin opens one picker launch", picker.readOsPickerLatchView(Date.now()).launchOpen === true);
  picker.beginOsPickerLatch();
  const t0 = 1_000_000;
  assert(
    "a second begin does not open a second exemption",
    picker.noteOsPickerBackground(t0) === "exempt" &&
      picker.noteOsPickerBackground(t0 + 10) === "exempt",
  );
  assert(
    "active within 30000 ms stays open",
    picker.noteOsPickerActive(t0 + 20) === "keep" &&
      picker.readOsPickerLatchView(t0 + 20).launchOpen === true,
  );
  assert(
    "a second background after that active ends the latch",
    picker.noteOsPickerBackground(t0 + 30) === "lock" &&
      picker.readOsPickerLatchView(t0 + 30).lockRequired === true,
  );
  resetPickerLatch();
  picker.beginOsPickerLatch();
  picker.noteOsPickerBackground(t0);
  assert(
    "active after more than 30000 ms ends the latch and sets lockRequired",
    picker.noteOsPickerActive(t0 + 30001) === "lock" &&
      picker.readOsPickerLatchView(t0 + 30001).lockRequired === true,
  );
  const snap1 = picker.readOsPickerLatchView(t0 + 30001);
  const snap2 = picker.readOsPickerLatchView(t0 + 30001);
  assert(
    "readOsPickerLatchView does not change that result when called twice",
    snap1.lockRequired === true &&
      snap2.lockRequired === true &&
      snap1.activeDecision === "lock" &&
      snap2.activeDecision === "lock",
  );
  resetPickerLatch();
  picker.endOsPickerLatch(t0);
  assert(
    "endOsPickerLatch at rest is a no-op",
    picker.readOsPickerLatchView(t0).launchOpen === false &&
      picker.readOsPickerLatchView(t0).lockRequired === false,
  );
  picker.beginOsPickerLatch();
  picker.noteOsPickerBackground(t0);
  picker.endOsPickerLatch(t0 + 1000);
  assert(
    "a finally-style end within 30000 ms closes the launch and does not set lockRequired",
    picker.readOsPickerLatchView(t0 + 1000).launchOpen === false &&
      picker.readOsPickerLatchView(t0 + 1000).lockRequired === false,
  );
  resetPickerLatch();
  picker.beginOsPickerLatch();
  picker.noteOsPickerBackground(t0);
  picker.endOsPickerLatch(t0 + 30001);
  assert(
    "PR4-001 end after the bound still requires lock on the next active",
    picker.noteOsPickerActive(t0 + 30001) === "lock" &&
      picker.readOsPickerLatchView(t0 + 30001).lockRequired === true &&
      picker.readOsPickerLatchView(t0 + 30001).activeDecision === "lock",
  );
  resetPickerLatch();
  picker.beginOsPickerLatch();
  picker.noteOsPickerBackground(t0);
  picker.noteOsPickerActive(t0 + 50);
  assert(
    "PR4-002 mesh-before-gate snapshot background read returns lock after return",
    picker.readOsPickerLatchView(t0 + 50).backgroundDecision === "lock",
  );
  resetPickerLatch();

  const meshThread = read("app/src/screens/MeshDmThreadScreen.tsx");
  const pickImageFn = meshThread.slice(
    meshThread.indexOf("async function onPickImage"),
    meshThread.indexOf("async function onPickFile"),
  );
  const pickFileFn = meshThread.slice(
    meshThread.indexOf("async function onPickFile"),
    meshThread.indexOf("function openAttach"),
  );
  assert(
    "MeshDmThreadScreen latches image and document pickers",
    pickImageFn.includes("beginOsPickerLatch()") &&
      pickImageFn.includes("endOsPickerLatch(Date.now())") &&
      pickImageFn.indexOf("beginOsPickerLatch()") < pickImageFn.indexOf("launchImageLibraryAsync") &&
      pickFileFn.includes("beginOsPickerLatch()") &&
      pickFileFn.includes("endOsPickerLatch(Date.now())") &&
      pickFileFn.indexOf("beginOsPickerLatch()") < pickFileFn.indexOf("getDocumentAsync"),
  );
  const appLockSrc = read("app/src/security/AppLockGate.tsx");
  const meshLatchSrc = read("app/src/mesh/meshLockLatch.ts");
  assert(
    "AppLockGate notes picker AppState with Date.now",
    appLockSrc.includes("noteOsPickerBackground(Date.now())") &&
      appLockSrc.includes("noteOsPickerActive(Date.now())"),
  );
  assert(
    "meshLockLatch reads the picker view and never notes",
    meshLatchSrc.includes("readOsPickerLatchView") &&
      !meshLatchSrc.includes("noteOsPickerBackground") &&
      !meshLatchSrc.includes("noteOsPickerActive"),
  );
  assert(
    "picker bound is not a JS timer in AppLockGate or meshLockLatch",
    !appLockSrc.includes("PICKER_EXEMPTION_MS") &&
      !meshLatchSrc.includes("setTimeout") &&
      !appLockSrc.includes("setTimeout(() => {\n        noteOsPicker"),
  );
  const pickerActiveLock = appLockSrc.slice(
    appLockSrc.indexOf("const pickerActive = noteOsPickerActive"),
    appLockSrc.indexOf("Fresh interactive Unlock after Home/recents"),
  );
  assert(
    "expired picker active lock does not depend on !unlockedRef.current",
    pickerActiveLock.includes("enterLocked") && !pickerActiveLock.includes("!unlockedRef.current"),
  );
  const sendTextSrc = read("app/src/screens/meshDmSend.ts");
  assert(
    "mesh send and attach paths do not call requireUserPresence",
    !sendTextSrc.includes("requireUserPresence") &&
      !meshThread.includes("requireUserPresence"),
  );
  assert(
    "meshPaySettle still requires user presence for Confirm send",
    (settleSrc.match(/requireUserPresence\("Confirm send"\)/g) ?? []).length >= 2,
  );
  const userPresenceDiff = execSync(`git diff ${mergeBase} -- app/src/security/userPresence.ts`, {
    cwd: repoRoot,
  }).toString();
  const shareSheetDiff = execSync(`git diff ${mergeBase} -- app/src/security/osShareSheet.ts`, {
    cwd: repoRoot,
  }).toString();
  assert("userPresence.ts is unchanged against the merge base", userPresenceDiff.length === 0);
  assert("osShareSheet.ts is unchanged against the merge base", shareSheetDiff.length === 0);
  assert(
    "mesh DM header uses mid ellipsis, one line, private encrypted, and copied confirmation",
    meshThread.includes("midEllipsis(") &&
      meshThread.includes("12, 8") &&
      meshThread.includes("numberOfLines={1}") &&
      meshThread.includes('t("chat.privateEncrypted")') &&
      meshThread.includes('t("chat.copiedMessage")'),
  );
  assert(
    "mesh DM shows Request and does not show a Send button",
    meshThread.includes('t("chat.meshDmRequest")') && !meshThread.includes('t("chat.send")'),
  );
  const requestCard = read("app/src/components/chat/ChatRequestCard.tsx");
  assert(
    "ChatRequestCard action row requires both Pay and Decline handlers",
    requestCard.includes("onPay && onDecline"),
  );
  const chatThreadDiff = execSync(`git diff ${mergeBase} -- app/src/screens/ChatThreadScreen.tsx`, {
    cwd: repoRoot,
  }).toString();
  const logoDiff = execSync(`git diff ${mergeBase} -- app/src/components/BasicLogo.tsx`, {
    cwd: repoRoot,
  }).toString();
  assert("ChatThreadScreen.tsx diff is empty", chatThreadDiff.length === 0);
  assert("BasicLogo.tsx diff is empty", logoDiff.length === 0);
  const appJsonNow = read("app/app.json");
  const appJsonParsed = JSON.parse(appJsonNow) as {
    expo?: { backgroundColor?: string; android?: { backgroundColor?: string } };
  };
  assert(
    "app.json startup backgrounds are black and storage permissions stay absent",
    appJsonParsed.expo?.backgroundColor === "#000000" &&
      appJsonParsed.expo?.android?.backgroundColor === "#000000" &&
      !appJsonNow.includes("READ_MEDIA_") &&
      !appJsonNow.includes("READ_EXTERNAL_STORAGE") &&
      !appJsonNow.includes("WRITE_EXTERNAL_STORAGE"),
  );
  const pkgText = read("app/package.json");
  assert(
    "package.json adds splash and system UI without media library or a version bump",
    pkgText.includes("expo-system-ui") &&
      pkgText.includes("expo-splash-screen") &&
      !pkgText.includes("expo-media-library") &&
      pkgText.includes('"version": "0.10.1"'),
  );
  assert(
    "common.startupTimedOut exists in en, it, and pt",
    read("app/src/i18n/locales/en/common.json").includes("startupTimedOut") &&
      read("app/src/i18n/locales/it/common.json").includes("startupTimedOut") &&
      read("app/src/i18n/locales/pt/common.json").includes("startupTimedOut"),
  );
  const appSrc = read("app/App.tsx");
  const rootNavSrc = read("app/src/navigation/RootNavigator.tsx");
  assert(
    "App boot deadline covers language timeout and RootNavigator marks wallet ready",
    appSrc.includes("15000") &&
      appSrc.includes("readLanguagePreference") &&
      appSrc.includes("resolveActiveLocale") &&
      appSrc.includes("setI18nLocale") &&
      appSrc.includes('t("common.startupTimedOut")') &&
      rootNavSrc.includes("markWalletReady"),
  );
  const galleryKt = read("app/native/gallery-save/GallerySaveModule.kt");
  const nostrTempFn = galleryKt.slice(galleryKt.indexOf("private fun isNostrTemp"));
  const meshBranchHint = galleryKt.includes('File(reactContext.filesDir, "mesh-media")');
  assert(
    "GallerySaveModule jails mesh media and the Nostr temp file",
    meshBranchHint &&
      galleryKt.includes("nostr-gallery-save") &&
      nostrTempFn.includes("att_[0-9a-z]+_[0-9a-z]+") &&
      galleryKt.includes("isSymbolicLink") &&
      galleryKt.includes("..") &&
      !galleryKt.includes("READ_MEDIA") &&
      !galleryKt.includes("EXTERNAL_STORAGE"),
  );
  const meshJailSlice = galleryKt.slice(
    galleryKt.indexOf("mesh-media"),
    galleryKt.indexOf("isNostrTemp"),
  );
  assert(
    "mesh-media save branch does not require the Nostr attachment id pattern",
    meshJailSlice.includes("mesh-media") && !meshJailSlice.includes("att_[0-9a-z]"),
  );
  const galleryPatch = read("app/scripts/patch-gallery-save.sh");
  const releaseSh = read("scripts/build-release-apk.sh");
  assert(
    "gallery patch registers GallerySavePackage and not PickerLeavePackage",
    galleryPatch.includes("GallerySavePackage") &&
      !galleryPatch.includes("PickerLeavePackage") &&
      !galleryPatch.includes("add(PickerLeave"),
  );
  const pairIdx = releaseSh.indexOf("patch-pair-gatt-server.sh");
  const galleryIdx = releaseSh.indexOf("patch-gallery-save.sh");
  const meshIdx = releaseSh.indexOf("patch-bitchat-mesh.sh");
  assert(
    "release script runs gallery patch after pair GATT and before mesh",
    pairIdx >= 0 && galleryIdx > pairIdx && meshIdx > galleryIdx,
  );
  const fileBubble = read("app/src/components/chat/ChatFileBubble.tsx");
  assert(
    "ChatFileBubble opens preview for a ready image without the thumbnail byte cap",
    fileBubble.includes("openReadyPreview") &&
      fileBubble.includes("ChatImagePreview") &&
      fileBubble.includes("MAX_PREVIEW_BYTES") &&
      fileBubble.includes('localStatus === "ready"'),
  );
  assert(
    "gallery save accepts the Android app-data alias and rejects a jail escape",
    stripGalleryFileScheme("file:///data/user/0/app.basic.wallet/files/mesh-media/peer/a.png") ===
      "/data/user/0/app.basic.wallet/files/mesh-media/peer/a.png" &&
      !galleryPathHasForbiddenChars("/data/user/0/app.basic.wallet/files/mesh-media/peer/a.png") &&
      galleryPathHasForbiddenChars("/data/user/0/app.basic.wallet/files/mesh-media/../secret") &&
      normalizeGalleryMime("image/jpg") === "image/jpeg" &&
      normalizeGalleryMime("image/png") === "image/png" &&
      normalizeGalleryMime("application/pdf") === null &&
      canonicalPathInsideRoot(
        "/data/data/app.basic.wallet/files/mesh-media/peer/a.png",
        "/data/data/app.basic.wallet/files/mesh-media",
      ) &&
      !canonicalPathInsideRoot(
        "/data/data/app.basic.wallet/cache/other.png",
        "/data/data/app.basic.wallet/files/mesh-media",
      ) &&
      !symlinkComponentRejectsSave({
        componentIsSymlink: true,
        componentCanonical: "/data/data",
        jailCanonical: "/data/data/app.basic.wallet/files/mesh-media",
      }) &&
      symlinkComponentRejectsSave({
        componentIsSymlink: true,
        componentCanonical: "/data/data/app.basic.wallet/files/mesh-media/peer/link.png",
        jailCanonical: "/data/data/app.basic.wallet/files/mesh-media",
      }) &&
      gallerySavePathAccepted({
        rawPath: "file:///data/user/0/app.basic.wallet/files/mesh-media/peer/a.png",
        canonicalPath: "/data/data/app.basic.wallet/files/mesh-media/peer/a.png",
        jailCanonical: "/data/data/app.basic.wallet/files/mesh-media",
        symlinkInsideJail: false,
      }) &&
      !gallerySavePathAccepted({
        rawPath: "/data/user/0/app.basic.wallet/cache/nostr-gallery-save/att_a_b.jpg",
        canonicalPath: "/sdcard/att_a_b.jpg",
        jailCanonical: "/data/data/app.basic.wallet/cache/nostr-gallery-save",
        symlinkInsideJail: false,
      }),
  );
  assert(
    "preview save keeps the route that opened the preview",
    previewSaveKeepsRoute("MeshDmThread-1", "MeshDmThread-1") &&
      !previewSaveKeepsRoute("MeshDmThread-1", "ChatThread-2") &&
      !previewSaveKeepsRoute("", "MeshDmThread-1"),
  );
  const meshScreen = read("app/src/screens/MeshDmThreadScreen.tsx");
  const saveBlock = meshScreen.slice(meshScreen.indexOf("onSave={() => {"), meshScreen.indexOf("setPreviewSaving(false);"));
  assert(
    "mesh preview save does not navigate",
    saveBlock.includes("previewSaveKeepsRoute") &&
      saveBlock.includes("saveImageToGallery") &&
      saveBlock.includes("logPreviewSaveSkip") &&
      saveBlock.includes("chat.imageSaved") &&
      saveBlock.includes('"no_preview"') &&
      saveBlock.includes('"route_changed"') &&
      saveBlock.includes('"permission"') &&
      saveBlock.includes('"missing"') &&
      saveBlock.includes('"busy"') &&
      !saveBlock.includes("navigate(") &&
      meshScreen.includes("onContentSizeChange") &&
      meshScreen.includes("atBottomRef.current"),
  );
  const flushFiles = read("app/src/mesh/meshDmRuntime.ts");
  const sendFileSrc = read("app/src/screens/meshDmSend.ts");
  const pickSrc = read("app/src/screens/MeshDmThreadScreen.tsx");
  assert(
    "mesh preview save logs a reason code and confirms a completed save",
    saveBlock.includes('logPreviewSaveSkip("no_preview")') &&
      saveBlock.includes('logPreviewSaveSkip("route_changed")') &&
      saveBlock.includes('logPreviewSaveSkip("permission")') &&
      meshFileFailCode({ code: "PATH_JAIL", message: "/data/user/0/secret" }) === "jail" &&
      meshFileFailCode(new Error("/data/user/0/secret")) === "unknown",
  );
  assert(
    "mesh file send infers a missing document MIME, retries an undelivered file, and logs a reason code",
    sanitizeChatMime("image/jpg") === "image/jpeg" &&
      resolveMeshSendMime(null, "photo.JPG") === "image/jpeg" &&
      resolveMeshSendMime("application/octet-stream", "note.pdf") === "application/pdf" &&
      pickSrc.includes("resolveMeshSendMime") &&
      pickSrc.includes("logMeshFileFail") &&
      sendFileSrc.includes("notifyMeshDm()") &&
      sendFileSrc.includes("noteMeshFileTransfer") &&
      sendFileSrc.includes("logMeshFileFail") &&
      flushFiles.includes("meshFileRetryCanStart") &&
      flushFiles.includes("noteMeshFileTransfer") &&
      flushFiles.includes('logMeshFileFail("persist")') &&
      flushFiles.includes('logMeshFileFail("transfer")') &&
      flushFiles.includes("retryFailedMeshDmFile") &&
      pickSrc.includes("getContentUriAsync") &&
      pickSrc.includes("retryFailedMeshDmFile"),
  );
  const retryStart = meshFileRetryBegin(createMeshFileRetryRecord(), 1_000);
  const retryNoted = meshFileRetryNoteTransfer(retryStart, "t1");
  assert(
    "mesh file retry allows only one in-flight transfer",
    retryNoted.inFlight &&
      meshFileRetryCanStart(retryNoted, 1_000, true).ok === false &&
      meshFileRetryCanStart(retryNoted, 1_000, true).ok === false &&
      (meshFileRetryCanStart(retryNoted, 1_000, true) as { reason: string }).reason === "in_flight",
  );
  const retryFailed = meshFileRetryOnFailure(retryNoted, "t1", 2_000, 0);
  assert(
    "mesh file retry backs off and ignores a duplicate failure",
    retryFailed.accepted &&
      retryFailed.log &&
      retryFailed.record.nextAt === 2_000 + meshFileRetryDelayMs(0, 0) &&
      meshFileRetryDelayMs(0, 0) === 2_000 &&
      meshFileRetryDelayMs(1, 0) === 4_000 &&
      meshFileRetryDelayMs(2, 0) === 8_000 &&
      meshFileRetryDelayMs(3, 0) === 16_000 &&
      meshFileRetryDelayMs(4, 1) === 16_000 &&
      meshFileRetryCanStart(retryFailed.record, 2_000, true).ok === false &&
      (meshFileRetryCanStart(retryFailed.record, 2_000, true) as { reason: string }).reason === "backoff" &&
      meshFileRetryCanStart(retryFailed.record, retryFailed.record.nextAt, true).ok === true &&
      meshFileRetryOnFailure(retryFailed.record, "t1", 2_100, 0).accepted === false,
  );
  let capped = createMeshFileRetryRecord();
  for (let attempt = 0; attempt < MESH_FILE_RETRY_MAX; attempt += 1) {
    capped = meshFileRetryBegin(capped, 10_000 + attempt);
    capped = meshFileRetryNoteTransfer(capped, `cap-${attempt}`);
    capped = meshFileRetryOnFailure(capped, `cap-${attempt}`, 20_000 + attempt, 0).record;
  }
  assert(
    "mesh file retry stops at the attempt cap and does not retry while disconnected",
    capped.exhausted &&
      capped.attempts === MESH_FILE_RETRY_MAX &&
      meshFileRetryCanStart(capped, 40_000, true).ok === false &&
      (meshFileRetryCanStart(capped, 40_000, true) as { reason: string }).reason === "exhausted" &&
      meshFileRetryCanStart(createMeshFileRetryRecord(), 1_000, false).ok === false,
  );
  const progressStart = reduceMeshFileProgress(createMeshFileProgressState(), { type: "start", now: 1_000 });
  const progressFirst = reduceMeshFileProgress(progressStart, {
    type: "progress",
    transferId: "t1",
    sent: 2,
    total: 10,
    now: 1_000,
  });
  const progressThrottled = reduceMeshFileProgress(progressFirst, {
    type: "progress",
    transferId: "t1",
    sent: 4,
    total: 10,
    now: 1_040,
  });
  const progressLater = reduceMeshFileProgress(progressThrottled, {
    type: "progress",
    transferId: "t1",
    sent: 4,
    total: 10,
    now: 1_120,
  });
  const progressBack = reduceMeshFileProgress(progressLater, {
    type: "progress",
    transferId: "t1",
    sent: 3,
    total: 10,
    now: 1_300,
  });
  const progressRetry = reduceMeshFileProgress(progressBack, { type: "start", now: 2_000 });
  assert(
    "mesh file progress throttles, stays monotonic, and resets on retry",
    progressFirst.sent === 2 &&
      progressThrottled.sent === 2 &&
      progressLater.sent === 4 &&
      progressBack.sent === 4 &&
      progressRetry.sent === 0 &&
      progressRetry.sawProgress === false &&
      progressRetry.phase === "sending" &&
      pickSrc.includes("useSyncExternalStore") &&
      pickSrc.includes("subscribeMeshFileProgress") &&
      flushFiles.includes("BasicBitchatMesh_onTransferProgress") &&
      read("app/native/bitchat-mesh/BitchatMeshRadio.kt").includes("transferProgress") &&
      read("app/native/bitchat-mesh/BitchatMeshRadio.kt").includes("100"),
  );
  const mediaJail = read("app/src/mesh/meshMediaStore.ts");
  assert(
    "mesh inbound jail compares canonical paths, including the Android data alias",
    mediaJail.includes("meshCanonicalInsideRoot") &&
      mediaJail.includes("canonicalizePath(uri)") &&
      !mediaJail.includes("path.startsWith(base)") &&
      meshCanonicalInsideRoot(
        "/data/data/app.basic.wallet/cache/mesh-inbox/ab.bin",
        "/data/data/app.basic.wallet/cache/mesh-inbox",
      ) &&
      meshRawPrefixWouldRejectAlias(
        "/data/data/app.basic.wallet/cache/mesh-inbox/ab.bin",
        "/data/user/0/app.basic.wallet/cache/mesh-inbox/",
      ),
  );
  const galleryKtAfter = read("app/native/gallery-save/GallerySaveModule.kt");
  assert(
    "GallerySave rejects symlinks inside the jail and allows the platform data alias",
    galleryKtAfter.includes("symlinkInsideJail") &&
      galleryKtAfter.includes("canonicalFile") &&
      galleryKtAfter.includes("/data/user/0") &&
      !galleryKtAfter.includes("if (hasSymlink(original))"),
  );
  const gallerySaveJs = read("app/src/media/saveImageToGallery.ts");
  const galleryPermissionJs = read("app/src/media/galleryPermission.ts");
  const meshPick = read("app/src/screens/MeshDmThreadScreen.tsx");
  const compressAlert = meshPick.slice(
    meshPick.indexOf("chat.meshDmFileCap"),
    meshPick.indexOf("chat.meshDmFileCap") + 700,
  );
  assert(
    "GallerySave publishes Pictures/Basic, scans the legacy public directory, and logs only the error code",
    galleryKtAfter.includes("Pictures/Basic/") &&
      galleryKtAfter.includes("RELATIVE_PATH") &&
      galleryKtAfter.includes("IS_PENDING") &&
      galleryKtAfter.includes("publish") &&
      galleryKtAfter.includes("insertLegacy") &&
      galleryKtAfter.includes("MediaScannerConnection") &&
      galleryKtAfter.includes("Log.w(TAG, \"fail $code\")") &&
      !galleryKtAfter.includes("e.message") &&
      gallerySaveJs.includes("logGallerySaveFail") &&
      gallerySaveFailCode({ code: "GALLERY_SAVE", message: "publish" }) === "publish" &&
      gallerySaveFailCode(new Error("/data/user/0/secret")) === "unknown",
  );
  assert(
    "over-cap image alert offers Compress and resend, and compression must shrink the file",
    compressAlert.includes("chat.meshDmCompressResend") &&
      compressAlert.includes("onCompress(copied.path") &&
      meshPick.includes("compressed.size >= before") &&
      meshPick.includes("compressed.size > cap"),
  );
  assert(
    "gallery permission is requested only when the platform API needs it",
    galleryReadPermissionForApi(36) === null &&
      galleryReadPermissionForApi(33) === null &&
      galleryReadPermissionForApi(32) === "READ_EXTERNAL_STORAGE" &&
      gallerySavePermissionForApi(29) === null &&
      gallerySavePermissionForApi(28) === "WRITE_EXTERNAL_STORAGE" &&
      galleryPermissionJs.includes("beginOsPickerLatch") &&
      galleryPermissionJs.includes("Linking.openSettings") &&
      meshPick.includes("ensureGalleryReadPermission") &&
      meshPick.slice(meshPick.indexOf("async function onPickImage")).indexOf("beginOsPickerLatch") <
        meshPick.slice(meshPick.indexOf("async function onPickImage")).indexOf("ensureGalleryReadPermission"),
  );
  const splashAppJson = read("app/app.json");
  const releaseShSplash = read("scripts/build-release-apk.sh");
  const splashPatch = read("app/scripts/patch-splash-icon.sh");
  const iconSync = read("scripts/sync-android-icons.sh");
  assert(
    "splash config keeps a square contain icon and the release script patches the Android 12 icon",
    splashAppJson.includes('"imageWidth": 200') &&
      splashAppJson.includes('"resizeMode": "contain"') &&
      splashAppJson.includes("./assets/splash.png") &&
      releaseShSplash.includes("patch-splash-icon.sh") &&
      releaseShSplash.indexOf("expo prebuild") < releaseShSplash.indexOf("sync-android-icons.sh") &&
      releaseShSplash.indexOf("sync-android-icons.sh") < releaseShSplash.indexOf("patch-splash-icon.sh") &&
      splashPatch.includes('android:width="288dp"') &&
      splashPatch.includes('android:height="288dp"') &&
      splashPatch.includes("splashscreen_icon") &&
      splashPatch.includes("removed stale splash files") &&
      splashPatch.includes("drawable-night") === false &&
      !iconSync.includes("splashscreen_logo-$dens.png") &&
      iconSync.includes("kept prebuild splash logos"),
  );
  const fileBubbleHeight = read("app/src/components/chat/ChatFileBubble.tsx");
  assert(
    "Nostr image bubble reserves its preview height before the bitmap paints",
    fileBubbleHeight.includes("styles.preview") &&
      fileBubbleHeight.includes("MAX_PREVIEW_BYTES") &&
      fileBubbleHeight.includes('localStatus === "ready"'),
  );
  const scanRoots = [
    join(repoRoot, "app/src"),
    join(repoRoot, "app/native"),
    join(repoRoot, "app/scripts"),
    join(repoRoot, "scripts"),
    join(repoRoot, "native"),
  ];
  const bannedNative: string[] = [];
  for (const root of scanRoots) {
    for (const abs of walk(root)) {
      const rel = relative(repoRoot, abs);
      if (rel === "app/scripts/check-mesh.ts") continue;
      if (rel.includes("PickerLeave")) bannedNative.push(rel);
      if (!/\.(ts|tsx|kt|sh|java)$/.test(rel)) continue;
      const src = read(rel);
      if (src.includes("onUserLeaveHint") || src.includes("processImportance") || src.includes("PickerLeave")) {
        bannedNative.push(rel);
      }
    }
  }
  assert(
    "repo has no picker-leave native module or leave-hint signals",
    bannedNative.length === 0,
    bannedNative.join(", "),
  );

  if (failed > 0) {
    console.error(`check:mesh failed: ${failed}`);
    process.exit(1);
  }
  console.log("check:mesh ok");
}

void main();
