# Vault Bridge for Obsidian

Sync your Obsidian vault to a Cloudflare R2 bucket so [Claude.ai](https://claude.ai) can read and write your notes from any device, even when your computer is off.

This is the **client plugin**. It pairs with a [Vault Bridge relay](https://github.com/the-empyrean-agora/vault-bridge-relay) — you'll need a relay URL and token from your Vault Bridge admin (or deploy your own relay; see that repo's `docs/DEPLOY.md`).

## How it works

```
Obsidian Plugin  ◀──sync──▶  Cloudflare R2  ◀──MCP──▶  Claude.ai
```

- The plugin watches your vault and pushes changes to R2
- When Claude reads or writes notes via MCP, it talks to R2 directly
- When Obsidian opens, the plugin pulls any changes Claude made while you were away
- Your vault is stored under your own private prefix in R2 — other users cannot see it

## Install with BRAT (recommended)

[BRAT](https://github.com/TfTHacker/obsidian42-brat) is a community plugin that installs other plugins straight from a GitHub repo. It's how you'll get this plugin until it's available in the official Obsidian community store.

### Steps

1. **Install BRAT** in Obsidian:
   - Settings → Community Plugins → Browse
   - Search "BRAT", install, and enable
2. **Add Vault Bridge** via BRAT:
   - Settings → BRAT → "Add Beta plugin"
   - Paste this URL: `https://github.com/the-empyrean-agora/vault-bridge-plugin`
   - Click "Add Plugin"
3. **Enable Vault Bridge**:
   - Settings → Community Plugins
   - Enable "Vault Bridge"
4. **Configure**:
   - Settings → Vault Bridge
   - Enter the relay URL and token your admin gave you
   - Click "Sync now". Into an empty cloud vault, it uploads your vault. If your token's cloud vault already has files, it first asks whether that vault is yours (see [First sync](#first-sync)).
5. **Add the connector to Claude.ai**:
   - Open Claude.ai → Settings → Integrations
   - Add an MCP connector with the URL your admin gave you
6. **Done.** Claude can now read and write your vault from any device.

BRAT will auto-update the plugin when new releases ship.

## Manual install (advanced)

If you'd rather not use BRAT, you can install manually:

1. Download `main.js` and `manifest.json` from the [latest release](https://github.com/the-empyrean-agora/vault-bridge-plugin/releases/latest)
2. Place both files in `<your-vault>/.obsidian/plugins/vault-bridge/`
3. Reload Obsidian
4. Settings → Community Plugins → enable "Vault Bridge"

## Settings

Open Settings → Vault Bridge to configure:

| Setting | What it does |
|---|---|
| **Enabled** | Turn sync on/off without uninstalling the plugin |
| **Token** | Your Vault Bridge access token (provided by your admin) |
| **Relay URL** | Your Vault Bridge relay endpoint — from your admin, or your own deployment |
| **Sync interval** | How often to check the cloud for changes (default: 180 seconds) |
| **Sync after editing** | How long to wait after your last edit before syncing (default: 5 seconds). Set to 0 to sync only on the interval |
| **Excluded folders** | Comma-separated paths to skip (defaults exclude Obsidian internals) |
| **Scoped folders** | Optional. If set, sync **only** files under these folders — useful for a secondary device that should see just a subset of the vault (e.g. only `Work/` on a work PC) |

Two action buttons at the bottom of the settings panel:

- **Sync now** — trigger a full sync immediately
- **Initial upload** — upload every file to an *empty* cloud vault. It won't run if the cloud vault already has files and never overwrites a cloud file. Usually not needed: the first "Sync now" does the same.

## Status bar

The plugin shows a small indicator in Obsidian's status bar:

| Icon | Meaning |
|---|---|
| `VB ○` | Idle, waiting |
| `VB ↻` | Syncing |
| `VB ✓` | Up to date |
| `VB ⚠` | Error (hover for details) |

## Conflicts

In normal use, conflicts are extremely rare:
- When Obsidian is open, the plugin syncs constantly, so Claude's writes are pulled almost immediately
- When Obsidian is closed, you're not editing files

If a true conflict happens — same file modified both locally and in R2 since the last sync — the **R2 version wins** and your local version is saved as `<filename>.conflict.md`. You can review and merge manually. If the same note conflicts again before you've dealt with the first copy, the new one is saved as `<filename>.2.conflict.md` (then `.3.`, and so on), so an earlier copy is never overwritten.

A sync never overwrites or deletes a note you've typed in during the last minute, or one that changes while the sync is running. It leaves the note alone and tries again about a minute later.

**Run only one sync between your devices.** If Obsidian Sync (or iCloud, OneDrive or similar) already copies the vault between two machines, turn Vault Bridge on for just one of them. With both running, each can deliver a different half-typed version of the same note, which causes constant conflicts.

## Attachments

From 0.11.0, images, PDFs, spreadsheets and every other file that isn't a note sync exactly as they are, byte for byte. Earlier versions read every file as text, which ruined anything that wasn't text once it reached the cloud.

- **Repair is automatic.** The first sync after updating re-uploads each attachment from the device that still has the real file, replacing the ruined cloud copy. Other devices then download the repaired file. A vault with more attachments than the large-sync limit asks you to confirm that first sync.
- **Update every device.** A device still on an older version can't download attachments or change them in the cloud; it shows a sync error for those files until it is updated. Notes sync as usual.
- **The server must be up to date too.** If it isn't, attachments are left alone on both sides and the status bar says how many were not synced.
- **Files over 25 MB are not synced.** The status bar says how many were left out.
- **Conflict copies keep their extension**, so they still open: `photo.conflict.jpg`, then `photo.2.conflict.jpg`.

## Setup code

Instead of typing the relay URL and token, your admin can send you a **setup code** (by email or text): a long run of letters and numbers starting `vb`. In Obsidian, open **Settings → Vault Bridge**, paste it into **Setup code** and tap **Connect**. The plugin asks you to confirm the server's address, then connects the vault and runs its first sync. The code works once and expires; it never contains your token. If you didn't expect a code, or don't recognise the address, choose Cancel and nothing changes.

The same thing also comes as a **setup link** (`https://<relay>/setup/…`), whose page has an **Open in Obsidian** button. Some browsers flag that page as suspicious, so the code is the recommended way; pasting the link into the Setup code box works too.

Admins: `tokens-cli setup-link <token> [--days N]` in the relay repo prints the code, the link and a ready-to-send message.

## First sync

**One token per vault.** The token *is* the cloud vault, so the same token on two different vaults would merge them. To guard against that:

- The first time a device syncs with a token whose cloud vault already has files, the plugin stops and asks **"Is this your vault?"**. It shows the file count, when the vault last changed and its main folders. Choose **This is my vault** to combine (nothing is deleted; where both sides changed a file, the cloud wins and your copy is kept as `.conflict.md`), or **Wrong token, stop** to apply nothing. Background syncs never combine on their own; they show a notice and wait for "Sync now".
- Changing the token or relay URL clears this device's sync history, so the next sync is a first sync again. (Older versions kept the history, which could delete local files that weren't in the new token's vault.)

## Multiple devices

You can install this plugin on multiple devices (desktop, mobile) using the same token. Each device syncs with the same R2 prefix, and changes propagate through R2.

For example:
- Edit a note on your desktop → pushes to R2
- Open Obsidian on your phone → pulls the change
- Ask Claude to add to that note → writes to R2
- Both devices pull the change next time they sync

## Selective sync (secondary devices)

You can limit a device to syncing only certain folders of your vault. This is useful if, for example, you want only a `Work/` folder on your work PC while your home PC syncs the full vault under the same token.

In Settings → Vault Bridge → **Scoped folders**, enter a comma-separated list (e.g. `Work, Projects/active`). With a scope set:

- Only files under those folders are pushed and pulled
- Files outside the scope on R2 are **completely ignored** — they aren't pulled down, and the plugin won't conclude they should be deleted just because they're missing locally
- Files outside the scope that already exist locally are left untouched
- Your other devices (with no scope, or a different scope) continue to sync their own view of the same R2 prefix

## Build from source

```bash
git clone https://github.com/the-empyrean-agora/vault-bridge-plugin
cd vault-bridge-plugin
npm install
npm run build
```

This produces `main.js`. Combined with `manifest.json`, that's the entire plugin.

## License

MIT
