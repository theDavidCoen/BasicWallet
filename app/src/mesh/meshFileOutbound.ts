/** Per-peer outbound file slot, queue, grace, and D11 awaiting row. Node-safe. */

import {
  MESH_FILE_GRACE_MS,
  meshFileAwaitingKey,
  meshFileFailReasonTerminal,
  meshFileGraceKey,
  meshFileQueuedKey,
} from "./meshFileReceiptBind";
import {
  createMeshFileRetryRecord,
  meshFileRetryReset,
  type MeshFileRetryRecord,
} from "./meshFileRetry";
import {
  awaitMeshFileTerminalSettle,
  resetMeshFileRowWrites,
  updateMeshFileRowSerialized,
  writeMeshFileRowPendingUnlessTerminal,
} from "./meshFileRowWrite";

function releaseSendInFlight(ports: MeshFileOutboundPorts, peer: string, wireId: string): void {
  const id = rowId(peer, wireId);
  const record = ports.retryRecord(id);
  if (!record.inFlight) return;
  ports.setRetryRecord(id, {
    ...record,
    inFlight: false,
    transferId: null,
    nextAt: 0,
  });
}

export type MeshFileMedia = {
  path: string;
  file_name: string;
  mime: string;
  size: number;
};

export type MeshFileRow = {
  id: string;
  peer_id_hex: string;
  wire_id: string;
  kind: string;
  direction: "in" | "out";
  body: string | null;
  status: string;
  fail_reason?: string | null;
  timestamp_ms: number;
};

export type MeshFilePlan = {
  fragments: number;
  maxContentBytes: number;
  emitMax: number;
};

export type MeshFileOutboundPorts = {
  now: () => number;
  schedule: (delayMs: number, fn: () => void) => void;
  readSetting: (key: string) => Promise<string | null>;
  writeSetting: (key: string, value: string) => Promise<void>;
  deleteSetting: (key: string) => Promise<void>;
  getRow: (peerIdHex: string, wireId: string) => Promise<MeshFileRow | null>;
  listOutboundFiles: (peerIdHex: string) => Promise<MeshFileRow[]>;
  insertFailedOrQueued: (row: MeshFileRow) => Promise<void>;
  updateRow: (
    id: string,
    patch: { status?: string; fail_reason?: string | null; body?: string | null },
  ) => Promise<void>;
  readMedia: (peerIdHex: string, wireId: string) => Promise<MeshFileMedia | null>;
  writeMedia: (peerIdHex: string, wireId: string, media: MeshFileMedia) => Promise<void>;
  hasDelivered: (peerIdHex: string, wireId: string) => Promise<boolean>;
  classifyBasic: (peerIdHex: string) => Promise<boolean>;
  plan: (input: {
    peerIdHex: string;
    messageId: string;
    fileName: string;
    mime: string;
    contentLen: number;
    basicPeer: boolean;
  }) => Promise<MeshFilePlan>;
  compress: (path: string, maxBytes: number) => Promise<{ path: string; size: number; mime: string }>;
  copyCompressed: (input: {
    peerIdHex: string;
    wireId: string;
    sourcePath: string;
    fileName: string;
  }) => Promise<MeshFileMedia>;
  deletePath: (path: string) => Promise<void>;
  sendPrivateFile: (input: {
    peerIdHex: string;
    messageId: string;
    path: string;
    fileName: string;
    mime: string;
    plaintextConsent: boolean;
    basicPeer: boolean;
  }) => Promise<{ transferId: string }>;
  plaintextConsent: (peerIdHex: string) => Promise<boolean>;
  peerReady: (peerIdHex: string) => boolean;
  readyLink: () => boolean;
  onTerminalNotice: (reason: string) => void;
  onCompressedNotice: () => void;
  markSendStarted: (peerIdHex: string, wireId: string) => void;
  noteTransfer: (transferId: string, peerIdHex: string, wireId: string) => void;
  retryRecord: (rowId: string) => MeshFileRetryRecord;
  setRetryRecord: (rowId: string, record: MeshFileRetryRecord) => void;
  clearRetry: (rowId: string) => void;
  notifyUi: () => void;
};

