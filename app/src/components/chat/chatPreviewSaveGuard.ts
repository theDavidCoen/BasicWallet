/** Save from the image preview must leave the current route unchanged. */

export function previewSaveKeepsRoute(openedRouteKey: string, currentRouteKey: string): boolean {
  return openedRouteKey.length > 0 && openedRouteKey === currentRouteKey;
}
