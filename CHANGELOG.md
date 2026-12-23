# Changelog

All notable changes to Dust are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.2.0] - 2026-12-23

Finds duplicate files and build folders, runs on ARM64, and says what a scan could not read.

### Added

- **Build folders of Rust, .NET, Java and Python projects** — Developer now lists `target`, `bin`, `obj`, `build`, `.gradle`, `.venv` and `venv` folders next to `node_modules`, with the type of project and the command that rebuilds them. A folder is listed only when its content proves that a build tool made it, never for its name alone. Folders that may also hold something of yours, such as a .NET `bin` folder or finished Android apps, are marked "Check first" and are kept for undo.
- **Duplicate files** — Clean up → Duplicate files finds files of 10 MB or more that you have more than once, by comparing their whole content. It searches your personal folders and the large files of the last scan, and only when you ask. Nothing is ticked for you, one copy always stays, and Dust checks that copy again right before it deletes the others. Deleted copies are kept for undo. Synced folders such as OneDrive, programs and projects are left out.
- **A version for Windows 11 on ARM64**, with its own installer. The installers are now named after the processor they are for: `x64` for Intel and AMD, `arm64` for ARM. Installed copies are offered the right one when they update.
- **What a scan could not read** — the results say how many places on the drive could not be read, so you know their sizes are missing. They also say when the Recycle Bin could not be checked.
- **Replaced program versions** — an older version of a program next to a newer one is listed for your information when nothing Dust can read points to it any more. It cannot be ticked, is in no total, and Dust does not delete it.

### Changed

- **Folders that a cloud service keeps the same on your devices are left alone**, whatever the service is called: Windows marks them, and Dust checks that mark in the scan and again right before deleting. Deleting there could delete the files on your other devices too.
- Dust asks Windows directly for the type of a drive, the Recycle Bin and your folders, so these also work where PowerShell is blocked or slow.
- Saved scans keep working, but Dust asks for a new scan because the rules changed.

### Fixed

- **A drive that cannot be read no longer looks like an empty one.** The scan finished with 0 bytes; now it says that the drive could not be read and keeps your last results. A drive that refuses one way of listing folders is read in another way.
- **Files that Windows stores in a special way are counted**, such as those of cloud services and deduplicated drives. They were skipped as if they were links. Files whose content is only in the cloud count as 0 bytes, and scanning does not download them.
- **Cleaning a project no longer includes projects inside it.** Only the folders of the projects you tick are cleaned, and a project you chose to keep stays out even when the one around it is cleaned.

### Not tested yet

- The tests ran on Windows 11 (x64 and ARM64) and on Windows Server 2022 and 2025, but not on Windows 10, and not with a OneDrive folder that is signed in. The ARM64 installer itself has not been tried on an ARM64 PC.

## [2.1.0] - 2026-12-23

Finds far more to clean, from any app, and starts without administrator rights.

### Added

- **Undo after cleaning** — items marked Review are kept for 3 days instead of deleted, so a clean can be undone from its summary. Home shows how much is kept and until when, with **Empty now**. Settings → Undo after cleaning picks 1, 3, 7 or 30 days. Caches and other items that come back on their own are still deleted right away.
- **Undo after uninstalling** — review and user-data leftovers from Deep Uninstall go to the same holding area instead of the Recycle Bin, with **Undo** on the summary. The app itself stays uninstalled.
- **Finds what can be removed from any app** — Dust no longer works from a list of supported apps. It recognises caches, crash files, logs and leftover installers by what the folders contain. Only proof makes an item Safe; a name alone means "take a look first".
- **Details from the files themselves** — open an item in Clean up to see what is really in it: number of files, dates, the cache format, what the files are by their first bytes, which program crashed and why, or where deleted files came from. Dust reads it when you open it and lists every check with its result, also the ones that raise a doubt.
- **Stop while cleaning** — a clean can be stopped before the next file. The summary says what was done, what was not started, and which files were in use.
- **Windows leftovers** — error reports, crash dumps, thumbnail and icon caches, and Windows setup and update logs older than 7 days.
- **Large files** — your own files of 100 MB or more, in a list of their own. They are never selected for you and never counted as space that can be cleaned. Files that belong to programs, projects or synced folders are left out.
- **Shrink virtual disks** — the disks of WSL and Docker grow but never shrink by themselves. Dust reads how much of each is marked as empty and lets Windows give that back, without administrator rights and without touching the files inside. The program that uses the disk must be closed; Dust does not close it for you.
- **Windows files** — replaced update files, older drivers and an earlier version of Windows. Dust does not delete these itself: it starts Windows' own tools (Disk Cleanup and DISM) for exactly what you picked, and measures the free space before and after. Nothing is picked for you, and it cannot be undone.
- **"Needs administrator" items in the Clean dialog** — shared items such as Windows Temp start unticked, and ticking them leads to one Windows prompt.

