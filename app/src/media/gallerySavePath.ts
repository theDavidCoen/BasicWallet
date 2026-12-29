/** Pure gallery-save path rules. Native GallerySave enforces the same jail. */

export const GALLERY_SAVE_MIMES = ["image/jpeg", "image/png", "image/webp"] as const;

export function stripGalleryFileScheme(path: string): string {
  return path.startsWith("file://") ? path.slice("file://".length) : path;
}

export function galleryPathHasForbiddenChars(path: string): boolean {
  return path.includes("..") || path.includes("\\") || path.includes("\0");
}

export function normalizeGalleryMime(mime: string): string | null {
  const bare = mime.trim().toLowerCase().split(";")[0]?.trim() ?? "";
  if (bare === "image/jpg") return "image/jpeg";
  if (bare === "image/jpeg" || bare === "image/png" || bare === "image/webp") return bare;
  return null;
}

export function canonicalPathInsideRoot(canonicalPath: string, canonicalRoot: string): boolean {
  const path = canonicalPath.replace(/\/$/, "");
  const root = canonicalRoot.replace(/\/$/, "");
  if (!path || !root) return false;
  return path === root || path.startsWith(`${root}/`);
}

/**
 * A symlink rejects the save only when it sits inside the jail.
 * Android exposes app data as /data/user/0, a symlink to /data/data.
 * That platform alias is above the jail and must not reject a real file.
 */
export function symlinkComponentRejectsSave(opts: {
  componentIsSymlink: boolean;
  componentCanonical: string;
  jailCanonical: string;
}): boolean {
  if (!opts.componentIsSymlink) return false;
  const jail = opts.jailCanonical.replace(/\/$/, "");
  const component = opts.componentCanonical.replace(/\/$/, "");
  if (canonicalPathInsideRoot(component, jail)) return true;
  if (jail === component || jail.startsWith(`${component}/`)) return false;
  return true;
}

export function gallerySavePathAccepted(opts: {
  rawPath: string;
  canonicalPath: string;
  jailCanonical: string;
  symlinkInsideJail: boolean;
}): boolean {
  const raw = stripGalleryFileScheme(opts.rawPath);
  if (galleryPathHasForbiddenChars(opts.rawPath) || galleryPathHasForbiddenChars(raw)) return false;
  if (opts.symlinkInsideJail) return false;
  return canonicalPathInsideRoot(opts.canonicalPath, opts.jailCanonical);
}
