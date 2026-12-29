/**
 * Narrow freeze exception for the 0.10.2 credentialed-redirect port.
 * Only the listed lightning and home-backup files may change, and only when
 * the working tree contains the HTTPS / credentialedFetch markers from that port.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REQUIRED_MARKERS: Record<string, string[]> = {
  "app/src/lightning/btcpayConfig.ts": [
    "credentialedFetch",
    "BTCPay config URL must be https",
    "REST endpoint must be an https URL",
  ],
  "app/src/lightning/lndCredentials.ts": ["lndRestNeedsHttpsUpdate"],
  "app/src/lightning/lndRest.ts": ["credentialedFetch"],
  "app/src/lightning/lndhub.ts": ["credentialedFetch", "LNDHub URL must be https"],
  "app/src/lightning/lndhubCredentials.ts": ["lndHubNeedsHttpsUpdate"],
  "app/src/screens/BackupRecapScreen.tsx": ["credentialUrlNeedsHttpsUpdate"],
  "app/src/screens/HomeServerBackupScreen.tsx": ["credentialUrlNeedsHttpsUpdate"],
  "app/src/screens/RestoreWalletContent.tsx": ["credentialUrlNeedsHttpsUpdate"],
  "app/src/nostr/backupSync.ts": ["credentialUrlNeedsHttpsUpdate", "homeUrlLogLabel"],
};

export function isCredentialedRedirectFreezeException(repoRoot: string, rel: string): boolean {
  const markers = REQUIRED_MARKERS[rel];
  if (!markers) return false;
  let src = "";
  try {
    src = readFileSync(join(repoRoot, rel), "utf8");
  } catch {
    return false;
  }
  return markers.every((marker) => src.includes(marker));
}
