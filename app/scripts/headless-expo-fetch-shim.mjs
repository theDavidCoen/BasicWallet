export async function fetch(input, init) {
  globalThis.__basicHeadlessExpoFetchCalls =
    (globalThis.__basicHeadlessExpoFetchCalls ?? 0) + 1;
  return globalThis.fetch(input, init);
}
export const __BASIC_HEADLESS_EXPO_FETCH_SHIM__ = true;
