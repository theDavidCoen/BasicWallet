/**
 * Mesh boot, toggle, unlock gate, cached Nostr pubkey, announce schedule.
 * Mounted from HomeTabsScreen after AppLock unlock.
 */

import { AppState, PermissionsAndroid, Platform } from "react-native";
import { readNostrProfile, readPublicIdentity } from "../nostr/identityStore";
import { ensureBlePermissions } from "../pair/pairBleTransport";
import { subscribeAppUnlocked } from "../security/appLockEvents";
import { startMeshLockLatch } from "./meshLockLatch";
import { pushMeshBlockUnion } from "./meshBlockUnion";
import { flushPendingMeshDm, markMeshDmPendingOnPause, startMeshDmRuntime } from "./meshDmRuntime";
import { keepMeshMessagesAfterInboundPersistFailure } from "./meshChatFailClosed";
import { meshDisablePersistOutcome, meshRadioMayStart } from "./meshDisabledLatch";
import {
  clearMeshDisabledOverride,
  persistMeshDisabledOverride,
  readMeshDisabledOverride,
} from "./meshDisabledOverrideStore";
import { applyMeshRetention, openMeshDatabase } from "./meshDb";
import { readMeshSecretsForHandoff } from "./meshIdentityStore";
import { meshEventEmitter, meshNativeModule, meshNativePresent } from "./meshNative";
import { defaultMeshNickname, migrateExactMeshNickname, nicknameByteLength } from "./meshNickname";
import { meshTextMentionsLocal } from "./meshMentions";
import { meshPublicChatFocused } from "./meshPublicChatFocus";
import { meshLockLatch } from "./meshLockLatch";
import {
  heldPairReasons,
  setMeshEnabledFlag,
  setMeshPairReleaseHandler,
  setMeshStartingFlag,
} from "./meshRadioMutex";
import { isLocalMeshPeer, type MeshSelfIdentity } from "./meshSelf";
import {
  deleteNpubLink,
  deleteTofuPin,
  insertPublicMessage,
  listPublicMessages,
  listTofuPins,
  readMeshEnabled,
  isMeshPeerBlocked,
  readMeshSetting,
  upsertNpubLink,
  upsertTofuPin,
  writeMeshEnabled,
  writeMeshSetting,
  type MeshPublicMessage,
} from "./meshStore";

export type MeshPeerRow = {
  peerIdHex: string;
  nickname: string;
  badge: "bitchat" | "sonar";
  npubHex: string | null;
  lastSeenMs: number;
  rssi?: number | null;
};

export type MeshRuntimeStatus =
  | "off"
  | "starting"
  | "active"
  | "paused"
  | "permission"
  | "btOff"
  | "nativeMissing"
  | "radioError";

export type MeshFgsCopy = {
  channel: string;
  title: string;
  body: string;
  pausedPair: string;
};

type Listener = () => void;

const PEER_EXPIRY_MS = 60_000;
const NICKNAME_MAX_BYTES = 255;

let started = false;
let enabled = false;
let disabledLatch = false;
let enabling = false;
let deferredForPair = false;
let status: MeshRuntimeStatus = "off";
let nickname = "";
let peers: MeshPeerRow[] = [];
let messages: MeshPublicMessage[] = [];
let cachedNostrPubHex: string | null = null;
let localSelf: MeshSelfIdentity = {};
let originateCapBytes: number | null = null;
let readyLinkCount = 0;
let fgsCopy: MeshFgsCopy = {
  channel: "Basic mesh",
  title: "Basic mesh",
  body: "Nearby mesh is active",
  pausedPair: "Mesh paused for pairing",
};
const listeners = new Set<Listener>();
let eventSubs: Array<{ remove: () => void }> = [];
let appStateSub: { remove: () => void } | null = null;
let unlockSub: (() => void) | null = null;
let maintainTimer: ReturnType<typeof setInterval> | null = null;

function notify(): void {
  for (const cb of listeners) cb();
}

