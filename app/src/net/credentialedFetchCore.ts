/**
 * Credentialed fetch policy. Callers pass the fetch implementation.
 * No expo/fetch import. No React Native import. No global fetch.
 */

export type CredentialedFetchImpl = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export const CREDENTIALED_FETCH_IMPL = "expo/fetch";

export function isApprovedInsecureCredentialUrl(_url: URL): boolean {
  return false;
}

export function credentialUrlNeedsHttpsUpdate(raw: string | null | undefined): boolean {
  if (raw == null) return false;
  const trimmed = String(raw).trim();
  if (!trimmed) return false;
  try {
    const url = new URL(trimmed);
    if (url.protocol === "https:" && !url.username && !url.password) return false;
    return true;
  } catch {
    return true;
  }
}

export function assertHttpsCredentialUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CredentialedFetchError("https_required", "Credentialed URL must be https");
  }
  if (url.username || url.password) {
    throw new CredentialedFetchError("https_required", "Credentialed URL must be https");
  }
  if (url.protocol !== "https:" && !isApprovedInsecureCredentialUrl(url)) {
    throw new CredentialedFetchError("https_required", "Credentialed URL must be https");
  }
  if (url.protocol !== "https:") {
    throw new CredentialedFetchError("https_required", "Credentialed URL must be https");
  }
  return url;
}

export type CredentialedFetchErrorCode =
  | "https_required"
  | "redirect_refused"
  | "runtime_untrusted"
  | "expo_fetch_unavailable";

export class CredentialedFetchError extends Error {
  readonly code: CredentialedFetchErrorCode;

  constructor(code: CredentialedFetchErrorCode, message: string) {
    super(message);
    this.name = "CredentialedFetchError";
    this.code = code;
  }
}

export async function credentialedFetchWith(
  fetchImpl: CredentialedFetchImpl,
  input: string,
  init?: RequestInit,
): Promise<Response> {
  const requested = assertHttpsCredentialUrl(input);
  const response = await fetchImpl(input, { ...init, redirect: "manual" });
  const status = response.status;
  if ((status >= 300 && status <= 399) || response.type === "opaqueredirect") {
    console.warn(`[basic] credentialed fetch refused redirect status=${status}`);
    throw new CredentialedFetchError("redirect_refused", "Credentialed fetch refused redirect");
  }
  if (response.url) {
    let finalUrl: URL;
    try {
      finalUrl = new URL(response.url);
    } catch {
      throw new CredentialedFetchError("redirect_refused", "Credentialed fetch refused redirect");
    }
    if (finalUrl.origin !== requested.origin) {
      throw new CredentialedFetchError("redirect_refused", "Credentialed fetch refused redirect");
    }
    if (finalUrl.protocol !== "https:" && !isApprovedInsecureCredentialUrl(finalUrl)) {
      throw new CredentialedFetchError("redirect_refused", "Credentialed fetch refused redirect");
    }
  }
  return response;
}
