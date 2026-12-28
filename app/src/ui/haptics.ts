/**
 * Android haptic pulses for chat moderation. Uses View.performHapticFeedback
 * through expo-haptics. Does not require VIBRATE.
 */

import { Platform } from "react-native";

async function pulseAndroid(kind: "Long_Press" | "Confirm"): Promise<void> {
  if (Platform.OS !== "android") return;
  try {
    const Haptics = await import("expo-haptics");
    const type =
      kind === "Long_Press"
        ? Haptics.AndroidHaptics.Long_Press
        : Haptics.AndroidHaptics.Confirm;
    await Haptics.performAndroidHapticsAsync(type);
  } catch {
    /* missing engine must never block the action */
  }
}

export function pulseLongPressSurface(): void {
  void pulseAndroid("Long_Press");
}

export function pulseConfirmSuccess(): void {
  void pulseAndroid("Confirm");
}