const slots = new Set<string>();
const graceTimers = new Map<string, number>();

export function meshFileSlotHeld(peerIdHex: string): boolean {
  return slots.has(peerIdHex.trim().toLowerCase());
}

export function resetMeshFileOutboundMemory(): void {
  slots.clear();
  graceTimers.clear();
  resetMeshFileRowWrites();
}

function peerOf(peerIdHex: string): string {
  return peerIdHex.trim().toLowerCase();
}

function rowId(peer: string, wireId: string): string {
  return `${peer}:${wireId}`;
}

async function readQueue(ports: MeshFileOutboundPorts, peer: string): Promise<string[]> {
  const raw = await ports.readSetting(meshFileQueuedKey(peer));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === "string" && id.length > 0);
  } catch {
    return [];
  }
}

async function writeQueue(ports: MeshFileOutboundPorts, peer: string, ids: string[]): Promise<void> {
  if (ids.length === 0) {
    await ports.deleteSetting(meshFileQueuedKey(peer));
    return;
  }
  await ports.writeSetting(meshFileQueuedKey(peer), JSON.stringify(ids));
}

async function graceActive(ports: MeshFileOutboundPorts, peer: string): Promise<boolean> {
  const raw = await ports.readSetting(meshFileGraceKey(peer));
  const until = raw ? Number(raw) : 0;
  return Number.isFinite(until) && until > ports.now();
}

async function startGrace(ports: MeshFileOutboundPorts, peer: string): Promise<void> {
  const until = ports.now() + MESH_FILE_GRACE_MS;
  await ports.writeSetting(meshFileGraceKey(peer), String(until));
  await ports.deleteSetting(meshFileAwaitingKey(peer));
  slots.delete(peer);
  const token = until;
  graceTimers.set(peer, token);
  ports.schedule(MESH_FILE_GRACE_MS, () => {
    if (graceTimers.get(peer) !== token) return;
    void startQueuedHead(ports, peer);
  });
}

function isImage(mime: string): boolean {
  const value = mime.trim().toLowerCase();
  return value === "image/jpeg" || value === "image/png" || value === "image/webp";
}

function isPdfOrText(mime: string): boolean {
  const value = mime.trim().toLowerCase();
  return value === "application/pdf" || value === "text/plain";
}

async function markTerminal(
  ports: MeshFileOutboundPorts,
  peer: string,
  wireId: string,
  reason: string,
  opts: { dequeue: boolean; grace: boolean },
): Promise<void> {
  const id = rowId(peer, wireId);
  const existing = await ports.getRow(peer, wireId);
  if (!existing) {
    await ports.insertFailedOrQueued({
      id,
      peer_id_hex: peer,
      wire_id: wireId,
      kind: "file",
      direction: "out",
      body: wireId,
      status: "failed",
      fail_reason: reason,
      timestamp_ms: ports.now(),
    });
  } else {
    await updateMeshFileRowSerialized(ports, id, { status: "failed", fail_reason: reason });
  }
  const record = meshFileRetryReset();
  ports.setRetryRecord(id, { ...record, attempts: 6, exhausted: true, inFlight: false });
  if (opts.dequeue) {
    const queue = await readQueue(ports, peer);
    await writeQueue(
      ports,
      peer,
      queue.filter((item) => item !== wireId),
    );
  }
  const awaiting = await ports.readSetting(meshFileAwaitingKey(peer));
  if (awaiting === wireId) await ports.deleteSetting(meshFileAwaitingKey(peer));
  ports.onTerminalNotice(reason);
  if (opts.grace) await startGrace(ports, peer);
  else slots.delete(peer);
  ports.notifyUi();
}

