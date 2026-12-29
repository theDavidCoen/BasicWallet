import { NativeModules, Platform } from "react-native";
import { normalizeGalleryMime, stripGalleryFileScheme } from "./gallerySavePath";
import { logGallerySaveFail } from "./gallerySaveLog";

type GallerySaveNative = {
  saveImage: (path: string, mime: string, attachmentId: string) => Promise<boolean>;
};

export async function saveImageToGallery(
  path: string,
  mime: string,
  attachmentId: string,
): Promise<void> {
  try {
    if (Platform.OS !== "android") {
      throw new Error("android_only");
    }
    const mod = NativeModules.GallerySave as GallerySaveNative | undefined;
    if (!mod?.saveImage) {
      throw new Error("unavailable");
    }
    const normalized = normalizeGalleryMime(mime);
    if (!normalized) {
      throw new Error("mime");
    }
    await mod.saveImage(stripGalleryFileScheme(path), normalized, attachmentId);
  } catch (error) {
    logGallerySaveFail(error);
    throw error;
  }
}
