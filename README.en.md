# BookmarkSync

Sync Safari and Chrome bookmarks on one Mac for free, or use end-to-end encrypted cloud sync across Windows and Mac. Local sync needs no account. Cloud sync is off by default.

**Check your extension version.** If the store offers 1.0.2, use the local Mac guide below. The direct cloud sync instructions here apply to version 1.3.1. Check the listing for the version available to you.

## Using Chrome or Edge on its own

1. On Windows, use the extension directly. On Mac, turn off “Connect to Mac” to use the extension on its own. Neither setup requires the companion app.
2. Export a bookmark backup. Register on the website and verify your email, then sign in through the extension and allow access to the sync site. Generate a recovery key on the first device and store it separately. Use the same account and key on other devices. Resetting your password cannot recover the key.
3. Enable Cloud sync, preview the changes and confirm your first merge. Sync covers the bookmarks bar and Other bookmarks. You can close the sync tab while your browser is running. The extension checks for missed changes when it reconnects after sleep or a network outage. You can also select “Check now”.
4. When two devices add the same URL to the same folder, matching titles are paired automatically. If the names differ, choose one in the preview or skip the decision to keep both original names on their respective devices.

The extension receives revision numbers over a WebSocket to BookmarkSync. The server sends a single keepalive character about every 20 seconds when idle. Devices encrypt bookmarks and transfer them separately. Turning off cloud sync or signing out closes the connection. See the [privacy policy](PRIVACY.md).

**Cloud trial and pricing.** New users get a 15-day trial with 8 MiB of encrypted storage after email verification. Continued cloud sync requires a paid subscription. Contact the administrator for manual activation or purchase a redemption code. There is no automatic billing. Expiry leaves your local bookmarks and free Mac sync available.