export function subscribeMeshRuntime(cb: Listener): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function getMeshRuntimeSnapshot() {
  return {
    enabled,
    status,
    nickname,
    peers: peers
      .filter((row) => !isLocalMeshPeer({ peerIdHex: row.peerIdHex }, localSelf))
      .map(({ lastSeenMs: _last, ...row }) => row),
    messages: [...messages],
    localPeerIdHex: localSelf.peerIdHex ?? null,
    originateCapBytes,
    readyLinkCount,
    nativePresent: meshNativePresent(),
  };
}

export function setMeshFgsCopy(copy: MeshFgsCopy): void {
  fgsCopy = copy;
}

function androidApiLevel(): number {
  if (typeof Platform.Version === "number") return Platform.Version;
  const n = parseInt(String(Platform.Version), 10);
  return Number.isFinite(n) ? n : 30;
}

async function ensureNotifyPermission(): Promise<boolean> {
  if (Platform.OS !== "android" || androidApiLevel() < 33) return true;
  try {
    const granted = await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
    if (granted) return true;
    const result = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
    return result === PermissionsAndroid.RESULTS.GRANTED;
  } catch {
    return false;
  }
}

async function cacheNostrPublicKey(): Promise<void> {
  try {
    const id = await readPublicIdentity();
    if (id?.pubkey && /^[0-9a-fA-F]{64}$/.test(id.pubkey)) {
      cachedNostrPubHex = id.pubkey.toLowerCase();
    }
    // A missing or unreadable nsec must not clear a key cached at unlock.
    // AppLock UI lock can make WHEN_UNLOCKED reads fail while mesh still relays.
  } catch {
    /* keep the cached public key */
  }
}

async function applyCachedNpub(): Promise<void> {
  if (!enabled || !cachedNostrPubHex) return;
  try {
    await meshNativeModule()?.setNpub?.(cachedNostrPubHex);
  } catch {
    /* ok */
  }
}

async function migrateSavedNickname(): Promise<string | null> {
  const saved = await readMeshSetting("nickname");
  const migrated = migrateExactMeshNickname(saved);
  if (migrated) {
    await writeMeshSetting("nickname", migrated);
    return migrated;
  }
  return saved;
}

async function provisionalNickname(): Promise<string> {
  const saved = await migrateSavedNickname();
  if (saved) return saved;
  const profile = await readNostrProfile();
  const display = profile.displayName.trim();
  return display || "mesh";
}

async function resolveNickname(peerIdHex: string): Promise<string> {
  const saved = await migrateSavedNickname();
  const profile = await readNostrProfile();
  const next = defaultMeshNickname(saved, profile.displayName, peerIdHex);
  if (!saved || saved !== next) await writeMeshSetting("nickname", next);
  return next;
}

let lastMentionNotifyAt = 0;

async function maybeNotifyPublicMention(msg: MeshPublicMessage): Promise<void> {
  const peer = (msg.peer_id_hex ?? "").trim().toLowerCase();
  const local = (localSelf.peerIdHex ?? "").trim().toLowerCase();
  if (!peer || peer === local) return;
  try {
    if (await isMeshPeerBlocked(peer)) return;
  } catch {
    return;
  }
  const localNick = nickname;
  const peerNicks = peers.map((row) => row.nickname).filter((name) => !!name);
  if (!meshTextMentionsLocal(msg.body, localNick, peerNicks)) return;
  const foreground = AppState.currentState !== "background";
  if (meshPublicChatFocused() && meshLockLatch.isUnlocked() && foreground) return;
  const now = Date.now();
  if (now - lastMentionNotifyAt < 5_000) return;
  lastMentionNotifyAt = now;
  const mod = meshNativeModule();
  if (!mod?.showMeshPublicChatNotification) return;
  try {
    const { t } = await import("../i18n/i18n");
    await mod.showMeshPublicChatNotification(t("chat.meshNotifyTitle"), t("chat.meshMentionNotifyBody"));
  } catch {
    /* opaque mention notify is best effort */
  }
}

