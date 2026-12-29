/** Per-row write serialization and in-flight terminal settle tracking. Node-safe. */

import { meshFileFailReasonTerminal } from "./meshFileReceiptBind";
import { logMeshFileFail } from "./meshFileLog";
import type { MeshFileOutboundPorts } from "./meshFileOutbound";

export const MESH_FILE_SETTLE_WAIT_MS = 3000;

const rowWrites = new Map<string, Promise<void>>();
const terminalSettles = new Map<string, Promise<void>>();

export function meshFileRowWriteKey(peerIdHex: string, messageId: string): string {
  return `${peerIdHex.trim().toLowerCase()}:${messageId}`;
}

export function resetMeshFileRowWrites(): void {
  rowWrites.clear();
  terminalSettles.clear();
}

export function enqueueMeshFileRowWrite<T>(rowKey: string, write: () => Promise<T>): Promise<T> {
  const previous = rowWrites.get(rowKey) ?? Promise.resolve();
  const next = previous.then(write, write);
  rowWrites.set(
    rowKey,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

export function trackMeshFileTerminalSettle(rowKey: string, work: Promise<unknown>): void {
  const tracked = work.then(
    () => undefined,
    () => undefined,
  );
  terminalSettles.set(rowKey, tracked);
  void tracked.finally(() => {
    if (terminalSettles.get(rowKey) === tracked) terminalSettles.delete(rowKey);
  });
}

export async function awaitMeshFileTerminalSettle(peerIdHex: string, messageId: string): Promise<boolean> {
  const pending = terminalSettles.get(meshFileRowWriteKey(peerIdHex, messageId));
  if (!pending) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = await Promise.race([
    pending.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), MESH_FILE_SETTLE_WAIT_MS);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (timedOut) {
    logMeshFileFail("settle_timeout");
    return false;
  }
  return true;
}

export async function updateMeshFileRowSerialized(
  ports: MeshFileOutboundPorts,
  id: string,
  patch: { status?: string; fail_reason?: string | null; body?: string | null },
): Promise<void> {
  await enqueueMeshFileRowWrite(id, () => ports.updateRow(id, patch));
}

export async function writeMeshFileRowPendingUnlessTerminal(
  ports: MeshFileOutboundPorts,
  peerIdHex: string,
  wireId: string,
): Promise<void> {
  const peer = peerIdHex.trim().toLowerCase();
  const id = meshFileRowWriteKey(peer, wireId);
  await enqueueMeshFileRowWrite(id, async () => {
    const row = await ports.getRow(peer, wireId);
    if (!row) return;
    if (row.status === "failed" || row.status === "delivered" || meshFileFailReasonTerminal(row.fail_reason)) {
      return;
    }
    await ports.updateRow(id, { status: "pending" });
  });
}

export async function writeMeshFileRowStatusUnlessTerminal(
  ports: MeshFileOutboundPorts,
  peerIdHex: string,
  wireId: string,
  status: string,
): Promise<void> {
  const peer = peerIdHex.trim().toLowerCase();
  const id = meshFileRowWriteKey(peer, wireId);
  await enqueueMeshFileRowWrite(id, async () => {
    const row = await ports.getRow(peer, wireId);
    if (!row) return;
    if (row.status === "failed" || row.status === "delivered" || meshFileFailReasonTerminal(row.fail_reason)) {
      return;
    }
    await ports.updateRow(id, { status });
  });
}
