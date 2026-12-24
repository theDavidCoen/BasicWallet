export type BottomBannerId = "backup" | "chatUnread" | "recovery" | "contactShare";

const heights: Record<BottomBannerId, number> = {
  backup: 0,
  chatUnread: 0,
  recovery: 0,
  contactShare: 0,
};

const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
}

export function setBottomBannerHeight(id: BottomBannerId, height: number): void {
  if (heights[id] === height) return;
  heights[id] = height;
  notify();
}

export function getBottomBannerStackHeight(): number {
  return Math.max(heights.backup, heights.chatUnread, heights.recovery, heights.contactShare);
}

export function subscribeBottomBannerInset(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}