function expirePeers(nowMs: number): void {
  const next = peers.filter((p) => nowMs - p.lastSeenMs <= PEER_EXPIRY_MS);
  if (next.length !== peers.length) {
    peers = next;
    notify();
  }
}

function mapStartFailure(err: unknown): MeshRuntimeStatus {
  const msg = err instanceof Error ? err.message : String(err);
  const code = String((err as { code?: string })?.code ?? msg);
  if (code.includes("BT_OFF") || msg.includes("BT_OFF")) return "btOff";
  if (code.includes("PERMISSION") || msg.includes("PERMISSION")) return "permission";
  if (
    code.includes("GATT_OPEN") ||
    code.includes("SCAN") ||
    code.includes("ADV") ||
    code.includes("START_FAIL") ||
    code.includes("TOFU_IMPORT")
  ) {
    return "radioError";
  }
  if (!meshNativePresent()) return "nativeMissing";
  return "radioError";
}

function attachEvents(): void {
  detachEvents();
  const emitter = meshEventEmitter();
  if (!emitter) return;
  eventSubs.push(
    emitter.addListener(
      "BasicBitchatMesh_onStatus",
      (ev: {
        radio?: string;
        pausedForPair?: boolean;
        originateCapBytes?: number;
        readyLinkCount?: number;
      }) => {
        if (ev?.pausedForPair || ev?.radio === "paused") {
          status = "paused";
          void markMeshDmPendingOnPause();
        }
        else if (ev?.radio === "active") status = "active";
        else if (ev?.radio === "starting") status = "starting";
        else if (ev?.radio === "off" && enabled) status = status === "starting" ? "starting" : status;
        if (typeof ev?.originateCapBytes === "number") originateCapBytes = ev.originateCapBytes;
        if (typeof ev?.readyLinkCount === "number") {
          readyLinkCount = ev.readyLinkCount;
          if (readyLinkCount === 0) originateCapBytes = null;
        }
        notify();
      },
    ),
  );
  eventSubs.push(
    emitter.addListener(
      "BasicBitchatMesh_onPeer",
      (ev: {
        peerIdHex?: string;
        nickname?: string;
        badge?: string;
        npubHex?: string | null;
        signingPubHex?: string;
        noisePubHex?: string;
        rssi?: number;
      }) => {
        if (!ev?.peerIdHex) return;
        if (
          isLocalMeshPeer(
            {
              peerIdHex: ev.peerIdHex,
              noisePubHex: ev.noisePubHex,
              signingPubHex: ev.signingPubHex,
            },
            localSelf,
          )
        ) {
          return;
        }
        const previous = peers.find((p) => p.peerIdHex === ev.peerIdHex);
        const row: MeshPeerRow = {
          peerIdHex: ev.peerIdHex,
          nickname: ev.nickname ?? "",
          badge: ev.badge === "sonar" ? "sonar" : "bitchat",
          npubHex: ev.npubHex ?? null,
          lastSeenMs: Date.now(),
          rssi: typeof ev.rssi === "number" ? ev.rssi : (previous?.rssi ?? null),
        };
        peers = [...peers.filter((p) => p.peerIdHex !== row.peerIdHex), row];
        void upsertTofuPin(
          {
            peer_id_hex: row.peerIdHex,
            signing_pub_hex: ev.signingPubHex ?? "",
            noise_pub_hex: ev.noisePubHex ?? "",
            nickname: row.nickname,
          },
          Date.now(),
        );
        if (row.npubHex) {
          void upsertNpubLink(row.peerIdHex, row.npubHex, Date.now()).then(() => pushMeshBlockUnion());
        }
        void flushPendingMeshDm(peers.map((p) => p.peerIdHex));
        notify();
      },
    ),
  );
  eventSubs.push(
    emitter.addListener(
      "BasicBitchatMesh_onPeerRssi",
      (ev: { peerIdHex?: string; rssi?: number }) => {
        const id = (ev.peerIdHex ?? "").trim().toLowerCase();
        if (!id || typeof ev.rssi !== "number") return;
        let changed = false;
        peers = peers.map((row) => {
          if (row.peerIdHex.toLowerCase() !== id) return row;
          changed = true;
          return { ...row, rssi: ev.rssi, lastSeenMs: Date.now() };
        });
        if (changed) notify();
      },
    ),
  );
  eventSubs.push(
    emitter.addListener(
      "BasicBitchatMesh_onPublicMessage",
      (ev: {
        peerIdHex?: string;
        nickname?: string;
        text?: string;
        timestampMs?: number;
        messageKey?: string;
      }) => {
        if (!ev?.text || !ev.messageKey) return;
        const msg: MeshPublicMessage = {
          id: ev.messageKey,
          peer_id_hex: ev.peerIdHex ?? "",
          nickname: ev.nickname ?? "",
          body: ev.text,
          timestamp_ms: ev.timestampMs ?? Date.now(),
          direction: "in",
          message_key: ev.messageKey,
        };
        void (async () => {
          try {
            await insertPublicMessage(msg);
            messages = await listPublicMessages();
            void maybeNotifyPublicMention(msg);
          } catch {
            console.warn("[basic] mesh inbound local save failed");
            messages = keepMeshMessagesAfterInboundPersistFailure(messages);
          }
          notify();
        })();
      },
    ),
  );
  eventSubs.push(
    emitter.addListener("BasicBitchatMesh_onRadioError", (ev: { code?: string }) => {
      if (ev?.code === "BT_OFF") status = "btOff";
      else if (ev?.code === "PERMISSION") status = "permission";
      else if (ev?.code === "GATT_OPEN" || ev?.code === "SCAN" || ev?.code === "ADV") {
        status = "radioError";
      }
      notify();
    }),
  );
}