### Changed

- **New Clean up screens.** The scan fills a bar of your drive folder by folder and lists items as it recognises them. The results are one sortable, searchable list by program, with a details pane beside it. The removal window shows free space before and after, what is deleted right away and what is kept for undo, and live progress per program, also on the taskbar.
- **Developer is no longer in the sidebar.** Open it from its tile on Home or from **Developer projects** in Clean up.
- **Dust starts without asking for administrator rights.** Windows asks only when you choose something shared by everyone on this PC: some clean-up items, shared startup entries, or an app whose own uninstaller needs it. Saying No leaves only that item alone.
- **Faster scans with less memory** — a small read-only Rust scanner lists the folders. On the reference PC, scanning C: took 2.9 s instead of 6.2 s, with about a quarter of the extra memory. The previous scanner takes over if it cannot run.
- **Smaller** — the installer went from 144 MB to 104 MB, and the installed app from 555 MB to 328 MB.
- **Temp files changed in the last 24 hours are kept**, because a running app or installer may still need them.
- Quick clean takes only safe items that need no administrator. Without a scan it covers Temp, the Recycle Bin and Windows leftovers.
- The categories are now Temporary files, Recycle Bin, Caches, and Logs and crash files. Saved scans keep working, but caches found by the old rules need a new scan.
- The acknowledgement before a clean now reads "I have checked the items marked Review" unless the plan includes the Recycle Bin, which still cannot be undone.

### Fixed

- Clean up and Home no longer say "Some very deep folders were not checked" after a restart. Every folder is checked; only the saved folder view is shortened.
- **A crash when several small scans ran close together**, as in Quick clean.
- **Safer deleting** — a folder swapped for a link while a clean is running can no longer lead Dust to files outside it.
- Personal folders that were moved, for example Documents on another drive, are protected in their new place.

## [2.0.1] - 2026-10-09

### Fixed

- **The window could stay hidden after start** — on some PCs the app ran but never showed its window. It now shows as soon as the page loads.
- **"Access is denied" cache errors** — the administrator copy now keeps its cache in its own folder instead of sharing the normal copy's.
- **Only one Dust at a time** — opening Dust again brings the open window forward instead of starting another copy.
- **No console window at start** — the hidden helper used to restart as administrator no longer flashes a console.

## [2.0.0] - 2026-10-09

A rebuilt interface: lighter, faster and for everyone, with developer cleanup as one section. Details and measurements are in `docs/FRONTEND-PLAN.md`.

### Changed

- **New look** — a light Windows 11 style with a Windows blue accent, a native title bar, a sidebar, and pages that keep their state while you move between them.
- **Home** — what can be freed (the sum of rows you can open, never a score), the drive by category, Quick clean, other drives, and tiles for every section.
- **Clean up** — a category-first list. Only safe items start ticked; the Recycle Bin and other review items sit under "Take a look first". One Clean dialog states the amount on its confirm button, shows how each item comes back, and ends with the drive before and now.
- **Explore disk** — a lazy folder tree that handles tens of thousands of folders, a treemap, and fast search with a "Show protected items" switch.
- **Apps, Startup, PC Health and Developer** — rebuilt on the same system. System Info is now PC Health, with live rings that stop while the page is hidden. Startup changes are optimistic with Undo.
- **Settings** — a privacy statement, administrator relaunch, and update status. A toast says when an update is ready.
- **Speed** — the renderer's JS heap after a full scan is a few megabytes (it was about 228 MB), and long lists stay smooth.

### Fixed