[Website](https://bookmarksync.vvanlab.com/) · [Downloads](https://bookmarksync.vvanlab.com/download) · [Help](https://bookmarksync.vvanlab.com/help) · [Account](https://bookmarksync.vvanlab.com/dashboard) · [Plans](https://bookmarksync.vvanlab.com/pricing)


[Chrome Web Store](https://chromewebstore.google.com/detail/bookmarksync-%E2%80%94-%E4%B9%A6%E7%AD%BE%E6%9C%AC%E6%9C%BA%E5%90%8C%E6%AD%A5/eikjhejilbjkpaldcigpmeebhnpcgbmi) · [中文](README.md) · [Architecture](docs/ARCHITECTURE.md) · [Changelog](CHANGELOG.md) (Chinese) · [Privacy](PRIVACY.md)

---

## Local Mac guide

The features, setup and build instructions below cover the local Mac version in this repository. For cloud features, use the help link above.

- **Two-way sync across every endpoint.** Safari is one endpoint; every browser profile with the extension installed is another. Change a bookmark anywhere and the rest follow.
- **Per-endpoint settings:** enabled or not, and two-way / receive only / send only.
- **See changes before they happen.** A scan lists every addition, edit, deletion, conflict and re-ordering, says which endpoint changed it and where it will be written, and applies only what you tick.
- **Automatic sync** a few seconds after a change, for the safe cases. Deletions are off by default — turn them on with a per-run limit. Conflicts and large re-sorts always wait for you.
- **Folder order** is synced too, with a configurable endpoint whose order wins.
- **Careful with Safari:** a full backup before every write, a fidelity check on the whole file, an atomic replace, and a re-read afterwards. Writes work while Safari is running (verified on macOS 26).
- **English and Chinese**, following the system or set by hand.
- **Clean uninstall:** the background service, every browser's connection file, sync state, backups, logs and preferences.

> Tested on macOS 26.5 with Safari 26.5 and Chrome. Other Chromium browsers use the same extension APIs and should work, but have not been verified one by one.

## Install

Requires macOS 14 or later.

### 1. The app

Download `BookmarkSync-x.y.z.dmg` from [Releases](https://github.com/davie-01/Safari2Chrome-BookmarkSync/releases) and drag BookmarkSync into Applications.

The build is not notarised by Apple, so macOS blocks the first launch ("Apple could not verify it is free of malware"). Two ways through:

- **System Settings:** dismiss the dialog, open **System Settings → Privacy & Security**, scroll to the "BookmarkSync was blocked" line and press **Open Anyway**, then confirm.
- **One line in Terminal:**

  ```bash
  xattr -dr com.apple.quarantine /Applications/BookmarkSync.app
  ```

  That clears the download quarantine flag and the app opens normally. Add `sudo` if it complains about permissions.

> Before macOS 15 a right-click → Open was enough; Sequoia removed that shortcut, so use one of the two above.

Or build it yourself:

```bash
git clone https://github.com/davie-01/Safari2Chrome-BookmarkSync.git
cd BookmarkSync
scripts/build-app.sh        # builds, packages, installs into /Applications, registers the service
```

### 2. Full Disk Access

macOS protects Safari's bookmark file. Open **System Settings → Privacy & Security → Full Disk Access**, add BookmarkSync and tick it, then press *Restart the service* on the app's Access page.

(With an ad-hoc signature you have to tick it again after each rebuild.)

Since 1.0.0 the script installs into `/Applications`. A copy left in `~/Applications` by earlier builds has its service unregistered and goes to the Trash during the install; sync state and backups stay.

### 3. The browser extension

The extension is on the Chrome Web Store: open **[BookmarkSync](https://chromewebstore.google.com/detail/bookmarksync-%E2%80%94-%E4%B9%A6%E7%AD%BE%E6%9C%AC%E6%9C%BA%E5%90%8C%E6%AD%A5/eikjhejilbjkpaldcigpmeebhnpcgbmi)** and press **Add to Chrome**. Edge, Brave, Vivaldi, Arc and other Chromium browsers can install it from the same page (Edge first asks you to allow extensions from other stores).

Install it once per browser, and once per profile — each profile is its own endpoint.

**Installing by hand** (if you can't reach the store, or want to work on the source): download `bookmarksync-extension-x.y.z.zip` from the release and unzip it, or use the `extension/` directory from this repository. Then, in the browser: open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked** and pick that directory.

The extension ID is fixed (`eikjhejilbjkpaldcigpmeebhnpcgbmi`, the same as the Chrome Web Store version), so it survives reinstalls. Versions before 1.0.1 used `dllnilcheahcklaiheddleegbdalbcjn`; the app still lets that ID in, and reloading from a newer `extension/` switches to the new one.

## Using it

The window has five tabs:

| Tab | What's there |
| --- | --- |
| Sync | Scan, review each change, apply, history |
| Endpoints | Every browser's status, on/off, and mode |
| Rules | Automatic sync, delay, deletion limit, which endpoint sets the order, writing while Safari runs |
| Access | Full Disk Access, background service, extension connection, notifications |
| Advanced | Safari bookmark file, language, storage and cleanup, reset sync state, uninstall |

The first sync merges the endpoints (identical bookmarks are paired automatically) and deletes nothing.

The menu bar icon syncs on demand and reopens the window. Closing the window (⌘W) leaves the app in the menu bar; ⌘Q quits it. With the resident background sync on, syncing continues after quitting.

## Uninstall

Advanced → **Uninstall…**. It removes the login item, every browser's connection file, the sync state and backups, logs, preferences and caches, and moves the app to the Trash. **Remove the browser extension yourself** on the browser's extensions page.

Dragging the app to the Trash works too: the background service notices its bundle is gone, cleans up and stops.

## Where the data lives

| What | Where |
| --- | --- |
| Sync state, settings, backups | `~/Library/Application Support/BookmarkSync/` |
| Logs | `~/Library/Logs/BookmarkSync/` |
| Safari backups | `Backups/` in the folder above, one per write |

Backups and logs are kept for 30 days by default, and the newest 10 backups whatever their age. Both are configurable on the Advanced tab.

## Questions

**Does anything leave the Mac?** Local sync processes bookmarks on this Mac. If you enable cloud sync in a supported version and confirm the first merge, your device encrypts bookmarks and sends the latest encrypted snapshot to the service. Our [privacy policy](PRIVACY.md) explains account, subscription, storage and connection information.

**What if a browser is closed?** Its changes are picked up the next time it opens; Safari can be read and written at any time. With background sync on, syncing continues with every browser closed.

**Could it delete bookmarks by mistake?** Deletions are never applied unless you tick them, or you turn on automatic deletion — which has a per-run limit and refuses to run when many bookmarks disappear at once (iCloud rebuilding them, say). Safari is fully backed up before every write.

**Can it write while Safari is open?** Yes — verified on macOS 26 / Safari 26, where written bookmarks appear immediately. You can switch it off on the Rules tab and let writes wait for Safari to quit.

**Does iCloud bookmark sync clash with it?** No: the file's fingerprint is checked immediately before the write, and the write is abandoned if anything changed in the meantime.

## Layout

```
BookmarkSync/
├── extension/                The browser extension — and the UI and sync engine the app reuses
│   ├── manifest.json         MV3 manifest; the key field pins the extension ID
│   ├── background.js         Service worker: the executor that reads and writes this
│   │                         browser's bookmarks, reports changes, relays UI requests
│   ├── agent-client.js       Native messaging client for talking to the background service
│   ├── chrome-adapter.js     chrome.bookmarks ↔ the normalised tree
│   ├── backup-order.js       Restores folder order from a Chrome bookmarks HTML export
│   ├── build-engine.mjs      Bundles engine/ into native/Resources/engine.js with esbuild
│   ├── engine/               The sync engine (plain JS; the app runs it in JavaScriptCore)
│   │   ├── coordinator.js    Scan → preview → apply → re-read → commit, settings, history
│   │   ├── multi.js          Multi-endpoint passes, cross-endpoint conflicts, state migration
│   │   ├── hub.js            The unified version tree
│   │   ├── diff.js           Three-way comparison and classification of every change
│   │   ├── plan.js           Turns choices into per-endpoint operations, verified in a simulator
│   │   ├── commit.js         Advances each baseline, only where the endpoints now agree
│   │   ├── tree.js           Tree index and the in-memory simulator
│   │   ├── util.js           URL canonicalisation, UUIDs, root constants
│   │   ├── url.js            A WHATWG URL serialiser (JavaScriptCore has no URL)
│   │   └── host.js           The engine's entry point inside the app
│   ├── ui/                   The interface, shared by the extension page and the app's Sync tab
│   │   ├── index.html/ui.css/ui.js   Diff list, per-item choices, conflicts, history, settings
│   │   ├── i18n.js           Language switching and lookups
│   │   └── en.json           Chinese source strings → English (the app reads this file too)
│   ├── icons/
│   └── test/                 56 tests: engine, multi-endpoint, URL, UI logic, fuzz and stress
├── native/                   The Swift side
│   ├── Package.swift         Three targets: SafariBookmarks, AgentCore, the app and the CLI
│   ├── Resources/            The bundled engine.js and the app icon
│   └── Sources/
│       ├── SafariBookmarks/  Safari's Bookmarks.plist: model and fidelity-preserving edits
│       ├── AgentCore/        Background service and system integration
│       │   ├── Agent.swift            Socket server, endpoint RPC, automatic sync
│       │   ├── EngineHost.swift       Runs engine.js in JavaScriptCore
│       │   ├── SafariStore.swift      Backup, atomic replace, re-read verification
│       │   ├── StateStore.swift       Sync state with optimistic concurrency
│       │   ├── NativeHost.swift       Native messaging relay
│       │   ├── Installer.swift        Login item and per-browser connection files
│       │   ├── Cleanup.swift          Backup and log statistics and retention
│       │   ├── Uninstall.swift        What to remove, removing it, residue check
│       │   └── Support.swift          Identifiers, paths, logging, JSON and socket helpers
│       ├── BookmarkSyncApp/  The SwiftUI app (the same binary is the background service)
│       └── bmsync/           CLI: install/uninstall/status/dump/apply, and the native host
├── scripts/
│   ├── build-app.sh          Build, package the .app, install it, register the service
│   ├── package.sh            dmg, extension zip and checksums
│   └── dev/                  Development helpers
├── docs/ARCHITECTURE.md
└── .github/workflows/        CI and release
```

## Development

```bash
cd extension && node --test test/*.test.js   # sync engine and UI logic
cd native && swift test                      # Safari read/write, fidelity, engine host
node extension/build-engine.mjs              # rebuild the bundle after changing extension/engine/**
scripts/build-app.sh                         # package and install
scripts/build-app.sh --no-install --test       # test the size-optimized Release build and package without installing
scripts/package.sh                           # create the DMG, extension ZIPs and checksums in dist/
```

Packaging uses `-Osize`, strips debug and local symbols before signing, and checks that all files in the signed app total no more than **2,000,000 bytes (2MB)**. To change the limit, set `MAX_APP_SIZE_BYTES`, for example `MAX_APP_SIZE_BYTES=2500000 scripts/build-app.sh --no-install`.

Matching dSYMs are saved in `build/symbols/<version>/`, outside the app and DMG. CI and release workflows upload them separately as `bookmarksync-symbols*` artifacts for crash symbolication. Archive downloaded symbols yourself; GitHub artifacts expire according to the repository's retention policy.

The engine is plain JavaScript (`extension/engine/`), running in JavaScriptCore inside the app and in Node for the tests — the same code either way. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Licence

GNU General Public License v3.0 — see [LICENSE](LICENSE).

In short: use, modify and redistribute freely, but a modified version you distribute (binaries included) has to be GPLv3 too, with its source available. Changes you keep to yourself carry no obligation.