function detachEvents(): void {
  for (const s of eventSubs) {
    try {
      s.remove();
    } catch {
      /* ok */
    }
  }
  eventSubs = [];
}

function startMaintainTimer(): void {
  if (maintainTimer) return;
  maintainTimer = setInterval(() => {
    void tickMeshRetention();
    expirePeers(Date.now());
    void refreshNativeStatus();
    void applyCachedNpub();
    void pushMeshBlockUnion();
    void flushPendingMeshDm(peers.map((p) => p.peerIdHex));
  }, 8_000);
}

function stopMaintainTimer(): void {
  if (!maintainTimer) return;
  clearInterval(maintainTimer);
  maintainTimer = null;
}

function ensureUnlockSubscription(): void {
  if (unlockSub) return;
  unlockSub = subscribeAppUnlocked(() => {
    void cacheNostrPublicKey().then(() => applyCachedNpub());
  });
}

async function refreshNativeStatus(): Promise<void> {
  const mod = meshNativeModule();
  if (!mod) return;
  try {
    const st = await mod.getStatus();
    originateCapBytes =
      typeof st.readyLinkCount === "number" && st.readyLinkCount > 0
        ? (st.originateCapBytes ?? null)
        : null;
    readyLinkCount = st.readyLinkCount ?? 0;
    if (st.pausedForPair) status = "paused";
    else if (st.radio === "active") status = "active";
    else if (st.radio === "starting" && enabled) status = "starting";
    notify();
  } catch {
    /* ok */
  }
}

export async function isMeshEnabled(): Promise<boolean> {
  try {
    if (await readMeshDisabledOverride()) return false;
  } catch {
    return false;
  }
  if (disabledLatch) return false;
  return readMeshEnabled();
}

