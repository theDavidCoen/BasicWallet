import { fetch as expoCredentialedFetch } from "expo/fetch";
import {
  credentialedFetchWith,
  CredentialedFetchError,
  type CredentialedFetchImpl,
} from "./credentialedFetchCore";

export {
  assertHttpsCredentialUrl,
  credentialUrlNeedsHttpsUpdate,
  isApprovedInsecureCredentialUrl,
  CredentialedFetchError,
  CREDENTIALED_FETCH_IMPL,
} from "./credentialedFetchCore";

function assertExpoFetchBinding(): void {
  if (typeof expoCredentialedFetch !== "function") {
    throw new CredentialedFetchError(
      "expo_fetch_unavailable",
      "Credentialed fetch unavailable: expo/fetch did not export fetch",
    );
  }
  const flag = process.env.EXPO_PUBLIC_USE_RN_FETCH;
  if (flag === "1" || flag === "true") {
    throw new CredentialedFetchError(
      "runtime_untrusted",
      "Credentialed fetch refused: EXPO_PUBLIC_USE_RN_FETCH is set",
    );
  }
}

/** Compile-time signature check. `npm run typecheck` fails if this drifts. */
const expoFetchSignature: CredentialedFetchImpl = (input, init) =>
  expoCredentialedFetch(input, init) as Promise<Response>;

let loggedImpl = false;

export async function credentialedFetch(
  input: string,
  init?: RequestInit,
): Promise<Response> {
  assertExpoFetchBinding();
  if (!loggedImpl) {
    loggedImpl = true;
    console.warn("[basic] credentialed fetch impl=expo/fetch redirect=manual");
  }
  return credentialedFetchWith(expoFetchSignature, input, init);
}
