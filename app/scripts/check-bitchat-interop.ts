/**
 * Headless Bitchat interop checks. Observes stored rows, retry state, and send arguments.
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { npubEncode } from "nostr-tools/nip19";
import { classifyMeshFilePeer } from "../src/mesh/meshFilePeerClass";
import {
  applyInboundMeshDm,
  applyMeshDmReceipt,
  type MeshInboundStore,
} from "../src/mesh/meshDmInbound";
import {
  isMeshFavoriteControlText,
  parseMeshFavoriteControl,
} from "../src/mesh/meshFavoriteControl";
import {
  bindMeshFileDeliveryReceipt,
  meshFileFailReasonTerminal,
} from "../src/mesh/meshFileReceiptBind";
import {
  findMeshMentions,
  meshMentionCandidates,
  meshTextMentionsLocal,
} from "../src/mesh/meshMentions";
import { defaultMeshNickname, migrateExactMeshNickname } from "../src/mesh/meshNickname";
import {
  deleteMeshFileMessageState,
  deleteMeshFileThreadState,
  onMeshFileBoundDelivery,
  onMeshFileTerminalUnbound,
  queueMeshFilePick,
  readMeshFileQueue,
  rebuildMeshFilePeer,
  releaseMeshFileSlot,
  resetMeshFileOutboundMemory,
  retryFailedMeshFileQueued,
  startMeshFileSend,
  meshFileSlotHeld,
  startQueuedHead,
  tryTakeMeshFileSlot,
  type MeshFileOutboundPorts,
  type MeshFileRow,
} from "../src/mesh/meshFileOutbound";
import {
  createMeshFileRetryRecord,
  meshFileRetryBegin,
  meshFileRetryCanStart,
  type MeshFileRetryRecord,
} from "../src/mesh/meshFileRetry";
import { settleMeshFileSessionDrop } from "../src/mesh/meshFileSessionDrop";
import {
  noteMeshFileTransferId,
  settleMeshFileTransferEvent,
} from "../src/mesh/meshFileTransferApply";
import { sendMeshFlushPrivateFile } from "../src/mesh/meshFileFlushSend";
import * as meshFileFlushSend from "../src/mesh/meshFileFlushSend";
import { bindMeshFileRuntimeEvents } from "../src/mesh/meshFileRuntimeBind";
import {
  consumePendingMeshPublicChat,
  meshPublicChatOnAppState,
  setMeshPublicChatOpenHandler,
} from "../src/mesh/meshPublicChatOpen";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
let failed = 0;

function assert(name: string, ok: boolean): void {
  if (ok) {
    console.log(`ok  ${name}`);
    return;
  }
  failed += 1;
  console.error(`FAIL  ${name}`);
}

type Stored = {
  id: string;
  peer: string;
  wire: string;
  kind: string;
  body: string | null;
  status: string;
  fail_reason: string | null;
  direction: "in" | "out";
};

function memoryInbound() {
  const rows = new Map<string, Stored>();
  const receipts: { peer: string; id: string; kind: string }[] = [];
  const unread = new Map<string, number>();
  const favorited = new Map<string, { favorited: boolean; npub: string | null }>();
  const settings = new Map<string, string>();
  const retry = new Map<string, MeshFileRetryRecord>();
  const store: MeshInboundStore = {
    peerBlocked: async () => false,
    hasMessage: async (peer, id) => rows.has(`${peer}:${id}`),
    insertMessage: async (row) => {
      const key = `${row.peer_id_hex}:${row.wire_id}`;
      if (rows.has(key)) return false;
      rows.set(key, {
        id: row.id,
        peer: row.peer_id_hex,
        wire: row.wire_id,
        kind: row.kind,
        body: row.body,
        status: row.status,
        fail_reason: null,
        direction: row.direction,
      });
      return true;
    },
    classifyText: async () => undefined,
    bumpUnread: async (peer) => {
      unread.set(peer, (unread.get(peer) ?? 0) + 1);
    },
    clearUnread: async (peer) => {
      unread.set(peer, 0);
    },
    sendDelivered: async () => undefined,
    sendReadIfFocused: async () => undefined,
    notifyUser: async () => undefined,
    writeFavoritedUs: async (peer, favoritedFlag, npub) => {
      favorited.set(peer, { favorited: favoritedFlag, npub });
    },
    focusedUnlocked: () => false,
    notifyUi: () => undefined,
    setSaveError: () => undefined,
    listOutboundWireIds: async (peer) =>
      [...rows.values()].filter((row) => row.peer === peer && row.direction === "out").map((row) => row.wire),
    readAwaitingWireId: async (peer) => settings.get(`fileAwaiting:${peer}`) ?? null,
    readOutboundFile: async (peer, wire) => {
      const row = rows.get(`${peer}:${wire}`);
      if (!row || row.direction !== "out") return null;
      return row;
    },
    readQueuedWireIds: async (peer) => {
      const raw = settings.get(`fileQueued:${peer}`);
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw) as unknown;
        return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
      } catch {
        return [];
      }
    },
    hasDelivered: async (peer, wire) => receipts.some((row) => row.peer === peer && row.id === wire && row.kind === "delivered"),
    clearAwaitingWireId: async (peer) => {
      settings.delete(`fileAwaiting:${peer}`);
    },
    insertReceipt: async (peer, id, kind) => {
      receipts.push({ peer, id, kind });
    },
    onBoundDelivery: async (peer, wire) => {
      retry.delete(`${peer}:${wire}`);
    },
    now: () => 1_700_000_000_000,
  };
  return { rows, receipts, unread, favorited, settings, retry, store };
}

function memoryOutbound() {
  resetMeshFileOutboundMemory();
  const settings = new Map<string, string>();
  const rows = new Map<string, MeshFileRow>();
  const media = new Map<string, { path: string; file_name: string; mime: string; size: number }>();
  const delivered = new Set<string>();
  const sends: { wireId: string; basicPeer: boolean }[] = [];
  const compressCalls: { path: string; maxBytes: number }[] = [];
  const planCalls: { contentLen: number }[] = [];
  const retry = new Map<string, MeshFileRetryRecord>();
  let now = 1_000_000;
  let ready = true;
  let live = true;
  let compressThrows = false;
  let planFragments = 10;
  const timers: { at: number; fn: () => void }[] = [];
  const ports: MeshFileOutboundPorts = {
    now: () => now,
    schedule: (delay, fn) => {
      timers.push({ at: now + delay, fn });
    },
    readSetting: async (key) => settings.get(key) ?? null,
    writeSetting: async (key, value) => {
      settings.set(key, value);
    },
    deleteSetting: async (key) => {
      settings.delete(key);
    },
    getRow: async (peer, wire) => rows.get(`${peer}:${wire}`) ?? null,
    listOutboundFiles: async (peer) =>
      [...rows.values()].filter((row) => row.peer_id_hex === peer && row.kind === "file"),
    insertFailedOrQueued: async (row) => {
      rows.set(row.id, { ...row, fail_reason: row.fail_reason ?? null });
    },
    updateRow: async (id, patch) => {
      const row = rows.get(id);
      if (!row) return;
      rows.set(id, { ...row, ...patch });
    },
    readMedia: async (peer, wire) => media.get(`${peer}:${wire}`) ?? null,
    writeMedia: async (peer, wire, value) => {
      media.set(`${peer}:${wire}`, value);
    },
    hasDelivered: async (peer, wire) => delivered.has(`${peer}:${wire}`),
    classifyBasic: async () => false,
    plan: async (input) => {
      planCalls.push({ contentLen: input.contentLen });
      if (input.contentLen > 1_048_576) {
        const err = new Error("file exceeds the 1 MiB wire cap") as Error & { code: string };
        err.code = "FILE_CAP";
        throw err;
      }
      return { fragments: planFragments, maxContentBytes: 1000, emitMax: 248 };
    },
    compress: async (path, maxBytes) => {
      compressCalls.push({ path, maxBytes });
      if (compressThrows) throw new Error("compress");
      return { path: `${path}.jpg`, size: 800, mime: "image/jpeg" };
    },
    copyCompressed: async (input) => ({
      path: input.sourcePath,
      file_name: input.fileName,
      mime: "image/jpeg",
      size: 800,
    }),
    deletePath: async () => undefined,
    sendPrivateFile: async (input) => {
      sends.push({ wireId: input.messageId, basicPeer: input.basicPeer });
      return { transferId: `t-${input.messageId}` };
    },
    plaintextConsent: async () => false,
    peerReady: () => live,
    readyLink: () => ready,
    onTerminalNotice: () => undefined,
    onCompressedNotice: () => undefined,
    markSendStarted: (peerIdHex, wireId) => {
      const id = `${peerIdHex}:${wireId}`;
      const current = retry.get(id) ?? createMeshFileRetryRecord();
      if (current.inFlight) return;
      retry.set(id, meshFileRetryBegin(current, now));
    },
    noteTransfer: () => undefined,
    retryRecord: (id) => retry.get(id) ?? createMeshFileRetryRecord(),
    setRetryRecord: (id, record) => {
      retry.set(id, record);
    },
    clearRetry: (id) => {
      retry.delete(id);
    },
    notifyUi: () => undefined,
  };
  return {
    ports,
    settings,
    rows,
    media,
    delivered,
    sends,
    compressCalls,
    planCalls,
    retry,
    timers,
    setNow: (value: number) => {
      now = value;
    },
    setReady: (value: boolean) => {
      ready = value;
    },
    setPlan: (value: number) => {
      planFragments = value;
    },
    setCompressThrows: (value: boolean) => {
      compressThrows = value;
    },
    advance: () => {
      const due = timers.splice(0, timers.length);
      for (const timer of due) timer.fn();
    },
  };
}

async function main(): Promise<void> {
const peer = "0011223344556677";
const npubHex = "11".repeat(32);
const npub = npubEncode(npubHex);

assert("classify copied proven npub stays non-Basic", classifyMeshFilePeer({
  peerIdHex: peer,
  liveNpubHex: npubHex,
  basicProof: true,
  lookupThrew: false,
}) === "non_basic");
assert("lookupThrew with stored proof stays non-Basic", classifyMeshFilePeer({
  peerIdHex: peer,
  liveNpubHex: npubHex,
  basicProof: true,
  lookupThrew: true,
  bindingVerified: true,
  boundNpubHex: npubHex,
}) === "non_basic");
assert("no binding means every peer is non-Basic", classifyMeshFilePeer(peer) === "non_basic");

assert("favorite uppercase npub parses", parseMeshFavoriteControl(`[FAVORITED]:${npub.toUpperCase()}`)?.npubHex === npubHex);
assert("favorite uppercase hex parses", parseMeshFavoriteControl(`[FAVORITED]:${npubHex.toUpperCase()}`)?.npubHex === npubHex);
assert("favorite without colon is control", parseMeshFavoriteControl("[FAVORITED]")?.favorite === true);
assert("unfavorited parses", parseMeshFavoriteControl("[UNFAVORITED]:")?.favorite === false);
assert("lowercase favorited is not control", parseMeshFavoriteControl("[favorited]") == null);
assert("plain text containing the word is not control", !isMeshFavoriteControlText("please favorited me"));
assert("truncated npub stores no npub", parseMeshFavoriteControl("[FAVORITED]:npub1qq")?.npubHex == null);
assert("public favorite text is not classified by the DM helper alone", parseMeshFavoriteControl("hello [FAVORITED]") == null);

{
  const mem = memoryInbound();
  await applyInboundMeshDm(
    { peerIdHex: peer, messageId: "fav1", text: `[FAVORITED]:${npub}`, timestampMs: 1 },
    mem.store,
  );
  const row = mem.rows.get(`${peer}:fav1`);
  assert("favorite stores system row", row?.kind === "system" && row.body === "favorite:1");
  assert("favorite does not bump unread", (mem.unread.get(peer) ?? 0) === 0);
  assert("favorite raw text is absent", ![...mem.rows.values()].some((item) => (item.body ?? "").includes("[FAVORITED]")));
  assert("favorite stores unbound npub", mem.favorited.get(peer)?.npub === npubHex);
}

{
  const mem = memoryInbound();
  mem.settings.set(`fileAwaiting:${peer}`, "file-a");
  mem.rows.set(`${peer}:file-a`, {
    id: `${peer}:file-a`,
    peer,
    wire: "file-a",
    kind: "file",
    body: "a.jpg",
    status: "sent",
    fail_reason: null,
    direction: "out",
  });
  mem.retry.set(`${peer}:file-a`, { ...createMeshFileRetryRecord(), inFlight: true, attempts: 1 });
  const uuid = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
  await applyMeshDmReceipt({ peerIdHex: peer, messageId: uuid, kind: "delivered" }, mem.store);
  assert(
    "UUID receipt stores delivered against Basic wire id",
    mem.receipts.some((row) => row.id === "file-a" && row.kind === "delivered"),
  );
  assert("UUID receipt clears file retry", !mem.retry.has(`${peer}:file-a`));
}

assert(
  "exact wire id uses existing receipt path",
  bindMeshFileDeliveryReceipt({
    receiptId: "file-a",
    kind: "delivered",
    matchesOutboundWireId: true,
    awaitingWireId: "file-a",
  }).action === "existing",
);
assert(
  "non-UUID unmatched id does not bind",
  bindMeshFileDeliveryReceipt({
    receiptId: "not-a-uuid",
    kind: "delivered",
    matchesOutboundWireId: false,
    awaitingWireId: "file-a",
  }).action === "drop",
);
assert("terminal fail reasons include MISSING_MEDIA", meshFileFailReasonTerminal("MISSING_MEDIA"));

assert("nickname default is mesh_abcd", defaultMeshNickname("", "", "abcd1234") === "mesh_abcd");
assert("exact old default migrates", migrateExactMeshNickname("mesh-abcd") === "mesh_abcd");
assert("user mesh-hello stays", migrateExactMeshNickname("mesh-hello") == null);

assert("plain mention matches", meshTextMentionsLocal("hello @nick", "nick"));
assert("mention match is case insensitive", meshTextMentionsLocal("hello @NICK", "nick"));
assert("hash suffix is ignored", meshTextMentionsLocal("hello @nick#abcd", "nick"));
assert("space nickname matches", meshTextMentionsLocal("hi @David Xiaomi", "David Xiaomi"));
assert("hyphen nickname matches", meshTextMentionsLocal("hi @mesh-name", "mesh-name"));
assert(
  "unicode fold keeps a space nickname mention",
  meshTextMentionsLocal("İİ @David Xiaomi", "David Xiaomi"),
);
assert(
  "unicode fold keeps a hyphen nickname mention",
  meshTextMentionsLocal("İİ @mesh-name", "mesh-name"),
);
assert(
  "later space nickname mention matches after an invalid at-sign",
  meshTextMentionsLocal("a@David Xiaomi then @David Xiaomi", "David Xiaomi"),
);
assert(
  "later hyphen nickname mention matches after an invalid at-sign",
  meshTextMentionsLocal("x@mesh-name @mesh-name", "mesh-name"),
);
assert(
  "highlight covers every valid space nickname mention",
  findMeshMentions("@David Xiaomi and @David Xiaomi", "David Xiaomi").filter((span) => span.local).length === 2,
);
assert(
  "unicode fold highlight covers the space nickname",
  findMeshMentions("İİ @David Xiaomi", "David Xiaomi").some(
    (span) => span.local && span.token === "@David Xiaomi",
  ),
);
assert(
  "blocked nicknames stay out of autocomplete",
  meshMentionCandidates("", ["blockednick", "oknick"], {
    selfNickname: "me",
    blocked: new Set(["blockednick"]),
  }).join(",") === "oknick",
);
assert("a@nick is not a mention", !meshTextMentionsLocal("a@nick", "nick"));
assert("a@b is not a mention", !meshTextMentionsLocal("a@b", "b"));
assert("email local part is not a mention", !meshTextMentionsLocal("mail@nick.example", "nick"));
assert("hyphen nickname with a trailing letter is not a mention", !meshTextMentionsLocal("@mesh-nameX", "mesh-name"));
assert("space nickname with a trailing letter is not a mention", !meshTextMentionsLocal("@David XiaomiX", "David Xiaomi"));
assert("dot nickname with a trailing letter is not a mention", !meshTextMentionsLocal("@a.bX", "a.b"));
assert("simple nickname followed by a period still matches", meshTextMentionsLocal("@nick.", "nick"));
assert("space nickname followed by a comma still matches", meshTextMentionsLocal("@David Xiaomi,", "David Xiaomi"));
assert("space nickname at end of string still matches", meshTextMentionsLocal("hello @David Xiaomi", "David Xiaomi"));
assert(
  "highlight offsets stay on the original string after a surrogate pair",
  (() => {
    const text = "😀 @David Xiaomi";
    const span = findMeshMentions(text, "David Xiaomi").find((item) => item.local);
    return span != null && text.slice(span.start, span.end) === "@David Xiaomi";
  })(),
);
assert(
  "failed longer space nickname does not notify a shorter local nick",
  !meshTextMentionsLocal("@David XiaomiX", "David", ["David Xiaomi"]),
);
assert(
  "failed longer space nickname does not highlight the shorter token",
  findMeshMentions("@David XiaomiX", "David", ["David Xiaomi"]).every((span) => span.token !== "@David"),
);
assert(
  "failed longer hyphen nickname does not notify a shorter local nick",
  !meshTextMentionsLocal("@mesh-nameX", "mesh", ["mesh-name"]),
);
assert(
  "shorter nickname still matches when no longer prefix matches",
  meshTextMentionsLocal("@David hello", "David", ["David Xiaomi"]),
);
assert(
  "longer peer nickname does not notify the shorter local nick",
  !meshTextMentionsLocal("@David Xiaomi", "David", ["David Xiaomi"]),
);
assert(
  "short local nick does not suppress highlight of a longer grammar mention",
  findMeshMentions("@David", "Da").some((span) => span.token === "@David" && span.local === false),
);
assert(
  "short local nick does not notify on a longer grammar mention",
  !meshTextMentionsLocal("@David", "Da"),
);
assert(
  "short local nick does not suppress highlight of @nick",
  findMeshMentions("hello @nick", "ni").some((span) => span.token === "@nick"),
);
assert(
  "hash suffix highlight covers the full Bitchat mention token",
  findMeshMentions("hello @nick#abcd", "nick").some(
    (span) => span.local && span.token === "@nick#abcd",
  ),
);
assert(
  "duplicate nicks notify if any matches local",
  meshTextMentionsLocal("@sam and @sam", "sam", ["sam"]),
);
assert(
  "autocomplete caps at 5",
  meshMentionCandidates("", ["a", "b", "c", "d", "e", "f"]).length === 5,
);
assert("favorite text is not a mention requirement", findMeshMentions("[FAVORITED]", "nick").length === 0);

{
  const box = memoryOutbound();
  const media = { path: "/m/a.jpg", file_name: "a.jpg", mime: "image/jpeg", size: 100 };
  assert("first slot take succeeds", tryTakeMeshFileSlot(peer));
  const first = await startMeshFileSend(box.ports, { peerIdHex: peer, wireId: "file-a", media });
  assert("first send uses basicPeer false", first === "sent" && box.sends[0]?.basicPeer === false);
  assert("awaiting key names the sent file", box.settings.get(`fileAwaiting:${peer}`) === "file-a");
  await queueMeshFilePick(box.ports, {
    peerIdHex: peer,
    wireId: "file-b",
    media: { ...media, file_name: "b.jpg" },
  });
  await startQueuedHead(box.ports, peer);
  assert("queued sibling does not send while awaiting", box.sends.length === 1);
  assert("queued row stays pending", box.rows.get(`${peer}:file-b`)?.status === "pending");
}

{
  const box = memoryOutbound();
  box.rows.set(`${peer}:file-a`, {
    id: `${peer}:file-a`,
    peer_id_hex: peer,
    wire_id: "file-a",
    kind: "file",
    direction: "out",
    body: "a.jpg",
    status: "failed",
    fail_reason: null,
    timestamp_ms: 1,
  });
  await onMeshFileTerminalUnbound(box.ports, peer, "file-a");
  const uuidDrop = bindMeshFileDeliveryReceipt({
    receiptId: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
    kind: "delivered",
    matchesOutboundWireId: false,
    awaitingWireId: box.settings.get(`fileAwaiting:${peer}`) ?? null,
  });
  assert("UUID during grace with nothing awaiting is dropped", uuidDrop.action === "drop");
  assert("failed row stays failed during grace", box.rows.get(`${peer}:file-a`)?.status === "failed");
}

{
  const box = memoryOutbound();
  box.settings.set(`fileAwaiting:${peer}`, "file-a");
  box.rows.set(`${peer}:file-a`, {
    id: `${peer}:file-a`,
    peer_id_hex: peer,
    wire_id: "file-a",
    kind: "file",
    direction: "out",
    body: "a.jpg",
    status: "sent",
    fail_reason: null,
    timestamp_ms: 1,
  });
  await onMeshFileBoundDelivery(box.ports, peer, "file-a");
  assert("bound delivery clears awaiting", !box.settings.get(`fileAwaiting:${peer}`));
  assert(
    "UUID during post-delivery grace is dropped",
    bindMeshFileDeliveryReceipt({
      receiptId: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
      kind: "delivered",
      matchesOutboundWireId: false,
      awaitingWireId: null,
    }).action === "drop",
  );
}

{
  const box = memoryOutbound();
  box.settings.set(`fileAwaiting:${peer}`, "file-a");
  box.rows.set(`${peer}:file-a`, {
    id: `${peer}:file-a`,
    peer_id_hex: peer,
    wire_id: "file-a",
    kind: "file",
    direction: "out",
    body: "a.jpg",
    status: "sending",
    fail_reason: null,
    timestamp_ms: 1,
  });
  box.rows.set(`${peer}:file-b`, {
    id: `${peer}:file-b`,
    peer_id_hex: peer,
    wire_id: "file-b",
    kind: "file",
    direction: "out",
    body: "b.jpg",
    status: "pending",
    fail_reason: null,
    timestamp_ms: 2,
  });
  box.settings.set(`fileQueued:${peer}`, JSON.stringify(["file-b"]));
  await rebuildMeshFilePeer(box.ports, peer);
  assert("rebuild moves sending awaiting row to pending", box.rows.get(`${peer}:file-a`)?.status === "pending");
  assert("rebuild keeps awaiting key", box.settings.get(`fileAwaiting:${peer}`) === "file-a");
  assert("queued sibling stays queued", (await readMeshFileQueue(box.ports, peer)).includes("file-b"));
}

{
  const box = memoryOutbound();
  box.rows.set(`${peer}:file-a`, {
    id: `${peer}:file-a`,
    peer_id_hex: peer,
    wire_id: "file-a",
    kind: "file",
    direction: "out",
    body: "a.jpg",
    status: "sending",
    fail_reason: null,
    timestamp_ms: 1,
  });
  box.rows.set(`${peer}:file-b`, {
    id: `${peer}:file-b`,
    peer_id_hex: peer,
    wire_id: "file-b",
    kind: "file",
    direction: "out",
    body: "b.jpg",
    status: "pending",
    fail_reason: null,
    timestamp_ms: 2,
  });
  box.settings.set(`fileQueued:${peer}`, JSON.stringify(["file-b"]));
  await rebuildMeshFilePeer(box.ports, peer);
  assert("missing awaiting key recovers the single sending row", box.settings.get(`fileAwaiting:${peer}`) === "file-a");
}

{
  const box = memoryOutbound();
  box.settings.set(`fileAwaiting:${peer}`, "file-a");
  box.rows.set(`${peer}:file-a`, {
    id: `${peer}:file-a`,
    peer_id_hex: peer,
    wire_id: "file-a",
    kind: "file",
    direction: "out",
    body: "a.jpg",
    status: "failed",
    fail_reason: null,
    timestamp_ms: 1,
  });
  await rebuildMeshFilePeer(box.ports, peer);
  assert("rebuild clears awaiting key that names a failed row", !box.settings.get(`fileAwaiting:${peer}`));
}

{
  const box = memoryOutbound();
  box.rows.set(`${peer}:file-a`, {
    id: `${peer}:file-a`,
    peer_id_hex: peer,
    wire_id: "file-a",
    kind: "file",
    direction: "out",
    body: "a.jpg",
    status: "failed",
    fail_reason: "FRAGMENT_BUDGET",
    timestamp_ms: 1,
  });
  const refused = await retryFailedMeshFileQueued(box.ports, peer, "file-a");
  assert("tap retry refuses FRAGMENT_BUDGET", refused === "refused");
  box.rows.set(`${peer}:file-m`, {
    id: `${peer}:file-m`,
    peer_id_hex: peer,
    wire_id: "file-m",
    kind: "file",
    direction: "out",
    body: "m.jpg",
    status: "failed",
    fail_reason: null,
    timestamp_ms: 1,
  });
  const missing = await retryFailedMeshFileQueued(box.ports, peer, "file-m");
  assert("tap retry without media persists MISSING_MEDIA", missing === "missing" && box.rows.get(`${peer}:file-m`)?.fail_reason === "MISSING_MEDIA");
}

{
  const box = memoryOutbound();
  box.setReady(false);
  box.rows.set(`${peer}:file-q`, {
    id: `${peer}:file-q`,
    peer_id_hex: peer,
    wire_id: "file-q",
    kind: "file",
    direction: "out",
    body: "q.jpg",
    status: "pending",
    fail_reason: null,
    timestamp_ms: 1,
  });
  box.media.set(`${peer}:file-q`, { path: "/m/q.jpg", file_name: "q.jpg", mime: "image/jpeg", size: 10 });
  box.settings.set(`fileQueued:${peer}`, JSON.stringify(["file-q"]));
  await startQueuedHead(box.ports, peer);
  assert("no ready link leaves queued head pending", box.rows.get(`${peer}:file-q`)?.status === "pending" && box.sends.length === 0);
  box.setReady(true);
  await startQueuedHead(box.ports, peer);
  assert("same head starts after ready link returns", box.sends[0]?.wireId === "file-q" && box.sends[0]?.basicPeer === false);
}

{
  const box = memoryOutbound();
  box.setPlan(300);
  box.setCompressThrows(true);
  box.media.set(`${peer}:file-c`, { path: "/m/c.jpg", file_name: "c.jpg", mime: "image/jpeg", size: 4000 });
  box.rows.set(`${peer}:file-c`, {
    id: `${peer}:file-c`,
    peer_id_hex: peer,
    wire_id: "file-c",
    kind: "file",
    direction: "out",
    body: "c.jpg",
    status: "pending",
    fail_reason: null,
    timestamp_ms: 1,
  });
  tryTakeMeshFileSlot(peer);
  const outcome = await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: "file-c",
    media: { path: "/m/c.jpg", file_name: "c.jpg", mime: "image/jpeg", size: 4000 },
    alreadyQueued: true,
  });
  assert("compress throw is non-terminal", outcome === "deferred" && box.sends.length === 0);
  await releaseMeshFileSlot(peer);
}

{
  const box = memoryOutbound();
  box.setPlan(300);
  box.ports.compress = async () => ({ path: "/m/big.jpg", size: 5000, mime: "image/jpeg" });
  tryTakeMeshFileSlot(peer);
  await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: "file-over",
    media: { path: "/m/over.jpg", file_name: "over.jpg", mime: "image/jpeg", size: 4000 },
  });
  assert(
    "compress that cannot fit stores FRAGMENT_BUDGET and does not send",
    box.rows.get(`${peer}:file-over`)?.fail_reason === "FRAGMENT_BUDGET" && box.sends.length === 0,
  );
}

{
  const box = memoryOutbound();
  tryTakeMeshFileSlot(peer);
  await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: "file-pdf",
    media: { path: "/m/a.pdf", file_name: "a.pdf", mime: "application/pdf", size: 1_048_577 },
  });
  assert("PDF over 1 MiB stores FILE_CAP", box.rows.get(`${peer}:file-pdf`)?.fail_reason === "FILE_CAP");
}

{
  const box = memoryOutbound();
  box.settings.set(`fileAwaiting:${peer}`, "file-a");
  await deleteMeshFileMessageState(box.ports, peer, "file-a", true);
  assert("delete awaiting clears the key", !box.settings.get(`fileAwaiting:${peer}`));
  await deleteMeshFileThreadState(box.ports, peer, true);
  assert("thread delete clears queue key", !box.settings.get(`fileQueued:${peer}`));
}

{
  const box = memoryOutbound();
  box.rows.set(`${peer}:r1`, {
    id: `${peer}:r1`,
    peer_id_hex: peer,
    wire_id: "r1",
    kind: "file",
    direction: "out",
    body: "r1.jpg",
    status: "failed",
    fail_reason: null,
    timestamp_ms: 1,
  });
  box.rows.set(`${peer}:r2`, {
    id: `${peer}:r2`,
    peer_id_hex: peer,
    wire_id: "r2",
    kind: "file",
    direction: "out",
    body: "r2.jpg",
    status: "failed",
    fail_reason: null,
    timestamp_ms: 2,
  });
  box.media.set(`${peer}:r1`, { path: "/m/r1.jpg", file_name: "r1.jpg", mime: "image/jpeg", size: 10 });
  box.media.set(`${peer}:r2`, { path: "/m/r2.jpg", file_name: "r2.jpg", mime: "image/jpeg", size: 10 });
  box.settings.set(`fileGraceUntil:${peer}`, String(box.ports.now() + 10_000));
  await retryFailedMeshFileQueued(box.ports, peer, "r1");
  await retryFailedMeshFileQueued(box.ports, peer, "r2");
  await retryFailedMeshFileQueued(box.ports, peer, "r2");
  const queue = await readMeshFileQueue(box.ports, peer);
  assert("tap retry inserts at the front and double tap is once", queue[0] === "r2" && queue.filter((id) => id === "r2").length === 1);
  assert("tap retry during grace does not send", box.sends.length === 0);
}

{
  const box = memoryOutbound();
  const media = { path: "/m/a.jpg", file_name: "a.jpg", mime: "image/jpeg", size: 100 };
  tryTakeMeshFileSlot(peer);
  await startMeshFileSend(box.ports, { peerIdHex: peer, wireId: "file-a", media });
  await onMeshFileBoundDelivery(box.ports, peer, "file-a");
  await queueMeshFilePick(box.ports, { peerIdHex: peer, wireId: "file-b", media: { ...media, file_name: "b.jpg" } });
  await queueMeshFilePick(box.ports, { peerIdHex: peer, wireId: "file-c", media: { ...media, file_name: "c.jpg" } });
  box.setNow(box.ports.now() + 10_000);
  await startQueuedHead(box.ports, peer);
  assert("queued files start head first", box.sends.at(-1)?.wireId === "file-b" && !box.sends.some((row) => row.wireId === "file-c"));
  assert("second queued file stays queued", (await readMeshFileQueue(box.ports, peer))[0] === "file-c");
}

{
  const box = memoryOutbound();
  box.rows.set(`${peer}:file-a`, {
    id: `${peer}:file-a`,
    peer_id_hex: peer,
    wire_id: "file-a",
    kind: "file",
    direction: "out",
    body: "a.jpg",
    status: "failed",
    fail_reason: null,
    timestamp_ms: 1,
  });
  box.rows.set(`${peer}:file-b`, {
    id: `${peer}:file-b`,
    peer_id_hex: peer,
    wire_id: "file-b",
    kind: "file",
    direction: "out",
    body: "b.jpg",
    status: "pending",
    fail_reason: null,
    timestamp_ms: 2,
  });
  box.media.set(`${peer}:file-a`, { path: "/m/a.jpg", file_name: "a.jpg", mime: "image/jpeg", size: 10 });
  box.media.set(`${peer}:file-b`, { path: "/m/b.jpg", file_name: "b.jpg", mime: "image/jpeg", size: 10 });
  box.settings.set(`fileQueued:${peer}`, JSON.stringify(["file-b"]));
  box.settings.set(`fileGraceUntil:${peer}`, String(box.ports.now() + 10_000));
  box.retry.set(`${peer}:file-a`, { ...createMeshFileRetryRecord(), attempts: 6, exhausted: true });
  await retryFailedMeshFileQueued(box.ports, peer, "file-a");
  assert("tap retry during grace stays queued", box.sends.length === 0);
  box.setNow(box.ports.now() + 10_000);
  await startQueuedHead(box.ports, peer);
  assert(
    "grace deadline starts the tap-retried head",
    box.sends[0]?.wireId === "file-a" && box.sends[0]?.basicPeer === false && box.settings.get(`fileAwaiting:${peer}`) === "file-a",
  );
  assert("retried row is not exhausted", box.retry.get(`${peer}:file-a`)?.exhausted !== true);
  assert("queued sibling stays queued after retry start", (await readMeshFileQueue(box.ports, peer)).includes("file-b"));
}

{
  const box = memoryOutbound();
  box.ports.compress = async () => {
    box.setPlan(10);
    return { path: "/m/fit.jpg", size: 400, mime: "image/jpeg" };
  };
  const media = { path: "/m/big.jpg", file_name: "big.jpg", mime: "image/jpeg", size: 4000 };
  tryTakeMeshFileSlot(peer);
  await startMeshFileSend(box.ports, { peerIdHex: peer, wireId: "file-a", media: { ...media, path: "/m/a.jpg", file_name: "a.jpg", size: 10 } });
  await queueMeshFilePick(box.ports, { peerIdHex: peer, wireId: "file-big", media });
  await onMeshFileBoundDelivery(box.ports, peer, "file-a");
  box.setNow(box.ports.now() + 10_000);
  box.setPlan(300);
  await startQueuedHead(box.ports, peer);
  assert(
    "queued over-budget image stores compressed media and sends basicPeer false",
    box.media.get(`${peer}:file-big`)?.mime === "image/jpeg" &&
      box.media.get(`${peer}:file-big`)?.size !== 4000 &&
      box.media.get(`${peer}:file-big`)?.file_name === "big.jpg" &&
      box.sends.some((row) => row.wireId === "file-big" && row.basicPeer === false),
  );
}

{
  const box = memoryOutbound();
  tryTakeMeshFileSlot(peer);
  await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: "file-a",
    media: { path: "/m/a.jpg", file_name: "a.jpg", mime: "image/jpeg", size: 10 },
  });
  box.setPlan(300);
  box.ports.compress = async () => ({ path: "/m/still.jpg", size: 5000, mime: "image/jpeg" });
  await queueMeshFilePick(box.ports, {
    peerIdHex: peer,
    wireId: "file-bad",
    media: { path: "/m/bad.jpg", file_name: "bad.jpg", mime: "image/jpeg", size: 4000 },
  });
  await queueMeshFilePick(box.ports, {
    peerIdHex: peer,
    wireId: "file-next",
    media: { path: "/m/next.jpg", file_name: "next.jpg", mime: "image/jpeg", size: 10 },
  });
  await onMeshFileBoundDelivery(box.ports, peer, "file-a");
  box.setNow(box.ports.now() + 10_000);
  await startQueuedHead(box.ports, peer);
  assert(
    "queued image that cannot compress fails FRAGMENT_BUDGET and leaves the queue",
    box.rows.get(`${peer}:file-bad`)?.fail_reason === "FRAGMENT_BUDGET" &&
      !(await readMeshFileQueue(box.ports, peer)).includes("file-bad") &&
      !box.sends.some((row) => row.wireId === "file-bad"),
  );
  box.setNow(box.ports.now() + 10_000);
  box.setPlan(10);
  await startQueuedHead(box.ports, peer);
  assert("sibling starts after the budget refuse grace", box.sends.some((row) => row.wireId === "file-next"));
}

{
  const box = memoryOutbound();
  box.setPlan(300);
  tryTakeMeshFileSlot(peer);
  await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: "file-pdf2",
    media: { path: "/m/b.pdf", file_name: "b.pdf", mime: "application/pdf", size: 200_000 },
  });
  assert("PDF under 1 MiB and over 248 stores FRAGMENT_BUDGET", box.rows.get(`${peer}:file-pdf2`)?.fail_reason === "FRAGMENT_BUDGET");
  const refused = await retryFailedMeshFileQueued(box.ports, peer, "file-pdf2");
  assert("tap retry refuses FILE_CAP and FRAGMENT_BUDGET and MISSING_MEDIA", refused === "refused");
}

{
  const box = memoryOutbound();
  box.rows.set(`${peer}:file-cap`, {
    id: `${peer}:file-cap`,
    peer_id_hex: peer,
    wire_id: "file-cap",
    kind: "file",
    direction: "out",
    body: "a.pdf",
    status: "failed",
    fail_reason: "FILE_CAP",
    timestamp_ms: 1,
  });
  box.rows.set(`${peer}:file-miss`, {
    id: `${peer}:file-miss`,
    peer_id_hex: peer,
    wire_id: "file-miss",
    kind: "file",
    direction: "out",
    body: "m.jpg",
    status: "failed",
    fail_reason: "MISSING_MEDIA",
    timestamp_ms: 1,
  });
  assert("tap retry refuses FILE_CAP", (await retryFailedMeshFileQueued(box.ports, peer, "file-cap")) === "refused");
  assert("tap retry refuses MISSING_MEDIA", (await retryFailedMeshFileQueued(box.ports, peer, "file-miss")) === "refused");
}

{
  const box = memoryOutbound();
  box.settings.set(`fileAwaiting:${peer}`, "file-a");
  box.rows.set(`${peer}:file-a`, {
    id: `${peer}:file-a`,
    peer_id_hex: peer,
    wire_id: "file-a",
    kind: "file",
    direction: "out",
    body: "a.jpg",
    status: "sent",
    fail_reason: null,
    timestamp_ms: 1,
  });
  await deleteMeshFileMessageState(box.ports, peer, "file-a", true);
  assert("deleted awaiting file does not stay a bind target", !box.settings.get(`fileAwaiting:${peer}`));
  assert(
    "UUID does not bind to a deleted wire id",
    bindMeshFileDeliveryReceipt({
      receiptId: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
      kind: "delivered",
      matchesOutboundWireId: false,
      awaitingWireId: box.settings.get(`fileAwaiting:${peer}`) ?? null,
    }).action === "drop",
  );
}

{
  const box = memoryOutbound();
  box.settings.set(`fileAwaiting:${peer}`, "file-a");
  box.rows.set(`${peer}:file-a`, {
    id: `${peer}:file-a`,
    peer_id_hex: peer,
    wire_id: "file-a",
    kind: "file",
    direction: "out",
    body: "a.jpg",
    status: "sent",
    fail_reason: null,
    timestamp_ms: 1,
  });
  box.rows.set(`${peer}:file-b`, {
    id: `${peer}:file-b`,
    peer_id_hex: peer,
    wire_id: "file-b",
    kind: "file",
    direction: "out",
    body: "b.jpg",
    status: "pending",
    fail_reason: null,
    timestamp_ms: 2,
  });
  box.media.set(`${peer}:file-b`, { path: "/m/b.jpg", file_name: "b.jpg", mime: "image/jpeg", size: 10 });
  const { meshFileThreadSentUnbound, deleteMeshFileThreadState } = await import("../src/mesh/meshFileOutbound");
  const sentUnbound = await meshFileThreadSentUnbound(box.ports, peer);
  await deleteMeshFileThreadState(box.ports, peer, sentUnbound);
  assert("thread delete of a sent unbound file starts grace", sentUnbound && Boolean(box.settings.get(`fileGraceUntil:${peer}`)));
  await startQueuedHead(box.ports, peer);
  assert("next file waits for thread-delete grace", box.sends.length === 0);
  assert(
    "UUID during thread-delete grace does not mark delivered",
    bindMeshFileDeliveryReceipt({
      receiptId: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
      kind: "delivered",
      matchesOutboundWireId: false,
      awaitingWireId: null,
    }).action === "drop",
  );
}

{
  const box = memoryOutbound();
  box.rows.set(`${peer}:gone`, {
    id: `${peer}:gone`,
    peer_id_hex: peer,
    wire_id: "gone",
    kind: "file",
    direction: "out",
    body: "gone.jpg",
    status: "failed",
    fail_reason: "FRAGMENT_BUDGET",
    timestamp_ms: 1,
  });
  box.rows.set(`${peer}:live`, {
    id: `${peer}:live`,
    peer_id_hex: peer,
    wire_id: "live",
    kind: "file",
    direction: "out",
    body: "live.jpg",
    status: "pending",
    fail_reason: null,
    timestamp_ms: 2,
  });
  box.media.set(`${peer}:live`, { path: "/m/live.jpg", file_name: "live.jpg", mime: "image/jpeg", size: 10 });
  box.settings.set(`fileQueued:${peer}`, JSON.stringify(["gone", "live"]));
  await rebuildMeshFilePeer(box.ports, peer);
  assert("rebuild drops a terminal queue head", (await readMeshFileQueue(box.ports, peer))[0] === "live");
}

{
  const box = memoryOutbound();
  box.settings.set(`fileAwaiting:${peer}`, "file-a");
  box.rows.set(`${peer}:file-a`, {
    id: `${peer}:file-a`,
    peer_id_hex: peer,
    wire_id: "file-a",
    kind: "file",
    direction: "out",
    body: "a.jpg",
    status: "sent",
    fail_reason: null,
    timestamp_ms: 1,
  });
  box.rows.set(`${peer}:file-b`, {
    id: `${peer}:file-b`,
    peer_id_hex: peer,
    wire_id: "file-b",
    kind: "file",
    direction: "out",
    body: "b.jpg",
    status: "pending",
    fail_reason: null,
    timestamp_ms: 2,
  });
  const mem = memoryInbound();
  mem.settings.set(`fileAwaiting:${peer}`, "file-a");
  mem.rows.set(`${peer}:file-a`, {
    id: `${peer}:file-a`,
    peer,
    wire: "file-a",
    kind: "file",
    body: "a.jpg",
    status: "sent",
    fail_reason: null,
    direction: "out",
  });
  mem.rows.set(`${peer}:file-b`, {
    id: `${peer}:file-b`,
    peer,
    wire: "file-b",
    kind: "file",
    body: "b.jpg",
    status: "pending",
    fail_reason: null,
    direction: "out",
  });
  await applyMeshDmReceipt(
    { peerIdHex: peer, messageId: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE", kind: "delivered" },
    mem.store,
  );
  assert("restart UUID binds only the awaiting row", mem.receipts.some((row) => row.id === "file-a"));
  assert("queued sibling is not the UUID bind target", !mem.receipts.some((row) => row.id === "file-b"));
}

{
  const box = memoryOutbound();
  box.setReady(false);
  tryTakeMeshFileSlot(peer);
  const outcome = await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: "file-wait",
    media: { path: "/m/w.jpg", file_name: "w.jpg", mime: "image/jpeg", size: 10 },
  });
  assert(
    "first pick with no ready link stays pending and queued",
    outcome === "deferred" &&
      box.rows.get(`${peer}:file-wait`)?.status === "pending" &&
      (await readMeshFileQueue(box.ports, peer))[0] === "file-wait" &&
      box.sends.length === 0,
  );
}

{
  const box = memoryOutbound();
  assert("overlapping pick cannot take a held slot", tryTakeMeshFileSlot(peer) && !tryTakeMeshFileSlot(peer));
  await queueMeshFilePick(box.ports, {
    peerIdHex: peer,
    wireId: "file-second",
    media: { path: "/m/s.jpg", file_name: "s.jpg", mime: "image/jpeg", size: 10 },
  });
  assert(
    "second pick stays pending with stored media and does not send",
    box.rows.get(`${peer}:file-second`)?.status === "pending" &&
      box.media.get(`${peer}:file-second`)?.path === "/m/s.jpg" &&
      box.sends.length === 0,
  );
  await releaseMeshFileSlot(peer);
}

{
  const mem = memoryInbound();
  mem.settings.set(`fileAwaiting:${peer}`, "file-a");
  mem.rows.set(`${peer}:file-a`, {
    id: `${peer}:file-a`,
    peer,
    wire: "file-a",
    kind: "file",
    body: "a.jpg",
    status: "failed",
    fail_reason: null,
    direction: "out",
  });
  await applyMeshDmReceipt(
    { peerIdHex: peer, messageId: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE", kind: "delivered" },
    mem.store,
  );
  assert(
    "UUID against a failed awaiting key stores no delivered receipt",
    !mem.receipts.some((row) => row.id === "file-a" && row.kind === "delivered"),
  );
}

{
  const mem = memoryInbound();
  mem.settings.set(`fileAwaiting:${peer}`, "file-gone");
  await applyMeshDmReceipt(
    { peerIdHex: peer, messageId: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE", kind: "delivered" },
    mem.store,
  );
  assert(
    "UUID against a missing awaiting row stores no delivered receipt",
    mem.receipts.length === 0,
  );
}

{
  const mem = memoryInbound();
  mem.settings.set(`fileAwaiting:${peer}`, "file-q");
  mem.settings.set(`fileQueued:${peer}`, JSON.stringify(["file-q"]));
  mem.rows.set(`${peer}:file-q`, {
    id: `${peer}:file-q`,
    peer,
    wire: "file-q",
    kind: "file",
    body: "q.jpg",
    status: "pending",
    fail_reason: null,
    direction: "out",
  });
  await applyMeshDmReceipt(
    { peerIdHex: peer, messageId: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE", kind: "delivered" },
    mem.store,
  );
  assert(
    "UUID against a queued awaiting key stores no delivered receipt",
    !mem.receipts.some((row) => row.id === "file-q"),
  );
}

{
  const box = memoryOutbound();
  let sendAttempts = 0;
  box.ports.sendPrivateFile = async () => {
    sendAttempts += 1;
    throw new Error("send");
  };
  box.rows.set(`${peer}:file-q`, {
    id: `${peer}:file-q`,
    peer_id_hex: peer,
    wire_id: "file-q",
    kind: "file",
    direction: "out",
    body: "q.jpg",
    status: "pending",
    fail_reason: null,
    timestamp_ms: 1,
  });
  box.media.set(`${peer}:file-q`, { path: "/m/q.jpg", file_name: "q.jpg", mime: "image/jpeg", size: 10 });
  box.settings.set(`fileQueued:${peer}`, JSON.stringify(["file-q"]));
  await startQueuedHead(box.ports, peer);
  assert(
    "queued send throw after awaiting persist keeps the slot",
    box.settings.get(`fileAwaiting:${peer}`) === "file-q" && meshFileSlotHeld(peer),
  );
  assert(
    "queued send throw leaves the awaiting row recoverable",
    box.rows.get(`${peer}:file-q`)?.status === "pending",
  );
  const thrown = box.retry.get(`${peer}:file-q`);
  const anyInFlight = [...box.retry.values()].some((record) => record.inFlight);
  assert(
    "queued send throw clears the production retry in-flight bit",
    thrown != null &&
      thrown.inFlight === false &&
      !anyInFlight &&
      meshFileRetryCanStart(thrown, box.ports.now(), true).ok,
  );
  assert(
    "queued send throw does not send the awaiting row a second time",
    sendAttempts === 1,
  );
  box.ports.sendPrivateFile = async (input) => {
    sendAttempts += 1;
    box.sends.push({ wireId: input.messageId, basicPeer: input.basicPeer });
    return { transferId: `t-${input.messageId}` };
  };
  if (thrown && meshFileRetryCanStart(thrown, box.ports.now(), true).ok && !anyInFlight) {
    box.retry.set(`${peer}:file-q`, meshFileRetryBegin(thrown, box.ports.now()));
    await box.ports.sendPrivateFile({
      peerIdHex: peer,
      messageId: "file-q",
      path: "/m/q.jpg",
      fileName: "q.jpg",
      mime: "image/jpeg",
      plaintextConsent: false,
      basicPeer: false,
    });
  }
  const resumed = box.retry.get(`${peer}:file-q`);
  assert(
    "flush can resume the thrown awaiting row once",
    sendAttempts === 2 && resumed?.inFlight === true,
  );
  assert(
    "resumed send stays in flight so flush cannot start it again",
    resumed != null && meshFileRetryCanStart(resumed, box.ports.now(), true).ok === false,
  );
}

{
  const box = memoryOutbound();
  tryTakeMeshFileSlot(peer);
  await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: "file-live",
    media: { path: "/m/live.jpg", file_name: "live.jpg", mime: "image/jpeg", size: 10 },
  });
  const live = box.retry.get(`${peer}:file-live`);
  assert(
    "successful send stays in flight so a second send cannot start",
    live?.inFlight === true && meshFileRetryCanStart(live, box.ports.now(), true).ok === false,
  );
}

{
  const box = memoryOutbound();
  box.settings.set(`fileAwaiting:${peer}`, "file-a");
  box.rows.set(`${peer}:file-a`, {
    id: `${peer}:file-a`,
    peer_id_hex: peer,
    wire_id: "file-a",
    kind: "file",
    direction: "out",
    body: "a.jpg",
    status: "pending",
    fail_reason: null,
    timestamp_ms: 1,
  });
  box.media.set(`${peer}:file-a`, { path: "/m/a.jpg", file_name: "a.jpg", mime: "image/jpeg", size: 10 });
  const outcome = await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: "file-b",
    media: { path: "/m/b.jpg", file_name: "b.jpg", mime: "image/jpeg", size: 10 },
  });
  assert(
    "restart pick does not overwrite a persisted awaiting row",
    outcome === "queued" &&
      box.sends.length === 0 &&
      box.settings.get(`fileAwaiting:${peer}`) === "file-a" &&
      (await readMeshFileQueue(box.ports, peer)).includes("file-b"),
  );
}

{
  const box = memoryOutbound();
  box.settings.set(`fileAwaiting:${peer}`, "file-a");
  box.rows.set(`${peer}:file-a`, {
    id: `${peer}:file-a`,
    peer_id_hex: peer,
    wire_id: "file-a",
    kind: "file",
    direction: "out",
    body: "a.jpg",
    status: "failed",
    fail_reason: null,
    timestamp_ms: 1,
  });
  await rebuildMeshFilePeer(box.ports, peer);
  assert("rebuild clears a failed-only stale awaiting key", !box.settings.get(`fileAwaiting:${peer}`));
}

{
  const box = memoryOutbound();
  tryTakeMeshFileSlot(peer);
  const outcome = await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: "file-2m",
    media: { path: "/m/gallery.jpg", file_name: "gallery.jpg", mime: "image/jpeg", size: 2_000_000 },
  });
  assert(
    "image over 1 MiB compresses and sends",
    outcome === "sent" &&
      box.compressCalls.length > 0 &&
      box.sends.some((row) => row.wireId === "file-2m" && row.basicPeer === false) &&
      (box.media.get(`${peer}:file-2m`)?.size ?? 0) < 2_000_000,
  );
}

{
  const box = memoryOutbound();
  box.ports.compress = async (path, maxBytes) => {
    box.compressCalls.push({ path, maxBytes });
    return { path: "/m/still-big.jpg", size: 2_000_000, mime: "image/jpeg" };
  };
  box.ports.copyCompressed = async (input) => ({
    path: input.sourcePath,
    file_name: input.fileName,
    mime: "image/jpeg",
    size: 2_000_000,
  });
  tryTakeMeshFileSlot(peer);
  const outcome = await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: "file-2m-fit",
    media: { path: "/m/gallery.jpg", file_name: "gallery.jpg", mime: "image/jpeg", size: 2_000_000 },
  });
  assert(
    "image over 1 MiB that cannot compress to fit is refused",
    outcome === "failed" &&
      box.compressCalls.length > 0 &&
      box.rows.get(`${peer}:file-2m-fit`)?.fail_reason === "FRAGMENT_BUDGET" &&
      box.sends.length === 0,
  );
}

{
  const box = memoryOutbound();
  tryTakeMeshFileSlot(peer);
  const outcome = await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: "file-bin",
    media: { path: "/m/a.bin", file_name: "a.bin", mime: "application/octet-stream", size: 2_000_000 },
  });
  assert(
    "non-image over 1 MiB is refused and does not stay deferred",
    outcome === "failed" &&
      box.rows.get(`${peer}:file-bin`)?.status === "failed" &&
      box.rows.get(`${peer}:file-bin`)?.fail_reason === "FILE_CAP" &&
      box.sends.length === 0,
  );
}

{
  const box = memoryOutbound();
  tryTakeMeshFileSlot(peer);
  await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: "file-early",
    media: { path: "/m/early.jpg", file_name: "early.jpg", mime: "image/jpeg", size: 10 },
  });
  const transfers = new Map<string, { peerIdHex: string; messageId: string }>();
  const applied = await settleMeshFileTransferEvent(
    {
      transferId: "t-early",
      peerIdHex: peer,
      messageId: "file-early",
      status: "failed",
      reason: "FRAGMENT_BUDGET",
    },
    transfers,
    box.retry,
    (id) => box.retry.get(id) ?? createMeshFileRetryRecord(),
    box.ports,
    box.ports.now(),
    0,
  );
  noteMeshFileTransferId(
    transfers,
    box.retry,
    "t-early",
    peer,
    "file-early",
    (id) => box.retry.get(id) ?? createMeshFileRetryRecord(),
  );
  assert(
    "early FRAGMENT_BUDGET transfer event fails the row and releases the slot",
    applied.kind === "failed" &&
      box.rows.get(`${peer}:file-early`)?.status === "failed" &&
      box.rows.get(`${peer}:file-early`)?.fail_reason === "FRAGMENT_BUDGET" &&
      !box.settings.get(`fileAwaiting:${peer}`) &&
      !meshFileSlotHeld(peer),
  );
}

{
  const box = memoryOutbound();
  box.ports.sendPrivateFile = async (input) => {
    box.sends.push({ wireId: input.messageId, basicPeer: input.basicPeer });
    const transfers = new Map<string, { peerIdHex: string; messageId: string }>();
    await settleMeshFileTransferEvent(
      {
        transferId: `t-${input.messageId}`,
        peerIdHex: input.peerIdHex,
        messageId: input.messageId,
        status: "failed",
        reason: "FRAGMENT_BUDGET",
      },
      transfers,
      box.retry,
      (id) => box.retry.get(id) ?? createMeshFileRetryRecord(),
      box.ports,
      box.ports.now(),
      0,
    );
    return { transferId: `t-${input.messageId}` };
  };
  tryTakeMeshFileSlot(peer);
  const outcome = await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: "file-alert",
    media: { path: "/m/alert.jpg", file_name: "alert.jpg", mime: "image/jpeg", size: 10 },
  });
  assert(
    "immediate FRAGMENT_BUDGET refuse returns failed so the pick alert can show",
    outcome === "failed" &&
      box.rows.get(`${peer}:file-alert`)?.status === "failed" &&
      box.rows.get(`${peer}:file-alert`)?.fail_reason === "FRAGMENT_BUDGET",
  );
}

{
  const box = memoryOutbound();
  box.ports.sendPrivateFile = async (input) => {
    box.sends.push({ wireId: input.messageId, basicPeer: input.basicPeer });
    const transfers = new Map<string, { peerIdHex: string; messageId: string }>();
    await settleMeshFileTransferEvent(
      {
        transferId: `t-${input.messageId}`,
        peerIdHex: input.peerIdHex,
        messageId: input.messageId,
        status: "failed",
        reason: "FRAGMENT_BUDGET",
      },
      transfers,
      box.retry,
      (id) => box.retry.get(id) ?? createMeshFileRetryRecord(),
      box.ports,
      box.ports.now(),
      0,
    );
    throw new Error("send rejected after terminal settle");
  };
  tryTakeMeshFileSlot(peer);
  const outcome = await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: "file-throw",
    media: { path: "/m/throw.jpg", file_name: "throw.jpg", mime: "image/jpeg", size: 10 },
  });
  assert(
    "send throw after terminal settle leaves the row failed",
    outcome === "failed" &&
      box.rows.get(`${peer}:file-throw`)?.status === "failed" &&
      box.rows.get(`${peer}:file-throw`)?.fail_reason === "FRAGMENT_BUDGET" &&
      !box.settings.get(`fileAwaiting:${peer}`),
  );
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

{
  const box = memoryOutbound();
  const wireId = "file-race-throw";
  const id = `${peer}:${wireId}`;
  const failedHeld = deferred();
  const releaseFailed = deferred();
  const releasePending = deferred();
  let nativeDone = false;
  const originalUpdate = box.ports.updateRow;
  box.ports.updateRow = async (rowId, patch) => {
    if (rowId === id && patch.status === "failed" && patch.fail_reason === "FRAGMENT_BUDGET") {
      failedHeld.resolve();
      await releaseFailed.promise;
    }
    if (nativeDone && rowId === id && patch.status === "pending") {
      await releasePending.promise;
    }
    await originalUpdate(rowId, patch);
  };
  let settleP: Promise<unknown> | undefined;
  box.ports.sendPrivateFile = async (input) => {
    box.sends.push({ wireId: input.messageId, basicPeer: input.basicPeer });
    const transfers = new Map<string, { peerIdHex: string; messageId: string }>();
    settleP = settleMeshFileTransferEvent(
      {
        transferId: `t-${input.messageId}`,
        peerIdHex: input.peerIdHex,
        messageId: input.messageId,
        status: "failed",
        reason: "FRAGMENT_BUDGET",
      },
      transfers,
      box.retry,
      (rowId) => box.retry.get(rowId) ?? createMeshFileRetryRecord(),
      box.ports,
      box.ports.now(),
      0,
    );
    await failedHeld.promise;
    nativeDone = true;
    throw new Error("send rejected while terminal settle in progress");
  };
  tryTakeMeshFileSlot(peer);
  const outcomeP = startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId,
    media: { path: "/m/race-throw.jpg", file_name: "race-throw.jpg", mime: "image/jpeg", size: 10 },
  });
  await failedHeld.promise;
  await new Promise((resolve) => setImmediate(resolve));
  releaseFailed.resolve();
  await settleP;
  releasePending.resolve();
  const outcome = await outcomeP;
  assert(
    "send throw while terminal settle is in progress leaves the row failed",
    outcome === "failed" &&
      box.rows.get(id)?.status === "failed" &&
      box.rows.get(id)?.fail_reason === "FRAGMENT_BUDGET" &&
      !box.settings.get(`fileAwaiting:${peer}`),
  );
}

{
  const box = memoryOutbound();
  const wireId = "file-race-resolve";
  const id = `${peer}:${wireId}`;
  const failedHeld = deferred();
  const releaseFailed = deferred();
  const originalUpdate = box.ports.updateRow;
  box.ports.updateRow = async (rowId, patch) => {
    if (rowId === id && patch.status === "failed" && patch.fail_reason === "FRAGMENT_BUDGET") {
      failedHeld.resolve();
      await releaseFailed.promise;
    }
    await originalUpdate(rowId, patch);
  };
  let settleP: Promise<unknown> | undefined;
  box.ports.sendPrivateFile = async (input) => {
    box.sends.push({ wireId: input.messageId, basicPeer: input.basicPeer });
    const transfers = new Map<string, { peerIdHex: string; messageId: string }>();
    settleP = settleMeshFileTransferEvent(
      {
        transferId: `t-${input.messageId}`,
        peerIdHex: input.peerIdHex,
        messageId: input.messageId,
        status: "failed",
        reason: "FRAGMENT_BUDGET",
      },
      transfers,
      box.retry,
      (rowId) => box.retry.get(rowId) ?? createMeshFileRetryRecord(),
      box.ports,
      box.ports.now(),
      0,
    );
    await failedHeld.promise;
    return { transferId: `t-${input.messageId}` };
  };
  tryTakeMeshFileSlot(peer);
  const outcomeP = startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId,
    media: { path: "/m/race-resolve.jpg", file_name: "race-resolve.jpg", mime: "image/jpeg", size: 10 },
  });
  await failedHeld.promise;
  await new Promise((resolve) => setImmediate(resolve));
  releaseFailed.resolve();
  await settleP;
  const outcome = await outcomeP;
  assert(
    "send resolve while terminal settle is in progress returns failed",
    outcome === "failed" &&
      box.rows.get(id)?.status === "failed" &&
      box.rows.get(id)?.fail_reason === "FRAGMENT_BUDGET" &&
      !box.settings.get(`fileAwaiting:${peer}`),
  );
}

{
  const box = memoryOutbound();
  const wireId = "file-flush-race";
  const id = `${peer}:${wireId}`;
  const failedHeld = deferred();
  const releaseFailed = deferred();
  const releasePending = deferred();
  let nativeDone = false;
  const originalUpdate = box.ports.updateRow;
  box.ports.updateRow = async (rowId, patch) => {
    if (rowId === id && patch.status === "failed" && patch.fail_reason === "FRAGMENT_BUDGET") {
      failedHeld.resolve();
      await releaseFailed.promise;
    }
    if (nativeDone && rowId === id && patch.status === "pending") {
      await releasePending.promise;
    }
    await originalUpdate(rowId, patch);
  };
  tryTakeMeshFileSlot(peer);
  await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId,
    media: { path: "/m/flush-race.jpg", file_name: "flush-race.jpg", mime: "image/jpeg", size: 10 },
  });
  let settleP: Promise<unknown> | undefined;
  const sendP = sendMeshFlushPrivateFile(
    async (peerIdHex, messageId) => {
      const transfers = new Map<string, { peerIdHex: string; messageId: string }>();
      settleP = settleMeshFileTransferEvent(
        {
          transferId: `t-${messageId}`,
          peerIdHex,
          messageId,
          status: "failed",
          reason: "FRAGMENT_BUDGET",
        },
        transfers,
        box.retry,
        (rowId) => box.retry.get(rowId) ?? createMeshFileRetryRecord(),
        box.ports,
        box.ports.now(),
        0,
      );
      await failedHeld.promise;
      nativeDone = true;
      throw new Error("flush send rejected while terminal settle in progress");
    },
    {
      peerIdHex: peer,
      messageId: wireId,
      path: "/m/flush-race.jpg",
      fileName: "flush-race.jpg",
      mime: "image/jpeg",
      plaintextConsent: false,
    },
  );
  const handleFlushFailure = (
    meshFileFlushSend as {
      handleMeshFlushFileSendFailure?: (
        ports: typeof box.ports,
        input: {
          peerIdHex: string;
          wireId: string;
          error: unknown;
          noteSendFailed: () => boolean;
        },
      ) => Promise<void>;
    }
  ).handleMeshFlushFileSendFailure;
  const flushP = sendP.then(
    () => undefined,
    async (error) => {
      if (typeof handleFlushFailure !== "function") {
        // Old heads have no flush helper. Reproduce the runtime catch write so
        // this assertion fails instead of throwing.
        await box.ports.updateRow(id, { status: "pending" });
        return;
      }
      await handleFlushFailure(box.ports, {
        peerIdHex: peer,
        wireId,
        error,
        noteSendFailed: () => false,
      });
    },
  );
  await failedHeld.promise;
  await new Promise((resolve) => setImmediate(resolve));
  releaseFailed.resolve();
  await settleP;
  releasePending.resolve();
  await flushP;
  assert(
    "flush catch during a held terminal settle leaves the row failed",
    box.rows.get(id)?.status === "failed" &&
      box.rows.get(id)?.fail_reason === "FRAGMENT_BUDGET" &&
      !box.settings.get(`fileAwaiting:${peer}`),
  );
}

{
  const box = memoryOutbound();
  const wireA = "file-slot-a";
  const wireB = "file-slot-b";
  const idA = `${peer}:${wireA}`;
  const failedHeld = deferred();
  const releaseFailed = deferred();
  const originalUpdate = box.ports.updateRow;
  box.ports.updateRow = async (rowId, patch) => {
    if (rowId === idA && patch.status === "failed" && patch.fail_reason === "FRAGMENT_BUDGET") {
      failedHeld.resolve();
      await releaseFailed.promise;
    }
    await originalUpdate(rowId, patch);
  };
  box.ports.sendPrivateFile = async (input) => {
    box.sends.push({ wireId: input.messageId, basicPeer: input.basicPeer });
    if (input.messageId === wireA) {
      const transfers = new Map<string, { peerIdHex: string; messageId: string }>();
      void settleMeshFileTransferEvent(
        {
          transferId: `t-${input.messageId}`,
          peerIdHex: input.peerIdHex,
          messageId: input.messageId,
          status: "failed",
          reason: "FRAGMENT_BUDGET",
        },
        transfers,
        box.retry,
        (rowId) => box.retry.get(rowId) ?? createMeshFileRetryRecord(),
        box.ports,
        box.ports.now(),
        0,
      );
      await failedHeld.promise;
    }
    return { transferId: `t-${input.messageId}` };
  };
  tryTakeMeshFileSlot(peer);
  const sendA = startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: wireA,
    media: { path: "/m/slot-a.jpg", file_name: "slot-a.jpg", mime: "image/jpeg", size: 10 },
  });
  await failedHeld.promise;
  const finishedA = await Promise.race([
    sendA.then((outcome) => outcome),
    new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 3500)),
  ]);
  if (finishedA !== "waiting") {
    tryTakeMeshFileSlot(peer);
    const sendB = startMeshFileSend(box.ports, {
      peerIdHex: peer,
      wireId: wireB,
      media: { path: "/m/slot-b.jpg", file_name: "slot-b.jpg", mime: "image/jpeg", size: 10 },
    });
    await sendB;
    const retryA = retryFailedMeshFileQueued(box.ports, peer, wireA);
    await Promise.race([
      retryA,
      new Promise((resolve) => setTimeout(resolve, 3500)),
    ]);
    assert(
      "settle of one file does not release another file slot",
      meshFileSlotHeld(peer) &&
        box.settings.get(`fileAwaiting:${peer}`) === wireB &&
        box.rows.get(`${peer}:${wireB}`)?.status === "sending",
    );
    releaseFailed.resolve();
    await retryA;
  } else {
    assert(
      "settle of one file does not release another file slot",
      meshFileSlotHeld(peer) && box.settings.get(`fileAwaiting:${peer}`) === wireA,
    );
    releaseFailed.resolve();
    await sendA;
  }
}

{
  const box = memoryOutbound();
  const wireHeld = "file-slot-held";
  tryTakeMeshFileSlot(peer);
  await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: wireHeld,
    media: { path: "/m/slot-held.jpg", file_name: "slot-held.jpg", mime: "image/jpeg", size: 10 },
  });
  await releaseMeshFileSlot(peer, box.ports, "file-other");
  await onMeshFileTerminalUnbound(box.ports, peer, "file-other");
  assert(
    "slot release for a different file keeps the awaiting slot",
    meshFileSlotHeld(peer) && box.settings.get(`fileAwaiting:${peer}`) === wireHeld,
  );
}

{
  const box = memoryOutbound();
  tryTakeMeshFileSlot(peer);
  await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: "file-drop",
    media: { path: "/m/drop.jpg", file_name: "drop.jpg", mime: "image/jpeg", size: 10 },
  });
  box.retry.set(`${peer}:file-drop`, {
    ...createMeshFileRetryRecord(),
    attempts: 6,
    inFlight: true,
    startedAt: box.ports.now(),
    transferId: "t-drop",
  });
  const dropped = await settleMeshFileSessionDrop(peer, box.retry, box.ports, box.ports.now(), 0);
  assert(
    "session-drop retry exhaustion clears awaiting and releases the slot",
    dropped.some((row) => row.messageId === "file-drop" && row.exhausted) &&
      box.rows.get(`${peer}:file-drop`)?.status === "failed" &&
      !box.settings.get(`fileAwaiting:${peer}`) &&
      !meshFileSlotHeld(peer),
  );
}

assert(
  "production classify keeps every peer non-Basic",
  classifyMeshFilePeer(peer) === "non_basic",
);
assert(
  "nickname migration is behavioral",
  migrateExactMeshNickname("mesh-abcd") === "mesh_abcd" && defaultMeshNickname("mesh-abcd", "", "abcd1234") === "mesh_abcd",
);
{
  const box = memoryOutbound();
  box.setReady(false);
  tryTakeMeshFileSlot(peer);
  const outcome = await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: "file-ready",
    media: { path: "/m/ready.jpg", file_name: "ready.jpg", mime: "image/jpeg", size: 10 },
  });
  assert("no ready link defers the production send path", outcome === "deferred" && box.sends.length === 0);
}
assert(
  "autocomplete drops blocked nicknames behaviorally",
  meshMentionCandidates("bl", ["blockednick", "blue"], { blocked: new Set(["blockednick"]) }).join(",") === "blue",
);
{
  const box = memoryOutbound();
  box.settings.set(`fileAwaiting:${peer}`, "file-a");
  tryTakeMeshFileSlot(peer);
  const outcome = await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: "file-b",
    media: { path: "/m/b.jpg", file_name: "b.jpg", mime: "image/jpeg", size: 10 },
  });
  assert(
    "new pick queues while a persisted awaiting row exists",
    outcome === "queued" && box.sends.length === 0 && box.settings.get(`fileAwaiting:${peer}`) === "file-a",
  );
}

// meshDmRuntime imports react-native, so node cannot start the runtime listener itself.
const runtimeSrc = readFileSync(join(repoRoot, "app/src/mesh/meshDmRuntime.ts"), "utf8");
const startAt = runtimeSrc.indexOf("export function startMeshDmRuntime");
const startSrc = startAt >= 0 ? runtimeSrc.slice(startAt) : "";
assert(
  "mesh start rebuilds file keys before receipt bind",
  startSrc.indexOf("rebuildMeshFilePeersOnStart") >= 0 &&
    startSrc.indexOf("rebuildMeshFilePeersOnStart") < startSrc.indexOf("BasicBitchatMesh_onReceipt"),
);
{
  let basicPeer: boolean | null = null;
  await sendMeshFlushPrivateFile(
    async (_peer, _id, _path, _name, _mime, _consent, flag) => {
      basicPeer = flag;
      return { transferId: "t-flush" };
    },
    {
      peerIdHex: peer,
      messageId: "file-flush",
      path: "/m/flush.jpg",
      fileName: "flush.jpg",
      mime: "image/jpeg",
      plaintextConsent: false,
    },
  );
  assert("flush sendPrivateFile passes basicPeer false", basicPeer === false);
}
{
  let opened = 0;
  setMeshPublicChatOpenHandler(() => {
    opened += 1;
  });
  await consumePendingMeshPublicChat(async () => true);
  meshPublicChatOnAppState("background", () => {
    opened += 10;
  });
  meshPublicChatOnAppState("active", () => {
    opened += 1;
  });
  setMeshPublicChatOpenHandler(null);
  assert("public chat open runs from a pending native flag and from foreground resume", opened === 2);
}
{
  const box = memoryOutbound();
  tryTakeMeshFileSlot(peer);
  await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: "file-bind",
    media: { path: "/m/bind.jpg", file_name: "bind.jpg", mime: "image/jpeg", size: 10 },
  });
  const listeners = new Map<string, (ev?: unknown) => void>();
  const transfers = new Map<string, { peerIdHex: string; messageId: string }>();
  let pending = Promise.resolve();
  bindMeshFileRuntimeEvents(
    (event, handler) => {
      listeners.set(event, handler);
    },
    {
      onPublicChatOpen: () => undefined,
      onSession: () => undefined,
      onTransfer: (ev) => {
        pending = settleMeshFileTransferEvent(
          ev,
          transfers,
          box.retry,
          (id) => box.retry.get(id) ?? createMeshFileRetryRecord(),
          box.ports,
          box.ports.now(),
          0,
        ).then(() => undefined);
      },
    },
  );
  listeners.get("BasicBitchatMesh_onTransfer")?.({
    transferId: "t-bind",
    peerIdHex: peer,
    messageId: "file-bind",
    status: "failed",
    reason: "FRAGMENT_BUDGET",
  });
  await pending;
  assert(
    "bound transfer listener settles an early FRAGMENT_BUDGET event",
    box.rows.get(`${peer}:file-bind`)?.status === "failed" &&
      box.rows.get(`${peer}:file-bind`)?.fail_reason === "FRAGMENT_BUDGET" &&
      !box.settings.get(`fileAwaiting:${peer}`) &&
      !meshFileSlotHeld(peer),
  );
}
{
  const box = memoryOutbound();
  tryTakeMeshFileSlot(peer);
  await startMeshFileSend(box.ports, {
    peerIdHex: peer,
    wireId: "file-bind-drop",
    media: { path: "/m/bind-drop.jpg", file_name: "bind-drop.jpg", mime: "image/jpeg", size: 10 },
  });
  box.retry.set(`${peer}:file-bind-drop`, {
    ...createMeshFileRetryRecord(),
    attempts: 6,
    inFlight: true,
    startedAt: box.ports.now(),
    transferId: "t-bind-drop",
  });
  const listeners = new Map<string, (ev?: unknown) => void>();
  let pending = Promise.resolve();
  bindMeshFileRuntimeEvents(
    (event, handler) => {
      listeners.set(event, handler);
    },
    {
      onPublicChatOpen: () => undefined,
      onTransfer: () => undefined,
      onSession: (ev) => {
        const dropPeer = (ev.peerIdHex ?? "").trim().toLowerCase();
        if (ev.type === "handshakeDrop" || ev.up !== true) {
          pending = settleMeshFileSessionDrop(dropPeer, box.retry, box.ports, box.ports.now(), 0).then(
            () => undefined,
          );
        }
      },
    },
  );
  listeners.get("BasicBitchatMesh_onSession")?.({ peerIdHex: peer, up: false, type: "handshakeDrop" });
  await pending;
  assert(
    "bound session listener clears awaiting after retry exhaustion",
    box.rows.get(`${peer}:file-bind-drop`)?.status === "failed" &&
      !box.settings.get(`fileAwaiting:${peer}`) &&
      !meshFileSlotHeld(peer),
  );
}

const rustCwd = join(repoRoot, "native/rust/bitchat-mesh-jni");
const rustFrags = execSync("cargo test --offline --test non_basic_fragments", {
  cwd: rustCwd,
  encoding: "utf8",
});
const rustJson = execSync("cargo test --offline --lib action_json_tests", {
  cwd: rustCwd,
  encoding: "utf8",
});
assert("rust non-Basic fragment tests pass", rustFrags.includes("test result: ok") && !rustFrags.includes("FAILED"));
assert("action_json carries FRAGMENT_BUDGET", rustJson.includes("test result: ok"));

if (failed > 0) {
  console.error(`${failed} bitchat interop checks failed`);
  process.exit(1);
}
console.log("bitchat interop checks passed");
}

void main();