async function prepareOutboundMedia(
  ports: MeshFileOutboundPorts,
  peer: string,
  wireId: string,
  basicPeer: boolean,
): Promise<{ ok: true; media: MeshFileMedia; compressed: boolean } | { ok: false; reason: string; terminal: boolean }> {
  const media = await ports.readMedia(peer, wireId);
  if (!media) return { ok: false, reason: "MISSING_MEDIA", terminal: true };
  if (!basicPeer && !isImage(media.mime) && media.size > 1_048_576) {
    return { ok: false, reason: "FILE_CAP", terminal: true };
  }
  if (basicPeer) return { ok: true, media, compressed: false };
  let current = media;
  let compressed = false;
  const plan = await planOutbound(ports, peer, wireId, current);
  if (!plan.ok) return plan;
  if (plan.fragments <= 248 && current.size <= 1_048_576) {
    return { ok: true, media: current, compressed: false };
  }
  if (!isImage(current.mime)) return { ok: false, reason: "FRAGMENT_BUDGET", terminal: true };
  try {
    const out = await ports.compress(current.path, Math.max(1, plan.maxContentBytes));
    if (!out || out.size <= 0) return { ok: false, reason: "FRAGMENT_BUDGET", terminal: true };
    const jpgName = current.file_name.replace(/\.[^.]+$/, "") + ".jpg";
    const copied = await ports.copyCompressed({
      peerIdHex: peer,
      wireId,
      sourcePath: out.path,
      fileName: jpgName,
    });
    if (copied.path !== current.path) {
      try {
        await ports.deletePath(current.path);
      } catch {
        /* unused original jail copy */
      }
    }
    current = { ...copied, mime: "image/jpeg" };
    await ports.writeMedia(peer, wireId, current);
    await ports.updateRow(rowId(peer, wireId), { body: current.file_name });
    compressed = true;
  } catch {
    return { ok: false, reason: "COMPRESS", terminal: false };
  }
  const again = await planOutbound(ports, peer, wireId, current);
  if (!again.ok) return again;
  if (again.fragments > 248 || current.size > 1_048_576) {
    return { ok: false, reason: "FRAGMENT_BUDGET", terminal: true };
  }
  return { ok: true, media: current, compressed };
}

function planFailCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    return String((error as { code?: unknown }).code ?? "");
  }
  return "";
}

async function planOutbound(
  ports: MeshFileOutboundPorts,
  peer: string,
  wireId: string,
  media: MeshFileMedia,
): Promise<
  | { ok: true; fragments: number; maxContentBytes: number }
  | { ok: false; reason: string; terminal: boolean }
> {
  const image = isImage(media.mime);
  if (image && media.size > 1_048_576) {
    try {
      const budget = await ports.plan({
        peerIdHex: peer,
        messageId: wireId,
        fileName: media.file_name,
        mime: media.mime,
        contentLen: 1_048_576,
        basicPeer: false,
      });
      return { ok: true, fragments: Math.max(budget.fragments, 249), maxContentBytes: budget.maxContentBytes };
    } catch (error) {
      if (planFailCode(error) === "FILE_CAP") {
        return { ok: true, fragments: 249, maxContentBytes: 1_048_576 };
      }
      throw error;
    }
  }
  try {
    const plan = await ports.plan({
      peerIdHex: peer,
      messageId: wireId,
      fileName: media.file_name,
      mime: media.mime,
      contentLen: media.size,
      basicPeer: false,
    });
    return { ok: true, fragments: plan.fragments, maxContentBytes: plan.maxContentBytes };
  } catch (error) {
    const code = planFailCode(error);
    if (code === "FILE_CAP" || media.size > 1_048_576) {
      return { ok: false, reason: "FILE_CAP", terminal: true };
    }
    throw error;
  }
}

async function meshFileSendSettledTerminal(
  ports: MeshFileOutboundPorts,
  peer: string,
  wireId: string,
): Promise<boolean> {
  const row = await ports.getRow(peer, wireId);
  return row?.status === "failed" || meshFileFailReasonTerminal(row?.fail_reason);
}

export async function failMeshFileSettleTimeout(
  ports: MeshFileOutboundPorts,
  peerIdHex: string,
  wireId: string,
): Promise<void> {
  const peer = peerOf(peerIdHex);
  const id = rowId(peer, wireId);
  // The stuck settle write may still hold the per-row queue, so mark failed
  // without waiting on that queue, then release the slot.
  await ports.updateRow(id, { status: "failed" });
  releaseSendInFlight(ports, peer, wireId);
  const awaiting = await ports.readSetting(meshFileAwaitingKey(peer));
  if (!awaiting || awaiting === wireId) {
    await startGrace(ports, peer);
  } else {
    slots.delete(peer);
  }
  ports.notifyUi();
}

