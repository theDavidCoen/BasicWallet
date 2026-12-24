export type MainTab = "chat" | "channels" | "wallet";
export const MAIN_TAB_BAR_HEIGHT = 60;

let activeTab: MainTab = "chat";
let pendingTab: MainTab | null = null;
let mounted = false;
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

export function getActiveMainTab(): MainTab {
  return activeTab;
}

export function setActiveMainTab(tab: MainTab): void {
  activeTab = tab;
  pendingTab = null;
  notify();
}

export function requestMainTab(tab: MainTab): void {
  if (mounted) {
    activeTab = tab;
    pendingTab = null;
    notify();
    return;
  }
  pendingTab = tab;
  activeTab = tab;
  notify();
}

export function consumePendingMainTab(): MainTab | null {
  const p = pendingTab;
  pendingTab = null;
  return p;
}

export function setMainTabsShellMounted(value: boolean): void {
  mounted = value;
}

export function isMainTabsShellMounted(): boolean {
  return mounted;
}

export function subscribeMainTabs(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}