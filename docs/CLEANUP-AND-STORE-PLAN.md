# Plan: better cleanup, the Microsoft Store, then more tools

Handoff file for releases 2.1 to 2.5. Read this first, then `git log -5` and `git status`.
Written 2026-10-14 on branch `feat/ui-overhaul`, from an interview with the owner. It **supersedes workstreams 3, 3b, 5 and
6** of `docs/ENHANCEMENT-PLAN.md` (developer, startup and PC health work); the rest of that plan still stands.

**Status (2026-10-14):** workstreams 0 and 1 done (the MFT baseline still needs an administrator shell). The
owner implements the rest from workstream 2 on.

## Decisions (from the interview)

| Topic         | Decision                                                                                                                                                                                                             |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Price         | Free forever, no ads, no paid tier, no donations prompt inside the app.                                                                                                                                              |
| Store route   | List the existing NSIS installer as a Store **EXE app**. No MSIX (its file/registry virtualisation breaks Startup, uninstall leftovers and the backups).                                                             |
| Signing       | SignPath Foundation (free for open source), wired into `release.yml`.                                                                                                                                                |
| Updates       | Keep the GitHub updater (`electron-updater`) in every build. One build for GitHub, Store and winget.                                                                                                                 |
| Scan speed    | **One pass, no slowdown.** New rules read sizes from the existing scan tree. Scan + rule evaluation may grow by at most 5 % over the baseline in workstream 0, measured, not guessed.                                |
| Admin cleanup | Included, in a "Needs administrator" group that uses the existing Relaunch as administrator flow.                                                                                                                    |
| Undo          | A holding area with Undo ships **before** the new categories.                                                                                                                                                        |
| Duplicates    | On demand (a button), never during the scan.                                                                                                                                                                         |
| Languages     | English and Arabic at Store launch, with right-to-left layout.                                                                                                                                                       |
| Extras        | Scan history ("what grew"), a low-disk reminder, a winget listing.                                                                                                                                                   |
| Releases      | **2.1** = better cleanup (0–7). **2.2** = Arabic + Store (8–11). **2.3** = right-click scan, file types, Ctrl+K (12–14). **2.4** = apps, winget updates, startup, health (15–18). **2.5** = developer tools (19–23). |

## How to work through it

- One workstream per commit (conventional message), in the order of section "Order". Don't push without asking.
- After each workstream: `npm run typecheck`, `npm run lint`, `npm test`, the speed check from workstream 0, then
  `npm run dev:app` and look at the changed screen.
- Every new rule needs: a test with a fixture tree, a plain "why" line, a "how it comes back" line, and an entry in
  the README category list.
- Grades follow the existing model: `safe` only when a rule proves the item is rebuildable or worthless; everything
  else is `review` and starts unticked. Nothing new may be preselected without a safe grade.

## Before you start: checks against the code (2026-10-14)

Found by reading the code and testing paths on the reference PC, after workstream 1. Each point says where it bites.
Read the part for a workstream before starting it.

### Everywhere

- [ ] **Line endings.** There is no `.gitattributes` and `.prettierrc.json` sets no `endOfLine`, so
      `prettier --write` on a folder rewrites every CRLF file to LF and `git status` lists hundreds of files. Add
      `.gitattributes` with `* text=auto eol=lf` (and renormalise once in its own commit), or format only the files
      you changed.
- [ ] **Bump `RULES_VERSION`** (`core/src/rules/version.ts`) whenever rules are added or changed. That is what shows
      the "rules changed, scan again" notice on saved scans.
- [ ] **Bump `SNAPSHOT_SCHEMA_VERSION`** (`core/src/snapshot/schema.ts`) whenever the saved scan's shape changes
      (5a large files, 6 history, 13 type buckets). Old saved scans are then rejected as `schema-version` and the user
      has to scan again; say so in the changelog. Bump it once per release, not once per workstream.
- [ ] **Cleaning deletes synchronously on the main process** (`Cleaner.execute` → `executeItem` → `deletePathTree`).
      Fine for caches, but a 20 GB `Windows.old` or a large-files clean would freeze the window for minutes. Switch
      `Cleaner.execute` to `deletePathTreeAsync` (added in workstream 1, same rules) before workstream 2.
- [ ] **Review items are held, not deleted.** Since workstream 1 every review-grade `delete-path` item is moved to the
      holding area. Items that must really be deleted after an acknowledgement (`Windows.old`, upgrade leftovers)
      need an opt-out, e.g. a recovery kind `{ kind: 'irreversible'; reason }` in `core/src/rules/types.ts:11`,
      accepted by `isValidRecovery` in `plan.ts`, skipped by the holding branch in `Cleaner.execute`, and counted by
      the renderer's `needsAcknowledgement` so the "cannot be recovered" checkbox appears.
- [ ] **Admin detection only knows `C:\Windows`.** `needsElevation` (`app/src/main/host/cleanup.ts:48`) misses
      `C:\ProgramData\...`, `C:\Windows.old` and `C:\$WINDOWS.~BT`. Let a rule mark a match `adminRequired`
      instead of guessing from the path.