export async function awaitMeshFileSettleOrFail(
  ports: MeshFileOutboundPorts,
  peerIdHex: string,
  wireId: string,
): Promise<boolean> {
  const peer = peerOf(peerIdHex);
  if (await awaitMeshFileTerminalSettle(peer, wireId)) return true;
  await failMeshFileSettleTimeout(ports, peer, wireId);
  return false;
}

async function persistAwaiting(
  ports: MeshFileOutboundPorts,
  peer: string,
  wireId: string,
): Promise<void> {
  const queue = await readQueue(ports, peer);
  await writeQueue(
    ports,
    peer,
    queue.filter((id) => id !== wireId),
  );
  await updateMeshFileRowSerialized(ports, rowId(peer, wireId), { status: "sending", fail_reason: null });
  await ports.writeSetting(meshFileAwaitingKey(peer), wireId);
  ports.markSendStarted(peer, wireId);
}

async function sendPersistedAwaiting(
  ports: MeshFileOutboundPorts,
  peer: string,
  wireId: string,
  media: MeshFileMedia,
  basicPeer: boolean,
): Promise<void> {
  const consent = await ports.plaintextConsent(peer);
  const result = await ports.sendPrivateFile({
    peerIdHex: peer,
    messageId: wireId,
    path: media.path,
    fileName: media.file_name,
    mime: media.mime,
    plaintextConsent: consent,
    basicPeer,
  });
  if (result.transferId) ports.noteTransfer(result.transferId, peer, wireId);
}

export async function queueMeshFilePick(
  ports: MeshFileOutboundPorts,
  input: {
    peerIdHex: string;
    wireId: string;
    media: MeshFileMedia;
  },
): Promise<void> {
  const peer = peerOf(input.peerIdHex);
  await ports.insertFailedOrQueued({
    id: rowId(peer, input.wireId),
    peer_id_hex: peer,
    wire_id: input.wireId,
    kind: "file",
    direction: "out",
    body: input.media.file_name,
    status: "pending",
    fail_reason: null,
    timestamp_ms: ports.now(),
  });
  await ports.writeMedia(peer, input.wireId, input.media);
  const queue = await readQueue(ports, peer);
  if (!queue.includes(input.wireId)) queue.push(input.wireId);
  await writeQueue(ports, peer, queue);
  ports.notifyUi();
}

export function tryTakeMeshFileSlot(peerIdHex: string): boolean {
  const peer = peerOf(peerIdHex);
  if (slots.has(peer)) return false;
  slots.add(peer);
  return true;
}

export function releaseMeshFileSlot(peerIdHex: string): void {
  slots.delete(peerOf(peerIdHex));
}

export function holdMeshFileSlot(peerIdHex: string): void {
  slots.add(peerOf(peerIdHex));
}

