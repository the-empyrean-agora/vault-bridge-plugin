/**
 * Which notes the person is typing in right now.
 *
 * A sync never overwrites or deletes a note that is in use: it leaves the
 * note alone and tries again once typing stops. Pushing it is still fine.
 */

/** How long after the last keystroke a note still counts as in use. */
export const NOTE_IN_USE_MS = 60_000;

export class NoteActivity {
  private lastTyped = new Map<string, number>();

  /** Record a keystroke in a note. */
  typed(path: string): void {
    this.lastTyped.set(path, Date.now());
  }

  /** Follow a note to its new name, so a rename doesn't drop its protection. */
  renamed(from: string, to: string): void {
    const at = this.lastTyped.get(from);
    if (at === undefined) return;
    this.lastTyped.delete(from);
    this.lastTyped.set(to, at);
  }

  inUse(path: string): boolean {
    const at = this.lastTyped.get(path);
    if (at === undefined) return false;
    if (Date.now() - at < NOTE_IN_USE_MS) return true;
    this.lastTyped.delete(path);
    return false;
  }
}
