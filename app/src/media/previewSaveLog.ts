/** Preview-save skip reason. Never includes a path or file content. */

const SHORT_CODE = /^[a-z0-9_]+$/;

export function logPreviewSaveSkip(reason: string): void {
  const code = SHORT_CODE.test(reason) ? reason : "unknown";
  console.warn("PreviewSave skip", code);
}
