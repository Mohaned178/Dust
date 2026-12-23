# Plan: better cleanup, the Microsoft Store, then more tools

## How to use this file

1. Read **Current status** to find the next task.
2. Read **Rules for every task** once.
3. Do **one task per session and per commit**. Each task card lists the goal, the files, the steps, what not to do,
   the tests and the "done when" check. Everything a task needs is in its card.
4. When a task is done: tick its box in **Current status**, write one line under "Result" in its card, commit, and
   stop. Do not start the next task in the same session unless the owner asks.

Task ids (`T05`) are in build order. Older documents use workstream numbers; the old number is given in brackets.
This plan replaces workstreams 3, 3b, 5 and 6 of `docs/ENHANCEMENT-PLAN.md`; the rest of that file still stands.

## Current status

Branch `feat/ui-overhaul`. Updated 2026-12-23. Version 2.1.0 is released from T00–T02, T04–T07, T09, T14 and T27.

| Id  | Task                                                      | Release | Status |
| --- | --------------------------------------------------------- | ------- | ------ |
| T00 | Speed baseline and `bench:check`                          | 2.1     | done   |
| T01 | Holding area with Undo                                    | 2.1     | done   |
| T02 | Clean up deletes asynchronously                           | 2.1     | done   |
| T03 | "Cannot be undone" items skip the holding area            | 2.1     | todo   |
| T04 | Rules say when a match needs administrator rights         | 2.1     | done   |
| T05 | Windows leftovers, part A (plain deletes)                 | 2.1     | done   |
| T06 | App and game caches                                       | 2.1     | done   |
| T07 | Developer tool caches                                     | 2.1     | done   |
| T08 | Project build folders (Rust, .NET, Java, Python)          | 2.1     | todo   |
| T09 | Large files list                                          | 2.1     | done   |
| T10 | Find duplicates                                           | 2.1     | todo   |
| T11 | Scan history ("what grew") and "Freed so far"             | 2.1     | todo   |
| T12 | Low-disk reminder                                         | 2.1     | todo   |
| T13 | Command actions (Dust runs a tool instead of deleting)    | 2.1.x   | todo   |
| T14 | Windows leftovers, part B (Windows Update, `Windows.old`) | 2.1.x   | done   |
| T15 | Translations: English and Arabic, right-to-left           | 2.2     | todo   |
| T16 | Store compliance pass                                     | 2.2     | todo   |
| T17 | Code signing with SignPath                                | 2.2     | todo   |
| T18 | Microsoft Store and winget listings                       | 2.2     | todo   |
| T19 | Right-click "Scan with Dust"                              | 2.3     | todo   |
| T20 | File types breakdown                                      | 2.3     | todo   |
| T21 | Search everything (Ctrl+K)                                | 2.3     | todo   |
| T22 | Apps: size, last used, batch uninstall                    | 2.4     | todo   |
| T23 | App updates with winget                                   | 2.4     | todo   |
| T24 | Startup: verdicts and boot time                           | 2.4     | todo   |
| T25 | PC Health: disk, battery, memory                          | 2.4     | todo   |
| T26 | Docker cleanup                                            | 2.5     | todo   |
| T27 | WSL and VM disk compaction                                | 2.5     | done   |
| T28 | Large `.git` folders                                      | 2.5     | todo   |
| T29 | pnpm, bun and Yarn Berry                                  | 2.5     | todo   |

**Next task: T03.**

**Changed on 2026-12-22** (details in `docs/SCAN-SIZE-PERMISSIONS-PLAN.md`; where a task card differs, this wins):

- **No rules for single apps.** Things to clean are found by what folders contain (`core/src/rules/detect/`). A test fails
  if a rule names a program. T06 and T07 were done this way, so their lists of apps no longer apply; T29 should be checked
  against it first.
- **No start-up elevation.** Dust runs with normal rights. Administrator work goes through the helper in
  `app/src/main/elevated/`, which knows a closed list of tasks. New admin work (T14, T27) needs a new task there.
- **Categories** are Temporary files, Recycle Bin, Caches, Logs and crash files, and Developer projects. T05's items went
  into these; there is no separate "Windows leftovers" category.

**Waiting on the owner (not tasks for a model):**

- Record the MFT speed baseline from an administrator terminal (command in
  `docs/superpowers/notes/2026-10-14-scan-baseline.md`).
- Apply to SignPath Foundation now; approval takes weeks and T17 needs it.
- Pick the Store name if "Dust" is taken (T18).
- Arabic digits: Western (0–9) or Eastern Arabic (٠–٩)? Proposal: follow the Windows region setting (T15).
- `Windows.old`: decided on 2026-12-23. Windows' own Disk Cleanup removes it, not Dust (T14).

## Decisions already made

Do not reopen these.

- **Free forever.** No ads, no paid tier, no donation prompt in the app.
- **Store route:** the existing NSIS installer, listed as a Store "EXE app". Not MSIX.
- **Signing:** SignPath Foundation, in `release.yml`.
- **Updates:** keep `electron-updater` from GitHub in every build. One build for GitHub, Store and winget.
- **Speed:** one scan pass. New rules read sizes from the existing scan tree. Scan plus rules may be at most 5 %
  slower than the baseline.
- **Admin cleanup:** included, shown in a "Needs administrator" group, handled by the administrator helper after one Windows prompt.
- **Undo:** review items go to the holding area for 3 days by default (1, 3, 7 or 30 in Settings).
- **Duplicates:** only when the user presses a button, never during the scan.
- **Languages:** English and Arabic at Store launch.

## Rules for every task

