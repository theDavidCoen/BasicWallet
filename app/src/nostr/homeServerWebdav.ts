/**
 * WebDAV put/get for the Path C cipher blob.
 * Auth: Bearer token and/or HTTP Basic (Nextcloud app password).
 */

import { base64 } from "@scure/base";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import type { CipherBlob } from "./backupPackage";
import {
  homeCredsHaveAuth,
  loadHomeServerCreds,
  type HomeServerCreds,
} from "./homeServerCreds";
import { credentialedFetch } from "../net/credentialedFetch";

export const HOME_BACKUP_FILENAME = "basic-wallet-backup.v1.json";
export const HOME_BACKUP_DIR = "BasicWallet";

function trimSlash(u: string): string {
  return u.trim().replace(/\/+$/, "");
}

/**
 * Resolve the file URL to PUT/GET.
 * - Full DAV/file URL ending in .json → as-is
 * - DAV directory → append filename
 * - Nextcloud origin + username → …/remote.php/dav/files/{user}/BasicWallet/filename
 * - Generic origin → {origin}/basic-wallet-backup.v1.json
 */
export function resolveHomeBackupFileUrl(
  baseUrl: string,
  username?: string | null,
): string {
  const u = trimSlash(baseUrl);
  if (!u) throw new Error("Home server URL is empty");
  if (!/^https:\/\//i.test(u)) {
    throw new Error("Home server URL must be https");
  }
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    throw new Error("Home server URL must be https");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Home server URL must be https and must not include credentials");
  }
  if (/\.json$/i.test(u)) return u;
  if (/\/remote\.php\/dav\//i.test(u)) {
    return `${u}/${HOME_BACKUP_FILENAME}`;
  }
  if (username?.trim()) {
    const user = encodeURIComponent(username.trim());
    return `${u}/remote.php/dav/files/${user}/${HOME_BACKUP_DIR}/${HOME_BACKUP_FILENAME}`;
  }
  return `${u}/${HOME_BACKUP_FILENAME}`;
}

const HOME_URL_PLACEHOLDER = "home-server";

/**
 * Split a home URL into optional scheme://, authority, and the rest.
 * Scheme requires :// so a schemeless user:password@host value stays in authority.
 */
