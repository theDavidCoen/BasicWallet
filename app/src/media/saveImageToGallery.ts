import { NativeModules, Platform } from "react-native";
import { normalizeGalleryMime, stripGalleryFileScheme } from "./gallerySavePath";

type GallerySaveNative = {
  saveImage: (path: string, mime: string, attachmentId: string) => Promise<boolean>;
};

export async function saveImageToGallery(
  path: string,
  mime: string,
  attachmentId: string,
): Promise<void> {
  if (Platform.OS !== "android") {
    throw new Error("Gallery save is Android only.");
  }
  const mod = NativeModules.GallerySave as GallerySaveNative | undefined;
  if (!mod?.saveImage) {
    throw new Error("Gallery save is unavailable.");
  }
  const normalized = normalizeGalleryMime(mime);
  if (!normalized) {
    throw new Error("Gallery save mime is not a jpeg, png, or webp.");
  }
  await mod.saveImage(stripGalleryFileScheme(path), normalized, attachmentId);
}
