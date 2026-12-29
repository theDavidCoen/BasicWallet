/** NativeModules.BasicBitchatMesh wrapper. Crypto stays off the JS thread. */

import { NativeEventEmitter, NativeModules, Platform } from "react-native";

export type MeshNativeStatus = {
  radio: string;
  fgs: boolean;
  pausedForPair: boolean;
  peerCount: number;
  started?: boolean;
  originateCapBytes?: number;
  readyLinkCount?: number;
};

type NativeMesh = {
  start: (opts: Record<string, string>) => Promise<Record<string, unknown>>;
  stop: () => Promise<boolean>;
  setNickname: (nickname: string) => Promise<unknown>;
  sendPublic: (text: string) => Promise<boolean>;
  getStatus: () => Promise<MeshNativeStatus>;
  pauseForPair: () => Promise<boolean>;
  resumeAfterPair: () => Promise<boolean>;
  setChannelsVisible?: (visible: boolean) => Promise<boolean>;
  setNpub?: (nostrPubHex: string) => Promise<unknown>;
  setBlockedPeers?: (peerIdHexJson: string) => Promise<boolean>;
  setBlockListLoaded?: (loaded: boolean) => Promise<boolean>;
  sendPrivateText?: (
    peerIdHex: string,
    messageId: string,
    text: string,
    expectedPartCount?: number,
  ) => Promise<{ status: "sent" | "pending" }>;
  sendDelivered?: (peerIdHex: string, messageId: string) => Promise<boolean>;
  sendRead?: (peerIdHex: string, messageId: string) => Promise<boolean>;
  sendPrivateFile?: (
    peerIdHex: string,
    messageId: string,
    path: string,
    fileName: string,
    mime: string,
    plaintextConsent: boolean,
    basicPeer: boolean,
  ) => Promise<{ transferId: string }>;
  planNoiseFileBudget?: (
    peerIdHex: string,
    messageId: string,
    fileName: string,
    mime: string,
    contentLen: number,
    basicPeer: boolean,
  ) => Promise<{
    fragments: number;
    chunk: number;
    minReadyCap: number;
    maxContentBytes: number;
    emitMax: number;
    include05: boolean;
    minMtu: number;
  }>;
  proveCaps?: (
    peerIdHex: string,
  ) => Promise<{ privateMedia: boolean; privateMediaReceipts: boolean }>;
  compressMeshImage?: (
    path: string,
    maxBytes: number,
  ) => Promise<{ path: string; size: number; mime: string }>;
  dropSessions?: () => Promise<boolean>;
  resetPeerSession?: (peerIdHex: string) => Promise<boolean>;
  canonicalizeMeshPath?: (
    path: string,
  ) => Promise<{ canonical: string; symlink: boolean; exists: boolean }>;
  confirmPlaintextFile?: (transferId: string) => Promise<boolean>;
  cancelPlaintextFile?: (transferId: string) => Promise<boolean>;
  showMeshNotification?: (title: string, body: string, peerIdHex: string) => Promise<boolean>;
  consumeMeshDmPeer?: () => Promise<string | null>;
  showMeshPublicChatNotification?: (title: string, body: string) => Promise<boolean>;
  consumeMeshPublicChat?: () => Promise<boolean>;
  addListener: (eventName: string) => void;
  removeListeners: (count: number) => void;
};

export function meshNativeModule(): NativeMesh | null {
  if (Platform.OS !== "android") return null;
  return (NativeModules.BasicBitchatMesh as NativeMesh | undefined) ?? null;
}

export function meshNativePresent(): boolean {
  return meshNativeModule() != null;
}

export function meshEventEmitter(): NativeEventEmitter | null {
  const mod = NativeModules.BasicBitchatMesh;
  if (!mod) return null;
  return new NativeEventEmitter(mod);
}

export async function meshPauseForPair(): Promise<void> {
  const mod = meshNativeModule();
  if (!mod) return;
  await mod.pauseForPair();
}

export async function meshResumeAfterPair(): Promise<void> {
  const mod = meshNativeModule();
  if (!mod) return;
  try {
    await mod.resumeAfterPair();
  } catch {
    /* never throw */
  }
}