- **Developer cleanup no longer offers an installed app's own `node_modules`** — folders under Program Files, ProgramData, AppData, editor extension folders and packaged Electron apps (for example Docker, VS Code or Discord) were offered as projects; deleting them could break those apps. They are now listed as not offered, including in scans saved by earlier versions.
- **Plain reasons** — the Developer page says why a project is not offered in plain words instead of engine terms.

### Removed

- **Browse-only drives** — the old per-drive browse view and its guarded delete are gone; other drives still show their usage on Home.
- **The old tree table, space map and results page**, and the `DUST_AUTO` and `DUST_BENCH_MODE=browse` development flags.

## [1.2.0] - 2026-10-04

Fix release: bulk cleanup now deletes every selected item, and results refresh after a clean.

### Fixed

- **Bulk cleanup** — "Select all safe" (and any multi-row selection) now builds a plan containing every selected item instead of only the first one. Previously a bulk clean deleted a single item, and a retry could report "Nothing to clean here".
- **Results refresh** — the post-analyze results view now reloads after a cleanup, so deleted rows disappear immediately instead of staying visible.

## [1.1.0] - 2026-10-04

Performance release: Analyze is much faster and the app no longer stalls on PowerShell-backed work.

### Added

- **In-app updates** — packaged builds check GitHub Releases on startup, download updates in the background, and show a "Restart to update" banner when one is ready.

### Changed

- **Analyze speed** — the scanner now reads file sizes and timestamps during directory enumeration instead of issuing one extra filesystem call per file, and ramps up its worker pool sooner. On the test machine this is ~4x faster on a 200k-file tree and ~1.6x on a warm real tree; cold-cache and HDD gains are larger because per-file handle opens (and antivirus interception) are eliminated.
- **Startup** — volume discovery no longer blocks the first window; it runs in the background.
- **Deep Uninstall preview** — leftover sizing is asynchronous and no longer freezes the UI; registry snapshots are cached for 5 minutes and invalidated after a removal.
- **Recycle bin** — leftover items are staged to the Recycle Bin in batches (up to 40 paths per PowerShell run) instead of one process per item, and emptying the Recycle Bin no longer blocks the main process.
- **Startup Manager** — registry snapshots are cached for 30 seconds and invalidated on every toggle.
- **Installed apps and volumes** — the lists are persisted to the user-data folder (12 h / 1 h TTL) so restarts do not re-query PowerShell.
- **Navigation** — Dashboard category cards use a lightweight categories-only IPC payload, changing category in Results no longer rebuilds the row store, and scan events no longer re-render inactive views.

### Fixed

- File metadata (size and modification time) from the native enumerator matches Node's `fs` values exactly, keeping snapshots and pool/legacy scans identical.

## [1.0.0] - 2026-09-28

First production release: a Windows NSIS installer published through GitHub Releases.
The build is not code-signed, so Windows SmartScreen may warn on first run.

### Added

- **Dashboard** — disk cards with usage bars, reclaimable totals, category evidence, and the global Analyze / Quick Clean actions.
- **Analyze** — a progressive, cancellable drive scan with live progress and partial-result retention.
- **Results** — a size-ordered contributor list with safety grades, evidence, category filters, recovery paths, and the full folder tree behind "Browse everything".
- **Quick Clean** — temp files, the Recycle Bin, the npm cache, and app caches with a preview, explicit confirmation, and a freed-bytes summary.
- **Dev Cleanup** — npm project discovery grouped Dead / Occasional / Active / Orphaned / Pinned, with rebuild commands and a session-only "Recently cleaned" group.
- **Startup Manager** — per-entry on/off switches with a Dust backup, 5-second undo, protected system rows, and an elevated toggle handoff.
- **Deep Uninstall** — installed-app removal with leftover discovery, registry backups, a write-ahead journal, verification, and an elevated relaunch that rebuilds the plan before any write.
- **System Info** — a read-only OS/CPU/GPU/firmware snapshot with live CPU and memory usage and a copyable plain-text report.
- **Browse-only volumes** — non-system volumes show size and structure with a guarded permanent delete.

### Security

- Deep Uninstall targets are validated at plan and execution time against a protected-path policy; traversal, volume roots, and untrusted parents are refused.
- Deletions are gated on a successful write-ahead journal entry, and user-data items always go through the Recycle Bin.
- Plan tokens remain the only cleaner deletion path; the elevated uninstall flow carries no executable plan and requires confirmation in the elevated window.