export async function startMeshFileSend(
  ports: MeshFileOutboundPorts,
  input: {
    peerIdHex: string;
    wireId: string;
    media: MeshFileMedia;
    alreadyQueued?: boolean;
  },
): Promise<"sent" | "queued" | "failed" | "deferred"> {
  const peer = peerOf(input.peerIdHex);
  let awaitingPersisted = false;
  try {
    const existingAwaiting = await ports.readSetting(meshFileAwaitingKey(peer));
    if (existingAwaiting && existingAwaiting !== input.wireId) {
      if (!input.alreadyQueued) {
        await ports.insertFailedOrQueued({
          id: rowId(peer, input.wireId),
          peer_id_hex: peer,
          wire_id: input.wireId,
          kind: "file",
          direction: "out",
          body: input.media.file_name,
          status: "pending",
          fail_reason: null,
          timestamp_ms: ports.now(),
        });
        await ports.writeMedia(peer, input.wireId, input.media);
      }
      const queue = await readQueue(ports, peer);
      if (!queue.includes(input.wireId)) queue.push(input.wireId);
      await writeQueue(ports, peer, queue);
      holdMeshFileSlot(peer);
      ports.notifyUi();
      return "queued";
    }
    if (!input.alreadyQueued) {
      await ports.insertFailedOrQueued({
        id: rowId(peer, input.wireId),
        peer_id_hex: peer,
        wire_id: input.wireId,
        kind: "file",
        direction: "out",
        body: input.media.file_name,
        status: "pending",
        fail_reason: null,
        timestamp_ms: ports.now(),
      });
      await ports.writeMedia(peer, input.wireId, input.media);
    }
    if (!ports.readyLink() || !ports.peerReady(peer)) {
      if (input.alreadyQueued) return "deferred";
      const queue = await readQueue(ports, peer);
      if (!queue.includes(input.wireId)) queue.push(input.wireId);
      await writeQueue(ports, peer, queue);
      slots.delete(peer);
      return "deferred";
    }
    const basicPeer = await ports.classifyBasic(peer);
    const prepared = await prepareOutboundMedia(ports, peer, input.wireId, basicPeer);
    if (!prepared.ok) {
      if (!prepared.terminal) {
        if (!input.alreadyQueued) {
          const queue = await readQueue(ports, peer);
          if (!queue.includes(input.wireId)) queue.push(input.wireId);
          await writeQueue(ports, peer, queue);
        }
        slots.delete(peer);
        return "deferred";
      }
      await markTerminal(ports, peer, input.wireId, prepared.reason, {
        dequeue: true,
        grace: true,
      });
      return "failed";
    }
    if (prepared.compressed) ports.onCompressedNotice();
    await persistAwaiting(ports, peer, input.wireId);
    awaitingPersisted = true;
    holdMeshFileSlot(peer);
    try {
      await sendPersistedAwaiting(ports, peer, input.wireId, prepared.media, basicPeer);
    } catch {
      if (!(await awaitMeshFileSettleOrFail(ports, peer, input.wireId))) return "failed";
      if (await meshFileSendSettledTerminal(ports, peer, input.wireId)) return "failed";
      // Send threw after fileAwaiting was persisted. Keep the slot and the bind
      // target. Clear inFlight so the next flush can resume this same row once.
      releaseSendInFlight(ports, peer, input.wireId);
      await writeMeshFileRowPendingUnlessTerminal(ports, peer, input.wireId);
    }
    if (!(await awaitMeshFileSettleOrFail(ports, peer, input.wireId))) return "failed";
    if (await meshFileSendSettledTerminal(ports, peer, input.wireId)) return "failed";
    return "sent";
  } catch {
    if (!(await awaitMeshFileSettleOrFail(ports, peer, input.wireId))) return "failed";
    if (await meshFileSendSettledTerminal(ports, peer, input.wireId)) return "failed";
    const awaiting = await ports.readSetting(meshFileAwaitingKey(peer));
    if (awaiting === input.wireId) {
      awaitingPersisted = true;
      holdMeshFileSlot(peer);
      releaseSendInFlight(ports, peer, input.wireId);
      await writeMeshFileRowPendingUnlessTerminal(ports, peer, input.wireId);
      if (await meshFileSendSettledTerminal(ports, peer, input.wireId)) return "failed";
      return "sent";
    }
    if (input.alreadyQueued) return "deferred";
    return "deferred";
  } finally {
    if (!awaitingPersisted) {
      const awaiting = await ports.readSetting(meshFileAwaitingKey(peer));
      if (awaiting !== input.wireId) slots.delete(peer);
    }
  }
}

export async function startQueuedHead(ports: MeshFileOutboundPorts, peerIdHex: string): Promise<void> {
  const peer = peerOf(peerIdHex);
  if (slots.has(peer)) return;
  if (await ports.readSetting(meshFileAwaitingKey(peer))) return;
  if (await graceActive(ports, peer)) return;
  if (!ports.peerReady(peer) || !ports.readyLink()) return;
  const queue = await readQueue(ports, peer);
  const head = queue[0];
  if (!head) return;
  if (!tryTakeMeshFileSlot(peer)) return;
  const row = await ports.getRow(peer, head);
  if (!row || row.status === "failed" || meshFileFailReasonTerminal(row.fail_reason) || (await ports.hasDelivered(peer, head))) {
    await writeQueue(
      ports,
      peer,
      queue.filter((id) => id !== head),
    );
    slots.delete(peer);
    await startQueuedHead(ports, peer);
    return;
  }
  const media = await ports.readMedia(peer, head);
  if (!media) {
    await markTerminal(ports, peer, head, "MISSING_MEDIA", { dequeue: true, grace: true });
    return;
  }
  const outcome = await startMeshFileSend(ports, {
    peerIdHex: peer,
    wireId: head,
    media,
    alreadyQueued: true,
  });
  if (outcome === "deferred") {
    const awaiting = await ports.readSetting(meshFileAwaitingKey(peer));
    if (awaiting !== head) slots.delete(peer);
  }
}

