import { Notice, Plugin, TFile, TFolder, TAbstractFile, debounce } from "obsidian";
import {
  DEFAULT_SETTINGS,
  VaultBridgeSettings,
  VaultBridgeSettingTab,
} from "./settings";
import {
  SyncEngine,
  SyncStatus,
  SyncSummary,
  VaultIndex,
  isExcluded,
  isInScope,
} from "./sync";
import { ConfirmSyncModal, FirstSyncModal } from "./confirm-modal";
import { NOTE_IN_USE_MS, NoteActivity } from "./note-activity";
import { historyBinding, historyStillValid, type FirstSyncInfo } from "./first-sync";
import {
  SETUP_ACTION,
  type SetupParams,
  parsePastedSetup,
  parseSetupParams,
  redeemSetupCode,
  setupSituation,
} from "./setup-link";
import { SetupConfirmModal } from "./setup-modal";

/**
 * One persisted sync outcome — the postmortem trail. Newest first, capped at
 * SYNC_LOG_LIMIT entries in data.json.
 */
export interface SyncLogEntry {
  at: string;
  trigger: "manual" | "auto";
  outcome: "synced" | "aborted" | "failed";
  durationMs: number;
  pulled: number;
  pushed: number;
  deletedLocal: number;
  deletedRemote: number;
  conflicts: number;
  errors: string[];
  /** For aborted entries: the plan the guardrail blocked. */
  planned?: SyncSummary;
  /** For move batches: files renamed remotely (no content transferred). */
  moved?: number;
  /** Notes left alone because the person was typing in them. */
  held?: number;
}

interface PluginData {
  settings: VaultBridgeSettings;
  lastKnownIndex?: VaultIndex;
  /** Fingerprint of the (relay URL, token) the last-known index belongs to.
   *  See first-sync.ts. Absent in data saved before 0.10.0. */
  historyFor?: string;
  syncLog?: SyncLogEntry[];
  // Older versions stored a slimmer "manifest" here. Field kept only so we
  // can detect and discard it on load.
  lastKnownManifest?: unknown;
}

const EMPTY_INDEX: VaultIndex = {
  version: 1,
  files: {},
  lastUpdated: new Date(0).toISOString(),
};

export default class VaultBridgePlugin extends Plugin {
  settings!: VaultBridgeSettings;
  private lastKnownIndex: VaultIndex = EMPTY_INDEX;
  private historyFor: string | undefined;
  // Only one first-sync Notice per session from background syncs.
  private firstSyncNotified = false;
  private engine!: SyncEngine;
  private statusBarItem!: HTMLElement;
  private syncTimer: number | null = null;
  private syncInProgress = false;
  // Pending sync after an edit; each further edit restarts the wait.
  private editSyncTimer: number | null = null;
  // Notes being typed in, which a sync must not overwrite. Any it left alone
  // last time (heldNotes) are retried once they have gone quiet.
  private noteActivity = new NoteActivity();
  private heldNotes = 0;
  private heldRetryTimer: number | null = null;
  private unloaded = false;
  // Timestamp of the user's most recent edit. The periodic sync uses this as a
  // write-quiet guard so it never pulls while the user is mid-keystroke.
  private lastEditTime = 0;
  private readonly QUIET_PERIOD_MS = 10_000;
  // Track consecutive sync failures so we only bother the user once
  // a transient blip becomes a real persistent problem.
  private consecutiveFailures = 0;
  private readonly FAILURE_NOTICE_THRESHOLD = 3;
  // Rolling log of recent sync outcomes, persisted in data.json.
  private syncLog: SyncLogEntry[] = [];
  private readonly SYNC_LOG_LIMIT = 30;
  // Signature of the plan the guardrail last blocked, so background syncs
  // notify once per distinct blocked plan instead of on every timer tick.
  private lastBlockedSignature: string | null = null;
  // Consecutive background syncs deferred to the remote-write lease. Past the
  // cap the next sync proceeds anyway, so a stuck lease can't freeze sync.
  private consecutiveDefers = 0;
  private readonly MAX_REMOTE_WRITE_DEFERS = 4;
  // Renames captured from vault events, keyed by ORIGINAL old path → current
  // new path (chains A→B→C coalesce to A→C, A→B→A cancels out). Flushed as a
  // batched POST /sync/move ~2s after the last rename; while anything is
  // pending, background full syncs stand down so a mid-batch diff can't see
  // delete+create ghosts.
  private pendingMoves = new Map<string, string>();
  private debouncedMoveFlush: (() => void) | null = null;

