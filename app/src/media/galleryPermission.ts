/** Ask for gallery or save storage permission at the moment of need. */

import { Linking, PermissionsAndroid, Platform } from "react-native";
import { t } from "../i18n/i18n";
import { beginOsPickerLatch, endOsPickerLatch } from "../security/osPickerLatch";
import { Alert } from "../ui/basicAlert";
import {
  galleryReadPermissionForApi,
  gallerySavePermissionForApi,
  type GalleryPermissionName,
} from "./galleryPermissionPolicy";

function androidApiLevel(): number {
  if (Platform.OS !== "android") return 0;
  return typeof Platform.Version === "number" ? Platform.Version : Number(Platform.Version);
}

function permissionConstant(name: GalleryPermissionName) {
  if (name === "WRITE_EXTERNAL_STORAGE") {
    return PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE;
  }
  return PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE;
}

function showDenied(kind: "read" | "save"): void {
  const message =
    kind === "save" ? t("chat.gallerySavePermissionDenied") : t("chat.galleryPermissionDenied");
  Alert.alert(message, undefined, [
    { text: t("chat.cancel"), style: "cancel" },
    {
      text: t("chat.galleryPermissionSettings"),
      onPress: () => {
        void Linking.openSettings();
      },
    },
  ]);
}

async function ensurePermission(
  name: GalleryPermissionName | null,
  kind: "read" | "save",
): Promise<boolean> {
  if (Platform.OS !== "android" || name == null) return true;
  const permission = permissionConstant(name);
  if (await PermissionsAndroid.check(permission)) return true;
  const result = await PermissionsAndroid.request(permission);
  if (result === PermissionsAndroid.RESULTS.GRANTED) return true;
  showDenied(kind);
  return false;
}

/**
 * Call only while the OS picker latch is already open.
 * The latch must stay open through the following picker.
 */
export async function ensureGalleryReadPermission(): Promise<boolean> {
  return ensurePermission(galleryReadPermissionForApi(androidApiLevel()), "read");
}

/** API 29+ MediaStore insert needs no prompt. API 28 and below latches the write prompt. */
export async function ensureGallerySavePermission(): Promise<boolean> {
  const name = gallerySavePermissionForApi(androidApiLevel());
  if (name == null) return true;
  beginOsPickerLatch();
  try {
    return await ensurePermission(name, "save");
  } finally {
    endOsPickerLatch(Date.now());
  }
}
