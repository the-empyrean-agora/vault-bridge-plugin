/**
 * Sync engine — bidirectional sync between local Obsidian vault and Cloudflare R2.
 *
 * Algorithm: pull-before-push with three-way diff, in two phases.
 *   1. Plan — build local index, fetch remote index, compare local vs remote
 *      vs last-known synced state; classify every path into a pending op.
 *      Nothing mutates in this phase.
 *   2. Apply — execute the ops (pull / push / delete / conflict) with
 *      per-file progress, then persist the merged index locally.
 * Between the phases sits the large-sync guardrail: if the plan contains more
 * mutations (pushes + deletes + conflicts) than settings.largeSyncThreshold,
 * the sync pauses and requires explicit confirmation before applying —
 * protection against runaway bulk syncs (see docs/sync-hardening-brief.md in
 * the relay repo, written after the 2026-07-07 folder-reorg incident).
 *
 * Conflict policy: R2 wins. Local conflicting version saved as `<name>.conflict.md`.
 *
 * Notes are read and written as text; every other file as raw bytes, so
 * attachments arrive exactly as they left (see file-kind.ts).
 *
 * The index is stored locally in the plugin's data.json (via main.ts) and in R2
 * at `{userPrefix}/_vault-bridge-index.json`. The Worker maintains entries on
 * write_file/delete_file calls so Claude's writes propagate without waiting for
 * the next plugin sync.
 */

import { App, TFile, normalizePath, requestUrl } from "obsidian";
import type { VaultBridgeSettings } from "./settings";
import {
  parseFile,
  type FileIndexEntry,
  type VaultIndex,
} from "./index-format";
import { describeFirstSync, needsFirstSyncCheck, type FirstSyncInfo } from "./first-sync";
import {
  MAX_FILE_BYTES,
  conflictCopyPath,
  contentTypeFor,
  hashContent,
  isTextPath,
  isTextReadingOf,
  sameContent,
  type Content,
} from "./file-kind";

export type { FileIndexEntry, VaultIndex } from "./index-format";

// --- Types ---

export type SyncStatus = "idle" | "syncing" | "synced" | "error";

export interface SyncResult {
  pulled: number;
  pushed: number;
  deletedLocal: number;
  deletedRemote: number;
  conflicts: number;
  errors: string[];
  /** True when the large-sync guardrail stopped the sync before applying anything. */
  aborted: boolean;
  /** True when the sync stepped aside for an active remote-write lease. */
  deferred: boolean;
  /** The plan the guardrail blocked; present only when aborted. */
  planned?: SyncSummary;
  /** Present when aborted because a first sync met a cloud vault that already
   *  has files and nobody confirmed it is this vault's own. */
  firstSyncBlocked?: FirstSyncInfo;
  /** Notes left alone because the person was typing in them, or they changed
   *  mid-sync. Nothing is lost: the next sync plans them again. */
  held: number;
  /** initialUpload only: files left alone because the cloud already had them. */
  skipped?: number;
  /** Attachments left out because the relay is too old to store them intact. */
  attachmentsSkipped?: number;
  /** Files left out because they are over MAX_FILE_BYTES. */
  tooLarge?: number;
}

/** Counts of what a sync is about to do, computed before anything mutates. */
export interface SyncSummary {
  pulls: number;
  pushes: number;
  deletesLocal: number;
  deletesRemote: number;
  conflicts: number;
  /** pushes + deletes + conflicts — the destructive subset the guardrail counts. */
  mutations: number;
  /**
   * How many of the pushes are attachments an older version recorded as text,
   * now being sent again as bytes. Expected once after updating to 0.11; the
   * confirmation dialog says so instead of warning about a reorg.
   */
  attachmentReuploads: number;
}

/** Outcome of a move batch: successes already rekeyed in last-known. */
export interface MoveBatchResult {
  moved: number;
  /** Moves the relay refused (404/409/412) or that never left the plugin —
   *  the caller reconciles these with a normal full sync. */
  failed: Array<{ from: string; to: string; status: number }>;
}

export interface SyncOptions {
  /**
   * Called on a first sync (no history on this device for this token) when
   * the cloud vault already has files. Return true only when the person has
   * confirmed it is their vault; false — or omitting the callback — aborts
   * with nothing applied. See first-sync.ts.
   */
  confirmFirstSync?: (info: FirstSyncInfo) => Promise<boolean>;
  /**
   * Called when the planned diff exceeds settings.largeSyncThreshold.
   * Return true to apply anyway; returning false — or omitting the callback —
   * aborts the sync with nothing applied.
   */
  confirmLargeSync?: (summary: SyncSummary) => Promise<boolean>;
  /**
   * Step aside while the relay reports an active remote-write lease (Claude
   * mid-burst). Background syncs set this; manual syncs don't. The caller
   * enforces a max-defer cap so a stuck lease can't freeze sync forever.
   */
  deferOnRemoteWrite?: boolean;
}

/**
 * One pending operation from the plan phase. `r` (the remote index entry at
 * plan time) doubles as the If-Match base for guarded pushes/deletes; `k`
 * (last-known) is preserved on per-file errors so the path retries next sync.
 */
