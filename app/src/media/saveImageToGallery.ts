import { NativeModules, Platform } from "react-native";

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
  await mod.saveImage(path, mime, attachmentId);
}
