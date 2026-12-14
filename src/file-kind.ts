/**
 * Notes and attachments sync differently.
 *
 * Notes (the files Obsidian itself edits as text) are read and written as
 * text, with the protection for a note being typed in. Every other file is
 * handled as raw bytes, so an image, a PDF or a spreadsheet arrives exactly
 * as it left. Reading one of those as text and saving it again destroys it,
 * which is what versions before 0.11 did.
 *
 * Bytes are the default: a file type missing from the list below is copied
 * exactly, whatever it holds.
 */

/** A file's content: a string for a note, raw bytes for anything else. */
export type Content = string | ArrayBuffer;

const TEXT_EXTENSIONS = new Set(["md", "canvas", "base"]);

/** Bigger files are left out of the sync. The relay holds a whole file in memory. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

function extension(path: string): string {
  const name = path.split("/").pop() ?? path;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function isTextPath(path: string): boolean {
  return TEXT_EXTENSIONS.has(extension(path));
}

const CONTENT_TYPES: Record<string, string> = {
  md: "text/markdown",
  canvas: "application/json",
  json: "application/json",
  txt: "text/plain",
  csv: "text/csv",
  css: "text/css",
  html: "text/html",
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  heic: "image/heic",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  mp4: "video/mp4",
  mov: "video/quicktime",
  zip: "application/zip",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** The Content-Type to upload a file with; the relay stores it with the file. */
export function contentTypeFor(path: string): string {
  const ext = extension(path);
  return CONTENT_TYPES[ext] ?? (isTextPath(path) ? "text/plain" : "application/octet-stream");
}

/**
 * Where the local version of a file is kept when the cloud's version wins.
 * A note: `<note>.conflict.md`, then `<note>.2.conflict.md`, and so on. Any
 * other file keeps its extension so it still opens: `photo.conflict.jpg`,
 * then `photo.2.conflict.jpg`. The relay leaves both shapes out of search.
 */
export function conflictCopyPath(path: string, n: number): string {
  const tag = n === 1 ? "conflict" : `${n}.conflict`;
  if (isTextPath(path)) return `${path}.${tag}.md`;
  const ext = extension(path);
  return ext ? `${path.slice(0, -(ext.length + 1))}.${tag}.${path.slice(-ext.length)}` : `${path}.${tag}`;
}

export function sameContent(a: Content, b: Content): boolean {
  if (typeof a === "string" || typeof b === "string") return a === b;
  if (a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

export async function hashContent(content: Content): Promise<string> {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Past this size the check below isn't run (it holds the file as text twice). */
const MAX_TEXT_READING_CHECK_BYTES = 10 * 1024 * 1024;

/**
 * True if `mangled` is what `original` turns into when it is read as text and
 * saved again: how plugins before 0.11 uploaded every attachment. Then
 * `original` is the real file and `mangled` a ruined copy of it, not a
 * different version, so the sync repairs it instead of calling a conflict.
 *
 * Reading bytes that aren't text puts U+FFFD wherever they don't decode.
 * Devices disagree on how many they put in a row, so runs count as one.
 */
export function isTextReadingOf(mangled: ArrayBuffer, original: ArrayBuffer): boolean {
  if (Math.max(mangled.byteLength, original.byteLength) > MAX_TEXT_READING_CHECK_BYTES) return false;
  if (strictText(original) !== null) return false; // real text survives being read as text
  const text = strictText(mangled);
  if (text === null || !text.includes("�")) return false;
  const collapse = (s: string) => s.replace(/�+/g, "�");
  const reading = new TextDecoder("utf-8", { ignoreBOM: true }).decode(original);
  return collapse(reading) === collapse(text);
}

function strictText(bytes: ArrayBuffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}