- [ ] **Relaunch as administrator does not carry the plan.** The Clean dialog calls `relaunchElevated()` with no
      arguments, so after the restart the user has to open Clean up and choose again. Acceptable, but say it in the
      "Needs administrator" group.
- [ ] **Quick clean takes every category except developer projects** (`scopeRules`, `cleanup.ts:61`). Decide per
      new category; admin-only and review items should stay out of Quick clean.
- [ ] **Shared types grow required fields → many test fixtures break.** Add new fields to the `make*` fakes in
      `app/test/renderer/fakes.ts` first. `app/test/ipc-contract.test.ts` counts the IPC channels; update it when
      adding one.
- [ ] **Every new string will need Arabic in 2.2.** Give new rules a stable id for each text now (see workstream 8),
      so they do not need to be found again later.

### Before 2 (Windows leftovers)

- [ ] **Split it.** Ship **2a** now: user crash dumps, WER folders, `Minidump`/`MEMORY.DMP`, thumbnail and icon cache,
      which are plain `delete-path` items. Ship **2b** after workstream 19 (command actions): Windows Update
      (needs `wuauserv`/`bits` stopped and started), Delivery Optimization (`Delete-DeliveryOptimizationCache`) and
      `Windows.old`/upgrade leftovers (irreversible, see above).
- [ ] **Some folders cannot be read without admin**, so a normal scan has no size for them. Tested as a standard user:
      `DeliveryOptimization\Cache` and `C:\Windows\Minidump` are `EPERM`; `SoftwareDistribution\Download`,
      `%LOCALAPPDATA%\CrashDumps`, `ProgramData\...\WER\Report*`, the Explorer thumbnail folder and the NVIDIA/D3D
      shader caches are readable. Show "Size known after a scan as administrator" rather than 0 B.
- [ ] Thumbnail and icon caches are locked by Explorer while it runs; expect `skippedLocked`, and word it as normal.
- [ ] Add a category id in `core/src/rules/types.ts:7` (`CategoryId`), then its name and icon in
      `app/renderer/src/lib/categories.ts` and its place in `CATEGORY_ORDER` (`lib/clean.ts`); TypeScript lists the rest.
- [ ] The guard already lets a rule's exact path through inside `C:\Windows` (`exemptExact`), as for `Windows\Temp`.
      Keep the protected entries for `Installer`, `WinSxS`, `Prefetch` and `Logs\CBS` as explicit tests.

### Before 3 (app and game caches)

- [ ] Rules see only the scan tree, the file system probe and the installed-apps list; they cannot read the registry.
      Take Steam's folder from its uninstall entry's `installLocation` (in `ctx.installs`), not from `HKCU\...\Valve`.
- [ ] Spotify `Storage` is review, so it is now held for undo; that is the right behaviour, but the size freed shows
      up only after the holding period.

### Before 4 (developer caches and build folders)

- [ ] New markers have to travel the whole path: `Marker.kind` (`core/src/model/types.ts:25`), the walker
      (`dir-scan.ts:87`), the MFT scanner (`mft.ts:612`), the worker batches (`scan/protocol.ts:36`) and the
      coordinator (`coordinator.ts:144`). The MFT/walker parity test covers the first two only.
- [ ] Project discovery only looks at `package-json` markers (`core/src/projects/discover.ts:73`) and
      `DevProject` describes npm projects. Other project types need discovery and restorability per type, not just
      new markers.
- [ ] `conda clean --all` is a command, so it waits for workstream 19 like Windows Update.

### Before 5 (large files and duplicates)

- [ ] The heap of largest files is per worker: add it to the worker messages (`scan/protocol.ts`), merge it in the
      coordinator, and do the same in the MFT worker (`scan/mft-worker.ts`). Saved in the snapshot → schema bump.
- [ ] **Cloud placeholders:** Node's `fs` does not expose file attributes, but the native enumerator already reads
      `dwFileAttributes` (`win-enumerator.ts:94`). Record `FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS` (0x400000) and
      `FILE_ATTRIBUTE_OFFLINE` (0x1000) there; the Node fallback enumerator cannot, so treat its results as "unknown".
- [ ] Hard links: compare `ino` from `fs.stat(path, { bigint: true })` on demand, only for duplicate candidates.
- [ ] Deleting large files goes through the holding area, which is on the same drive, so it is instant; but the
      "freed" figure is 0 until the holding period ends. The dialog already says so.

### Before 6 (scan history and "Freed so far")

- [ ] "Freed so far" must count bytes freed by Clean up **and** by the holding area, both from Empty now and from
      the startup purge (`holding-host.ts` `empty` and `maintain`).

### Before 7 (low-disk reminder)

- [ ] The `--check-free-space` mode must be handled **before** `app.requestSingleInstanceLock()`
      (`app/src/main/index.ts`, around line 341) and without creating a window; otherwise it quits when Dust is open.