1. **Checks after each task, all must pass:** `npm run typecheck`, `npm run lint`, `npm test`, and
   `npm run bench:check -w core`. The bench varies by about ±4 %, so re-run a FAIL once before acting on it. Then
   `npm run dev:app` and look at the changed screen.
2. **Commit** with a conventional message (`feat:`, `fix:`, `docs:`), ending with the attribution line the session
   gives you. **Do not push.**
3. **Format only the files you changed:** `npx prettier --write <file> <file>`. Never run it on a whole folder: the
   repo has CRLF files and no `.gitattributes`, so Prettier would rewrite hundreds of files.
4. **Grades:** `safe` only when the rule proves the item rebuilds itself or is worthless. Everything else is `review`
   and starts unticked. Since T01, every `review` item that is deleted is **moved to the holding area**, not deleted.
5. **When rules change,** bump `RULES_VERSION` in `core/src/rules/version.ts`. That shows the "rules changed, scan
   again" notice on saved scans.
6. **When the saved scan's shape changes,** bump `SNAPSHOT_SCHEMA_VERSION` in `core/src/snapshot/schema.ts`, once per
   release. Old saved scans are then discarded and the user must scan again; say so in `CHANGELOG.md`.
7. **Every new rule needs:** a test with a fixture folder tree, a plain "why" line, a "how it comes back" line, and a
   line in the README's Clean up section.
8. **New required fields on shared types break test fixtures.** Add the field to the `make*` helpers in
   `app/test/renderer/fakes.ts` first. Adding an IPC channel? Update the count in `app/test/ipc-contract.test.ts`.
9. **Write user-facing text in plain, calm words.** No "boost", "speed up", "optimize", "fix errors", scores or
   alarms (the Store rejects cleaners that overpromise).
10. **Ask the owner** before doing anything this file does not describe.

## Code map

The files most tasks touch.

- Rules: `core/src/rules/types.ts` (`CategoryId` line 7, `Recovery` line 11, `Action` line 13, `RuleContext`),
  `core/src/rules/inventory/` (one file per rule), `core/src/rules/inventory/cache-specs.ts` (`curatedCacheRule`,
  the pattern for app caches), `core/src/rules/inventory/index.ts` (`createInventoryRules`, the rule list).