type PlannedOp =
  | {
      action: "push" | "pull" | "conflict" | "delete-remote";
      path: string;
      r: FileIndexEntry;
      k?: FileIndexEntry;
      /** A push of an attachment last synced by a version that read it as text. */
      reupload?: boolean;
      /** Hash of the local file at plan time; absent if there wasn't one. */
      l?: string;
    }
  | { action: "push-new" | "delete-local"; path: string; k?: FileIndexEntry; l?: string };

// --- Helpers ---

/**
 * Thrown when the relay rejects a conditional write/delete with 412 — the file
 * changed in R2 since our snapshot (e.g. Claude wrote it). The sync loop catches
 * this and reconciles (re-pull + conflict-file) instead of clobbering.
 */
class PreconditionFailedError extends Error {
  constructor(public readonly path: string) {
    super(`Precondition failed for ${path} (changed remotely)`);
    this.name = "PreconditionFailedError";
  }
}

/**
 * Thrown instead of overwriting or deleting a local note that is in use or
 * has changed since the plan. The apply loop counts it and moves on, keeping
 * the last-known entry so the next sync plans the note afresh.
 */
class NoteHeldError extends Error {
  constructor(public readonly path: string) {
    super(`Left ${path} alone: it is being edited`);
    this.name = "NoteHeldError";
  }
}

/**
 * A last-known entry whose hash, size and modified time are of this device's
 * own bytes. While the file's size and modified time still match, the next
 * sync reuses the hash instead of reading the file. Kept on this device only.
 */
type ByteHashedEntry = FileIndexEntry & { byteHash?: true };

/** The relay sets this on `/sync/index`, and the plugin on every request: "I store / send real bytes". */
const BINARY_HEADER = "X-Vault-Bridge-Binary";

function byteLength(content: Content): number {
  return typeof content === "string" ? new TextEncoder().encode(content).length : content.byteLength;
}

export function isExcluded(path: string, excluded: string[]): boolean {
  for (const ex of excluded) {
    if (path === ex || path.startsWith(ex + "/")) return true;
  }
  return false;
}

/**
 * Include-only scope filter. An empty list means "no scope" — everything is
 * in scope. With a non-empty list, only paths matching or sitting under one of
 * the prefixes are in scope.
 *
 * MUST be applied uniformly to local, remote, and last-known views in the diff
 * — out-of-scope paths must never enter the comparison at all. If a path
 * appeared in last-known but is filtered from local, the diff would mis-read
 * it as a local delete and push a delete to R2.
 */
export function isInScope(path: string, scoped: string[]): boolean {
  if (scoped.length === 0) return true;
  for (const s of scoped) {
    if (path === s || path.startsWith(s + "/")) return true;
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Identify transient errors that are worth retrying. Network blips and 5xx
 * server errors qualify; 4xx auth/validation errors do not.
 */
function isTransientError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return (
    msg.includes("err_connection_closed") ||
    msg.includes("err_network_changed") ||
    msg.includes("err_internet_disconnected") ||
    msg.includes("err_timed_out") ||
    msg.includes("failed to fetch") ||
    msg.includes("network") ||
    /\b5\d\d\b/.test(msg)
  );
}

/**
 * Wrap an async operation with exponential-backoff retry on transient errors.
 * Tries up to `attempts` times with delays of 500ms, 1s, 2s, ...
 */
async function withRetry<T>(
  op: () => Promise<T>,
  attempts: number = 3
): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await op();
    } catch (err) {
      lastErr = err;
      if (!isTransientError(err) || i === attempts - 1) throw err;
      await sleep(500 * Math.pow(2, i));
    }
  }
  throw lastErr;
}

function summarise(ops: PlannedOp[]): SyncSummary {
  const s: SyncSummary = {
    pulls: 0,
    pushes: 0,
    deletesLocal: 0,
    deletesRemote: 0,
    conflicts: 0,
    mutations: 0,
    attachmentReuploads: 0,
  };
  for (const op of ops) {
    switch (op.action) {
      case "pull":
        s.pulls++;
        break;
      case "push":
        s.pushes++;
        if (op.reupload) s.attachmentReuploads++;
        break;
      case "push-new":
        s.pushes++;
        break;
      case "conflict":
        s.conflicts++;
        break;
      case "delete-local":
        s.deletesLocal++;
        break;
      case "delete-remote":
        s.deletesRemote++;
        break;
    }
  }
  s.mutations = s.pushes + s.deletesLocal + s.deletesRemote + s.conflicts;
  return s;
}

/** What a scan of the local vault found. */
interface LocalScan {
  /** Every file this sync can carry, with its index entry. */
  files: Map<string, FileIndexEntry>;
  /** Attachments left out because the relay can't store them intact. */
  attachments: Set<string>;
  /** Files left out because they are over MAX_FILE_BYTES. */
  tooLarge: Set<string>;
}

// --- Sync engine ---

export class SyncEngine {
  constructor(
    private app: App,
    private settings: VaultBridgeSettings,
    private onStatusChange: (status: SyncStatus, message?: string) => void,
    private loadLastKnown: () => Promise<VaultIndex>,
    private saveLastKnown: (index: VaultIndex) => Promise<void>,
    /** True while the person is typing in this note. See note-activity.ts. */
    private isInUse: (path: string) => boolean = () => false
  ) {}

