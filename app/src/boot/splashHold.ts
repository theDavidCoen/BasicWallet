import * as SplashScreen from "expo-splash-screen";

let held = false;
let released = false;

/** Keep the native splash up. Idempotent. */
export function holdSplash(): void {
  if (held) return;
  held = true;
  void SplashScreen.preventAutoHideAsync();
}

/** Hide the native splash. Idempotent. */
export function releaseSplash(): void {
  if (released) return;
  released = true;
  void SplashScreen.hideAsync();
}