export async function startMeshRuntime(): Promise<void> {
  startMeshLockLatch();
  if (started) return;
  started = true;
  ensureUnlockSubscription();
  setMeshPairReleaseHandler(resumeDeferredMeshAfterPair);
  // Hold starting before the enabled flag is visible to pair acquire.
  setMeshStartingFlag(true);
  try {
    await openMeshDatabase();
    await loadStoredLocalSelf();
    await purgeLocalSelfPins();
    let overridePresent = false;
    let overrideReadFailed = false;
    try {
      overridePresent = await readMeshDisabledOverride();
    } catch {
      overrideReadFailed = true;
    }
    const storedEnabled = await readMeshEnabled();
    enabled = meshRadioMayStart({
      disabledLatch,
      storedEnabled,
      overridePresent,
      overrideReadFailed,
    });
    if (!enabled) {
      if (overridePresent) {
        try {
          await writeMeshEnabled(false);
          await clearMeshDisabledOverride();
          disabledLatch = false;
        } catch {
          /* keep the durable override until enabled=0 persists */
        }
      }
      setMeshEnabledFlag(false);
      messages = await listPublicMessages();
      status = "off";
      setMeshStartingFlag(false);
      notify();
      return;
    }
    setMeshEnabledFlag(true);
    messages = await listPublicMessages();
    await enableMeshInternal();
  } catch {
    enabled = false;
    deferredForPair = false;
    setMeshEnabledFlag(false);
    setMeshStartingFlag(false);
    status = "off";
    notify();
  }
}

export async function stopMeshRuntime(): Promise<void> {
  stopMaintainTimer();
  const mod = meshNativeModule();
  if (mod) {
    try {
      await mod.stop();
    } catch {
      /* ok */
    }
  }
  detachEvents();
  started = false;
  enabled = false;
  enabling = false;
  deferredForPair = false;
  setMeshEnabledFlag(false);
  setMeshStartingFlag(false);
  cachedNostrPubHex = null;
  status = "off";
  notify();
}

function deferMeshStartForPair(): void {
  deferredForPair = true;
  status = "paused";
  notify();
}

async function resumeDeferredMeshAfterPair(): Promise<void> {
  if (!enabled || !deferredForPair) return;
  deferredForPair = false;
  if (status === "paused") status = "off";
  await enableMeshInternal();
}

