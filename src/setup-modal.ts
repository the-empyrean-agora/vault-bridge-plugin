import { App, Modal, Setting } from "obsidian";
import type { SetupSituation } from "./setup-link";

/**
 * Confirm a setup link before anything changes. Shows which server the vault
 * would connect to; any way of closing other than "Connect" counts as no.
 */
export class SetupConfirmModal extends Modal {
  private resolved = false;

  constructor(
    app: App,
    private host: string,
    private vaultName: string,
    private situation: SetupSituation,
    private onResolve: (connect: boolean) => void
  ) {
    super(app);
  }

  private resolve(connect: boolean): void {
    if (this.resolved) return;
    this.resolved = true;
    this.onResolve(connect);
  }

  onOpen(): void {
    const { contentEl } = this;
    this.titleEl.setText("Connect this vault to Vault Bridge?");

    const p = contentEl.createEl("p");
    p.appendText("This connects the vault ");
    p.createEl("b", { text: this.vaultName });
    p.appendText(" to ");
    p.createEl("b", { text: this.host });
    p.appendText(", so Claude can read and write your notes.");

    if (this.situation === "replace-same-relay") {
      contentEl.createEl("p", {
        text: "This vault is already connected. Connecting replaces its access token. Only continue if you were expecting a new setup code.",
      });
    } else if (this.situation === "replace-other-relay") {
      contentEl.createEl("p", {
        text: "Careful: this vault is already connected to a different server. Only continue if the person who set you up sent you this setup code and told you to switch.",
      });
    }
    contentEl.createEl("p", {
      text: "Didn't expect this, or don't recognise the address? Choose Cancel; nothing changes.",
    });

    new Setting(contentEl)
      .addButton((btn) =>
        btn
          .setButtonText("Connect")
          .setCta()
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
