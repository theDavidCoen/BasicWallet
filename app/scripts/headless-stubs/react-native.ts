export const Platform = {
  OS: "android" as const,
  constants: { Brand: "Headless", Model: "Node", Manufacturer: "Headless" },
};
export const AppState = {
  addEventListener(_event: string, _handler: unknown) {
    return { remove() {} };
  },
};
export default { Platform, AppState };