- What rules can see: `RuleContext` has the scan tree (`ctx.tree.get(path)?.bytes`), `markers`, a file probe, the
  projects and the installed-apps list (`ctx.installs`, with each app's `installLocation`). **Rules cannot read the
  registry.**
- Plan and delete: `core/src/cleaner/plan.ts` (`buildPlan`, `isValidRecovery`), `core/src/cleaner/cleaner.ts`
  (`Cleaner.execute`), `core/src/cleaner/executor.ts` (`deletePathTree` sync, `deletePathTreeAsync`),
  `core/src/cleaner/guard.ts` (protected paths; a rule's exact path is allowed inside `C:\Windows` via `exemptExact`).
- Holding area: `core/src/cleaner/holding.ts` (`HoldingStore`: `hold`, `undo`, `empty`, `purgeExpired`, `recover`),
  `app/src/main/host/holding-host.ts`, `app/renderer/src/app/HeldSection.tsx` (Undo / Empty now panel).
- Scanner: `core/src/scanner/dir-scan.ts` (walker), `core/src/scanner/mft.ts` (MFT, admin only),
  `core/src/scan/protocol.ts` (worker messages), `core/src/scan/coordinator.ts` (merges worker results),
  `core/src/scanner/win-enumerator.ts` (native folder reader; has `dwFileAttributes`).
- Main process: `app/src/main/host/engine-host.ts` (analyze, clean), `app/src/main/host/cleanup.ts`
  (`needsElevation`, `scopeRules`, previews and reports), `app/src/main/ipc.ts`, `app/src/shared/ipc.ts` (all IPC
  types), `app/src/preload/index.ts`, `app/src/main/index.ts` (startup).
- Screens: `app/renderer/src/pages/...`, category names and icons in `app/renderer/src/lib/categories.ts`, category
  order in `app/renderer/src/lib/clean.ts`, the Clean dialog in `app/renderer/src/pages/cleanup/CleanDialog.tsx`.

---

## Release 2.1: better cleanup

### T00. Speed baseline and `bench:check` [0] — done

**Result:** `core/scripts/bench-scan.ts` takes `--runs`, `--rules`, `--out` and `--check`. Walker baseline for C:
is 10,169 ms (scan + rules), in `docs/superpowers/notes/scan-baseline-walk.json`. `npm run bench:check -w core` runs
5 walker scans and fails above baseline + 5 %. The MFT baseline is still the owner's to record.

### T01. Holding area with Undo [1] — done

**Result:** review-grade items (Clean up, Developer, Deep Uninstall leftovers) are moved to a hidden `.dust-holding`
folder on the same drive, with a write-ahead manifest per session, Undo and Empty now in the summary, a line on Home,
and 1/3/7/30 days in Settings (default 3). Safe items are still deleted at once. A failed move never deletes.
Emptying is asynchronous. `.dust-holding` is excluded from scans.

### T02. Clean up deletes asynchronously — done

**Goal:** cleaning a large folder must not freeze the window.

**Why:** `Cleaner.execute` (`core/src/cleaner/cleaner.ts`) calls `executeItem`, which calls the synchronous
`deletePathTree` on the main process. A 20 GB folder freezes the window for minutes. `deletePathTreeAsync` already
exists in `core/src/cleaner/executor.ts` (added in T01) with the same safety rules.

**Steps:**

1. Add `executeItemAsync` in `executor.ts`: same as `executeItem`, but awaits `deletePathTreeAsync`.
2. In `Cleaner.execute`, use `executeItemAsync` for `delete-path` items. Keep the Recycle Bin item as it is.
3. Keep `onItem` progress events working, one per item, as now.

**Do not:** change the guard checks, the order of items, or how locked files are counted.

**Tests:** existing cleaner tests must pass unchanged. Add one test that runs a clean on a fixture tree with a
junction inside and checks that the junction's target is untouched.

**Done when:** all checks pass and a clean of a large fixture tree keeps the event loop free (for example a
`setImmediate` callback runs during the clean).

**Result:** `executeItemAsync` (`executor.ts`) shares the guard check with `executeItem` and awaits `deletePathTreeAsync`; `Cleaner.execute` uses it for `delete-path` items, the Recycle Bin item and `onItem` events are unchanged. Two new cleaner tests: a junction inside a cleaned folder leaves its target alone, and the event loop keeps ticking during a 1,000-file clean.

### T03. "Cannot be undone" items skip the holding area

**Goal:** some review items must be deleted for real after the user confirms, not held. Examples coming in T14:
`Windows.old` (10–30 GB) and Windows upgrade leftovers. Holding them would free no space for days, and moving
files owned by TrustedInstaller usually fails.

**Steps:**

1. Add a recovery kind in `core/src/rules/types.ts:11`: `{ kind: 'irreversible'; reason: string }`.
2. Accept it in `isValidRecovery` (`core/src/cleaner/plan.ts`).
3. In `Cleaner.execute`, send an item to the holding area only when its grade is `review` **and** its recovery is
   not `irreversible`. `irreversible` items are deleted (asynchronously, from T02).
4. Pass the recovery kind to the renderer: `CleanItemPreview.recovery` in `app/src/shared/ipc.ts` and its mapping in
   `app/src/main/host/cleanup.ts`.
5. In `app/renderer/src/lib/clean.ts`: `needsAcknowledgement` and `acknowledgementLabel` must treat `irreversible`
   like the Recycle Bin ("I understand that some of these items cannot be recovered."), and `heldPreviewBytes` must
   not count `irreversible` items.

**Do not:** use `irreversible` for anything in this task's own tests other than fixtures. No real rule uses it yet.

**Tests:** core: a review + `irreversible` item is deleted, not held; a review item without it is still held.
Renderer: the plan with an `irreversible` item shows the "cannot be recovered" checkbox and no "kept for undo" note.

**Done when:** all checks pass.

**Result:**

### T04. Rules say when a match needs administrator rights

**Goal:** the plan must know which items need admin, for any path.

**Why:** `needsElevation` (`app/src/main/host/cleanup.ts:48`) only checks whether a path is under `C:\Windows`. It
misses `C:\ProgramData\...`, `C:\Windows.old` and `C:\$WINDOWS.~BT`, which T05 and T14 need.

**Steps:**

1. Add an optional `adminRequired?: boolean` to `RuleMatch` in `core/src/rules/types.ts`, copied to `PlanItem` in
   `plan.ts`.
2. In `cleanup.ts`, set the preview's `adminRequired` to `match.adminRequired ?? needsElevation(path, env)`.
3. In `scopeRules` (`cleanup.ts:61`), Quick clean must leave out items that need admin. Quick clean currently takes
   every category except developer projects.

**Do not:** change how Relaunch as administrator works. Note: it does not carry the plan across the restart; the
user opens Clean up and chooses again. Say that in the "Needs administrator" notice in `CleanDialog.tsx`
("After Dust restarts, open Clean up and choose these again.").

**Tests:** a match with `adminRequired: true` outside `C:\Windows` shows as needing admin; Quick clean skips it.

**Done when:** all checks pass.

**Result:**

### T05. Windows leftovers, part A [2a]

**Goal:** a new category "Windows leftovers" with the items that are plain folder or file deletes.

**Needs:** T02, T03, T04.

**Items** (all sizes come from the scan tree):

- **User crash dumps:** `%LOCALAPPDATA%\CrashDumps`. Grade `safe`. Why: "Crash reports from apps. Only needed if
  you are reporting a crash."
- **Error reports:** `%LOCALAPPDATA%\Microsoft\Windows\WER` (`safe`), and
  `C:\ProgramData\Microsoft\Windows\WER\ReportArchive` and `...\ReportQueue` (`safe`, `adminRequired: true`).
- **System crash dumps:** `C:\Windows\Minidump` and `C:\Windows\MEMORY.DMP`. `safe` and `adminRequired: true`; but
  `review` when the newest file is less than 7 days old ("A recent crash may still be needed to find its cause.").
- **Thumbnail and icon cache:** the files `thumbcache_*.db` and `iconcache_*.db` in
  `%LOCALAPPDATA%\Microsoft\Windows\Explorer`. `safe`. Explorer keeps some locked; locked files are skipped and
  counted as skipped, which is normal. Say "Windows rebuilds these as you browse folders."

**Tested on the reference PC as a standard user:** `C:\Windows\Minidump` cannot be read (`EPERM`), so a normal scan
has no size for it. Show "Size known after a scan as administrator" instead of 0 B. `CrashDumps`, `WER\Report*` and
the Explorer folder are readable.

**Steps:**

1. Add a category id `windows-leftovers` to `CategoryId` (`core/src/rules/types.ts:7`). Add its name and icon in
   `app/renderer/src/lib/categories.ts` and its place in `CATEGORY_ORDER` (`app/renderer/src/lib/clean.ts`).
   TypeScript then lists the other places that need it.
2. Write the rules in `core/src/rules/inventory/windows-leftovers.ts`, following `system-temp.ts`. Add them to
   `createInventoryRules`. Use `env.localAppData`, `env.windowsDir` and `env.programData` from `RuleEnv`.
3. Add explicit protected paths so no rule can ever match `C:\Windows\Installer`, `C:\Windows\WinSxS`,
   `C:\Windows\Prefetch` or `C:\Windows\Logs\CBS`, with a test for each.
4. Bump `RULES_VERSION`.
5. Add the category to the README's Clean up section.

**Do not:** add Windows Update, Delivery Optimization, upgrade leftovers or `Windows.old`. They are T14.

**Tests:** one fixture test per item, including "folder missing → no finding" and the 7-day rule for crash dumps.

**Done when:** all checks pass, the category shows in Clean up, admin items appear in the "Needs administrator"
group, and Quick clean leaves admin items out.

**Result:**

### T06. App and game caches [3]

**Goal:** more app caches, using the existing `curatedCacheRule` pattern in
`core/src/rules/inventory/cache-specs.ts`. Each rule only applies when the app is installed.

**Items:**

- **GPU shader caches** (`safe`; "Games may take a little longer to load the first time."):
  `%LOCALAPPDATA%\NVIDIA\DXCache`, `...\NVIDIA\GLCache`, `%LOCALAPPDATA%\AMD\DxCache`, `...\AMD\DxcCache`,
  `...\AMD\VkCache`, `%LOCALAPPDATA%\D3DSCache`, `%LOCALAPPDATA%\Intel\ShaderCache`.
- **Steam** (`safe`): `appcache\httpcache`, `steamapps\shadercache\*`, `logs`, `dumps` inside the Steam folder.
  Take the Steam folder from Steam's `installLocation` in `ctx.installs` (rules cannot read the registry). Never
  touch `steamapps\common` or `userdata`.
- **Chromium browsers:** turn the existing Chrome and Edge rules into one Chromium rule with a list of profile roots,
  then add Brave, Opera, Opera GX and Vivaldi. Only `Cache`, `Code Cache` and `GPUCache`. Never cookies, history or
  `Local Storage`.
- **Code editors** (`safe`): VS Code, Cursor, Windsurf: `Cache`, `CachedData`, `CachedExtensionVSIXs`, `Code Cache`,
  `GPUCache`, `logs`.
- **Teams** (`safe`): new Teams `%LOCALAPPDATA%\Packages\MSTeams_8wekyb3d8bbwe\LocalCache\Microsoft\MSTeams`;
  classic Teams `%APPDATA%\Microsoft\Teams\Cache`, `...\GPUCache`, `...\Service Worker\CacheStorage`.
- **Spotify** `Storage`: `review`, because it also holds downloaded songs. Say so in the why line. It goes to the
  holding area like every review item.

**Steps:** one spec per app in the cache registry; bump `RULES_VERSION`; README line.

**Tests:** per app, a fixture test with the app installed and one with it not installed (no finding).

**Done when:** all checks pass, including `bench:check`.

**Result:**

### T07. Developer tool caches [4a]

**Goal:** global caches of developer tools, each with its rebuild command shown.

**Items** (grade `safe` unless marked):

- pip: `%LOCALAPPDATA%\pip\Cache`. Comes back on the next install.
- NuGet: `%USERPROFILE%\.nuget\packages` and `%LOCALAPPDATA%\NuGet\v3-cache`. Rebuild: `dotnet restore`.
- Gradle: `%USERPROFILE%\.gradle\caches`, and old versions only in `.gradle\wrapper\dists`. Comes back on the next
  build.
- Maven: `%USERPROFILE%\.m2\repository`. Rebuild: `mvn dependency:resolve`.
- Cargo: `%USERPROFILE%\.cargo\registry\cache`. Comes back on the next build.
- Go: `%LOCALAPPDATA%\go-build` and the module cache. Rebuild: `go clean -cache` or the next build.
- Yarn classic: `%LOCALAPPDATA%\Yarn\Cache`. Rebuild: `yarn install`.
- Android (`review`): `%USERPROFILE%\.android\avd\*` and the SDK `system-images`. Re-download in Android Studio.
- JetBrains (`review`): `%LOCALAPPDATA%\JetBrains\<Product><version>` folders older than the newest version of the
  same product. Why: "Settings and caches of an older IDE version."

**Steps:** rules in `core/src/rules/inventory/`, using `recovery: { kind: 'regenerate', command }` where there is a
command. Show them in the Developer page's Toolchain caches section. Bump `RULES_VERSION`. README line.

**Do not:** add conda. `conda clean --all` is a command, so it waits for T13.

**Tests:** one fixture test per tool.

**Done when:** all checks pass.

**Result:**

### T08. Project build folders [4b]

**Goal:** find build output of Rust, .NET, Java and Python projects, like `node_modules` today.

**Why this is bigger than it looks:** project discovery only understands `package.json`
(`core/src/projects/discover.ts:73` filters on `package-json` markers) and `DevProject` describes npm projects.

**Steps:**

1. Add marker kinds `cargo-toml`, `csproj`, `pom-xml`, `gradle-build`, `pyproject` to `Marker.kind`
   (`core/src/model/types.ts:25`).
2. Emit them in **both** scanners with one `Set` lookup on the file name: the walker (`dir-scan.ts:87`, next to
   `package.json`) and the MFT scanner (`mft.ts:612`). They already travel through the worker messages
   (`scan/protocol.ts:36`) and the coordinator (`coordinator.ts:144`); check that they arrive.
3. Map each marker to the rebuildable folders beside it: `target/` (Cargo, Maven), `bin/` and `obj/` (only next to a
   `.csproj`), `build/` and `.gradle/` (Gradle), `.venv/`, `venv/` and `__pycache__` (Python).
4. Widen discovery and restorability per project type: a type tag (Node, Rust, .NET, Java, Python) and a rebuild
   command (`cargo build`, `dotnet build`, `mvn package`, `gradle build`, `pip install -r requirements.txt` or
   `uv sync`).
5. On the Developer page, rename the section to "Projects" and show the type tag. Reuse the recency groups and Keep.
6. Same exclusions as `node_modules`: never inside Program Files, ProgramData, AppData or app bundles.
7. Bump `RULES_VERSION`.

**Tests:** a fixture per project type; extend the walker/MFT parity test with the new markers.

**Done when:** all checks pass, including `bench:check`.

**Result:**

### T09. Large files list [5a] — done

> Built on 2026-12-23 in a simpler form: every file of 100 MB or more travels with the "notable files" of the scan
> (`core/src/scanner/notable-files.ts`), the rule is `core/src/rules/inventory/large-files.ts`, and the list is a filter in
> Clean up instead of a tab in Explore disk. Cloud-only files are left out by their size on the disk. There are no type or
> age filters yet. The same change added Windows setup logs (`setup-logs`) and notes on virtual disks and `Windows.old`,
> which are shown but not offered; removing them is still T14 and T27.

**Goal:** a list of the biggest files on the drive, found during the normal scan at almost no cost.

**Steps:**

1. In both scanners, keep a min-heap of the 2,000 largest files: path, size, allocated size, modified time. A file
   only touches the heap when it is bigger than the heap's smallest.
2. The heap is per worker. Send it in the worker's final message (`scan/protocol.ts`), merge in the coordinator, and
   do the same for the MFT worker (`scan/mft-worker.ts`).
3. **Cloud-only files (OneDrive placeholders):** in the native enumerator (`win-enumerator.ts:94`, which already
   reads `dwFileAttributes`), mark files with `FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS` (0x400000) or
   `FILE_ATTRIBUTE_OFFLINE` (0x1000). The Node fallback enumerator cannot see attributes; mark its files "unknown".
   Use **allocated** size so placeholders do not claim space they don't use.
4. Save the list in the snapshot. Bump `SNAPSHOT_SCHEMA_VERSION` (once for the release).
5. Leave out protected paths, the holding area and files already shown by another rule.
6. Screen: a virtualised list (Explore disk, new "Large files" tab) with type filters (Videos, Disk images,
   Archives, Installers, VM disks, Other) and "Not changed in: any / 6 months / 1 year". Use modified time (Windows'
   last-access time is unreliable). Every row is `review`, unticked, with Show in Explorer. Deleting goes to the
   holding area (the space is freed when the holding period ends; the Clean dialog already says so).

**Tests:** heap ordering, merging and ties; placeholder files are flagged.

**Done when:** all checks pass and `bench:check` passes with the heap on.

**Result:**

### T10. Find duplicates [5b]

**Goal:** a "Find duplicates" button on the Large files tab. Never during the scan.

**Needs:** T09.

**Steps:**

1. Run in a worker, cancellable, with progress.
2. Candidates: files of 10 MB or more from the large-files list. Group by size; hash the first and last 64 KB; then a
   full hash (`blake2b512` from `node:crypto`) only for groups that still match.
3. Skip: cloud placeholders (reading them would download them), system and protected paths, and hard links to the
   same file (compare `ino` from `fs.stat(path, { bigint: true })`, only for candidates).
4. Screen: one group per set of copies; the newest copy is kept by default; the user can never select every copy in
   a group. Deleting goes to the holding area.

**Tests:** duplicates found; hard links and placeholders skipped; "select all copies" impossible.

**Done when:** all checks pass.

**Result:**

### T11. Scan history and "Freed so far" [6]

**Goal:** show which folders grew since the last scan, and how much Dust has freed in total.

**Steps:**

1. After each completed scan, save `%APPDATA%\Dust\history\<drive>-<time>.json`: used space, freeable bytes per
   category, and the sizes of folders at depth 4 or less that are at least 100 MB. Keep the last 12 per drive.
2. Home: "Since 7 Oct: `AppData\Local\Foo` +4.2 GB", the top 5 growers, each opening Explore disk at that folder.
   Compare only scans of the same drive with the same depth limit.
3. "Freed so far" (stored in `user.json`): add bytes actually freed by Clean up, by holding-area Empty now, and by
   the startup purge (`app/src/main/host/holding-host.ts`: `empty` and `maintain`). Held bytes count when they are
   freed, not when they are moved.

**Tests:** history files are written, trimmed to 12 and compared correctly; the counter adds all three sources.

**Done when:** all checks pass.

**Result:**

### T12. Low-disk reminder [7]

**Goal:** an optional Windows notification when the system drive is almost full. Off by default. It never cleans.

**Steps:**

1. Settings toggle "Tell me when the system drive is almost full". Threshold: 10 % or 15 GB free, whichever is larger.
2. Turning it on creates a per-user scheduled task (at logon and daily) that runs `Dust.exe --check-free-space`.
   Turning it off removes the task.
3. In `app/src/main/index.ts`, handle `--check-free-space` **before** `app.requestSingleInstanceLock()` (around line 341) and without creating a window. Otherwise the check quits whenever Dust is already open. Validate the argument
   like `--dust-startup-toggle`.
4. Show at most one notification every 3 days. A notification click does nothing once the process has exited, so
   keep the process alive while the notification is shown, or use a toast that launches Dust.
5. The uninstaller must remove the task. The installer has no custom script yet: add an `nsis.include` script in
   `app/electron-builder.yml`. T19 will reuse it.

**Tests:** argument handling; threshold logic; the 3-day limit.

**Done when:** all checks pass and the task appears in Task Scheduler when the toggle is on and disappears when off.

**Result:**

**Release 2.1 when T02–T12 are done:** version 2.1.0 in `app/package.json`, changelog (mention that saved scans are
discarded once because of the schema change), README updated.

### T13. Command actions [19, base]

**Goal:** let a rule clean by running a tool (for example `conda clean --all`) instead of deleting a folder. T14,
conda and T26–T29 need it.

**Steps:**

1. Add an action kind next to `delete-path` (`core/src/rules/types.ts:13`):
   `{ kind: 'run-command'; tool: string; args: string[]; estimateBytes: number }`. Only tools and argument lists
   written in rules; never a string from the screen.
2. Accept it in all four places: `validateRules` (`core/src/rules/validate.ts`), `buildPlan` / `isValidRecovery`
   (`plan.ts`), `Cleaner.execute`, and the renderer's `CleanItemPreview.action` type.
3. The executor runs the tool with `execFile` (no shell), a timeout and `windowsHide`, logs its output, measures
   free space before and after, and reports the real amount freed.
4. The plan shows the exact command, the estimate (labelled "estimated") and whether it can be undone.
5. Add conda here: `<conda root>\pkgs` → `conda clean --all`.

**Tests:** a fake tool runs with the exact arguments; a timeout is reported; a tool not in the rule is refused.

**Done when:** all checks pass.

**Result:**

### T14. Windows leftovers, part B [2b]

**Needs:** T03 (irreversible), T04 (adminRequired), T13 (commands).

**Items:**

- **Windows Update downloads:** `C:\Windows\SoftwareDistribution\Download`. `safe`, admin. Stop the `wuauserv` and
  `bits` services, delete, start them again. Skip completely when a restart is pending (registry key
  `...\WindowsUpdate\Auto Update\RebootRequired`).
- **Delivery Optimization:** run `Delete-DeliveryOptimizationCache -Force` instead of deleting files. `safe`, admin.
  Its folder cannot be read without admin (tested), so show "Size known after a scan as administrator".
- **Upgrade leftovers:** `C:\$WINDOWS.~BT`, `C:\$WINDOWS.~WS`, `C:\ESD`. `review`, admin, `irreversible`. Only when
  no upgrade is in progress.
- **Previous Windows:** `C:\Windows.old`. `review`, admin, `irreversible`. Why: "Removes the option to go back to your
  previous Windows version." First check (a short spike) whether Windows' own cleanup can be driven without a window;
  prefer it over deleting files owned by TrustedInstaller. Ask the owner before choosing.

**Tests:** fixtures for each; the pending-restart skip; services are started again even when the delete fails.

**Done when:** all checks pass.

**Result:** built on 2026-12-23 without T03 and T13 (`app/src/main/elevated/windows-cleanup.ts`,
`app/src/main/host/windows-cleanup.ts`, `WindowsDialog.tsx`):

- Dust deletes nothing here itself and does not stop services. The administrator helper selects a fixed list of
  handlers of Windows' Disk Cleanup (`StateFlags<n>`), switches all others off, checks that, and runs
  `cleanmgr /sagerun:<n>`. Handlers for Downloads, the Recycle Bin and the reset files are never in the list.
- Replaced system files go with `DISM /StartComponentCleanup` (never `/ResetBase`): on a test machine Disk Cleanup's own
  "Update Cleanup" reported success without doing it.
- Disk Cleanup often hangs after its last file until its window gets a message (a known Windows bug), so the helper sends
  its windows an empty message every 2 seconds (`core/src/system/wake-windows.ts`).
- Three choices, none picked: update files, older drivers, earlier version of Windows (only when its folders exist).
- Sizes are not known without administrator rights, so the free space is measured before and after.
- Refused while Windows waits for a restart. CI runs the real Disk Cleanup for older drivers on its own machine.

---

## Release 2.2: Arabic and the Microsoft Store

### T15. Translations: English and Arabic [8]

**Steps:**

1. Message catalogs `app/renderer/src/i18n/en.ts` (source) and `ar.ts`, typed so a missing Arabic key fails
   `typecheck`. A `t(key, params)` helper. Plurals with `Intl.PluralRules` (Arabic has six forms). Numbers, sizes
   and dates with `Intl.NumberFormat` and `Intl.DateTimeFormat`.
2. Replace `formatRelativeTime`'s hand-made English plurals (`lib/format.ts`, `plural`) with
   `Intl.RelativeTimeFormat`.
3. Rule texts come from core in English. Add a stable `messageId` (and params) to rule titles, why lines, recovery
   lines and evidence; the renderer translates by id and falls back to English.
4. Right-to-left: `dir="rtl"` on `<html>` for Arabic. Replace physical Tailwind classes (`ml-`, `mr-`, `pl-`, `pr-`,
   `left-`, `right-`, `text-left`, `text-right`; about 30 uses) with logical ones (`ms-`, `me-`, `ps-`, `pe-`,
   `start-`, `end-`, `text-start`, `text-end`). Mirror direction icons (chevrons, back arrows). Keep paths, sizes,
   commands and versions left-to-right inside `<bdi dir="ltr">`.
5. Main-process text too: dialogs, notifications, the updater, the NSIS installer (`nsis.installerLanguages`).
6. Language follows the Windows display language, with an override in Settings.

**Do not:** ship Arabic text without the owner's native-speaker review.

**Tests:** a missing key fails typecheck; a lint rule or test blocks new physical-direction classes.

**Done when:** every page checked in Arabic at 1366×768 and at the minimum window size, with no clipped or mirrored
paths.

**Result:**

### T16. Store compliance pass [9]

**Steps:**

1. Wording audit of the app, README and listing text (see rule 9).
2. A privacy policy page on GitHub Pages, English and Arabic: no data collected; the only network use is GitHub, for
   updates. Link it from Settings → About, with a support link (GitHub Issues).
3. Check that `Dust-Setup-x.y.z.exe /S` installs per-user with no prompts, the silent uninstall works, and the app
   works without admin (the scan falls back to the walker).

**Done when:** all three checked and written under "Result".

**Result:**

### T17. Code signing with SignPath [10]

**Needs:** the owner's SignPath approval.

**Steps:**

1. Add a "Code signing policy" section to `SECURITY.md` (who can sign; builds only from CI on tags). MFA on the
   GitHub and SignPath accounts.
2. Sign `Dust.exe` and the uninstaller as well as the setup.
3. **Do not sign the setup after `latest.yml` is written.** electron-builder puts the installer's sha512 in
   `latest.yml`; signing changes the file and every auto-update then fails with a checksum error. Sign inside
   electron-builder (a custom `win.sign` hook that calls SignPath), or regenerate the sha512 after signing.
4. Set `win.publisherName` to `SignPath Foundation` in `app/electron-builder.yml`, so the updater checks that updates
   come from the same publisher. Unsigned 2.0.x installs can still update to the first signed build.
5. Compute `sha256sums.txt` after signing.
6. Remove the README's SmartScreen warning after the first signed release. A new certificate has no SmartScreen
   reputation yet; warnings fade over weeks.

**Done when:** a tagged build produces signed files, and an older install auto-updates to it.

**Result:**

### T18. Microsoft Store and winget listings [11]

Mostly the owner's work in Partner Center; a model can prepare the text and automation.

**Steps:**

1. Partner Center: individual developer account; reserve the name.
2. Submit as an EXE app: installer URL is the versioned GitHub release asset (never "latest"); silent switch `/S`;
   x64; Windows 10 and 11.
3. Listing in English and Arabic: short and long description in Dust's calm voice, at least 4 screenshots (Home,
   Clean up, Developer, Apps; 1366×768 or larger), logos from `app/resources`, category Utilities & tools, privacy and
   support URLs, the age rating questionnaire.
4. Each release: update the installer URL in Partner Center (automate later with the Store submission API or the
   `msstore` CLI; check EXE support first).
5. winget: submit a `Mohaned178.Dust` manifest with `wingetcreate`, then automate updates on each tag.

**Release 2.2:** version 2.2.0 (first signed build), Store submission, README Install section with Store and winget.

**Result:**

---

## Release 2.3: find and explore faster

### T19. Right-click "Scan with Dust" [12]

**Steps:**

1. Per-user registry entries (no admin): `HKCU\Software\Classes\Directory\shell\Dust`, `...\Drive\shell\Dust` and
   `...\Directory\Background\shell\Dust`, with command `"<Dust.exe>" --dust-scan-path "%1"` (`%V` for the
   background entry).
2. A Settings toggle, on by default. The installer and uninstaller add and remove the entries (the `nsis.include`
   script from T12).
3. Validate the argument: an existing local folder or drive, not a network path.
4. When Dust is already open: `app.on('second-instance')` in `app/src/main/index.ts` ignores the arguments today.
   Read them there and send the path to the open window.
5. A folder inside the last scan opens Explore disk at that folder; anything else starts a scan of that folder.

**Do not:** try to appear in Windows 11's short right-click menu. That needs a packaged `IExplorerCommand`; it is in
the roadmap for later.

**Done when:** all checks pass and the menu works with Dust closed and with Dust open.

**Result:**

### T20. File types breakdown [13]

**Steps:**

1. During the scan, add each file's bytes to one of 8 buckets by extension (Videos, Photos, Music, Documents,
   Archives, Disk images, Apps and code, Other); one `Map` lookup per file, totals for the whole drive only. Save in
   the snapshot.
