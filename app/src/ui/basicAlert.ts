/**
 * Imperative Basic dialog. Call sites keep the Alert.alert shape.
 * The host in BasicDialogHost renders the request.
 */

import {
  orderedDialogButtons,
  resolveDialogDismiss,
  type BasicDialogButton,
  type BasicDialogOptions,
  type NormalizedDialogButton,
} from "./basicDialogLogic";

export type BasicDialogRequest = {
  id: number;
  title: string;
  message: string;
  buttons: NormalizedDialogButton[];
  options?: BasicDialogOptions;
};

type Listener = (request: BasicDialogRequest | null) => void;

let nextId = 1;
let current: BasicDialogRequest | null = null;
const queue: BasicDialogRequest[] = [];
const listeners = new Set<Listener>();
let locked = false;
let transitionLockMs = 300;
let unlockTimer: ReturnType<typeof setTimeout> | null = null;

function emit(): void {
  const snapshot = current;
  for (const listener of listeners) {
    listener(snapshot);
  }
}

function clearUnlockTimer(): void {
  if (unlockTimer) {
    clearTimeout(unlockTimer);
    unlockTimer = null;
  }
}

/** Ignore presses that land on the next dialog from the same tap. */
function armTransitionLock(): void {
  locked = true;
  clearUnlockTimer();
  if (transitionLockMs <= 0) {
    locked = false;
    return;
  }
  unlockTimer = setTimeout(() => {
    locked = false;
    unlockTimer = null;
  }, transitionLockMs);
}

function present(request: BasicDialogRequest): void {
  if (current) {
    queue.push(request);
    return;
  }
  current = request;
  armTransitionLock();
  emit();
}

function advance(): void {
  current = queue.shift() ?? null;
  if (current) armTransitionLock();
  else {
    locked = false;
    clearUnlockTimer();
  }
  emit();
}

export function subscribeBasicDialog(listener: Listener): () => void {
  listeners.add(listener);
  listener(current);
  return () => {
    listeners.delete(listener);
  };
}

export function getCurrentBasicDialog(): BasicDialogRequest | null {
  return current;
}

/** Test-only reset. */
export function resetBasicDialogForTests(): void {
  current = null;
  queue.length = 0;
  locked = false;
  nextId = 1;
  clearUnlockTimer();
  emit();
}

/** Test-only: skip the tap-through delay. */
export function setBasicDialogTransitionLockMsForTests(ms: number): void {
  transitionLockMs = ms;
}

export function showBasicAlert(
  title: string,
  message?: string,
  buttons?: BasicDialogButton[],
  options?: BasicDialogOptions,
): void {
  present({
    id: nextId++,
    title: title ?? "",
    message: message ?? "",
    buttons: orderedDialogButtons(buttons),
    options,
  });
}

export function pressBasicDialogButton(index: number): void {
  const request = current;
  if (!request || locked) return;
  const button = request.buttons[index];
  if (!button) return;
  locked = true;
  advance();
  button.onPress?.();
}

/** Outside tap, Android Back, or the visible Cancel control. */
export function dismissBasicDialog(): void {
  const request = current;
  if (!request || locked) return;
  const result = resolveDialogDismiss(request.buttons, request.options);
  if (!result.dismissed) return;
  locked = true;
  advance();
  result.cancelPress?.();
  result.onDismiss?.();
}

/** Drop-in name so existing Alert.alert calls keep their text and callbacks. */
export const Alert = {
  alert: showBasicAlert,
};
