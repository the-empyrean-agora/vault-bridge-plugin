/**
 * Wording for the large-sync check. The first sync after updating to 0.11
 * uploads every attachment an older version stored as text, which can push a
 * vault over the confirmation threshold with nothing actually wrong. These
 * say so, and keep the plain warning for everything else.
 */
import type { SyncSummary } from "./sync";

const attachments = (n: number): string => `${n} attachment${n === 1 ? "" : "s"}`;

/** Paragraphs for the top of the confirmation dialog. */
export function largeSyncExplanation(summary: SyncSummary, threshold: number): string[] {
  const again = summary.attachmentReuploads ?? 0;
  if (again > 0 && again === summary.mutations) {
    return [
      `This sync wants to upload ${attachments(again)} again (images, PDFs and other files that aren't notes).`,
      "Earlier versions of Vault Bridge didn't store attachments properly. This version sends each one again in full so the cloud copy is right. It happens once after updating, and nothing is deleted.",
    ];
  }
  const warning = `This sync wants to make ${summary.mutations} changes — above the confirmation threshold of ${threshold}. A count this size usually means a folder reorg or bulk edit; it can also mean a divergent copy about to overwrite the other side.`;
  if (again === 0) return [warning];
  return [
    warning,
    `${attachments(again)} being sent again in full ${again === 1 ? "is" : "are"} part of that count. That's expected once after updating; check the rest of the list before applying.`,
  ];
}

/** Notice text when a background sync is paused by the check. */
export function pausedSyncNotice(summary: SyncSummary): string {
  const again = summary.attachmentReuploads ?? 0;
  const counts = `↑${summary.pushes} ✕${summary.deletesLocal + summary.deletesRemote} conflicts ${summary.conflicts}`;
  const why =
    again > 0
      ? `${summary.mutations} pending changes (${counts}), ${attachments(again)} of them being uploaded again after the update`
      : `${summary.mutations} pending changes (${counts}) exceed the confirmation threshold`;
  return `Vault Bridge: sync paused — ${why}. Run "Sync now" to review and apply.`;
}