export async function onMeshFileBoundDelivery(
  ports: MeshFileOutboundPorts,
  peerIdHex: string,
  wireId: string,
): Promise<void> {
  const peer = peerOf(peerIdHex);
  ports.clearRetry(rowId(peer, wireId));
  const awaiting = await ports.readSetting(meshFileAwaitingKey(peer));
  if (awaiting === wireId) {
    await startGrace(ports, peer);
  }
  ports.notifyUi();
}

export async function onMeshFileTerminalUnbound(
  ports: MeshFileOutboundPorts,
  peerIdHex: string,
  wireId: string,
): Promise<void> {
  const peer = peerOf(peerIdHex);
  const awaiting = await ports.readSetting(meshFileAwaitingKey(peer));
  if (awaiting && awaiting !== wireId) return;
  await updateMeshFileRowSerialized(ports, rowId(peer, wireId), { status: "failed" });
  await startGrace(ports, peer);
  ports.notifyUi();
}

export async function retryFailedMeshFileQueued(
  ports: MeshFileOutboundPorts,
  peerIdHex: string,
  wireId: string,
): Promise<"queued" | "refused" | "missing"> {
  const peer = peerOf(peerIdHex);
  if (!(await awaitMeshFileSettleOrFail(ports, peer, wireId))) return "refused";
  const row = await ports.getRow(peer, wireId);
  if (!row) return "refused";
  if (row.status === "failed" && meshFileFailReasonTerminal(row.fail_reason)) return "refused";
  if (meshFileFailReasonTerminal(row.fail_reason)) return "refused";
  const media = await ports.readMedia(peer, wireId);
  if (!media) {
    await updateMeshFileRowSerialized(ports, row.id, { status: "failed", fail_reason: "MISSING_MEDIA" });
    ports.onTerminalNotice("MISSING_MEDIA");
    ports.notifyUi();
    return "missing";
  }
  // Tap retry reopens a retryable failed row. Terminal fail reasons stay refused above.
  await updateMeshFileRowSerialized(ports, row.id, { status: "pending", fail_reason: null });
  ports.setRetryRecord(row.id, meshFileRetryReset());
  const queue = await readQueue(ports, peer);
  if (!queue.includes(wireId)) queue.unshift(wireId);
  await writeQueue(ports, peer, queue);
  ports.notifyUi();
  if (!slots.has(peer) && !(await ports.readSetting(meshFileAwaitingKey(peer))) && !(await graceActive(ports, peer))) {
    await startQueuedHead(ports, peer);
  }
  return "queued";
}

