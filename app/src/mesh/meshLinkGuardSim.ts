/** Host-executable BLE link-replacement guard contract mirrored from Radio.kt. */

export const PERIPHERAL_SUBSCRIBE_GRACE_MS = 2_000;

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
  private readonly pendingOsDisconnects = new Map<string, number>();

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

  dropLinkInstance(link: MeshSimLink, fromOsDisconnect = false): void {
    if (this.links.get(link.id) !== link) return;
    this.links.delete(link.id);
    this.nativeReady.delete(`${link.id}:${link.gen}`);
    if (!link.central && !fromOsDisconnect && link.id.startsWith("p:")) {
      const address = link.id.slice(2);
      this.pendingOsDisconnects.set(address, (this.pendingOsDisconnects.get(address) ?? 0) + 1);
    }
  }

  onOsPeripheralDisconnected(address: string): void {
    const pending = this.pendingOsDisconnects.get(address) ?? 0;
    if (pending > 0) {
      if (pending === 1) this.pendingOsDisconnects.delete(address);
      else this.pendingOsDisconnects.set(address, pending - 1);
      return;
    }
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
        this.dropLinkInstance(peripheral);
      } else {
        return;
      }
    }
    this.addLink(`c:${address}`, true);
  }

  queueTxTimeout(link: MeshSimLink): void {
    this.queuedTimeout = link;
  }

  fireQueuedTxTimeout(): void {
    const token = this.queuedTimeout;
    this.queuedTimeout = null;
    if (token) this.dropLinkInstance(token);
  }
}
