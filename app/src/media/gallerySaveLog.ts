/** Short gallery-save failure code. Never returns a path or file content. */

const SHORT_CODE = /^[A-Za-z0-9_]+$/;

export function gallerySaveFailCode(error: unknown): string {
  if (error && typeof error === "object") {
    const message = "message" in error ? String((error as { message?: unknown }).message ?? "") : "";
    if (SHORT_CODE.test(message)) return message;
    const code = "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
    if (SHORT_CODE.test(code)) return code;
  }
  if (error instanceof Error && SHORT_CODE.test(error.message)) return error.message;
  return "unknown";
}

export function logGallerySaveFail(error: unknown): void {
  console.warn("GallerySave fail", gallerySaveFailCode(error));
}
