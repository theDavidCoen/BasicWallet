/**
 * Node-safe drag-dismiss rules for the shared Basic dialog.
 * A downward drag or flick closes a dismissible dialog as cancellation.
 */

/** Downward velocity (px/s) that counts as a dismiss flick. Matches sheetMotion. */
export const BASIC_DIALOG_DRAG_FLING_VY = 600;

/** Minimum travel before a flick can dismiss, so a tap does not close the sheet. */
export const BASIC_DIALOG_DRAG_FLING_MIN_PX = 24;

/** Floor for a sufficient downward drag on a short dialog. */
export const BASIC_DIALOG_DRAG_MIN_DISMISS_PX = 80;

export function clampDialogDragY(dragY: number): number {
  "worklet";
  if (!Number.isFinite(dragY)) return 0;
  return Math.max(0, dragY);
}

export function dialogDragDismissThreshold(sheetHeight: number): number {
  "worklet";
  const height = Number.isFinite(sheetHeight) && sheetHeight > 0 ? sheetHeight : 240;
  return Math.max(BASIC_DIALOG_DRAG_MIN_DISMISS_PX, Math.round(height * 0.28));
}

/**
 * True when a dismissible sheet should close after release.
 * Upward movement never dismisses. Callers must still refuse this path
 * when the dialog itself is not dismissible.
 */
export function shouldDismissDialogDrag(
  dragY: number,
  velocityY: number,
  sheetHeight: number,
): boolean {
  "worklet";
  const y = clampDialogDragY(dragY);
  if (y <= 0) return false;
  if (velocityY >= BASIC_DIALOG_DRAG_FLING_VY && y >= BASIC_DIALOG_DRAG_FLING_MIN_PX) {
    return true;
  }
  return y >= dialogDragDismissThreshold(sheetHeight);
}