export async function rebuildMeshFilePeer(ports: MeshFileOutboundPorts, peerIdHex: string): Promise<void> {
  const peer = peerOf(peerIdHex);
  const awaiting = await ports.readSetting(meshFileAwaitingKey(peer));
  if (awaiting) {
    const row = await ports.getRow(peer, awaiting);
    const delivered = row ? await ports.hasDelivered(peer, awaiting) : false;
    if (!row || row.status === "failed" || delivered || meshFileFailReasonTerminal(row.fail_reason)) {
      await ports.deleteSetting(meshFileAwaitingKey(peer));
    }
  } else if (!(await graceActive(ports, peer))) {
    const queue = new Set(await readQueue(ports, peer));
    const files = await ports.listOutboundFiles(peer);
    const candidates = [];
    for (const row of files) {
      if (row.direction !== "out" || row.kind !== "file") continue;
      if (row.status !== "sending" && row.status !== "pending" && row.status !== "sent") continue;
      if (meshFileFailReasonTerminal(row.fail_reason)) continue;
      if (await ports.hasDelivered(peer, row.wire_id)) continue;
      if (queue.has(row.wire_id)) continue;
      candidates.push(row);
    }
    if (candidates.length === 1) {
      await ports.writeSetting(meshFileAwaitingKey(peer), candidates[0].wire_id);
    }
  }
  const queue = await readQueue(ports, peer);
  const live: string[] = [];
  for (const id of queue) {
    const row = await ports.getRow(peer, id);
    if (!row) continue;
    if (row.status === "failed" || meshFileFailReasonTerminal(row.fail_reason)) continue;
    if (await ports.hasDelivered(peer, id)) continue;
    live.push(id);
  }
  const awaitingNow = await ports.readSetting(meshFileAwaitingKey(peer));
  const filesAfter = await ports.listOutboundFiles(peer);
  for (const row of filesAfter) {
    if (row.direction !== "out" || row.kind !== "file") continue;
    if (row.wire_id === awaitingNow) continue;
    if (row.status !== "pending" && row.status !== "sending" && row.status !== "sent") continue;
    if (meshFileFailReasonTerminal(row.fail_reason)) continue;
    if (await ports.hasDelivered(peer, row.wire_id)) continue;
    if (!live.includes(row.wire_id)) live.push(row.wire_id);
  }
  await writeQueue(ports, peer, live);
  const files = await ports.listOutboundFiles(peer);
  for (const row of files) {
    if (row.status !== "sending") continue;
    if (!(await awaitMeshFileSettleOrFail(ports, peer, row.wire_id))) continue;
    await writeMeshFileRowPendingUnlessTerminal(ports, peer, row.wire_id);
  }
  const awaitingAfter = await ports.readSetting(meshFileAwaitingKey(peer));
  if (awaitingAfter) holdMeshFileSlot(peer);
}

export async function deleteMeshFileMessageState(
  ports: MeshFileOutboundPorts,
  peerIdHex: string,
  wireId: string,
  sentWithoutReceipt: boolean,
): Promise<void> {
  const peer = peerOf(peerIdHex);
  const awaiting = await ports.readSetting(meshFileAwaitingKey(peer));
  const queue = await readQueue(ports, peer);
  await writeQueue(
    ports,
    peer,
    queue.filter((id) => id !== wireId),
  );
  if (awaiting === wireId) {
    await ports.deleteSetting(meshFileAwaitingKey(peer));
    slots.delete(peer);
    if (sentWithoutReceipt) await startGrace(ports, peer);
  }
}

export async function meshFileThreadSentUnbound(
  ports: MeshFileOutboundPorts,
  peerIdHex: string,
): Promise<boolean> {
  const peer = peerOf(peerIdHex);
  const awaiting = await ports.readSetting(meshFileAwaitingKey(peer));
  const files = await ports.listOutboundFiles(peer);
  for (const row of files) {
    if (row.direction !== "out" || row.kind !== "file") continue;
    if (await ports.hasDelivered(peer, row.wire_id)) continue;
    if (row.wire_id === awaiting) return true;
    if (row.status === "sending" || row.status === "sent" || row.status === "failed") return true;
  }
  return false;
}

export async function deleteMeshFileThreadState(
  ports: MeshFileOutboundPorts,
  peerIdHex: string,
  sentWithoutReceipt: boolean,
): Promise<void> {
  const peer = peerOf(peerIdHex);
  await ports.deleteSetting(meshFileAwaitingKey(peer));
  await ports.deleteSetting(meshFileQueuedKey(peer));
  slots.delete(peer);
  if (sentWithoutReceipt) await startGrace(ports, peer);
}

export async function meshFileGraceBlocks(ports: MeshFileOutboundPorts, peerIdHex: string): Promise<boolean> {
  return graceActive(ports, peerOf(peerIdHex));
}

export async function readMeshFileQueue(ports: MeshFileOutboundPorts, peerIdHex: string): Promise<string[]> {
  return readQueue(ports, peerOf(peerIdHex));
}

export { createMeshFileRetryRecord };
