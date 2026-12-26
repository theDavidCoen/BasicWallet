/**
 * Node-safe rules for Basic dialogs. No React or Expo imports.
 *
 * Android Alert.alert keeps at most three buttons and is not cancelable
 * unless the caller passes cancelable: true. These rules show every button
 * and treat outside tap, Android Back, and Cancel as cancellation.
 */

export type BasicDialogButtonStyle = "default" | "cancel" | "destructive";

export type BasicDialogButton = {
  text?: string;
  onPress?: () => void;
  style?: BasicDialogButtonStyle;
};

export type BasicDialogOptions = {
  /** When set, overrides the default dismiss rule. */
  cancelable?: boolean;
  onDismiss?: () => void;
};

export type NormalizedDialogButton = {
  text: string;
  onPress?: () => void;
  style: BasicDialogButtonStyle;
};

const DEFAULT_OK = "OK";

export function normalizeDialogButtons(
  buttons?: BasicDialogButton[] | null,
): NormalizedDialogButton[] {
  const source = buttons && buttons.length > 0 ? buttons : [{ text: DEFAULT_OK }];
  return source.map((button) => ({
    text: (button.text ?? "").trim() || DEFAULT_OK,
    onPress: button.onPress,
    style: button.style ?? "default",
  }));
}

/** Non-cancel actions first, Cancel last, so a dropped Android button stays visible. */
export function orderedDialogButtons(
  buttons?: BasicDialogButton[] | null,
): NormalizedDialogButton[] {
  const normalized = normalizeDialogButtons(buttons);
  const actions = normalized.filter((button) => button.style !== "cancel");
  const cancels = normalized.filter((button) => button.style === "cancel");
  return [...actions, ...cancels];
}

/**
 * Outside tap and Android Back close ordinary menus and confirmations.
 * A dialog that has no Cancel and whose button runs a callback stays open
 * until that button is pressed. Dismiss never selects a confirm action.
 */
export function isDialogDismissible(
  buttons?: BasicDialogButton[] | null,
  options?: BasicDialogOptions | null,
): boolean {
  if (options?.cancelable === false) return false;
  if (options?.cancelable === true) return true;
  const normalized = normalizeDialogButtons(buttons);
  if (normalized.some((button) => button.style === "cancel")) return true;
  if (normalized.length === 1 && normalized[0]?.onPress) return false;
  if (normalized.filter((button) => button.style !== "cancel").length >= 2) return false;
  return true;
}

export type DialogDismissResult = {
  dismissed: boolean;
  /** Cancel callback, when the dialog has one. Never a confirm or destructive button. */
  cancelPress?: () => void;
  onDismiss?: () => void;
};

export function resolveDialogDismiss(
  buttons?: BasicDialogButton[] | null,
  options?: BasicDialogOptions | null,
): DialogDismissResult {
  if (!isDialogDismissible(buttons, options)) {
    return { dismissed: false };
  }
  const cancel = normalizeDialogButtons(buttons).find((button) => button.style === "cancel");
  return {
    dismissed: true,
    cancelPress: cancel?.onPress,
    onDismiss: options?.onDismiss,
  };
}