2. "What's in here" panel in Explore disk: walks only the selected folder in a worker, cancellable, and shows the
   buckets and the largest files of each.
3. Each bucket lists its files with Show in Explorer; deleting goes to the holding area.

**Done when:** all checks pass, including `bench:check`.

**Result:**

### T21. Search everything (Ctrl+K) [14]

**Steps:**

1. A command bar (Radix dialog, already a dependency) that searches pages and actions, folders from the snapshot,
   installed apps and startup entries, all from memory.
2. Shortcuts: Ctrl+K, Ctrl+1…7 for pages, F5 scan again, Esc closes dialogs; a list of them in Settings.
3. Fully usable by keyboard and screen reader.

**Done when:** all checks pass.

**Result:**

---

## Release 2.4: apps, startup and PC health

These replace workstreams 5 and 6 of `docs/ENHANCEMENT-PLAN.md`. Before each task, check every Windows source as a
**standard user** first (as was done for T05) and note which ones need admin.

### T22. Apps: size, last used, batch uninstall [15]

**Steps:**

1. Size: the install folder's size from the scan tree when known, otherwise the registry's `EstimatedSize`. Label
   which one it is.
2. Last used: the per-user `UserAssist` registry keys (ROT13-encoded program paths, run counts, last run time; no
   admin). Show "Not opened in 8 months" when known and nothing when unknown.
