/** Pure mesh path jail helpers. Canonical paths decide membership. */

export function meshPathHasForbiddenChars(path: string): boolean {
  return path.includes("..") || path.includes("\\") || path.includes("\0");
}

export function meshCanonicalInsideRoot(canonicalPath: string, canonicalRoot: string): boolean {
  const path = canonicalPath.replace(/\/$/, "");
  const root = canonicalRoot.replace(/\/$/, "");
  if (!path || !root) return false;
  return path === root || path.startsWith(`${root}/`);
}

/**
 * Raw /data/user/0 and /data/data are the same app directory on Android.
 * A prefix check on the raw strings rejects a canonical inbound path.
 */
export function meshRawPrefixWouldRejectAlias(rawPath: string, rawRoot: string): boolean {
  const path = rawPath.startsWith("file://") ? rawPath.slice("file://".length) : rawPath;
  const root = (rawRoot.startsWith("file://") ? rawRoot.slice("file://".length) : rawRoot).replace(/\/$/, "");
  return path !== root && !path.startsWith(`${root}/`);
}