async function enableMeshInternal(): Promise<void> {
  if (enabling) return;
  if (!deferredForPair && (status === "active" || status === "paused" || status === "starting")) {
    started = true;
    setMeshStartingFlag(false);
    return;
  }
  enabling = true;
  started = true;
  setMeshStartingFlag(true);
  status = "starting";
  notify();
  attachEvents();
  startMeshDmRuntime();
  try {
    if (!meshNativePresent()) {
      status = "nativeMissing";
      notify();
      return;
    }
    if (heldPairReasons().length > 0) {
      deferMeshStartForPair();
      return;
    }
    const ble = await ensureBlePermissions();
    const notif = await ensureNotifyPermission();
    if (!ble || !notif) {
      status = "permission";
      notify();
      return;
    }
    await cacheNostrPublicKey();
    const pins = (await listTofuPins()).filter(
      (p) =>
        !isLocalMeshPeer(
          {
            peerIdHex: p.peer_id_hex,
            noisePubHex: p.noise_pub_hex,
            signingPubHex: p.signing_pub_hex,
          },
          localSelf,
        ),
    );
    const tofuPinsJson = JSON.stringify(
      pins.map((p) => ({
        peerIdHex: p.peer_id_hex,
        signingPubHex: p.signing_pub_hex,
        noisePubHex: p.noise_pub_hex,
      })),
    );
    const handoff = await readMeshSecretsForHandoff();
    const mod = meshNativeModule();
    if (!mod) {
      handoff.zeroize();
      status = "nativeMissing";
      notify();
      return;
    }
    try {
      if (heldPairReasons().length > 0) {
        deferMeshStartForPair();
        return;
      }
      startMeshDmRuntime();
      let blockedPeersJson = "[]";
      let blockListLoaded = "0";
      try {
        const { listBlockedMeshPeers } = await import("./meshStore");
        const { listMeshNpubLinks } = await import("./meshDmStore");
        const { unionMeshAndNostrBlocks } = await import("./meshBlockUnion");
        const { isNostrPeerBlocked } = await import("../chat/chatBlockRead");
        const meshBlocked = await listBlockedMeshPeers();
        const links = await listMeshNpubLinks();
        blockedPeersJson = JSON.stringify(
          unionMeshAndNostrBlocks(
            meshBlocked.map((row) => row.peer_id_hex),
            links.map((row) => ({ peerIdHex: row.peer_id_hex, npubHex: row.npub_hex })),
            (npub) => isNostrPeerBlocked(npub),
          ),
        );
        blockListLoaded = "1";
      } catch {
        blockedPeersJson = "[]";
        blockListLoaded = "0";
      }
      const startedNative = await mod.start({
        noiseSecretHex: handoff.noiseSecretHex,
        ed25519SeedHex: handoff.ed25519SeedHex,
        nickname: await provisionalNickname(),
        nostrPubHex: cachedNostrPubHex ?? "",
        tofuPinsJson,
        blockedPeersJson,
        blockListLoaded,
        fgsChannel: fgsCopy.channel,
        fgsTitle: fgsCopy.title,
        fgsBody: fgsCopy.body,
        fgsPausedPair: fgsCopy.pausedPair,
      });
      const peerIdHex = String(startedNative.peerIdHex ?? "0000");
      localSelf = {
        peerIdHex,
        noisePubHex: String(startedNative.noisePubHex ?? ""),
        signingPubHex: String(startedNative.signingPubHex ?? ""),
      };
      await writeMeshSetting("peerId", peerIdHex);
      if (localSelf.noisePubHex) await writeMeshSetting("noisePub", localSelf.noisePubHex);
      if (localSelf.signingPubHex) await writeMeshSetting("signingPub", localSelf.signingPubHex);
      await purgeLocalSelfPins();
      await pushMeshBlockUnion();
      nickname = await resolveNickname(peerIdHex);
      await mod.setNickname(nickname);
      if (!appStateSub) {
        appStateSub = AppState.addEventListener("change", () => {
          /* background does not stop mesh */
        });
      }
      startMaintainTimer();
      await refreshNativeStatus();
      const live = getMeshRuntimeSnapshot().status;
      if (live !== "active" && live !== "paused") {
        const st = await mod.getStatus();
        status = st.radio === "active" ? "active" : st.pausedForPair ? "paused" : "radioError";
      }
      notify();
    } catch (e) {
      status = mapStartFailure(e);
      notify();
    } finally {
      handoff.zeroize();
    }
  } finally {
    enabling = false;
    setMeshStartingFlag(false);
  }
}

export async function setMeshEnabled(next: boolean): Promise<void> {
  if (!next) {
    enabled = false;
    disabledLatch = true;
    setMeshEnabledFlag(false);
    await stopMeshRuntime();
    let overrideOk = false;
    let sqliteOk = false;
    try {
      await persistMeshDisabledOverride();
      overrideOk = true;
    } catch {
      overrideOk = false;
    }
    try {
      await writeMeshEnabled(false);
      sqliteOk = true;
    } catch {
      sqliteOk = false;
    }
    const outcome = meshDisablePersistOutcome({ overrideOk, sqliteOk });
    if (outcome.clearOverride) {
      try {
        await clearMeshDisabledOverride();
      } catch {
        disabledLatch = true;
        console.warn("[basic] mesh disable persist failed");
        throw new Error("Could not save the mesh setting.");
      }
    }
    disabledLatch = outcome.latch;
    if (outcome.throwError) {
      console.warn("[basic] mesh disable persist failed");
      throw new Error("Could not save the mesh setting.");
    }
    return;
  }
  startMeshLockLatch();
  await writeMeshEnabled(true);
  await clearMeshDisabledOverride();
  disabledLatch = false;
  setMeshPairReleaseHandler(resumeDeferredMeshAfterPair);
  // Hold starting before the enabled flag is visible to pair acquire.
  setMeshStartingFlag(true);
  enabled = true;
  setMeshEnabledFlag(true);
  started = true;
  await enableMeshInternal();
}