  async onload() {
    await this.loadPluginData();

    this.statusBarItem = this.addStatusBarItem();
    this.setStatus("idle", "Vault Bridge ready");

    this.engine = new SyncEngine(
      this.app,
      this.settings,
      (status, msg) => this.setStatus(status, msg),
      async () => this.lastKnownIndex,
      async (index) => {
        this.lastKnownIndex = index;
        await this.savePluginData();
      },
      (path) => this.noteActivity.inUse(path)
    );

    this.addSettingTab(new VaultBridgeSettingTab(this.app, this));

    this.addCommand({
      id: "sync-now",
      name: "Sync now",
      callback: () => this.syncNow({ interactive: true }),
    });

    this.addCommand({
      id: "show-sync-log",
      name: "Show recent sync log",
      callback: () => this.showSyncLog(),
    });

    // obsidian://vault-bridge-setup?relay=…&code=… — from a setup link page.
    this.registerObsidianProtocolHandler(SETUP_ACTION, (params) => {
      this.handleSetupLink(params).catch((err) => {
        console.error("[VaultBridge] Setup link failed:", err);
        new Notice("Vault Bridge: setup didn't finish. Tap the link again, or ask for a new one.");
      });
    });

    this.addCommand({
      id: "initial-upload",
      name: "Upload this vault to an empty cloud vault",
      callback: () => this.initialUpload(),
    });

    // Debounced move flush — renames coalesce for 2s, then ship as one batch.
    this.debouncedMoveFlush = debounce(
      () => this.flushPendingMoves().catch(console.error),
      2000,
      true
    );

    this.registerEvent(
      this.app.vault.on("modify", (file) => this.onFileChange(file))
    );
    this.registerEvent(
      this.app.vault.on("create", (file) => this.onFileChange(file))
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => this.onFileChange(file))
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) =>
        this.onFileRename(file, oldPath)
      )
    );

    // Keystroke-level edit signal. The vault "modify" event only fires after
    // Obsidian flushes the editor buffer to disk — but the clobber happens in
    // the window *before* that flush. "editor-change" fires on every keystroke,
    // so it keeps lastEditTime fresh during an active ramble and closes that gap.
    this.registerEvent(
      this.app.workspace.on("editor-change", (_editor, info) => {
        this.lastEditTime = Date.now();
        if (info?.file) this.noteActivity.typed(info.file.path);
      })
    );

    // Initial sync on load (after Obsidian finishes indexing)
    this.app.workspace.onLayoutReady(() => {
      if (this.settings.enabled && this.isConfigured()) {
        setTimeout(() => this.syncNow().catch(console.error), 2000);
      }
    });

    this.startSyncTimer();
  }

  onunload() {
    this.unloaded = true;
    this.stopSyncTimer();
    this.cancelPendingSyncs();
  }

  async loadPluginData() {
    const data = ((await this.loadData()) ?? {}) as Partial<PluginData> &
      Partial<VaultBridgeSettings>;

    // Backwards compat: older versions stored settings at the top level
    const storedSettings = data.settings ?? (data as VaultBridgeSettings);
    this.settings = Object.assign({}, DEFAULT_SETTINGS, storedSettings);

    // Load the persisted index. The lastKnownManifest field from older
    // plugin versions is intentionally not migrated — its shape is leaner
    // than the new index, and the plugin's next sync will rebuild fresh.
    this.lastKnownIndex = data.lastKnownIndex ?? EMPTY_INDEX;
    this.historyFor = data.historyFor;
    this.syncLog = data.syncLog ?? [];
  }

  async savePluginData() {
    const data: PluginData = {
      settings: this.settings,
      lastKnownIndex: this.lastKnownIndex,
      historyFor: this.historyFor,
      syncLog: this.syncLog,
    };
    await this.saveData(data);
  }

  async saveSettings() {
    await this.savePluginData();
  }

  // --- Status bar ---

  private setStatus(status: SyncStatus, message?: string) {
    if (!this.statusBarItem) return;
    const icon =
      status === "syncing"
        ? "↻"
        : status === "synced"
          ? "✓"
          : status === "error"
            ? "⚠"
            : "○";
    const text = message ? `${icon} ${message}` : icon;
    this.statusBarItem.setText(`VB ${text}`);
    this.statusBarItem.title = `Vault Bridge: ${status}${message ? " — " + message : ""}`;
  }

  /**
   * Make sure the sync history belongs to the current relay URL and token.
   * If either changed, forget the history: diffing a new token's vault against
   * the old one's history would delete local files missing from the new vault.
   * The next sync is then a first sync, which asks before combining anything.
   * Returns true when the history was reset.
   */
  private async checkHistoryBinding(): Promise<boolean> {
    const current = await historyBinding(this.settings.relayUrl, this.settings.token);
    if (this.historyFor === current) return false;
    const reset = !historyStillValid(this.historyFor, current);
    if (reset) {
      this.lastKnownIndex = EMPTY_INDEX;
      this.firstSyncNotified = false;
      console.info("[VaultBridge] Token or relay changed: sync history cleared for this vault.");
    }
    this.historyFor = current;
    await this.savePluginData();
    return reset;
  }

  /** True when both relay URL and token are set — the minimum needed to talk to a relay. */
  isConfigured(): boolean {
    return Boolean(this.settings.relayUrl && this.settings.token);
  }

  // --- Sync orchestration ---

  /**
   * Run a sync. `interactive` marks a deliberate user action (command palette,
   * settings button): when the large-sync guardrail trips, interactive syncs
   * get the confirmation dialog; background syncs (timer, file-change
   * debounce, startup) abort quietly with a one-time Notice instead.
   */
  async syncNow(opts: { interactive?: boolean } = {}): Promise<void> {
    if (!this.settings.enabled) {
      new Notice("Vault Bridge is disabled. Enable in settings.");
      return;
    }
    if (!this.isConfigured()) {
      new Notice("Vault Bridge: set the relay URL and token in settings first.");
      return;
    }
    if (this.pendingMoves.size > 0) {
      // Renames are still coalescing. A full sync now would see the move as
      // delete+create ghosts, so background syncs stand down (the flush — or
      // its fallback — picks the changes up). A manual sync flushes first.
      if (!opts.interactive) return;
      await this.flushPendingMoves();
    }
    if (this.syncInProgress) {
      // Quietly skip — concurrent triggers (file events + periodic timer)
      // are expected to overlap. Logging here just creates console noise.
      return;
    }

    this.syncInProgress = true;
    const startedAt = Date.now();
    const trigger = opts.interactive ? "manual" : "auto";
    try {
      await this.checkHistoryBinding();
      const result = await this.engine.sync({
        confirmFirstSync: async (info) => {
          if (opts.interactive) return this.confirmFirstSync(info);
          this.notifyFirstSync(info);
          return false;
        },
        confirmLargeSync: async (summary) => {
          if (opts.interactive) return this.confirmLargeSync(summary);
          this.notifyBlockedSync(summary);
          return false;
        },
        deferOnRemoteWrite:
          !opts.interactive &&
          this.consecutiveDefers < this.MAX_REMOTE_WRITE_DEFERS,
      });
      this.consecutiveFailures = 0;
      if (result.deferred) {
        // Not logged — defers are routine while Claude is writing; the next
        // tick (or the max-defer cap) picks the changes up.
        this.consecutiveDefers++;
        return;
      }
      this.consecutiveDefers = 0;
      if (!result.aborted) this.lastBlockedSignature = null;
      this.heldNotes = result.held;
      if (result.held > 0) this.scheduleHeldRetry();
      await this.recordSync({
        at: new Date().toISOString(),
        trigger,
        outcome: result.aborted ? "aborted" : "synced",
        durationMs: Date.now() - startedAt,
        pulled: result.pulled,
        pushed: result.pushed,
        deletedLocal: result.deletedLocal,
        deletedRemote: result.deletedRemote,
        conflicts: result.conflicts,
        errors: result.firstSyncBlocked
          ? [`first sync: the cloud vault already has ${result.firstSyncBlocked.remoteFiles} files; waiting for confirmation`]
          : result.errors.slice(0, 10),
        planned: result.planned,
        held: result.held || undefined,
      });
      if (result.aborted) return;
      if (result.errors.length > 0) {
        new Notice(
          `Vault Bridge: sync completed with ${result.errors.length} error(s). Check console.`
        );
        console.warn("[VaultBridge] Sync errors:", result.errors);
      }
      if (opts.interactive && result.held > 0) {
        new Notice(
          `Vault Bridge: left ${result.held} note(s) alone because you're editing them. They'll sync about a minute after you stop typing.`
        );
      }
      if (result.conflicts > 0) {
        new Notice(
          `Vault Bridge: ${result.conflicts} conflict(s). The cloud version was kept; yours is saved beside it as a conflict copy.`
        );
      }
    } catch (err) {
      this.heldNotes = 0; // the next edit or timed sync picks these up
      this.consecutiveFailures++;
      console.warn(
        `[VaultBridge] Sync failed (${this.consecutiveFailures}):`,
        err
      );
      await this.recordSync({
        at: new Date().toISOString(),
        trigger,
        outcome: "failed",
        durationMs: Date.now() - startedAt,
        pulled: 0,
        pushed: 0,
        deletedLocal: 0,
        deletedRemote: 0,
        conflicts: 0,
        errors: [err instanceof Error ? err.message : String(err)],
      });
      // Only show a Notice if we've failed several times in a row.
      // Single transient failures self-heal on the next sync.
      if (this.consecutiveFailures >= this.FAILURE_NOTICE_THRESHOLD) {
        new Notice(
          `Vault Bridge: sync failing repeatedly. Check the console.`
        );
        // Reset so we don't spam every interval
        this.consecutiveFailures = 0;
      }
    } finally {
      this.syncInProgress = false;
    }
  }

  /** Show the large-sync confirmation dialog; resolves with the user's choice. */
  private confirmLargeSync(summary: SyncSummary): Promise<boolean> {
    return new Promise((resolve) => {
      new ConfirmSyncModal(
        this.app,
        summary,
        this.settings.largeSyncThreshold,
        resolve
      ).open();
    });
  }

  /** Ask whether a token's existing cloud vault is this vault's own. */
  private confirmFirstSync(info: FirstSyncInfo): Promise<boolean> {
    return new Promise((resolve) => {
      new FirstSyncModal(this.app, info, resolve).open();
    });
  }

  /** One Notice per session when a background sync meets an unconfirmed first sync. */
  private notifyFirstSync(info: FirstSyncInfo): void {
    if (this.firstSyncNotified) return;
    this.firstSyncNotified = true;
    new Notice(
      `Vault Bridge: your token already has a cloud vault with ${info.remoteFiles} files. Nothing has synced yet. Run "Sync now" to check it's yours before anything is combined.`,
      15_000
    );
  }

  /** One-time Notice when a background sync is paused by the guardrail. */
  private notifyBlockedSync(summary: SyncSummary): void {
    const sig = [
      summary.pulls,
      summary.pushes,
      summary.deletesLocal,
      summary.deletesRemote,
      summary.conflicts,
    ].join("/");
    if (sig === this.lastBlockedSignature) return;
    this.lastBlockedSignature = sig;
    new Notice(
      `Vault Bridge: sync paused — ${summary.mutations} pending changes (↑${summary.pushes} ✕${summary.deletesLocal + summary.deletesRemote} conflicts ${summary.conflicts}) exceed the confirmation threshold. Run "Sync now" to review and apply.`,
      10_000
    );
  }

  /** Append to the persisted sync log. Never throws — logging must not break sync. */
  private async recordSync(entry: SyncLogEntry): Promise<void> {
    try {
      this.syncLog.unshift(entry);
      if (this.syncLog.length > this.SYNC_LOG_LIMIT) {
        this.syncLog.length = this.SYNC_LOG_LIMIT;
      }
      await this.savePluginData();
    } catch (err) {
      console.warn("[VaultBridge] Failed to persist sync log:", err);
    }
  }

  private showSyncLog(): void {
    if (this.syncLog.length === 0) {
      new Notice("Vault Bridge: no syncs recorded yet.");
      return;
    }
    console.log("[VaultBridge] Sync log (newest first):", this.syncLog);
    const lines = this.syncLog.slice(0, 5).map((e) => {
      const time = new Date(e.at).toLocaleTimeString();
      if (e.outcome === "aborted") {
        return `${time} ${e.trigger}: paused (${e.planned?.mutations ?? "?"} pending)`;
      }
      if (e.outcome === "failed") {
        return `${time} ${e.trigger}: failed — ${e.errors[0] ?? "unknown"}`;
      }
      if (e.moved) {
        return `${time} move: →${e.moved} file(s) renamed remotely`;
      }
      const deletes = e.deletedLocal + e.deletedRemote;
      const extras =
        (deletes > 0 ? ` ✕${deletes}` : "") +
        (e.conflicts > 0 ? ` ⚠${e.conflicts}` : "") +
        (e.held ? `, ${e.held} waiting` : "") +
        (e.errors.length > 0 ? `, ${e.errors.length} err` : "");
      return `${time} ${e.trigger}: ↓${e.pulled} ↑${e.pushed}${extras}`;
    });
    new Notice(
      `Vault Bridge — recent syncs:\n${lines.join("\n")}\n(full log in console)`,
      15_000
    );
  }

  /**
   * A setup link was opened. Confirm (showing the server), swap the single-use
   * code for the token, save, then run a manual sync: the token change clears
   * any old sync history, so if the cloud vault already has files the person
   * is asked "Is this your vault?" before anything is combined.
   */
  private async handleSetupLink(params: Record<string, string>): Promise<void> {
    await this.connectWithSetup(parseSetupParams(params));
  }

  /**
   * A setup code (or setup link) was pasted into settings. Same flow as a
   * tapped link. Returns true once the vault is connected.
   */
  async connectWithPastedSetup(text: string): Promise<boolean> {
    return this.connectWithSetup(parsePastedSetup(text));
  }

  private async connectWithSetup(parsed: SetupParams | { error: string }): Promise<boolean> {
    if ("error" in parsed) {
      new Notice(`Vault Bridge: ${parsed.error}`, 10_000);
      return false;
    }
    const situation = setupSituation(this.settings, parsed.relayUrl);
    const connect = await new Promise<boolean>((resolve) =>
      new SetupConfirmModal(this.app, parsed.host, this.app.vault.getName(), situation, resolve).open()
    );
    if (!connect) return false;

    if (this.syncInProgress) {
      new Notice("Vault Bridge: a sync is running. Try again in a moment.");
      return false;
    }
    const outcome = await redeemSetupCode(parsed.relayUrl, parsed.code);
    if (!outcome.ok) {
      new Notice(`Vault Bridge: ${outcome.message}`, 15_000);
      return false;
    }
    this.settings.relayUrl = parsed.relayUrl;
    this.settings.token = outcome.token;
    this.settings.enabled = true;
    await this.saveSettings();
    new Notice("Vault Bridge: you're all set. Your vault is connected.", 10_000);
    await this.syncNow({ interactive: true });
    return true;
  }

  async initialUpload(): Promise<void> {
    if (!this.isConfigured()) {
      new Notice("Vault Bridge: set the relay URL and token in settings first.");
      return;
    }
    if (this.syncInProgress) {
      new Notice("Sync already in progress. Try again in a moment.");
      return;
    }

    this.syncInProgress = true;
    try {
      await this.checkHistoryBinding();
      const result = await this.engine.initialUpload();
      new Notice(
        `Vault Bridge: uploaded ${result.pushed} files.${
          result.skipped ? ` ${result.skipped} were already in the cloud and left alone.` : ""
        }`
      );
    } catch (err) {
      console.error("[VaultBridge] Initial upload failed:", err);
      new Notice(`Vault Bridge upload failed: ${err}`);
    } finally {
      this.syncInProgress = false;
    }
  }

  private onFileChange(file: TAbstractFile): void {
    if (!this.settings.enabled || !this.isConfigured()) return;
    if (!(file instanceof TFile)) return;
    // Skip Obsidian internal events for excluded paths
    for (const ex of this.settings.excludedFolders) {
      if (file.path === ex || file.path.startsWith(ex + "/")) return;
    }
    // Record the edit so the periodic timer's write-quiet guard knows the user
    // is active. (editor-change covers in-editor typing pre-flush; this covers
    // create/delete/rename and external modifications.)
    this.lastEditTime = Date.now();
    this.scheduleEditSync();
  }

  // --- Rename batching (O3: renames become first-class moves) ---

  /** True when a path is excluded or out of the sync scope. */
  private outOfScope(path: string): boolean {
    return (
      isExcluded(path, this.settings.excludedFolders) ||
      !isInScope(path, this.settings.scopedFolders)
    );
  }

  /**
   * Obsidian fires `rename` for every affected file — renaming a folder fires
   * once per descendant as well as for the TFolder itself (verified against
   * the API docs at build time). Per-file events are the primary source of
   * moves; the TFolder branch is a defensive expansion for the folder-only
   * case, and dedupes naturally through the pending map.
   */
  private onFileRename(file: TAbstractFile, oldPath: string): void {
    if (!this.settings.enabled || !this.isConfigured()) return;
    this.lastEditTime = Date.now();

    if (file instanceof TFile) {
      this.noteActivity.renamed(oldPath, file.path);
      const fromOut = this.outOfScope(oldPath);
      const toOut = this.outOfScope(file.path);
      if (fromOut && toOut) return; // never synced, never will be
      if (fromOut || toOut) {
        // Half-in-scope: the file appears or disappears from the synced set —
        // that's an add/delete, not a move; the normal diff handles it.
        this.scheduleEditSync();
        return;
      }
      this.recordMove(oldPath, file.path);
      this.debouncedMoveFlush?.();
      return;
    }

    if (file instanceof TFolder) {
      this.recordFolderMove(oldPath, file.path);
      if (this.pendingMoves.size > 0) this.debouncedMoveFlush?.();
    }
  }

  /** Coalesce one rename into the pending map (A→B then B→C becomes A→C). */
  private recordMove(oldPath: string, newPath: string): void {
    for (const [orig, cur] of this.pendingMoves) {
      if (cur === oldPath) {
        if (orig === newPath) {
          this.pendingMoves.delete(orig); // A→B→A: net no-op
        } else {
          this.pendingMoves.set(orig, newPath);
        }
        return;
      }
    }
    if (oldPath !== newPath) this.pendingMoves.set(oldPath, newPath);
  }

  /**
   * Folder rename → child moves. Retargets pending moves whose destination
   * sat inside the folder, then expands remaining descendants from the
   * last-known index (covers a folder-only event; redundant entries from
   * per-child events dedupe to identical map writes).
   */
  private recordFolderMove(oldFolder: string, newFolder: string): void {
    const oldPrefix = oldFolder + "/";
    const rebase = (p: string) => newFolder + p.slice(oldFolder.length);

    for (const [orig, cur] of [...this.pendingMoves]) {
      if (cur.startsWith(oldPrefix)) {
        this.pendingMoves.set(orig, rebase(cur));
      }
    }
    for (const path of Object.keys(this.lastKnownIndex.files ?? {})) {
      if (!path.startsWith(oldPrefix) || this.pendingMoves.has(path)) continue;
      const dest = rebase(path);
      if (this.outOfScope(dest)) {
        // Moved out of the synced set — the normal diff handles the delete.
        this.scheduleEditSync();
        continue;
      }
      this.recordMove(path, dest);
    }
  }

  /**
   * Ship the pending renames as a batched move. Mutually exclusive with a
   * full sync via syncInProgress. Anything the relay refuses (or a transport
   * failure) falls back to a normal full sync — the O1 guardrail backstops.
   */
  private async flushPendingMoves(): Promise<void> {
    if (this.pendingMoves.size === 0) return;
    if (!this.settings.enabled || !this.isConfigured()) {
      this.pendingMoves.clear();
      return;
    }
    if (this.syncInProgress) {
      // A sync is mid-flight; try again shortly rather than interleaving.
      window.setTimeout(
        () => this.flushPendingMoves().catch(console.error),
        1000
      );
      return;
    }

    // Moves act on the cloud vault directly. With no sync history for this
    // token (new, or the token changed), the first full sync, which asks
    // before combining vaults, must run before any rename touches the cloud.
    await this.checkHistoryBinding();
    if (Object.keys(this.lastKnownIndex.files ?? {}).length === 0) {
      this.pendingMoves.clear();
      return;
    }

    const moves = [...this.pendingMoves].map(([from, to]) => ({ from, to }));
    this.pendingMoves.clear();
    this.syncInProgress = true;
    const startedAt = Date.now();
    let needFullSync = false;
    try {
      const res = await this.engine.moveBatch(moves);
      if (res.moved > 0) {
        await this.recordSync({
          at: new Date().toISOString(),
          trigger: "auto",
          outcome: "synced",
          durationMs: Date.now() - startedAt,
          pulled: 0,
          pushed: 0,
          deletedLocal: 0,
          deletedRemote: 0,
          conflicts: 0,
          errors: [],
          moved: res.moved,
        });
      }
      if (res.failed.length > 0) {
        console.warn(
          "[VaultBridge] Move batch: falling back to full sync for",
          res.failed
        );
        needFullSync = true;
      }
    } catch (err) {
      console.warn(
        "[VaultBridge] Move batch failed; falling back to full sync:",
        err
      );
      needFullSync = true;
    } finally {
      this.syncInProgress = false;
    }
    if (needFullSync) await this.syncNow();
  }

  // --- Syncs triggered by edits ---

  /**
   * Sync once edits have paused for the chosen delay. With the delay at 0,
   * edits wait for the periodic sync.
   */
  private scheduleEditSync(): void {
    if (this.editSyncTimer !== null) window.clearTimeout(this.editSyncTimer);
    this.editSyncTimer = null;
    const delay = this.settings.editSyncDelaySeconds;
    if (delay <= 0) return;
    this.editSyncTimer = window.setTimeout(() => {
      this.editSyncTimer = null;
      this.backgroundSync().catch(console.error);
    }, delay * 1000);
  }

  /**
   * The last sync left notes alone because they were being typed in. Try
   * again once they could be free, rather than waiting a whole sync interval.
   */
  private scheduleHeldRetry(): void {
    if (this.unloaded) return; // a sync that outlived the plugin
    if (this.heldRetryTimer !== null) window.clearTimeout(this.heldRetryTimer);
    this.heldRetryTimer = window.setTimeout(async () => {
      this.heldRetryTimer = null;
      await this.backgroundSync().catch(console.error);
      // Still waiting if that sync stood down (a rename or Claude's writes).
      if (this.heldNotes > 0 && this.heldRetryTimer === null) this.scheduleHeldRetry();
    }, NOTE_IN_USE_MS + 1000);
  }

  /** A delayed sync. Sync may have been turned off while it waited. */
  private async backgroundSync(): Promise<void> {
    if (!this.settings.enabled || !this.isConfigured()) {
      this.heldNotes = 0;
      return;
    }
    await this.syncNow();
  }

  private cancelPendingSyncs(): void {
    if (this.editSyncTimer !== null) window.clearTimeout(this.editSyncTimer);
    if (this.heldRetryTimer !== null) window.clearTimeout(this.heldRetryTimer);
    this.editSyncTimer = null;
    this.heldRetryTimer = null;
    this.heldNotes = 0;
  }

  // --- Periodic sync timer ---

  private startSyncTimer() {
    this.stopSyncTimer();
    if (!this.settings.enabled) return;

    const intervalMs = Math.max(10, this.settings.syncIntervalSeconds) * 1000;
    this.syncTimer = window.setInterval(() => {
      // Write-quiet guard — the actual clobber fix. Don't run a periodic pull
      // while the user is actively typing: a pull mid-keystroke (before the
      // editor buffer flushes to disk) overwrites unsaved text, because the
      // on-disk file still matches last-known and the three-way diff mis-reads
      // it as "remote-only changed". Defer to a later tick once they pause.
      // Manual "Sync now" and the post-edit sync bypass this; for those, the
      // engine itself won't overwrite a note in use (note-activity.ts).
      if (Date.now() - this.lastEditTime < this.QUIET_PERIOD_MS) {
        return;
      }
      this.syncNow().catch(console.error);
    }, intervalMs);
  }

  private stopSyncTimer() {
    if (this.syncTimer !== null) {
      window.clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
  }

  restartSync() {
    this.stopSyncTimer();
    this.startSyncTimer();
  }
}