- [ ] A notification click does nothing once the process has exited. Keep the process alive while the notification
      shows, or use a toast that launches Dust (protocol or launch argument).
- [ ] The NSIS installer has no custom script yet; removing the scheduled task on uninstall needs an
      `nsis.include` script in `app/electron-builder.yml`. Workstream 12 needs the same script.

### Before 8 (translations)

- [ ] About 30 places use physical direction classes in the renderer (`ml-`, `mr-`, `pl-`, `pr-`, `left-`,
      `right-`, `text-left`, `text-right`); a rough count, so expect a day of RTL work, not a week.
- [ ] `formatRelativeTime` builds English plurals by hand (`lib/format.ts`, `plural`); replace it with
      `Intl.RelativeTimeFormat`.

### Before 10 (code signing)

- [ ] **Do not sign the setup after `latest.yml` is written.** electron-builder records the installer's sha512 in
      `latest.yml`; signing changes the file, and every auto-update then fails with a checksum mismatch. Either sign
      inside electron-builder (a custom `win.sign` hook that calls SignPath), or regenerate the sha512 in `latest.yml`
      after signing.
- [ ] Set `win.publisherName` to the certificate's subject (`SignPath Foundation`) so `electron-updater` checks that
      updates are signed by the same publisher. Unsigned 2.0.x installs can still update to the first signed build.
- [ ] A new certificate starts with no SmartScreen reputation; warnings fade over weeks of downloads, not at once.

### Before 16–18 (app updates, startup, PC health)

- [ ] `Microsoft.WinGet.Client` is not installed by default, and plain `winget upgrade` output is localised and
      truncates columns, so parsing it breaks on non-English Windows. Treat the module as required (offer to install
      it, with consent) and hide the feature without it.
- [ ] Boot time (`Diagnostics-Performance` log), `Get-StorageReliabilityCounter` and some battery classes may need
      admin. Check each one as a standard user first, the way workstream 2 was checked, and fall back to
      `powercfg /batteryreport` for the battery.

### Before 19 (command actions)

- [ ] A new `Action` kind has to be accepted in four places: `validateRules` (`core/src/rules/validate.ts`),
      `isValidRecovery`/`buildPlan` (`plan.ts`), `Cleaner.execute`, and the renderer's `CleanItemPreview.action`
      type. Workstreams 2b, 4 (conda) and 20–23 depend on it, so it moves ahead of 2b (see "Order").

### Before 21 (WSL compaction)

- [ ] `Optimize-VHD` exists only where the Hyper-V PowerShell module is installed (Pro/Enterprise with Hyper-V);
      on Home, `diskpart` with `compact vdisk` is the only route, and both need admin.

## Status legend

`[ ]` todo · `[~]` in progress · `[x]` done and reviewed

---

# Release 2.1: better cleanup

## 0. Speed baseline and guard

Without numbers, "no slowdown" can't be checked.

- [~] Record a baseline on the reference machine with `core/scripts/bench-scan.ts`. Walker done (10,169 ms median,
  scan + rules) in `docs/superpowers/notes/2026-10-14-scan-baseline.md`; **MFT still to record** from an
  administrator shell (command in that note).
- [x] Time rule evaluation separately. The app already logs `finalize.collectRuleMatches` and `finalize.discovery` to
      `perf.log`; the bench now times classification + rules + discovery with `--rules`.
- [x] `npm run bench:check -w core`: 5 walker runs of C:\ with rules, fails when the median exceeds baseline + 5 %.
      Warm runs vary by about ±4 %, so re-run a FAIL once before acting on it. Not in CI (runners are noisy).

**Done when:** baseline is committed, and `bench:check` passes on an unchanged tree.

## 1. Holding area with Undo

Clean up deleted every item permanently, and only Deep Uninstall used the Recycle Bin. The Bin also has no in-app Undo
and **silently deletes permanently** anything larger than its quota, which large files and duplicates (workstream 5)
would hit.

**Decided (2026-10-14):** keep for **3 days** by default; choices 1, 3, 7 or 30 days in Settings.

- [x] Review-grade `delete-path` items are **moved** into a holding folder on the same volume
      (`%LOCALAPPDATA%\Dust\.dust-holding\<session>` on the system drive, `<X>:\.dust-holding\<session>`, hidden,
      elsewhere). Safe items (caches, temp, rebuildable `node_modules`) are still deleted at once. A failed move never
      falls back to a permanent delete. (`core/src/cleaner/holding.ts`, `Cleaner({ holding })`)
- [x] One manifest per session in `%APPDATA%\Dust\holding`, written before each move (`pending` → `held`);
      `recover()` settles a crash from whichever side of the rename exists.
- [x] The Clean dialog says how much is kept and for how long before deleting, and the summary offers **Undo** and
      **Empty now**. Undo refuses an item whose original path is taken again and keeps it held.
- [x] Home shows "X from recent cleans is kept until `<day>` · Empty now"; Settings has "Undo after cleaning" with the
      day choices and Empty now.
