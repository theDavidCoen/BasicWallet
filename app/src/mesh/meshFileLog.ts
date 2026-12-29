/** Short mesh file failure code. Never returns a path or file content. */

const SHORT_CODE = /^[A-Za-z0-9_]+$/;

const CODE_ALIAS: Record<string, string> = {
  PATH_JAIL: "jail",
  FILE_CAP: "cap",
  FRAGMENT_BUDGET: "fragment_budget",
  MISSING_MEDIA: "missing_media",
  MIME: "mime",
  INTERNAL: "native",
  NO_PIN: "no_pin",
  BLOCKED: "blocked",
};

export function meshFileFailCode(error: unknown): string {
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  for (const raw of [code, message]) {
    const alias = CODE_ALIAS[raw];
    if (alias) return alias;
    if (raw === "PATH_JAIL" || raw.includes("PATH_JAIL")) return "jail";
    if (SHORT_CODE.test(raw) && raw.length <= 32) return raw.toLowerCase();
  }
  return "unknown";
}

export function logMeshFileFail(code: string): void {
  const safe = SHORT_CODE.test(code) ? code : "unknown";
  console.warn("MeshFile fail", safe);
}
