/**
 * Narrow exception for the Basic dialog restyle: a frozen file may change
 * only when the Alert import moved to ui/basicAlert and the rest is identical.
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const IMPORT_STMT = /(?:^|\n)import\s[\s\S]*?from\s+["'][^"']+["']\s*;?/g;

function stripImports(src: string): string {
  return src.replace(IMPORT_STMT, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function reactNativeImportHasAlert(src: string): boolean {
  const named = /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']react-native["']/g;
  let match: RegExpExecArray | null;
  while ((match = named.exec(src))) {
    const names = match[1] ?? "";
    if (
      names.split(",").some((part) => {
        const ident = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]?.trim();
        return ident === "Alert";
      })
    ) {
      return true;
    }
  }
  return /import\s+Alert\s+from\s+["']react-native["']/.test(src);
}

export function isBasicAlertImportOnlyChange(
  repoRoot: string,
  rel: string,
  baseRef: string,
): boolean {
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
  if (!/import\s+\{\s*Alert\s*\}\s+from\s+["'][^"']*ui\/basicAlert["']/.test(after)) {
    return false;
  }
  if (reactNativeImportHasAlert(after)) return false;
  return stripImports(before) === stripImports(after);
}