- [x] Expired sessions are freed 5 s after start (`holding.maintain()`).
- [x] `.dust-holding` is excluded from every scan. Held bytes leave their category totals right away.
- [x] Deep Uninstall moves review and user-data leftovers to the holding area (session = plan id) instead of the
      Recycle Bin; the summary offers Undo ("the app itself stays uninstalled"). A failed move keeps the item.
- [x] Emptying is asynchronous (`deletePathTreeAsync`: same rules, links refused and never followed), so a multi-GB
      purge does not block the window. Undo waits while the same session is being emptied.
- [x] After an Undo the saved scan lists the restored items only after the next scan; the summary says so.

**Done when:** clean → Undo restores files byte-identical (core tests); purge after the retention period; a crash
mid-move is recovered on next start. **Met** for Clean up, Developer and Deep Uninstall.

## 2. Windows leftovers (new category)

Usually the largest win on a non-developer PC. All sizes come from the scan tree (the scan already covers
`C:\Windows`). Items marked **admin** go to the "Needs administrator" group.

| Item                     | Path                                                                                                       | Grade                                      | Notes                                                                                                                                                                                                                  |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows Update downloads | `C:\Windows\SoftwareDistribution\Download`                                                                 | safe, admin                                | Stop `wuauserv` and `bits`, delete, restart them. Skip entirely when a reboot is pending (`...\WindowsUpdate\Auto Update\RebootRequired`).                                                                             |
| Delivery Optimization    | `C:\Windows\ServiceProfiles\NetworkService\AppData\Local\Microsoft\Windows\DeliveryOptimization\Cache`     | safe, admin                                | Prefer `Delete-DeliveryOptimizationCache -Force` over deleting files.                                                                                                                                                  |
| User crash dumps         | `%LOCALAPPDATA%\CrashDumps`                                                                                | safe                                       | "Only needed if you are reporting a crash."                                                                                                                                                                            |
| Error reports            | `%LOCALAPPDATA%\Microsoft\Windows\WER`, `C:\ProgramData\Microsoft\Windows\WER\{ReportArchive,ReportQueue}` | safe (ProgramData: admin)                  |                                                                                                                                                                                                                        |
| System crash dumps       | `C:\Windows\Minidump`, `C:\Windows\MEMORY.DMP`                                                             | safe, admin; `review` if newer than 7 days | A fresh dump may be wanted for diagnosis.                                                                                                                                                                              |
| Thumbnail and icon cache | `%LOCALAPPDATA%\Microsoft\Windows\Explorer\thumbcache_*.db`, `iconcache_*.db`                              | safe                                       | Explorer locks some; skip locked files and report them as skipped, not failed.                                                                                                                                         |
| Upgrade leftovers        | `C:\$WINDOWS.~BT`, `C:\$WINDOWS.~WS`, `C:\ESD`                                                             | review, admin                              | Only when no upgrade is in progress.                                                                                                                                                                                   |
| Previous Windows         | `C:\Windows.old`                                                                                           | review, admin, irreversible ack            | Removes the option to go back to the previous Windows version. **Spike first:** our own delete (needs `takeown`/`icacls`) vs. calling Windows' own cleanup. Prefer Windows' own if it can be driven non-interactively. |

