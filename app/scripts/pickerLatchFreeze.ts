/**
 * Narrow freeze exception for the picker latch and splash release on Unlock.
 * Only AppLockGate.tsx (allowed fragments) and the new osPickerLatch.ts may change
 * under the security freeze.
 */
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const APP_LOCK = "app/src/security/AppLockGate.tsx";
const PICKER_LATCH = "app/src/security/osPickerLatch.ts";

function stripOnce(src: string, fragment: string): string {
  const idx = src.indexOf(fragment);
  if (idx < 0) return src;
  return src.slice(0, idx) + src.slice(idx + fragment.length);
}

function stripAllowedAppLockFragments(src: string): string {
  let out = src;
  out = stripOnce(out, `import { releaseSplash } from "../boot/splashHold";\n`);
  out = stripOnce(
    out,
    `import {\n  clearOsPickerLockRequired,\n  noteOsPickerActive,\n  noteOsPickerBackground,\n  readOsPickerLatchView,\n} from "./osPickerLatch";\n`,
  );
  out = stripOnce(out, `          onLayout={() => releaseSplash()}\n`);
  out = stripOnce(
    out,
    `        const pickerBg = noteOsPickerBackground(Date.now());
        if (pickerBg === "exempt") {
          lockBackupPassphraseSession();
          return;
        }
        if (pickerBg === "lock") {
          abortStaleBioAuth();
          lockBackupPassphraseSession();
          if (lockEnabled && hasWallet) {
            unlockedRef.current = false;
            setUnlocked(false);
            setMode("bio");
            setLockEpoch((n) => n + 1);
          }
          return;
        }
`,
  );
  out = stripOnce(
    out,
    `        const pickerActive = noteOsPickerActive(Date.now());
        if (pickerActive === "keep") {
          return;
        }
        if (
          pickerActive === "lock" ||
          readOsPickerLatchView(Date.now()).lockRequired
        ) {
          if (lockEnabled && hasWallet) {
            abortStaleBioAuth();
            enterLocked();
            setLockEpoch((n) => n + 1);
          }
          return;
        }

`,
  );
  out = stripOnce(out, `    clearOsPickerLockRequired();\n`);
  return out;
}

function countToken(src: string, token: string): number {
  return src.split(token).length - 1;
}

export function isPickerLatchFreezeException(
  repoRoot: string,
  rel: string,
  baseRef: string,
): boolean {
  if (rel === PICKER_LATCH) {
    let baseHas = true;
    try {
      execSync(`git cat-file -e ${baseRef}:${rel}`, {
        cwd: repoRoot,
        stdio: "ignore",
      });
    } catch {
      baseHas = false;
    }
    if (baseHas) return false;
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) return false;
    const src = readFileSync(abs, "utf8");
    if (src.includes('from "react-native"') || src.includes("from 'react-native'")) {
      return false;
    }
    return true;
  }

  if (rel !== APP_LOCK) return false;

  let before = "";
  try {
    before = execSync(`git show ${baseRef}:${rel}`, {
      cwd: repoRoot,
      encoding: "utf8",
    });
  } catch {
    return false;
  }
  let after = "";
  try {
    after = readFileSync(join(repoRoot, rel), "utf8");
  } catch {
    return false;
  }
  if (before === after) return true;
  if (countToken(after, "useRef") !== countToken(before, "useRef")) return false;
  if (countToken(after, "useEffect") !== countToken(before, "useEffect")) return false;
  if (countToken(after, "sub.remove()") !== countToken(before, "sub.remove()")) return false;
  return stripAllowedAppLockFragments(after) === before;
}
