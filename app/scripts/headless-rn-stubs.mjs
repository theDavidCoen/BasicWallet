const SHIM_URL = new URL("./headless-expo-fetch-shim.mjs", import.meta.url).href;

const STUB_PREFIX = "basic-headless-stub:";

function stubUrl(name) {
  return `${STUB_PREFIX}${name}`;
}

const STUB_SOURCES = {
  "react-native": `
    export const Platform = {
      OS: "android",
      constants: { Brand: "Headless", Model: "Node", Manufacturer: "Headless" },
    };
    export const AppState = {
      addEventListener(_event, _handler) {
        return { remove() {} };
      },
    };
    export default { Platform, AppState };
  `,
  "@react-native-async-storage/async-storage": `
    const map = (globalThis.__basicHeadlessAsyncStorage ??= new Map());
    const api = {
      async setItem(key, value) {
        map.set(String(key), String(value));
      },
      async getItem(key) {
        return map.has(String(key)) ? map.get(String(key)) : null;
      },
      async multiGet(keys) {
        return keys.map((key) => {
          const k = String(key);
          return [k, map.has(k) ? map.get(k) : null];
        });
      },
      async multiSet(pairs) {
        for (const [key, value] of pairs) map.set(String(key), String(value));
      },
      async removeItem(key) {
        map.delete(String(key));
      },
      async multiRemove(keys) {
        for (const key of keys) map.delete(String(key));
      },
      async clear() {
        map.clear();
      },
    };
    export default api;
    export const setItem = api.setItem;
    export const getItem = api.getItem;
    export const multiGet = api.multiGet;
  `,
  "expo-secure-store": `
    const map = (globalThis.__basicHeadlessSecureStore ??= new Map());
    export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 1;
    export const AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY = 2;
    export async function setItemAsync(key, value) {
      map.set(String(key), String(value));
    }
    export async function getItemAsync(key) {
      return map.has(String(key)) ? map.get(String(key)) : null;
    }
    export async function deleteItemAsync(key) {
      map.delete(String(key));
    }
    export default {
      WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
      setItemAsync,
      getItemAsync,
      deleteItemAsync,
    };
  `,
  "expo-crypto": `
    export async function getRandomBytesAsync(count) {
      const out = new Uint8Array(count);
      for (let i = 0; i < count; i++) out[i] = (i * 17 + 31) & 0xff;
      return out;
    }
    export function getRandomBytes(count) {
      const out = new Uint8Array(count);
      for (let i = 0; i < count; i++) out[i] = (i * 17 + 31) & 0xff;
      return out;
    }
    export default { getRandomBytesAsync, getRandomBytes };
  `,
  "expo-notifications": `
    export const AndroidImportance = { HIGH: 4, DEFAULT: 3, MAX: 5 };
    export const AndroidNotificationVisibility = { PRIVATE: 0, PUBLIC: 1 };
    export const PermissionStatus = { GRANTED: "granted", DENIED: "denied", UNDETERMINED: "undetermined" };
    export const IosAuthorizationStatus = { PROVISIONAL: 3 };
    export async function getDevicePushTokenAsync() {
      const data = globalThis.__basicHeadlessFcmToken ?? "fcm-headless-token-xxxxxxxxxxxxxxxxxxxx";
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
  `,
  "expo-sqlite": `
    function makeDb() {
      return {
        execSync() {},
        runSync() {
          return { changes: 0, lastInsertRowId: 0 };
        },
        getFirstSync(sql) {
          const text = String(sql ?? "");
          if (/cipher_version/i.test(text)) return { cipher_version: "4.5.0" };
          if (/count\\(/i.test(text)) return { c: 0 };
          return null;
        },
        getAllSync() {
          return [];
        },
        closeSync() {},
      };
    }
    export function openDatabaseSync() {
      return makeDb();
    }
    export function deleteDatabaseSync() {}
    export default { openDatabaseSync, deleteDatabaseSync };
  `,
  "expo-device": `
    export const brand = "Headless";
    export const modelName = "Node";
    export const modelId = "headless-node";
    export default { brand, modelName, modelId };
  `,
};

const STUB_SPECIFIERS = new Set(Object.keys(STUB_SOURCES));

function stubNameForSpecifier(specifier) {
  if (STUB_SPECIFIERS.has(specifier)) return specifier;
  if (specifier === "expo/fetch" || specifier.startsWith("expo/fetch/")) return "expo/fetch";
  return null;
}

function stubNameForUrl(url) {
  if (typeof url !== "string") return null;
  if (url.includes("/node_modules/expo/fetch") || url.includes("/node_modules/expo/src/winter/fetch")) {
    return "expo/fetch";
  }
  if (url.includes("/node_modules/react-native/")) return "react-native";
  if (url.includes("/node_modules/@react-native-async-storage/async-storage/")) {
    return "@react-native-async-storage/async-storage";
  }
  if (url.includes("/node_modules/expo-secure-store/")) return "expo-secure-store";
  if (url.includes("/node_modules/expo-crypto/")) return "expo-crypto";
  if (url.includes("/node_modules/expo-notifications/")) return "expo-notifications";
  if (url.includes("/node_modules/expo-sqlite/")) return "expo-sqlite";
  if (url.includes("/node_modules/expo-device/")) return "expo-device";
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  const direct = stubNameForSpecifier(specifier);
  if (direct === "expo/fetch") {
    return { url: SHIM_URL, shortCircuit: true };
  }
  if (direct) {
    return { url: stubUrl(direct), shortCircuit: true };
  }
  const resolved = await nextResolve(specifier, context);
  const fromUrl = stubNameForUrl(resolved?.url);
  if (fromUrl === "expo/fetch") {
    return { url: SHIM_URL, shortCircuit: true };
  }
  if (fromUrl) {
    return { url: stubUrl(fromUrl), shortCircuit: true };
  }
  return resolved;
}

export async function load(url, context, nextLoad) {
  if (typeof url === "string" && url.startsWith(STUB_PREFIX)) {
    const name = url.slice(STUB_PREFIX.length);
    const source = STUB_SOURCES[name];
    if (!source) {
      throw new Error(`Unknown headless stub: ${name}`);
    }
    return { format: "module", source, shortCircuit: true };
  }
  return nextLoad(url, context);
}
