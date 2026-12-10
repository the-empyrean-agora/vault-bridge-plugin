/**
 * First-sync safety: decisions that keep one vault from being merged into,
 * or deleted against, another. Pure functions (no Obsidian APIs) so they can
 * be unit-tested.
 *
 * Two rules:
 *  1. Sync history belongs to one (relay, token) pair. The three-way diff
 *     reads "in history, unchanged here, missing in the cloud" as "deleted
 *     elsewhere" — so history from a different token would delete local files
 *     that simply aren't in the new token's vault. When the pair changes, the
 *     history is forgotten and the next sync is a first sync.
 *  2. A first sync into a cloud vault that already has files asks before
 *     combining anything: the same token on a second vault merges the two
 *     (the May 2026 incident), and a starter vault is never "empty".
 */

import type { FileIndexEntry } from "./index-format";

/** Fingerprint of a (relay URL, token) pair. Never stores the token itself. */
export async function historyBinding(relayUrl: string, token: string): Promise<string> {
  const data = new TextEncoder().encode(`${relayUrl.replace(/\/+$/, "")}\n${token.trim()}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Whether stored sync history may be used with the current settings.
 * History saved before bindings existed (stored undefined) is trusted once:
 * it was built with the settings the user has now, and forgetting it would
 * make every existing install re-confirm on update.
 */
export function historyStillValid(stored: string | undefined, current: string): boolean {
  return stored === undefined || stored === current;
}

/** A first sync (no history on this device) into a cloud vault that has files. */
export function needsFirstSyncCheck(
  lastKnownFiles: Record<string, unknown>,
  remoteFiles: Record<string, unknown>
): boolean {
  return Object.keys(lastKnownFiles).length === 0 && Object.keys(remoteFiles).length > 0;
}

/** What the first-sync prompt shows, so the person can recognise the vault. */
export interface FirstSyncInfo {
  remoteFiles: number;
  localFiles: number;
  /** Newest `modified` in the cloud index (ISO), or null. */
  lastChanged: string | null;
  /** Up to 6 top-level folders in the cloud vault, most files first. */
  topFolders: string[];
}

export function describeFirstSync(
  remoteFiles: Record<string, Pick<FileIndexEntry, "modified">>,
  localFiles: number
): FirstSyncInfo {
  let lastChanged: string | null = null;
  const folders = new Map<string, number>();
  for (const [path, entry] of Object.entries(remoteFiles)) {
    const t = entry?.modified;
    if (t && !isNaN(Date.parse(t)) && (!lastChanged || Date.parse(t) > Date.parse(lastChanged))) {
      lastChanged = t;
    }
    const slash = path.indexOf("/");
    if (slash > 0) {
      const top = path.slice(0, slash);
      if (!top.startsWith(".") && !top.startsWith("_")) folders.set(top, (folders.get(top) ?? 0) + 1);
    }
  }
  const topFolders = [...folders.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([name]) => name);
  return { remoteFiles: Object.keys(remoteFiles).length, localFiles, lastChanged, topFolders };
}
