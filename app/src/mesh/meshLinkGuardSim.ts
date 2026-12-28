/** Host-executable BLE link-replacement guard contract mirrored from Radio.kt. */

export const PERIPHERAL_SUBSCRIBE_GRACE_MS = 2_000;
export const PENDING_OS_DISCONNECT_TTL_MS = 2_500;
export const PAUSE_BOUND_MS = 10_000;
export const MAX_LINKS = 6;
export const PAUSED_PENDING_OS_DISCONNECT_EXPIRY = Number.POSITIVE_INFINITY;

export type MeshSimLink = {
  id: string;
  gen: number;
  central: boolean;
  ready: boolean;
  subscribed: boolean;
  createdAtMs: number;
  mtu: number;
};

export class MeshLinkGuardSim {
  nowMs = 0;
  private gen = 0;
  private readonly links = new Map<string, MeshSimLink>();
  private readonly nativeReady = new Set<string>();
  private queuedTimeout: MeshSimLink | null = null;
  private readonly pendingOsDisconnects = new Map<string, number[]>();
  paused = false;

  addLink(id: string, central: boolean): MeshSimLink {
    const link: MeshSimLink = {
      id,
      gen: ++this.gen,
      central,
      ready: false,
      subscribed: false,
      createdAtMs: this.nowMs,
      mtu: 23,
    };
    this.links.set(id, link);
    return link;
  }

  live(id: string): MeshSimLink | null {
    return this.links.get(id) ?? null;
  }

  slotCount(): number {
    return this.links.size;
  }

  nativeReadyCount(): number {
    return this.nativeReady.size;
  }

  markReady(link: MeshSimLink): void {
    if (this.links.get(link.id) !== link) return;
    link.ready = true;
    this.nativeReady.add(`${link.id}:${link.gen}`);
  }

  dropLinkInstance(link: MeshSimLink, fromOsDisconnect = false, expectOsDisconnect = false): void {
    if (this.links.get(link.id) !== link) return;
    this.links.delete(link.id);
    this.nativeReady.delete(`${link.id}:${link.gen}`);
    if (!link.central && !fromOsDisconnect && expectOsDisconnect && link.id.startsWith("p:")) {
      this.enqueuePendingOsDisconnect(link.id.slice(2));
    }
  }

  cancelPeripheralConnection(address: string, ttlMs = PENDING_OS_DISCONNECT_TTL_MS): void {
    this.enqueuePendingOsDisconnect(address, ttlMs);
  }

  onOsPeripheralDisconnected(address: string): void {
    this.prunePendingOsDisconnects();
    if (this.consumePendingOsDisconnect(address)) return;
    const link = this.links.get(`p:${address}`) ?? null;
    if (link && !link.central) this.dropLinkInstance(link, true);
  }

  onDisconnected(link: MeshSimLink): void {
    this.dropLinkInstance(link);
  }

  onMtuChanged(link: MeshSimLink, mtu: number): void {
    if (this.links.get(link.id) !== link) return;
    link.mtu = mtu;
  }

  onPeripheralSubscribed(address: string): void {
    const central = this.links.get(`c:${address}`);
    if (central?.ready) return;
    if (central && !central.ready) this.dropLinkInstance(central);
    if (this.links.size >= MAX_LINKS) {
      this.cancelPeripheralConnection(address);
      return;
    }
    const peripheral = this.addLink(`p:${address}`, false);
    peripheral.subscribed = true;
  }

  onScanHit(address: string): void {
    if (this.links.has(`c:${address}`)) return;
    const peripheral = this.links.get(`p:${address}`);
    if (peripheral) {
      if (peripheral.subscribed && peripheral.ready) return;
      if (!peripheral.subscribed) {
        if (this.nowMs - peripheral.createdAtMs < PERIPHERAL_SUBSCRIBE_GRACE_MS) return;
        this.releaseUnsubscribedPeripheral(peripheral);
      } else {
        return;
      }
    }
    this.addLink(`c:${address}`, true);
  }

  releaseUnsubscribedPeripheral(link: MeshSimLink): void {
    if (link.central || link.subscribed) return;
    if (this.links.get(link.id) !== link) return;
    this.cancelPeripheralConnection(link.id.slice(2));
    this.dropLinkInstance(link, false, false);
  }

  sweepVerifiedDownLinks(link: MeshSimLink): void {
    this.prunePendingOsDisconnects();
    this.dropLinkInstance(link, false, false);
  }

  pauseForPair(): void {
    this.prunePendingOsDisconnects();
    this.promotePausedPendingOsDisconnects();
    this.paused = true;
  }

  startResumeAfterPair(): void {
    this.paused = false;
  }

  completeResumeAfterPair(): void {
    this.stampPausedPendingOsDisconnects();
    this.paused = false;
  }

  failResumeAfterPair(): void {
    this.paused = true;
  }

  resumeAfterPair(): void {
    this.startResumeAfterPair();
    this.completeResumeAfterPair();
  }

  onPeripheralConnected(address: string): void {
    if (this.paused) {
      this.cancelPeripheralConnection(address, Number.POSITIVE_INFINITY);
      return;
    }
    if (this.links.has(`p:${address}`)) return;
    if (this.links.has(`c:${address}`)) {
      this.cancelPeripheralConnection(address);
      return;
    }
    this.cancelPeripheralConnection(address);
  }

  queueTxTimeout(link: MeshSimLink): void {
    this.queuedTimeout = link;
  }

  fireQueuedTxTimeout(): void {
    const token = this.queuedTimeout;
    this.queuedTimeout = null;
    if (!token) return;
    if (!token.central) this.cancelPeripheralConnection(token.id.slice(2));
    this.dropLinkInstance(token, false, false);
  }

  private prunePendingOsDisconnects(): void {
    for (const [address, queue] of this.pendingOsDisconnects) {
      const live = queue.filter((expiresAt) => expiresAt > this.nowMs);
      if (live.length === 0) this.pendingOsDisconnects.delete(address);
      else this.pendingOsDisconnects.set(address, live);
    }
  }

  private enqueuePendingOsDisconnect(address: string, ttlMs = PENDING_OS_DISCONNECT_TTL_MS): void {
    this.prunePendingOsDisconnects();
    const queue = this.pendingOsDisconnects.get(address) ?? [];
    const expiry = ttlMs === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : this.nowMs + ttlMs;
    queue.push(expiry);
    this.pendingOsDisconnects.set(address, queue);
  }

  private promotePausedPendingOsDisconnects(): void {
    this.prunePendingOsDisconnects();
    for (const [address, queue] of this.pendingOsDisconnects) {
      this.pendingOsDisconnects.set(
        address,
        queue.map(() => Number.POSITIVE_INFINITY),
      );
    }
  }

  private stampPausedPendingOsDisconnects(): void {
    const stamped = this.nowMs + PENDING_OS_DISCONNECT_TTL_MS;
    for (const [address, queue] of this.pendingOsDisconnects) {
      this.pendingOsDisconnects.set(
        address,
        queue.map((expiresAt) => (expiresAt === Number.POSITIVE_INFINITY ? stamped : expiresAt)),
      );
    }
  }

  private consumePendingOsDisconnect(address: string): boolean {
    this.prunePendingOsDisconnects();
    const queue = this.pendingOsDisconnects.get(address);
    if (!queue || queue.length === 0) {
      this.pendingOsDisconnects.delete(address);
      return false;
    }
    queue.shift();
    if (queue.length === 0) this.pendingOsDisconnects.delete(address);
    return true;
  }
}
