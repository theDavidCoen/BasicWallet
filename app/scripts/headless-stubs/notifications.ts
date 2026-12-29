export const AndroidImportance = { HIGH: 4, DEFAULT: 3, MAX: 5 };
export const AndroidNotificationVisibility = { PRIVATE: 0, PUBLIC: 1 };
export const PermissionStatus = {
  GRANTED: "granted",
  DENIED: "denied",
  UNDETERMINED: "undetermined",
};
export const IosAuthorizationStatus = { PROVISIONAL: 3 };

export async function getDevicePushTokenAsync() {
  const data =
    (globalThis as { __basicHeadlessFcmToken?: string }).__basicHeadlessFcmToken ??
    "fcm-headless-token-xxxxxxxxxxxxxxxxxxxx";
  return { type: "fcm", data };
}
export async function getPermissionsAsync() {
  return { granted: true, status: "granted", ios: { status: 3 } };
}
export async function requestPermissionsAsync() {
  return { granted: true, status: "granted" };
}
export async function setNotificationChannelAsync() {
  return null;
}

export default {
  AndroidImportance,
  AndroidNotificationVisibility,
  PermissionStatus,
  IosAuthorizationStatus,
  getDevicePushTokenAsync,
  getPermissionsAsync,
  requestPermissionsAsync,
  setNotificationChannelAsync,
};
