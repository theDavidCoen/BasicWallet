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
const HOME_HOSTNAME_RE =
  /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$/;
const HOME_IPV4_RE =
  /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const HOME_IPV6_RE = /^\[[0-9A-Fa-f:.]+\]$/;
const HOME_HOST_CHARS_RE = /^[A-Za-z0-9.\-:\[\]]+$/;

function homeUrlPortAllowed(port: string): boolean {
  if (!port) return true;
  if (!/^\d{1,5}$/.test(port)) return false;
  const n = Number(port);
  return n >= 1 && n <= 65535;
}

function homeUrlHostAllowed(hostname: string, port: string): boolean {
  if (!hostname || !HOME_HOST_CHARS_RE.test(hostname)) return false;
  if (!homeUrlPortAllowed(port)) return false;
  return HOME_HOSTNAME_RE.test(hostname) || HOME_IPV4_RE.test(hostname) || HOME_IPV6_RE.test(hostname);
}

/**
 * Accept a saved home URL only when it is https, has no userinfo, and the host
 * is a strict ASCII hostname, IPv4 address, or bracketed IPv6 address.
 * Rejected inputs never contribute a substring to the return value.
 */
function acceptedHomeDisplayUrl(raw: string): URL | null {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  if (/[^\x20-\x7E]/.test(trimmed)) return null;
  if (trimmed.includes("%") || trimmed.includes("@") || /\s/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (!homeUrlHostAllowed(parsed.hostname, parsed.port)) return null;
  return parsed;
}

/** Host label for logs and UI. Unaccepted values become the fixed label home-server. */
export function homeUrlLogLabel(raw: string): string {
  const parsed = acceptedHomeDisplayUrl(raw);
  if (!parsed?.host) return HOME_URL_PLACEHOLDER;
  return parsed.host;
}

/**
 * Saved home URL for display. Accepted https URLs keep host and path with no userinfo.
 * Every other value becomes the fixed label home-server. Does not rewrite storage.
 */
export function homeUrlWithoutUserinfo(raw: string): string {
  const parsed = acceptedHomeDisplayUrl(raw);
  if (!parsed) return HOME_URL_PLACEHOLDER;
  parsed.username = "";
  parsed.password = "";
  const out = parsed.toString();
  if (out.includes("@") || out.includes("%") || /[^\x20-\x7E]/.test(out)) {
    return HOME_URL_PLACEHOLDER;
  }
  return out;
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