function splitHomeUrlParts(raw: string): { scheme: string; authority: string; rest: string } {
  const match = raw.match(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//);
  const scheme = match ? match[0] : "";
  const after = raw.slice(scheme.length);
  const cut = after.search(/[/?#]/);
  if (cut < 0) return { scheme, authority: after, rest: "" };
  return { scheme, authority: after.slice(0, cut), rest: after.slice(cut) };
}

/** Drop everything through the last '@' in the authority. Does not rewrite storage. */
function stripHomeUrlUserinfoText(raw: string): string {
  const { scheme, authority, rest } = splitHomeUrlParts(raw);
  const at = authority.lastIndexOf("@");
  const hostish = (at >= 0 ? authority.slice(at + 1) : authority).trim();
  return `${scheme}${hostish}${rest}`;
}

function homeUrlAuthorityHasUserinfo(raw: string): boolean {
  return splitHomeUrlParts(raw).authority.includes("@");
}

/** Host part after userinfo is removed. Empty when the host cannot be read safely. */
function homeUrlHostPart(raw: string): string {
  const stripped = stripHomeUrlUserinfoText(raw.trim());
  if (!stripped || homeUrlAuthorityHasUserinfo(stripped)) return "";
  try {
    const parsed = new URL(stripped);
    if (parsed.host) return parsed.host;
  } catch {
    /* fall through to the authority text */
  }
  const host = splitHomeUrlParts(stripped).authority.trim();
  if (!host || host.includes("@") || /\s/.test(host)) return "";
  return host;
}

/** Host label for logs and UI. Never includes URL userinfo. */
export function homeUrlLogLabel(raw: string): string {
  return homeUrlHostPart(String(raw ?? "")) || HOME_URL_PLACEHOLDER;
}

/**
 * Saved home URL with username and password removed. Does not rewrite storage.
 * Unparseable or schemeless values never fall back to the raw saved string.
 */
export function homeUrlWithoutUserinfo(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return HOME_URL_PLACEHOLDER;

  const stripped = stripHomeUrlUserinfoText(trimmed);
  if (
    !stripped ||
    homeUrlAuthorityHasUserinfo(stripped) ||
    (homeUrlAuthorityHasUserinfo(trimmed) && stripped === trimmed)
  ) {
    return homeUrlHostPart(trimmed) || HOME_URL_PLACEHOLDER;
  }

  try {
    const parsed = new URL(stripped);
    if (parsed.protocol === "https:" && parsed.host && !parsed.username && !parsed.password) {
      parsed.username = "";
      parsed.password = "";
      const out = parsed.toString();
      if (!homeUrlAuthorityHasUserinfo(out)) return out;
    }
  } catch {
    /* show host or placeholder below */
  }

  return homeUrlHostPart(stripped) || HOME_URL_PLACEHOLDER;
}

function parentCollectionUrl(fileUrl: string): string | null {
  const i = fileUrl.lastIndexOf("/");
  if (i <= "https://x".length) return null;
  return fileUrl.slice(0, i);
}

function authHeaders(creds: HomeServerCreds): Record<string, string> {
  const h: Record<string, string> = {};
  if (creds.username && creds.password) {
    const raw = `${creds.username}:${creds.password}`;
    h.Authorization = `Basic ${base64.encode(utf8ToBytes(raw))}`;
    return h;
  }
  if (creds.token) {
    h.Authorization = `Bearer ${creds.token}`;
  }
  return h;
}

async function ensureCollection(
  collectionUrl: string,
  headers: Record<string, string>,
): Promise<void> {
  // MKCOL is idempotent enough: 201 created, 405/409 already exists.
  const res = await credentialedFetch(collectionUrl, {
    method: "MKCOL",
    headers: { ...headers, Accept: "*/*" },
  });
  if (res.ok || res.status === 405 || res.status === 409) {
    return;
  }
  // Some servers reject MKCOL without auth differently — ignore if PUT may still work.
  if (res.status === 401 || res.status === 403) {
    const t = (await res.text().catch(() => "")).slice(0, 120);
    throw new Error(t || `WebDAV MKCOL failed (${res.status})`);
  }
}

async function tryBreakNextcloudUserLock(
  fileUrl: string,
  headers: Record<string, string>,
): Promise<void> {
  // Nextcloud files_lock: owner unlock via UNLOCK + X-User-Lock (no Sabre token).
  try {
    const res = await credentialedFetch(fileUrl, {
      method: "UNLOCK",
      headers: {
        ...headers,
        "X-User-Lock": "1",
        Accept: "*/*",
      },
    });
    console.warn("[basic] home WebDAV unlock", res.status, homeUrlLogLabel(fileUrl));
  } catch (e) {
    console.warn("[basic] home WebDAV unlock failed", e);
  }
}

function webdavErrorMessage(status: number, body: string): string {
  if (
    status === 423 ||
    /Sabre\\DAV\\Exception\\Locked/i.test(body) ||
    /<s:exception>[^<]*Locked/i.test(body)
  ) {
    return (
      "Nextcloud file is locked (often by the Nextcloud mobile/desktop client). " +
      "Close or pause that sync, unlock BasicWallet/basic-wallet-backup.v1.json, then retry."
    );
  }
  return body.slice(0, 180) || `Home upload failed (HTTP ${status})`;
}

export async function uploadHomeBackupCipher(
  homeUrl: string,
  blob: CipherBlob,
  credsOverride?: HomeServerCreds,
): Promise<{ fileUrl: string }> {
  const creds = credsOverride ?? (await loadHomeServerCreds());
  if (!homeUrl.trim()) {
    throw new Error("Home server URL required");
  }
  if (!homeCredsHaveAuth(creds)) {
    throw new Error(
      "Home server credentials required (Bearer token or username + app password)",
    );
  }
  const fileUrl = resolveHomeBackupFileUrl(homeUrl, creds.username);
  const headers = {
    ...authHeaders(creds),
    "Content-Type": "application/json",
    Accept: "application/json, */*",
    Overwrite: "T",
  };

  const parent = parentCollectionUrl(fileUrl);
  if (parent && /\/BasicWallet$/i.test(parent)) {
    try {
      await ensureCollection(parent, headers);
    } catch (e) {
      console.warn("[basic] home MKCOL", e);
      // continue — folder may already exist
    }
  }

  console.warn("[basic] home backup PUT", homeUrlLogLabel(fileUrl));
  const body = JSON.stringify(blob);
  let res = await credentialedFetch(fileUrl, {
    method: "PUT",
    headers,
    body,
  });
  if (!res.ok && res.status === 423) {
    const lockedBody = await res.text().catch(() => "");
    console.warn("[basic] home backup locked, unlocking", homeUrlLogLabel(fileUrl), lockedBody.slice(0, 120));
    await tryBreakNextcloudUserLock(fileUrl, headers);
    res = await credentialedFetch(fileUrl, {
      method: "PUT",
      headers,
      body,
    });
  }
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(webdavErrorMessage(res.status, t));
  }
  return { fileUrl };
}

export async function downloadHomeBackupCipher(
  homeUrl: string,
  credsOverride?: HomeServerCreds,
): Promise<CipherBlob> {
  const creds = credsOverride ?? (await loadHomeServerCreds());
  const fileUrl = resolveHomeBackupFileUrl(homeUrl, creds.username);
  const res = await credentialedFetch(fileUrl, {
    method: "GET",
    headers: {
      ...authHeaders(creds),
      Accept: "application/json, */*",
    },
  });
  if (!res.ok) {
    const t = (await res.text().catch(() => "")).slice(0, 180);
    throw new Error(t || `Home download failed (HTTP ${res.status})`);
  }
  const json = (await res.json()) as Partial<CipherBlob>;
  if (!json.saltHex || !json.ivHex || !json.ciphertextHex) {
    throw new Error("Home server returned an invalid backup file");
  }
  return {
    saltHex: json.saltHex,
    ivHex: json.ivHex,
    ciphertextHex: json.ciphertextHex,
    iters: typeof json.iters === "number" ? json.iters : undefined,
  };
}
