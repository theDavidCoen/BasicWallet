/** Copied filename and MIME rules. Mesh modules must not import the chat marker module. */

const SEND_MIME = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
  "text/plain",
]);

const PREVIEW_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);

export const MESH_PEER_ID_RE = /^[0-9a-f]{16}$/;
export const MESH_MESSAGE_ID_RE = /^[A-Za-z0-9._-]{1,80}(#[0-9]{1,8})?$/;

export function sanitizeChatFileName(raw: string): string {
  let name = raw.replace(/\\/g, "/");
  const slash = name.lastIndexOf("/");
  if (slash >= 0) name = name.slice(slash + 1);
  name = name.replace(/[\u0000-\u001f\u007f]/g, "");
  name = name.replace(/[^A-Za-z0-9._ -]/g, "");
  name = name.trim();
  if (!name || name === "." || name === "..") return "file.bin";
  const dot = name.lastIndexOf(".");
  let stem = dot > 0 ? name.slice(0, dot) : name;
  let ext = dot > 0 ? name.slice(dot) : "";
  if (stem.length > 64) stem = stem.slice(0, 64);
  let full = stem + ext;
  if (full.length > 80) full = full.slice(0, 80);
  if (!full || full === "." || full === "..") return "file.bin";
  return full;
}

export function sanitizeChatMime(raw: string): string {
  let mime = raw.trim().toLowerCase();
  const semi = mime.indexOf(";");
  if (semi >= 0) mime = mime.slice(0, semi).trim();
  if (mime === "image/jpg") mime = "image/jpeg";
  if (mime.length > 127) mime = mime.slice(0, 127);
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime)) {
    return "application/octet-stream";
  }
  return mime;
}

/** Document pickers often omit the MIME type. Infer a sendable type from the name. */
export function resolveMeshSendMime(mime: string | null | undefined, fileName: string): string {
  const sanitized = sanitizeChatMime(mime ?? "");
  if (sanitized !== "application/octet-stream") return sanitized;
  const lower = fileName.trim().toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".txt")) return "text/plain";
  return "application/octet-stream";
}

export function meshSendMimeAllowed(mime: string): boolean {
  return SEND_MIME.has(sanitizeChatMime(mime));
}

export function meshPreviewMimeAllowed(mime: string): boolean {
  return PREVIEW_MIME.has(sanitizeChatMime(mime));
}

export function meshPeerIdOk(peerIdHex: string): boolean {
  return MESH_PEER_ID_RE.test(peerIdHex.trim().toLowerCase());
}

export function meshMessageIdOk(messageId: string): boolean {
  if (messageId.includes("/") || messageId.includes("\\") || messageId.includes("..")) return false;
  return MESH_MESSAGE_ID_RE.test(messageId);
}
