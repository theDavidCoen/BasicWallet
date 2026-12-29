/** Runtime gallery permission choice. No React Native import. */

export type GalleryPermissionName = "READ_EXTERNAL_STORAGE" | "WRITE_EXTERNAL_STORAGE";

/** Photo Picker on API 33+ grants the chosen item. Older gallery access needs read storage. */
export function galleryReadPermissionForApi(apiLevel: number): GalleryPermissionName | null {
  if (apiLevel >= 33) return null;
  return "READ_EXTERNAL_STORAGE";
}

/** MediaStore insert of the app's own image needs no permission on API 29+. */
export function gallerySavePermissionForApi(apiLevel: number): GalleryPermissionName | null {
  if (apiLevel >= 29) return null;
  return "WRITE_EXTERNAL_STORAGE";
}