  /**
   * Build a complete index of all local files. Each entry includes the
   * sync metadata (hash/modified/size) plus everything needed for search,
   * backlinks, tags, and previews.
   */
  private async buildLocalIndex(
    lastFiles: Record<string, FileIndexEntry>,
    binaryOk: boolean
  ): Promise<LocalScan> {
    const scan: LocalScan = { files: new Map(), attachments: new Set(), tooLarge: new Set() };
    const files = this.app.vault.getFiles();

    for (const file of files) {
      if (isExcluded(file.path, this.settings.excludedFolders)) continue;
      if (!isInScope(file.path, this.settings.scopedFolders)) continue;

      try {
        if (isTextPath(file.path)) {
          const content = await this.app.vault.read(file);
          scan.files.set(
            file.path,
            this.entryFor(file.path, content, await hashContent(content), new Date(file.stat.mtime).toISOString(), file.stat.size)
          );
          continue;
        }
        if (!binaryOk) {
          scan.attachments.add(file.path);
          continue;
        }
        if (file.stat.size > MAX_FILE_BYTES) {
          scan.tooLarge.add(file.path);
          continue;
        }
        const modified = new Date(file.stat.mtime).toISOString();
        const k: ByteHashedEntry | undefined = lastFiles[file.path];
        if (k?.byteHash && k.size === file.stat.size && k.modified === modified) {
          scan.files.set(file.path, k);
          continue;
        }
        const content = await this.app.vault.readBinary(file);
        scan.files.set(
          file.path,
          this.entryFor(file.path, content, await hashContent(content), modified, content.byteLength, true)
        );
      } catch (err) {
        console.warn(`[VaultBridge] Failed to read ${file.path}:`, err);
      }
    }

    return scan;
  }

  /**
   * The index entry for a file's content. Notes are parsed for search; other
   * files are opaque. `own` marks a byte-hashed entry whose size and modified
   * time are this device's (see ByteHashedEntry).
   */
  private entryFor(
    path: string,
    content: Content,
    hash: string,
    modified: string,
    size: number,
    own = false
  ): FileIndexEntry {
    const filename = path.split("/").pop() ?? path;
    if (typeof content === "string") return parseFile(content, hash, modified, size, filename);
    const entry: ByteHashedEntry = parseFile("", hash, modified, size, filename);
    if (own) entry.byteHash = true;
    return entry;
  }