3. Sort by name, size and last used; a "Not used for 6+ months" filter.
4. Batch: choose several apps → one plan that runs the uninstallers one after another, then one leftovers step. If
   any app needs admin, relaunch elevated once for the whole batch.

**Result:**

### T23. App updates with winget [16]

**Steps:**

1. Detect winget (App Installer); without it, hide the feature and link to it.
2. Read updates with the `Microsoft.WinGet.Client` PowerShell module. It is not installed by default: offer to
   install it, with the user's consent, and hide the feature without it. **Do not parse `winget upgrade` text**: it
   is translated into the Windows language and cuts columns.
3. An "Update available: 1.2 → 1.4" tag; Update per app and Update all (with a list to untick). Run
   `winget upgrade --id <id> --silent --accept-package-agreements`, one at a time, with progress.
4. Never update on its own. Some installers show their own admin prompt; say so first.

**Result:**

### T24. Startup: verdicts and boot time [17]

**Steps:**

1. A rules table by publisher and program: "Safe to turn off" (updaters, launchers, tray helpers), "Keep" (security,
   drivers, input) and "Unknown" for the rest, each with one plain line.
2. Boot time from the `Microsoft-Windows-Diagnostics-Performance/Operational` log (event 100). It may need admin; if
   it cannot be read, show "Boot time needs administrator".
