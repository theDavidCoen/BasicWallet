const map: Map<string, string> = ((globalThis as { __basicHeadlessSecureStore?: Map<string, string> })
  .__basicHeadlessSecureStore ??= new Map());

export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 1;
export const AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY = 2;

export async function setItemAsync(key: string, value: string) {
  map.set(String(key), String(value));
}
export async function getItemAsync(key: string) {
  return map.has(String(key)) ? map.get(String(key))! : null;
}
export async function deleteItemAsync(key: string) {
  map.delete(String(key));
}

export default {
  WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
  setItemAsync,
  getItemAsync,
  deleteItemAsync,
};
