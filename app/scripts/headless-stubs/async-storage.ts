const map: Map<string, string> = ((globalThis as { __basicHeadlessAsyncStorage?: Map<string, string> })
  .__basicHeadlessAsyncStorage ??= new Map());

const api = {
  async setItem(key: string, value: string) {
    map.set(String(key), String(value));
  },
  async getItem(key: string) {
    return map.has(String(key)) ? map.get(String(key))! : null;
  },
  async multiGet(keys: string[]) {
    return keys.map((key) => {
      const k = String(key);
      return [k, map.has(k) ? map.get(k)! : null] as [string, string | null];
    });
  },
  async multiSet(pairs: [string, string][]) {
    for (const [key, value] of pairs) map.set(String(key), String(value));
  },
  async removeItem(key: string) {
    map.delete(String(key));
  },
  async multiRemove(keys: string[]) {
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