3. Add scheduled tasks with a logon or boot trigger (not Microsoft's) and packaged-app startup tasks, with the same
   On/Off and backup model.
4. Summary: "9 apps start with Windows · 4 can probably be turned off".

**Result:**

### T25. PC Health: disk, battery, memory [18]

**Steps:**

1. Disk health per physical disk: `Get-PhysicalDisk` status and `Get-StorageReliabilityCounter` (wear, temperature,
   errors, power-on hours). The counters may need admin; show what can be read.
2. Plain words: "Healthy", "Worn 40 %: fine for now", "Errors found: back up your files". A warning on Home only when
   Windows itself reports a problem. No made-up scores.
3. Battery on laptops: design vs full-charge capacity ("Holds 82 % of its original charge") and cycle count. If the
   `root\wmi` battery classes need admin, use `powercfg /batteryreport`.
4. Memory: sticks, speed, used and free slots (`Win32_PhysicalMemory`, `Win32_PhysicalMemoryArray`).
5. Cache the hardware part on disk; refresh in the background so the page opens instantly.

**Result:**

---

## Release 2.5: developer tools

All four tasks use the command actions from T13.

### T26. Docker cleanup [20]

**Steps:**

1. Only when the Docker CLI exists and the engine answers; otherwise "Start Docker Desktop to see its usage".
2. Read `docker system df -v`. Offer: build cache (`safe`, `docker builder prune -f`), dangling images (`safe`),
   stopped containers (`review`), unused images (`review`, "downloaded again when needed"), unused volumes
   (`review`, unticked, "may hold databases or other data").
3. Never touch volumes used by any container, running or stopped.

**Result:**

### T27. WSL and VM disk compaction [21]

**Steps:**

1. Find WSL disks (`HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss\*\BasePath` → `ext4.vhdx`) and Docker
   Desktop's disk. Check the exact paths on a real PC first.
2. Show the file size and the space used inside (`wsl -d <distro> df`), so the estimate is honest.
3. Action: `wsl --shutdown`, then compact. `Optimize-VHD` exists only with the Hyper-V PowerShell module (Pro or
   Enterprise with Hyper-V); on Home use `diskpart` with `compact vdisk`. Both need admin. Warn that open WSL and
   Docker sessions close.
4. Where WSL supports it, also offer `wsl --manage <distro> --set-sparse true`, so the disk returns space by itself.

**Result:** built on 2026-12-23 in another way than the steps above (`core/src/vdisk/`, `app/src/main/host/disk-shrink.ts`,
`ShrinkDialog.tsx`):

- `CompactVirtualDisk` in `virtdisk.dll` works without administrator rights, so neither `diskpart` nor Hyper-V is needed.
- The estimate comes from the block map of the VHDX file itself: blocks marked as free that still take space. WSL does
  not have to run, and no command is run inside it.
- Dust does not run `wsl --shutdown`. A disk in use is refused, and the dialog says how to close it.
- `--set-sparse` is not offered: there are open reports of damaged files with it.
- Only dynamic disks without a parent, with a Linux file system directly on them. Tested on disks made by Windows: every
  data block is the same afterwards, also when Dust is ended in the middle.

### T28. Large `.git` folders [22]

**Steps:**

1. The scan already marks `.git` folders (`git-dir` markers), so their sizes are free. List repos whose `.git` is
   500 MB or more, or at least twice the size of the rest of the repo.
2. Action: `git -C <repo> gc` (default prune window, so recent work is safe). Only when `git` is on PATH.

**Result:**

### T29. pnpm, bun and Yarn Berry [23]

**Steps:**

1. pnpm: project `node_modules` are mostly hard links into the global store, so deleting one frees little. Measure
   the real amount on demand for pnpm projects only. Offer `pnpm store prune` for the store (`pnpm store path`).
2. bun: cache at `%USERPROFILE%\.bun\install\cache` (`safe`); `bun.lock` / `bun.lockb` projects get `bun install` as
   the rebuild command.
3. Yarn Berry: global cache `%LOCALAPPDATA%\Yarn\Berry\cache` (`safe`). A project's `.yarn/cache` is **never**
   offered when git tracks it (some repos commit it on purpose).

**Result:**
