export type PayHubChatFilter = "all" | "direct" | "groups" | "mesh";

let filter: PayHubChatFilter = "all";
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

export function getPayHubChatFilter(): PayHubChatFilter {
  return filter;
}

export function setPayHubChatFilter(next: PayHubChatFilter): void {
  if (filter === next) return;
  filter = next;
  notify();
}

export function resetPayHubChatFilter(): void {
  if (filter === "all") return;
  filter = "all";
  notify();
}

export function subscribePayHubChatFilter(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