- [ ] Never touch `C:\Windows\Installer`, `WinSxS`, `Prefetch`, `Logs\CBS` (add explicit protected entries and tests,
      so a future rule can't match them by accident).
- [ ] The admin executor reuses the existing elevation handoff: the elevated instance rebuilds the plan and waits for
      confirmation.

**Done when:** each row has a rule, fixtures and tests; admin rows show in their own group; `bench:check` passes.

## 3. App and game caches

All use the existing `curatedCacheRule` pattern (`core/src/rules/inventory/cache-specs.ts`), gated on the app being
installed.

- [ ] **GPU shader caches** (safe; "games may take longer to load the first time"): `%LOCALAPPDATA%\NVIDIA\{DXCache,GLCache}`,
      `%LOCALAPPDATA%\AMD\{DxCache,DxcCache,VkCache}`, `%LOCALAPPDATA%\D3DSCache`, `%LOCALAPPDATA%\Intel\ShaderCache`.
- [ ] **Steam** (path from `HKCU\Software\Valve\Steam\SteamPath`): `appcache\httpcache`, `steamapps\shadercache\*`,
      `logs`, `dumps`. Safe. Never `steamapps\common` or `userdata`.
- [ ] **Chromium family:** turn the Chrome/Edge rules into one Chromium spec with a list of profiles roots, then add
      Brave, Opera, Opera GX, Vivaldi. Cache, Code Cache and GPUCache only; never cookies, history or `Local Storage`.
- [ ] **Electron editors:** VS Code, Cursor, Windsurf: `Cache`, `CachedData`, `CachedExtensionVSIXs`, `Code Cache`,
      `GPUCache`, `logs`. Safe.
- [ ] **Teams** (new: `Packages\MSTeams_8wekyb3d8bbwe\LocalCache\...`; classic: `%APPDATA%\Microsoft\Teams\{Cache,GPUCache,Service Worker\CacheStorage}`). Safe.
- [ ] **Spotify** `Storage`: **review**, because it holds offline downloads. The why line says so.

**Done when:** each app has a fixture test, including "app not installed → no finding"; `bench:check` passes.

## 4. Developer caches and project build folders

### 4a. Global caches (one rule each, with the restore command shown)

| Tool         | Path                                                                                | Restore command                                                          |
| ------------ | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| pip          | `%LOCALAPPDATA%\pip\Cache`                                                          | automatic on next install                                                |
| conda        | `<conda root>\pkgs`                                                                 | `conda clean --all` (offer this as the action instead of deleting files) |
| NuGet        | `%USERPROFILE%\.nuget\packages`, `%LOCALAPPDATA%\NuGet\v3-cache`                    | `dotnet restore`                                                         |
| Gradle       | `%USERPROFILE%\.gradle\caches`, `.gradle\wrapper\dists` (old versions only)         | next build                                                               |
| Maven        | `%USERPROFILE%\.m2\repository`                                                      | `mvn dependency:resolve`                                                 |
| Cargo        | `%USERPROFILE%\.cargo\registry\cache`                                               | next build                                                               |
| Go           | `%LOCALAPPDATA%\go-build`, `GOMODCACHE`                                             | `go clean -cache` / next build                                           |
| Yarn classic | `%LOCALAPPDATA%\Yarn\Cache`                                                         | `yarn install`                                                           |
| Android      | `%USERPROFILE%\.android\avd\*` (review), SDK `system-images` (review)               | re-download in Android Studio                                            |
| JetBrains    | `%LOCALAPPDATA%\JetBrains\<Product><version>` older than the newest of that product | review; "settings of an old IDE version"                                 |

### 4b. Project build folders (the one-pass part)

- [ ] Extend `Marker.kind` (`core/src/model/types.ts:25`) with `cargo-toml`, `csproj`, `pom-xml`, `gradle-build`,
      `pyproject`. Emit them in **both** scanners (`dir-scan.ts:87`, `mft.ts:612`) with a single `Set` lookup on the
      file name, which the walker already does for `package.json`. Extend the walker/MFT parity test.
- [ ] Map markers to rebuildable folders next to them: `target/` (Cargo, Maven), `bin/` + `obj/` (only when a
      `.csproj` is beside them), `build/` + `.gradle/` (Gradle), `.venv/`, `venv/`, `__pycache__` (Python).
- [ ] Reuse the recency groups and Keep pins from `node_modules` on the Developer page; rename the page sections to
      "Projects" with a type tag (Node, Rust, .NET, Java, Python).
- [ ] Same exclusions as `node_modules`: never inside Program Files, ProgramData, AppData or app bundles.
- [ ] **Not now:** compacting WSL/Docker `.vhdx` (a different action kind, needs `wsl --shutdown` and admin). Note it
      in the roadmap.

**Done when:** fixtures for each project type; parity test passes; `bench:check` passes.

## 5. Large and old files, and duplicates

### 5a. Large files (free during the scan)

- [ ] Both scanners keep a min-heap of the **2,000 largest files** (path, size, allocated size, modified time). A
      file only touches the heap when it beats the current minimum, so the cost is negligible. Merge worker heaps at
      the end; save in the snapshot.
- [ ] Use **allocated** size, so OneDrive placeholders (cloud-only files) don't claim space they don't use.
- [ ] Skip protected paths, the holding area, and files that belong to findings already shown elsewhere.
- [ ] New page section (under Clean up or Explore disk): a flat virtualised list with type filters (Videos, Disk
      images, Archives, Installers, VM disks, Other) and "Not changed in: any / 6 months / 1 year". Use modified time;
      last-access time is unreliable on Windows.
- [ ] Every row is `review`, unticked. Deletion goes to the holding area (workstream 1). **Show in Explorer** on each.

### 5b. Duplicates (on demand)

- [ ] A **Find duplicates** button on that page. It runs in a worker, is cancellable and shows progress.
- [ ] Candidates: files ≥ 10 MB from the large-file list plus the scan's size groups. Group by size → hash the first
      and last 64 KB → full hash (`blake2b512` from `node:crypto`) only for groups that still match.
- [ ] Skip: hard links to the same file (same file ID), cloud placeholders (offline / recall-on-access attributes;
      reading them would download them), system and protected paths.
- [ ] UI: groups with "keep" on the newest copy by default; the user can never select every copy in a group.

**Done when:** heap tests (ordering, merge, ties); duplicate tests with hard links and placeholders; `bench:check`
passes with the heap enabled.

## 6. Scan history: what grew

- [ ] After each completed scan, save a summary to `%APPDATA%\Dust\history\<drive>-<time>.json`: used space, freeable
      per category, and sizes of folders at depth ≤ 4 that are ≥ 100 MB. Keep the last 12 per drive.
- [ ] Home: "Since 7 Oct: `AppData\Local\Foo` +4.2 GB" (top 5 growers, each opens Explore disk at that folder).
      Compare only scans of the same drive and same depth limit.
- [ ] Add "Freed so far" here (from `docs/ENHANCEMENT-PLAN.md` §7), counting only bytes actually freed (held items
      count when purged, not when moved).

## 7. Low-disk reminder (opt-in)

No resident tray process. Off by default.

- [ ] Settings toggle "Tell me when the system drive is almost full" with a threshold (default 10 % or 15 GB free,
      whichever is larger).
- [ ] Turning it on registers a per-user scheduled task (at logon + daily) that runs `Dust.exe --check-free-space`.
      That mode opens no window: it checks free space, shows a Windows notification if below the threshold, and exits.
- [ ] At most one notification every 3 days. Clicking it opens Dust on Home. It never cleans anything.
- [ ] Turning it off, and the uninstaller, remove the task. Validate the argument the same way as
      `--dust-startup-toggle`.

**2.1 release:** bump to 2.1.0, changelog, README category list and "Why you can trust it" updated for the holding
area.

---

# Release 2.2: Arabic and the Microsoft Store

## 8. Translations: English and Arabic

- [ ] **Message catalogs:** `app/renderer/src/i18n/en.ts` (source of truth) and `ar.ts`, typed so a missing Arabic
      key fails `typecheck`. A small `t(key, params)` helper; plurals with `Intl.PluralRules` (Arabic has six plural
      forms); numbers, sizes and dates with `Intl.NumberFormat` / `Intl.DateTimeFormat`.
- [ ] **Rule texts from core:** keep English in core as the fallback, and add a stable `messageId` (+ params) to rule
      titles, why lines, recovery lines and evidence. The renderer translates by id and falls back to English. Core stays
      host-agnostic.
- [ ] **Right-to-left:** set `dir="rtl"` on `<html>` for Arabic; replace physical Tailwind classes (`ml-`, `mr-`,
      `pl-`, `pr-`, `left-`, `right-`, `text-left`) with logical ones (`ms-`, `me-`, `ps-`, `pe-`, `start-`, `end-`,
      `text-start`); mirror directional icons (chevrons, back arrows). Paths, sizes, commands and versions stay
      left-to-right inside `<bdi dir="ltr">`.
- [ ] Main-process text too: dialogs, notifications, the updater, the NSIS installer (`nsis.installerLanguages`).
- [ ] Language follows the Windows display language, with an override in Settings.
- [ ] A native speaker reviews every Arabic string before release; the "why" lines matter most.

**Done when:** every page checked in Arabic at 1366×768 and at minimum window size; no clipped or mirrored paths;
a lint rule or test blocks new physical-direction classes.

## 9. Store compliance pass (in the app)

- [ ] Wording audit: no "speed up", "boost", "optimize", "fix errors" or performance claims anywhere (app, README,
      listing). Dust already avoids scores and alarms; keep it that way, because Store policy rejects misleading
      cleaner claims.
- [ ] A privacy policy page published with GitHub Pages (EN + AR): no data collected; the only network use is GitHub
      for updates. Link it from Settings.
- [ ] Settings → About shows the install source (GitHub / Store / winget is the same build, so just "version and
      update status") and a support link (GitHub Issues).
- [ ] Silent install works: `Dust-Setup-x.y.z.exe /S` installs per-user with no prompts; silent uninstall works; the
      app starts non-elevated and works without admin (falls back to the walker).

## 10. Code signing (SignPath)

- [ ] **10a. Apply now** at SignPath Foundation. Requirements we already meet: OSI license (MIT), public repo,
      builds in GitHub Actions. To add: a "Code signing policy" section in `SECURITY.md` (who can sign, that builds come
      only from CI on tags), and MFA on the GitHub and SignPath accounts.
- [ ] Note: the certificate's publisher will read **SignPath Foundation**, not your name. That's expected for their
      free program.
- [ ] **10b. Spike:** sign the inner files too, not just the setup. Likely flow: build `win-unpacked` → sign
      `Dust.exe` (and the uninstaller) via SignPath → `electron-builder --prepackaged` to build NSIS → sign the setup.
- [ ] **10c.** Wire it into `release.yml` with SignPath's GitHub action; keep `sha256sums.txt`, computed **after**
      signing.
- [ ] Remove the SmartScreen warning section from the README once a signed release is out.

## 11. Microsoft Store and winget

- [ ] **Partner Center:** create an individual developer account (check the current fee; registration for
      individuals was made free). Reserve the name. "Dust" may be taken; fallbacks: "Dust PC Cleaner",
      "Dust - Disk Cleanup". **Owner to pick.**
- [ ] **Submission as EXE app:** installer URL = the versioned GitHub release asset; silent switch `/S`; x64;
      Windows 10/11.
- [ ] **Listing (EN + AR):** short and long description in Dust's own calm voice, at least 4 screenshots (Home, Clean up,
      Developer, Apps), Store logos from `app/resources`, category Utilities & tools, privacy URL, support URL, the age
      rating questionnaire.
- [ ] **Per release:** update the installer URL in Partner Center. Automate later with the Microsoft Store submission
      API or `msstore` CLI from `release.yml` (check EXE support first).
- [ ] **winget:** submit a manifest (`Mohaned178.Dust`) to `microsoft/winget-pkgs` with `wingetcreate`, then automate
      updates on each tag with a winget releaser action. The Store listing will also appear in winget's `msstore`
      source.

**2.2 release:** bump to 2.2.0 (first signed build), submit to the Store, update README Install section with Store
and winget badges.

---

# Release 2.3: find and explore faster

Added 2026-10-14 from the second interview.

## 12. Right-click "Scan with Dust"

- [ ] Per-user registry verbs (no admin): `HKCU\Software\Classes\Directory\shell\Dust`, `...\Drive\shell\Dust` and
      `...\Directory\Background\shell\Dust`, command `"<Dust.exe>" --dust-scan-path "%1"` (`%V` for the background).
- [ ] Settings toggle (on by default after install); the NSIS installer and uninstaller add and remove the keys.
- [ ] Validate the argument like `--dust-startup-toggle`: an existing local folder or drive, not a UNC path.
- [ ] **Running instance:** `app.on('second-instance')` (`app/src/main/index.ts:491`) currently ignores the argv. Read it
      there and forward the path to the open window.
- [ ] Behaviour: a folder inside the last scan opens Explore disk at that folder; anything else starts a scan scoped
      to that folder (the engine already takes a `root`).
- [ ] Windows 11 shows these under "Show more options". Putting them in the new top-level menu needs an
      `IExplorerCommand` with a sparse package. **Not now**; note it in the roadmap.

## 13. File types breakdown (Explore disk)

The scan keeps only folder totals, so per-folder type sizes are not free.

- [ ] **Drive total (free):** the scanners add bytes to 8 type buckets (Videos, Photos, Music, Documents, Archives,
      Disk images, Apps and code, Other) by file extension while scanning; a `Map` lookup per file. Save in the
      snapshot. Covered by `bench:check`.
- [ ] **Any folder (on demand):** a "What's in here" panel walks just the selected folder in a worker, cancellable,
      and shows the buckets plus the largest files of each type. Warm folders take well under a second.
- [ ] Each bucket is clickable and lists its files (with Show in Explorer); deleting goes through the holding area.

## 14. Search everything (Ctrl+K)

- [ ] A command bar (Radix dialog, already a dependency) that searches pages and actions ("Clean up", "Scan again"),
      folders from the snapshot, installed apps and startup entries, all held in memory, with no new scan.
- [ ] Keyboard shortcuts: Ctrl+K, Ctrl+1…7 for pages, F5 scan again, Esc closes dialogs, and a "Keyboard shortcuts"
      list in Settings.
- [ ] Fully usable with the keyboard alone, and with a screen reader (proper roles and focus order).

# Release 2.4: apps, startup and PC health

Supersedes workstreams 5 (startup verdicts and boot time) and 6 (disk, battery, memory) of
`docs/ENHANCEMENT-PLAN.md`.

## 15. Apps: size, last used, batch uninstall

- [ ] **Size:** use the install folder's size from the scan tree (free) when available, otherwise the registry's
      `EstimatedSize`. Label which one it is.
- [ ] **Last used:** read the per-user `UserAssist` registry keys (ROT13-encoded program paths with run counts and
      last run time; no admin needed). Show "Not opened in 8 months" when known, and nothing when unknown, never a guess.
- [ ] Sort by name, size and last used; a "Not used for 6+ months" filter.
- [ ] **Batch:** pick several apps → one plan that runs the uninstallers one after another, then one leftovers step.
      If any app needs admin, the whole batch relaunches elevated once.

## 16. App updates (winget)

- [ ] Detect winget (`App Installer`); if missing, hide the feature and show a link to get it.
- [ ] Read updates with the `Microsoft.WinGet.Client` PowerShell module (`Get-WinGetPackage`, structured output)
      instead of parsing `winget upgrade` text; fall back to parsing only if the module is missing.
- [ ] Apps list shows an "Update available: 1.2 → 1.4" tag; **Update** per app, and **Update all** with a list to
      untick. Runs `winget upgrade --id <id> --silent --accept-package-agreements`, one at a time, with progress.
- [ ] Never update automatically. Some installers need admin and will show their own UAC prompt; say so beforehand.

## 17. Startup: verdicts and boot time

- [ ] A rules table (like the cleanup rules) by publisher and executable: "Safe to turn off" (updaters, launchers,
      tray helpers), "Keep" (security, drivers, input), and "Unknown" for everything else. Each with one plain line.
- [ ] Boot time from the `Microsoft-Windows-Diagnostics-Performance/Operational` log (event 100, boot duration).
      Reading it may need admin; if it can't be read, say "Boot time needs administrator" instead of hiding it.
- [ ] Add scheduled tasks with a logon or boot trigger (non-Microsoft) and packaged-app startup tasks, with the same
      On/Off and backup model.
- [ ] Summary line: "9 apps start with Windows · 4 can probably be turned off".

## 18. PC Health: disk and battery

- [ ] **Disk health** per physical disk: `Get-PhysicalDisk` health status plus `Get-StorageReliabilityCounter` (wear,
      temperature, read/write errors, power-on hours). Reliability counters may need admin; show what is readable.
- [ ] Plain wording: "Healthy", "Worn 40 %: fine for now", "Errors found: back up your files". An early warning on
      Home only when Windows itself reports a problem; no invented scores.
- [ ] **Battery** on laptops: design vs. full-charge capacity (`root\wmi` battery classes), as "Holds 82 % of its
      original charge", plus cycle count when available.
- [ ] **Memory:** sticks, speed, used and free slots (`Win32_PhysicalMemory`, `Win32_PhysicalMemoryArray`).
- [ ] Cache the hardware part on disk; refresh in the background, so the page still opens instantly.

# Release 2.5: developer tools

## 19. Command actions (shared base)

Docker, WSL, git, pnpm and conda clean by running a tool, not by deleting paths.

- [ ] Add `Action = { kind: 'run-command'; tool; args; estimate }` next to `delete-path` (`core/src/rules/types.ts:13`).
      Only whitelisted tools and argument lists defined in rules; never a string from the UI.
- [ ] The plan shows the exact command, the estimated space (labelled "estimated"), and whether it can be undone.
- [ ] The executor runs it with a timeout, captures output to the log, measures free space before and after, and
      reports the real amount freed.

## 20. Docker cleanup

- [ ] Only when the Docker CLI exists and the engine answers; otherwise say "Start Docker Desktop to see its usage".
- [ ] Read `docker system df -v`. Offer: build cache (safe, `docker builder prune -f`), dangling images (safe),
      stopped containers (review), unused images (review, "downloaded again on next use"), unused volumes (review,
      unticked, "may hold databases or other data").
- [ ] Never touch volumes used by any container, running or stopped.

## 21. WSL and VM disk compaction

- [ ] Find WSL distro disks (`HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss\*\BasePath` → `ext4.vhdx`) and the
      Docker Desktop disk; check exact paths on a real machine during the spike.
- [ ] Show file size vs. space used inside (`wsl -d <distro> df`), so the gain estimate is honest.
- [ ] Action: `wsl --shutdown`, then compact (`Optimize-VHD` where Hyper-V is available, otherwise `diskpart compact
vdisk`), which needs admin. Warn that running WSL and Docker sessions will be closed.
- [ ] Where the installed WSL supports it, also offer `wsl --manage <distro> --set-sparse true`, so the disk gives back
      space automatically from then on.

## 22. Large .git folders

- [ ] The scan already marks `.git` folders (`git-dir` markers), so sizes are free. List repos whose `.git` is large
      (≥ 500 MB, or ≥ 2× the working tree).
- [ ] Action: `git -C <repo> gc` (default prune window, so recent work is safe). Nothing is deleted by Dust itself.
      Only when `git` is on PATH.

## 23. pnpm, bun and Yarn Berry

- [ ] **pnpm:** project `node_modules` are mostly hard links into the global store, so deleting one frees little.
      Spike: measure real freed bytes with hard-link counts, on demand for pnpm projects only (no extra scan cost).
      Offer `pnpm store prune` for the store (`pnpm store path`) and correct the project estimate.
- [ ] **bun:** cache at `%USERPROFILE%\.bun\install\cache` (safe, rebuilt on install); `bun.lock`/`bun.lockb` projects
      get `bun install` as the restore command.
- [ ] **Yarn Berry:** global cache (`%LOCALAPPDATA%\Yarn\Berry\cache`) safe. A project's `.yarn/cache` is **never**
      offered when it is tracked by git (zero-install repos commit it).

---

## Order

1. Today, in parallel with everything: **10a** (SignPath application).
2. 2.1: **0 → 1** (done), then the "Everywhere" checks that apply (async delete in `Cleaner`, the `irreversible`
   recovery kind, per-rule `adminRequired`), then **2a → 3 → 4 (without conda) → 5 → 6 → 7**.
3. Then the base of **19** (command actions), and **2b** (Windows Update, Delivery Optimization, `Windows.old`) and
   `conda clean` on top of it. This can ship as 2.1.x or join 2.2.
4. 2.2: **8 → 9 → 10b/10c → 11**.
5. 2.3: **12 → 13 → 14**.
6. 2.4: **15 → 16 → 17 → 18**.
7. 2.5: the rest of **19**, then **20 → 21 → 22 → 23**.

New user-facing text from 2.3 onwards ships in English and Arabic together.

## Open questions for the owner

- Store name if "Dust" is taken.
- Arabic numerals: Western digits (0–9) or Eastern Arabic (٠–٩) in sizes? Default proposal: follow the Windows region
  setting via `Intl`.
- `Windows.old`: OK to rely on Windows' own cleanup if the spike shows our own delete is fragile?