  /** Auth for every relay call — the token travels as a Bearer header, never in the URL. */
  private authHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${this.settings.token}`, [BINARY_HEADER]: "1" };
  }

  /**
   * Fetch the remote vault index from R2 (via the relay's sync API).
   * Uses Obsidian's requestUrl API to bypass CORS in the renderer.
   *
   * The relay sets `X-Remote-Write-Active: 1` while an MCP write burst
   * (Claude editing) is in flight — the write-lease a background sync defers
   * to. Absent header (older relay) reads as inactive.
   */
  private async fetchRemoteIndex(): Promise<{
    index: VaultIndex;
    remoteWriteActive: boolean;
    /** The relay stores files byte for byte. False for a relay from before 0.11. */
    binaryOk: boolean;
  }> {
    const url = `${this.settings.relayUrl}/sync/index`;
    return withRetry(async () => {
      const resp = await requestUrl({ url, method: "GET", headers: this.authHeaders(), throw: false });
      if (resp.status < 200 || resp.status >= 300) {
        throw new Error(`Failed to fetch index: ${resp.status}`);
      }
      const headers = resp.headers ?? {};
      const lease =
        headers["x-remote-write-active"] ?? headers["X-Remote-Write-Active"];
      const binary = headers[BINARY_HEADER.toLowerCase()] ?? headers[BINARY_HEADER];
      return {
        index: resp.json as VaultIndex,
        remoteWriteActive: lease === "1",
        binaryOk: binary === "1",
      };
    });
  }

  /**
   * Download a file from R2.
   */
  private async pullFile(path: string): Promise<Content> {
    const url = `${this.settings.relayUrl}/sync/files/${encodeURI(path)}`;
    return withRetry(async () => {
      const resp = await requestUrl({ url, method: "GET", headers: this.authHeaders(), throw: false });
      if (resp.status < 200 || resp.status >= 300) {
        throw new Error(`Failed to pull ${path}: ${resp.status}`);
      }
      return isTextPath(path) ? resp.text : resp.arrayBuffer;
    });
  }

  /**
   * Upload a file to R2. Pass `ifMatch` (the base content-hash we're overwriting)
   * or `ifNoneMatch: "*"` (create-only) to get optimistic-concurrency protection:
   * the relay returns 412 if the file changed in R2 since our snapshot, which we
   * surface as PreconditionFailedError for the caller to reconcile.
   */
  private async pushFile(
    path: string,
    content: Content,
    opts: { ifMatch?: string; ifNoneMatch?: string } = {}
  ): Promise<void> {
    const url = `${this.settings.relayUrl}/sync/files/${encodeURI(path)}`;
    await withRetry(async () => {
      const headers: Record<string, string> = {
        "Content-Type": contentTypeFor(path),
        ...this.authHeaders(),
      };
      if (opts.ifMatch) headers["If-Match"] = opts.ifMatch;
      if (opts.ifNoneMatch) headers["If-None-Match"] = opts.ifNoneMatch;
      const resp = await requestUrl({
        url,
        method: "PUT",
        headers,
        body: content,
        throw: false,
      });
      if (resp.status === 412) throw new PreconditionFailedError(path);
      if (resp.status < 200 || resp.status >= 300) {
        throw new Error(`Failed to push ${path}: ${resp.status}`);
      }
    });
  }

  /**
   * Delete a file from R2. Pass `ifMatch` to guard the delete — the relay
   * returns 412 (→ PreconditionFailedError) if the file changed in R2 since our
   * snapshot, so we don't delete a version we never saw.
   */
  private async deleteRemoteFile(
    path: string,
    opts: { ifMatch?: string } = {}
  ): Promise<void> {
    const url = `${this.settings.relayUrl}/sync/files/${encodeURI(path)}`;
    await withRetry(async () => {
      const headers: Record<string, string> = this.authHeaders();
      if (opts.ifMatch) headers["If-Match"] = opts.ifMatch;
      const resp = await requestUrl({ url, method: "DELETE", headers, throw: false });
      if (resp.status === 412) throw new PreconditionFailedError(path);
      if (resp.status < 200 || resp.status >= 300) {
        throw new Error(`Failed to delete ${path}: ${resp.status}`);
      }
    });
  }

  /**
   * POST one chunk of moves to the relay. Returns the per-item results; a
   * non-2xx overall response throws (→ caller falls back to a full sync).
   */
  private async postMoves(
    items: Array<{ from: string; to: string; ifMatch?: string }>
  ): Promise<Array<{ from: string; to: string; status: number }>> {
    const url = `${this.settings.relayUrl}/sync/move`;
    return withRetry(async () => {
      const resp = await requestUrl({
        url,
        method: "POST",
        headers: { "Content-Type": "application/json", ...this.authHeaders() },
        body: JSON.stringify({ moves: items }),
        throw: false,
      });
      if (resp.status < 200 || resp.status >= 300) {
        throw new Error(`Move batch failed: ${resp.status}`);
      }
      return (
        resp.json as {
          results: Array<{ from: string; to: string; status: number }>;
        }
      ).results;
    });
  }

  /**
   * Send local renames to the relay as first-class moves (O3 of the relay's
   * docs/sync-hardening-brief.md): the R2 key is renamed server-side and the
   * index row follows — zero content transfer, no delete+create churn, no
   * conflict surface. Each move is guarded with `ifMatch` = the last-known
   * hash of the source, so a file Claude rewrote since our snapshot 412s
   * instead of moving a version we never saw.
   *
   * On per-item success the last-known index is rekeyed in place (same entry,
   * new path) so the next diff sees nothing to do. Failures (404/409/412, or
   * a whole-chunk error) are returned for the caller to reconcile with a
   * normal full sync — the O1 guardrail is the backstop. Rekeys that
   * succeeded before a failure are persisted regardless, so a partial batch
   * never leaves ghosts.
   */
  async moveBatch(
    moves: Array<{ from: string; to: string }>
  ): Promise<MoveBatchResult> {
    const result: MoveBatchResult = { moved: 0, failed: [] };
    if (moves.length === 0) return result;

    const lastKnown = await this.loadLastKnown();
    const files = { ...(lastKnown.files ?? {}) };

    // Only files the remote knows about can be moved remotely. Anything not
    // in last-known (created since the last sync) would just 404 — route it
    // straight to the full-sync fallback without a wasted request.
    const known: Array<{ from: string; to: string; ifMatch?: string }> = [];
    for (const m of moves) {
      const entry = files[m.from];
      if (entry) known.push({ from: m.from, to: m.to, ifMatch: entry.hash });
      else result.failed.push({ from: m.from, to: m.to, status: 404 });
    }
    if (known.length === 0) return result;

    this.onStatusChange("syncing", `Moving ${known.length} file(s)...`);
    const CHUNK = 100; // mirrors the relay's per-request cap
    try {
      for (let i = 0; i < known.length; i += CHUNK) {
        const chunk = known.slice(i, i + CHUNK);
        const results = await this.postMoves(chunk);
        for (const r of results) {
          if (r.status === 200) {
            const entry = files[r.from];
            if (entry) {
              delete files[r.from];
              files[r.to] = entry;
            }
            result.moved++;
          } else {
            result.failed.push(r);
          }
        }
        if (known.length > CHUNK) {
          this.onStatusChange(
            "syncing",
            `Moving ${Math.min(i + CHUNK, known.length)}/${known.length}...`
          );
        }
      }
    } finally {
      if (result.moved > 0) {
        await this.saveLastKnown({
          version: 1,
          files,
          lastUpdated: new Date().toISOString(),
        });
      }
    }

    this.onStatusChange(
      "synced",
      `Moved ${result.moved} file(s)` +
        (result.failed.length > 0
          ? ` — ${result.failed.length} deferred to full sync`
          : "")
    );
    return result;
  }

  /**
   * Reconcile a path after a push/delete was rejected with 412 (it changed in
   * R2 since our snapshot). Pull the current remote, save the local copy as
   * `.conflict.md` if it differs, and adopt the remote — the same "R2 wins,
   * never silently lose" policy as the both-changed branch.
   */
  private async reconcileRemoteChange(
    path: string,
    result: SyncResult,
    newLastKnown: Record<string, FileIndexEntry>
  ): Promise<void> {
    const remoteContent = await this.adoptRemote(path, result);
    newLastKnown[path] = this.entryFor(
      path,
      remoteContent,
      await hashContent(remoteContent),
      new Date().toISOString(),
      byteLength(remoteContent)
    );
    result.pulled++;
  }

  /**
   * R2 wins: replace the local file with the remote one, first saving the
   * local version as a conflict copy if it differs. Returns the remote content.
   */
  private async adoptRemote(path: string, result: SyncResult): Promise<Content>;
  /**
   * With `repair`, returns null and changes nothing when the cloud's copy is
   * this device's attachment as an older version ruined it: the caller pushes
   * the local file over it instead.
   */
  private async adoptRemote(path: string, result: SyncResult, opts: { repair: true }): Promise<Content | null>;
  private async adoptRemote(
    path: string,
    result: SyncResult,
    opts: { repair?: boolean } = {}
  ): Promise<Content | null> {
    if (this.isInUse(path)) throw new NoteHeldError(path);
    const remoteContent = await this.pullFile(path);
    const localContent = await this.readLocalFileIfExists(path);
    if (localContent === null || sameContent(localContent, remoteContent)) {
      await this.replaceLocalFile(path, remoteContent, localContent);
      return remoteContent;
    }
    if (typeof localContent !== "string" && typeof remoteContent !== "string") {
      // A ruined copy of the same attachment isn't a second version of it.
      if (opts.repair && isTextReadingOf(remoteContent, localContent)) return null;
      if (isTextReadingOf(localContent, remoteContent)) {
        await this.replaceLocalFile(path, remoteContent, localContent);
        return remoteContent;
      }
    }
    if (this.isInUse(path)) throw new NoteHeldError(path);
    await this.saveConflictCopy(path, localContent);
    await this.replaceLocalFile(path, remoteContent, localContent);
    result.conflicts++;
    return remoteContent;
  }

  /**
   * Save `content` beside the file as a conflict copy (names: conflictCopyPath).
   * An earlier copy is never overwritten: a second conflict on the same file
   * gets the next number. Skipped if a copy already holds this exact content.
   */
  private async saveConflictCopy(path: string, content: Content): Promise<void> {
    for (let n = 1; ; n++) {
      const copyPath = conflictCopyPath(path, n);
      const existing = await this.readLocalFileIfExists(copyPath);
      if (existing !== null && sameContent(existing, content)) return;
      if (existing === null) {
        await this.writeLocalFile(copyPath, content);
        return;
      }
    }
  }

  /**
   * Overwrite a local note, but only if it still holds `expected` (null = no
   * such file) and nobody is typing in it. The check and the write happen in
   * one step (vault.process), so text typed during the sync can't slip in
   * between and be lost. Otherwise throws NoteHeldError, with nothing written.
   */
  private async replaceLocalFile(
    path: string,
    content: Content,
    expected: Content | null
  ): Promise<void> {
    if (this.isInUse(path)) throw new NoteHeldError(path);
    const file = this.app.vault.getAbstractFileByPath(normalizePath(path));
    if (!(file instanceof TFile)) {
      if (expected !== null) throw new NoteHeldError(path); // deleted mid-sync
      await this.writeLocalFile(path, content);
      return;
    }
    if (typeof content !== "string") {
      // No one-step check-and-write exists for bytes; re-reading just before
      // the write is as close as it gets. Attachments aren't typed in.
      const current = await this.app.vault.readBinary(file);
      const unchanged = expected !== null && typeof expected !== "string" && sameContent(current, expected);
      if (!unchanged && !sameContent(current, content)) throw new NoteHeldError(path);
      await this.app.vault.modifyBinary(file, content);
      return;
    }
    let ok = false;
    await this.app.vault.process(file, (current) => {
      ok = current === content || (current === expected && !this.isInUse(path));
      return ok ? content : current;
    });
    if (!ok) throw new NoteHeldError(path);
  }

  /**
   * Read a local note that the plan saw with hash `plannedHash` (undefined =
   * no such file). Throws NoteHeldError if it has changed since.
   */
  private async readPlannedFile(
    path: string,
    plannedHash: string | undefined
  ): Promise<Content | null> {
    const content = await this.readLocalFileIfExists(path);
    const hash = content === null ? undefined : await hashContent(content);
    if (hash !== plannedHash) throw new NoteHeldError(path);
    return content;
  }

  /**
   * Write content to a local file (creating parent folders if needed).
   */
  private async writeLocalFile(path: string, content: Content): Promise<void> {
    const normalised = normalizePath(path);
    const existing = this.app.vault.getAbstractFileByPath(normalised);

    // Ensure parent folder exists
    const parts = normalised.split("/");
    if (parts.length > 1) {
      const parentPath = parts.slice(0, -1).join("/");
      if (!this.app.vault.getAbstractFileByPath(parentPath)) {
        await this.app.vault.createFolder(parentPath);
      }
    }

    if (typeof content !== "string") {
      if (existing instanceof TFile) await this.app.vault.modifyBinary(existing, content);
      else await this.app.vault.createBinary(normalised, content);
    } else if (existing instanceof TFile) {
      await this.app.vault.modify(existing, content);
    } else {
      await this.app.vault.create(normalised, content);
    }
  }

  /**
   * Delete a local file (uses Obsidian trash).
   */
  private async deleteLocalFile(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(normalizePath(path));
    if (file instanceof TFile) {
      await this.app.vault.trash(file, true);
    }
  }

  /**
   * Read a local file fresh and push it to R2, returning a fresh index entry
   * for the content actually sent. Re-reading at apply time (rather than
   * reusing the plan-time entry) matters because the confirmation dialog can
   * hold a plan open for minutes while the user keeps editing.
   */
  private async pushLocalFile(
    path: string,
    opts: { ifMatch?: string; ifNoneMatch?: string }
  ): Promise<FileIndexEntry> {
    const file = this.app.vault.getAbstractFileByPath(normalizePath(path));
    if (!(file instanceof TFile)) {
      throw new Error(`Local file not found: ${path}`);
    }
    const modified = new Date(file.stat.mtime).toISOString();
    if (isTextPath(path)) {
      const content = await this.app.vault.read(file);
      await this.pushFile(path, content, opts);
      return this.entryFor(path, content, await hashContent(content), modified, file.stat.size);
    }
    const content = await this.app.vault.readBinary(file);
    await this.pushFile(path, content, opts);
    return this.entryFor(path, content, await hashContent(content), modified, content.byteLength, true);
  }

  /**
   * Read a local file's content, or null if there's no such file.
   */
  private async readLocalFileIfExists(path: string): Promise<Content | null> {
    const file = this.app.vault.getAbstractFileByPath(normalizePath(path));
    if (!(file instanceof TFile)) return null;
    return isTextPath(path) ? await this.app.vault.read(file) : await this.app.vault.readBinary(file);
  }

  /**
   * Run a full sync (plan → guardrail → apply; see module comment).
   */
  async sync(opts: SyncOptions = {}): Promise<SyncResult> {
    const result: SyncResult = {
      pulled: 0,
      pushed: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      conflicts: 0,
      errors: [],
      aborted: false,
      deferred: false,
      held: 0,
    };

    if (!this.settings.token) {
      throw new Error("No token configured. Open Vault Bridge settings to add one.");
    }

    this.onStatusChange("syncing", "Checking for changes...");

    try {
      // Fetch remote first: if a remote-write lease is active, a background
      // sync steps aside before paying for the full local vault scan.
      const { index: remote, remoteWriteActive, binaryOk } = await this.fetchRemoteIndex();
      if (remoteWriteActive && opts.deferOnRemoteWrite) {
        result.deferred = true;
        this.onStatusChange("idle", "Sync deferred — remote write in progress");
        return result;
      }

      // --- Phase 1: plan. Three-way comparison (local now, remote now,
      // last-known synced state) classifying every path. No mutations here.
      const lastKnown = await this.loadLastKnown();
      const remoteFiles = remote.files ?? {};
      const lastFiles = lastKnown.files ?? {};
      const scan = await this.buildLocalIndex(lastFiles, binaryOk);
      const local = scan.files;

      // --- First-sync check: never combine this vault with a cloud vault
      // that already has files until the person says it is theirs. Nothing
      // has been applied yet, so aborting is free.
      if (needsFirstSyncCheck(lastFiles, remoteFiles)) {
        const info = describeFirstSync(remoteFiles, local.size);
        const ok = opts.confirmFirstSync ? await opts.confirmFirstSync(info) : false;
        if (!ok) {
          result.aborted = true;
          result.firstSyncBlocked = info;
          this.onStatusChange(
            "error",
            `Sync paused: this token's cloud vault already has ${info.remoteFiles} files — run "Sync now" to confirm`
          );
          return result;
        }
      }

      const allPaths = new Set([
        ...local.keys(),
        ...scan.attachments,
        ...scan.tooLarge,
        ...Object.keys(remoteFiles),
        ...Object.keys(lastFiles),
      ]);

      // The new last-known state we'll save at the end
      const newLastKnown: Record<string, FileIndexEntry> = {};
      const ops: PlannedOp[] = [];

      for (const path of allPaths) {
        if (isExcluded(path, this.settings.excludedFolders)) continue;
        if (!isInScope(path, this.settings.scopedFolders)) continue;

        const l = local.get(path);
        const r = remoteFiles[path];
        const k = lastFiles[path];

        // Attachments this sync can't carry are left exactly as they are on
        // both sides. Their history is kept, so that once they can sync, a
        // file is compared with what this device last saw and not treated as
        // a clash between two strangers.
        if (!isTextPath(path)) {
          const here = scan.attachments.has(path) || scan.tooLarge.has(path) || l !== undefined;
          const tooLarge = scan.tooLarge.has(path) || (r !== undefined && r.size > MAX_FILE_BYTES);
          if (!binaryOk || tooLarge) {
            if (here || r) {
              if (!binaryOk) result.attachmentsSkipped = (result.attachmentsSkipped ?? 0) + 1;
              else result.tooLarge = (result.tooLarge ?? 0) + 1;
            }
            if (k) newLastKnown[path] = k;
            continue;
          }
        }

        // Case 1: Both local and remote exist
        if (l && r) {
          if (l.hash === r.hash) {
            // Identical → no-op, just record state (prefer local — it has fresh tokens)
            newLastKnown[path] = l;
            continue;
          }
          const localChanged = !k || l.hash !== k.hash;
          const remoteChanged = !k || r.hash !== k.hash;
          if (localChanged && !remoteChanged) {
            // An attachment whose history has no byte hash was last synced
            // as text: this push is the one-off re-send, not an edit.
            const reupload = !isTextPath(path) && !!k && !(k as ByteHashedEntry).byteHash;
            ops.push({ action: "push", path, r, k, reupload });
          } else if (!localChanged && remoteChanged) {
            ops.push({ action: "pull", path, r, k, l: l.hash });
          } else {
            ops.push({ action: "conflict", path, r, k, l: l.hash });
          }
          continue;
        }

        // Case 2: Local-only
        if (l && !r) {
          if (k && l.hash === k.hash) {
            // Was previously synced and unchanged locally → R2 deleted it → delete locally
            ops.push({ action: "delete-local", path, k, l: l.hash });
          } else {
            // New local file (or local edited + R2 deleted = treat as new)
            ops.push({ action: "push-new", path, k });
          }
          continue;
        }

        // Case 3: Remote-only
        if (!l && r) {
          if (k && r.hash === k.hash) {
            // Was previously synced and unchanged in R2 → local deleted it → delete from R2
            ops.push({ action: "delete-remote", path, r, k });
          } else {
            // New remote file (or R2 edited + local deleted = treat as new from R2) → pull
            ops.push({ action: "pull", path, r, k });
          }
          continue;
        }

        // Case 4: Tracked in last-known but neither local nor remote exists → drop
      }

      // --- Guardrail: pause for confirmation on a large diff. Aborting saves
      // nothing — last-known stays put, so the same plan is recomputed on the
      // next sync rather than half-applied.
      const summary = summarise(ops);
      const threshold = this.settings.largeSyncThreshold;
      if (threshold > 0 && summary.mutations > threshold) {
        const ok = opts.confirmLargeSync
          ? await opts.confirmLargeSync(summary)
          : false;
        if (!ok) {
          result.aborted = true;
          result.planned = summary;
          this.onStatusChange(
            "error",
            `Sync paused: ${summary.mutations} pending changes — run "Sync now" to review`
          );
          return result;
        }
      }

      // --- Phase 2: apply ---
      const total = ops.length;
      let done = 0;
      const progress = () => {
        done++;
        const deletes = result.deletedLocal + result.deletedRemote;
        this.onStatusChange(
          "syncing",
          `Syncing ${done}/${total} (↓${result.pulled} ↑${result.pushed}${
            deletes > 0 ? ` ✕${deletes}` : ""
          })`
        );
      };

      for (const op of ops) {
        const path = op.path;
        try {
          switch (op.action) {
            case "push": {
              // Only local changed → push. Guard on r.hash (the remote base we
              // believe we're overwriting); if R2 changed since (e.g. Claude
              // wrote it), the relay 412s and we reconcile instead of clobbering.
              try {
                newLastKnown[path] = await this.pushLocalFile(path, {
                  ifMatch: op.r.hash,
                });
                result.pushed++;
              } catch (err) {
                if (err instanceof PreconditionFailedError) {
                  await this.reconcileRemoteChange(path, result, newLastKnown);
                } else throw err;
              }
              break;
            }

            case "push-new": {
              // Create-only push; if R2 gained this path since our snapshot,
              // 412 → reconcile rather than clobber.
              try {
                newLastKnown[path] = await this.pushLocalFile(path, {
                  ifNoneMatch: "*",
                });
                result.pushed++;
              } catch (err) {
                if (err instanceof PreconditionFailedError) {
                  await this.reconcileRemoteChange(path, result, newLastKnown);
                } else throw err;
              }
              break;
            }

            case "pull": {
              if (this.isInUse(path)) throw new NoteHeldError(path);
              const content = await this.pullFile(path);
              const planned = await this.readPlannedFile(path, op.l);
              await this.replaceLocalFile(path, content, planned);
              // Re-parse the pulled content so the index entry has fresh tokens
              newLastKnown[path] = this.entryFor(path, content, op.r.hash, op.r.modified, op.r.size);
              result.pulled++;
              break;
            }

            case "conflict": {
              // Both changed → real conflict, R2 wins, save local as .conflict
              const remoteContent = await this.adoptRemote(path, result, { repair: true });
              if (remoteContent === null) {
                // The cloud holds a ruined copy of this very file: repair it.
                newLastKnown[path] = await this.pushLocalFile(path, { ifMatch: op.r.hash });
                result.pushed++;
                break;
              }
              newLastKnown[path] = this.entryFor(path, remoteContent, op.r.hash, op.r.modified, op.r.size);
              result.pulled++;
              break;
            }

            case "delete-local": {
              await this.readPlannedFile(path, op.l);
              if (this.isInUse(path)) throw new NoteHeldError(path);
              await this.deleteLocalFile(path);
              result.deletedLocal++;
              // Don't add to newLastKnown (file gone)
              break;
            }

            case "delete-remote": {
              // Guard on r.hash: if R2 changed since (Claude wrote it), don't
              // delete — pull the new version back locally.
              try {
                await this.deleteRemoteFile(path, { ifMatch: op.r.hash });
                result.deletedRemote++;
                // Don't add to newLastKnown (file gone)
              } catch (err) {
                if (err instanceof PreconditionFailedError) {
                  await this.reconcileRemoteChange(path, result, newLastKnown);
                } else throw err;
              }
              break;
            }
          }
        } catch (err) {
          if (err instanceof NoteHeldError) {
            result.held++;
          } else {
            const msg = err instanceof Error ? err.message : String(err);
            result.errors.push(`${path}: ${msg}`);
          }
          // Preserve last-known entry for this path so we retry next sync
          if (op.k) newLastKnown[path] = op.k;
        }
        progress();
      }

      // Save the merged state locally as our new "last known" snapshot.
      // We DO NOT push the index to R2 — the Worker owns the R2 index and
      // updates it atomically as a side effect of each file upload/delete.
      // Pushing a whole index from the plugin would race with concurrent
      // MCP writes from Claude and clobber them.
      const merged: VaultIndex = {
        version: 1,
        files: newLastKnown,
        lastUpdated: new Date().toISOString(),
      };
      await this.saveLastKnown(merged);

      const deletes = result.deletedLocal + result.deletedRemote;
      const totalChanges = result.pulled + result.pushed + deletes;
      let message: string;
      if (totalChanges === 0 && result.errors.length === 0) {
        message = "Up to date";
      } else {
        message = `Synced (↓${result.pulled} ↑${result.pushed}${
          deletes > 0 ? ` ✕${deletes}` : ""
        })`;
        if (result.errors.length > 0) {
          message += ` — ${result.errors.length} error(s)`;
        }
      }

      if (result.held > 0) {
        message += ` — ${result.held} waiting until you stop typing`;
      }
      if (result.attachmentsSkipped) {
        message += ` — ${result.attachmentsSkipped} attachment(s) not synced: the server needs updating`;
      }
      if (result.tooLarge) {
        message += ` — ${result.tooLarge} file(s) over ${MAX_FILE_BYTES / (1024 * 1024)} MB not synced`;
      }

      this.onStatusChange("synced", message);
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.onStatusChange("error", msg);
      throw err;
    }
  }

  /**
   * Initial upload — push every local file to an EMPTY cloud vault.
   *
   * Refuses when the cloud already has files (use sync(), which asks before
   * combining vaults), and every PUT is create-only (If-None-Match: *), so a
   * cloud file is never overwritten even if one appears mid-upload. Skipped
   * files are left out of last-known, so the next sync treats them as a
   * conflict (cloud wins, local kept as .conflict.md) rather than a pull.
   */
  async initialUpload(): Promise<SyncResult> {
    const result: SyncResult = {
      pulled: 0,
      pushed: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      conflicts: 0,
      errors: [],
      aborted: false,
      deferred: false,
      held: 0,
    };

    this.onStatusChange("syncing", "Initial upload...");

    try {
      const { index: remote, binaryOk } = await this.fetchRemoteIndex();
      const remoteCount = Object.keys(remote.files ?? {}).length;
      if (remoteCount > 0) {
        throw new Error(
          `this token's cloud vault already has ${remoteCount} files. Use "Sync now" instead; it asks before combining vaults.`
        );
      }

      const scan = await this.buildLocalIndex({}, binaryOk);
      const local = scan.files;
      if (scan.attachments.size > 0) result.attachmentsSkipped = scan.attachments.size;
      if (scan.tooLarge.size > 0) result.tooLarge = scan.tooLarge.size;
      const newRemoteFiles: Record<string, FileIndexEntry> = {};

      let i = 0;
      const total = local.size;

      for (const path of local.keys()) {
        try {
          try {
            newRemoteFiles[path] = await this.pushLocalFile(path, { ifNoneMatch: "*" });
          } catch (err) {
            if (!(err instanceof PreconditionFailedError)) throw err;
            result.skipped = (result.skipped ?? 0) + 1; // already in the cloud: never overwrite
            continue;
          }
          result.pushed++;
          i++;
          if (i % 10 === 0 || i === total) {
            this.onStatusChange("syncing", `Uploading ${i}/${total}...`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          result.errors.push(`${path}: ${msg}`);
        }
      }

      // Save locally only. The Worker updated the R2 index atomically
      // for each file we PUT above, so R2's index is already current.
      const index: VaultIndex = {
        version: 1,
        files: newRemoteFiles,
        lastUpdated: new Date().toISOString(),
      };
      await this.saveLastKnown(index);

      this.onStatusChange(
        "synced",
        `Uploaded ${result.pushed} files${result.skipped ? ` (${result.skipped} already in the cloud, left alone)` : ""}`
      );
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.onStatusChange("error", msg);
      throw err;
    }
  }
}
