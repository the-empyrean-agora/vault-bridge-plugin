import { App, Modal, Setting } from "obsidian";
import type { SyncSummary } from "./sync";
import type { FirstSyncInfo } from "./first-sync";

/**
 * Confirmation dialog shown when a planned sync exceeds the large-sync
 * threshold. Shows the full breakdown of what would change and resolves true
 * only on an explicit "Apply changes" — closing the dialog any other way
 * (Esc, click-away, Cancel) counts as a decline.
 */
export class ConfirmSyncModal extends Modal {
  private resolved = false;

  constructor(
    app: App,
    private summary: SyncSummary,
    private threshold: number,
    private onResolve: (apply: boolean) => void
  ) {
    super(app);
  }

  private resolve(apply: boolean): void {
    if (this.resolved) return;
    this.resolved = true;
    this.onResolve(apply);
  }

  onOpen(): void {
    const { contentEl } = this;
    this.titleEl.setText("Vault Bridge — confirm large sync");

    contentEl.createEl("p", {
      text: `This sync wants to make ${this.summary.mutations} changes — above the confirmation threshold of ${this.threshold}. A count this size usually means a folder reorg or bulk edit; it can also mean a divergent copy about to overwrite the other side.`,
    });

    const list = contentEl.createEl("ul");
    const row = (n: number, text: string) => {
      if (n > 0) list.createEl("li", { text });
    };
    row(this.summary.pushes, `Push ${this.summary.pushes} file(s) to R2`);
    row(this.summary.pulls, `Pull ${this.summary.pulls} file(s) from R2`);
    row(
      this.summary.deletesRemote,
      `Delete ${this.summary.deletesRemote} file(s) from R2`
    );
    row(
      this.summary.deletesLocal,
      `Delete ${this.summary.deletesLocal} local file(s) (moved to Obsidian trash)`
    );
    row(
      this.summary.conflicts,
      `Resolve ${this.summary.conflicts} conflict(s) — R2 wins, local copies saved as .conflict.md`
    );

    contentEl.createEl("p", {
      text: "Cancel applies nothing; the same plan will be offered again on the next manual sync.",
    });

    new Setting(contentEl)
      .addButton((btn) =>
        btn
          .setButtonText("Apply changes")
          .setWarning()
          .onClick(() => {
            this.resolve(true);
            this.close();
          })
      )
      .addButton((btn) =>
        btn.setButtonText("Cancel").onClick(() => {
          this.resolve(false);
          this.close();
        })
      );
  }

  onClose(): void {
    this.resolve(false);
    this.contentEl.empty();
  }
}

/**
 * First sync with a token whose cloud vault already has files. The person
 * must recognise the vault and say it is theirs before anything is combined.
 * Any way of closing other than "This is my vault" counts as no.
 */
export class FirstSyncModal extends Modal {
  private resolved = false;

  constructor(
    app: App,
    private info: FirstSyncInfo,
    private onResolve: (confirmed: boolean) => void
  ) {
    super(app);
  }

  private resolve(confirmed: boolean): void {
    if (this.resolved) return;
    this.resolved = true;
    this.onResolve(confirmed);
  }

  onOpen(): void {
    const { contentEl } = this;
    const { remoteFiles, localFiles, lastChanged, topFolders } = this.info;
    this.titleEl.setText("Vault Bridge: is this your vault?");

    contentEl.createEl("p", {
      text: `Your token already has a vault in the cloud with ${remoteFiles} file${remoteFiles === 1 ? "" : "s"}${
        lastChanged ? `, last changed ${new Date(lastChanged).toLocaleDateString()}` : ""
      }.`,
    });
    if (topFolders.length > 0) {
      contentEl.createEl("p", { text: `Its main folders: ${topFolders.join(", ")}.` });
    }
    contentEl.createEl("p", {
      text:
        localFiles > 0
          ? `If you continue, those files and the ${localFiles} file${localFiles === 1 ? "" : "s"} in this vault are combined, here and in the cloud. Nothing is deleted.`
          : "If you continue, those files are downloaded into this vault.",
    });
    contentEl.createEl("p", {
      text: "Don't recognise it? Choose \"Wrong token\" and ask whoever set you up for your own token. One token per vault.",
    });

    new Setting(contentEl)
      .addButton((btn) =>
        btn
          .setButtonText("This is my vault")
          .setWarning()
          .onClick(() => {
            this.resolve(true);
            this.close();
          })
      )
      .addButton((btn) =>
        btn
          .setButtonText("Wrong token, stop")
          .setCta()
          .onClick(() => {
            this.resolve(false);
            this.close();
          })
      );
  }

  onClose(): void {
    this.resolve(false);
    this.contentEl.empty();
  }
}