export async function saveMeshNickname(next: string): Promise<"ok" | "NICKNAME_TOO_LONG" | "error"> {
  const trimmed = next.trim();
  if (!trimmed) return "ok";
  if (nicknameByteLength(trimmed) > NICKNAME_MAX_BYTES) return "NICKNAME_TOO_LONG";
  const previous = nickname;
  const mod = meshNativeModule();
  if (mod && enabled) {
    try {
      await mod.setNickname(trimmed);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const code = String((e as { code?: string })?.code ?? msg);
      if (code.includes("NICKNAME_TOO_LONG") || msg.includes("NICKNAME_TOO_LONG")) {
        nickname = previous;
        notify();
        return "NICKNAME_TOO_LONG";
      }
      return "error";
    }
  }
  nickname = trimmed;
  try {
    await writeMeshSetting("nickname", trimmed);
  } catch {
    console.warn("[basic] mesh nickname persist failed");
    notify();
    return "error";
  }
  notify();
  return "ok";
}

export async function sendMeshPublic(
  text: string,
): Promise<"ok" | "NO_READY_LINK" | "FRAME_TOO_LARGE" | "error"> {
  const body = text.trim();
  if (!body) return "ok";
  const mod = meshNativeModule();
  if (!mod) return "error";
  await refreshNativeStatus();
  try {
    await mod.sendPublic(body);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const code = (e as { code?: string })?.code ?? msg;
    if (String(code).includes("NO_READY_LINK") || msg.includes("NO_READY_LINK")) return "NO_READY_LINK";
    if (String(code).includes("FRAME_TOO_LARGE") || msg.includes("FRAME_TOO_LARGE")) {
      return "FRAME_TOO_LARGE";
    }
    return "error";
  }
  const key = `out-${Date.now()}-${body.length}`;
  const localMsg: MeshPublicMessage = {
    id: key,
    peer_id_hex: "local",
    nickname,
    body,
    timestamp_ms: Date.now(),
    direction: "out",
    message_key: key,
  };
  try {
    await insertPublicMessage(localMsg);
    messages = await listPublicMessages();
  } catch {
    console.warn("[basic] mesh outbound local save failed");
    if (!messages.some((row) => row.message_key === key)) {
      messages = [...messages, localMsg];
    }
  }
  notify();
  return "ok";
}

export async function setMeshChannelsVisible(visible: boolean): Promise<void> {
  const mod = meshNativeModule();
  try {
    await mod?.setChannelsVisible?.(visible);
  } catch {
    /* ok */
  }
}

export async function tickMeshRetention(): Promise<void> {
  const db = await openMeshDatabase();
  applyMeshRetention(db, Date.now());
  messages = await listPublicMessages();
  notify();
}

export async function reloadMeshRuntimeMessages(): Promise<void> {
  messages = await listPublicMessages();
  notify();
}

async function loadStoredLocalSelf(): Promise<void> {
  const peerIdHex = (await readMeshSetting("peerId")) ?? "";
  const noisePubHex = (await readMeshSetting("noisePub")) ?? "";
  const signingPubHex = (await readMeshSetting("signingPub")) ?? "";
  if (peerIdHex || noisePubHex || signingPubHex) {
    localSelf = { peerIdHex, noisePubHex, signingPubHex };
  }
}

async function purgeLocalSelfPins(): Promise<void> {
  if (!localSelf.peerIdHex && !localSelf.noisePubHex && !localSelf.signingPubHex) return;
  const pins = await listTofuPins();
  for (const pin of pins) {
    if (
      isLocalMeshPeer(
        {
          peerIdHex: pin.peer_id_hex,
          noisePubHex: pin.noise_pub_hex,
          signingPubHex: pin.signing_pub_hex,
        },
        localSelf,
      )
    ) {
      await deleteTofuPin(pin.peer_id_hex);
      await deleteNpubLink(pin.peer_id_hex);
    }
  }
  peers = peers.filter((row) => !isLocalMeshPeer({ peerIdHex: row.peerIdHex }, localSelf));
}

export function clearMeshRuntimeMemory(): void {
  cachedNostrPubHex = null;
  localSelf = {};
  peers = [];
  messages = [];
  nickname = "";
}
