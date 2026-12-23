# Scanning, size and permissions plan

Started 2026-12-22 on `feat/ui-overhaul`. Two goals: better scanning (speed, coverage, accuracy) and a smaller,
lighter app. Plus one fix: Dust must run as a standard user and ask for administrator rights only for the single
action that needs them. `docs/CLEANUP-AND-STORE-PLAN.md` stays the roadmap; its rules for grades, wording and rule
tests apply here. Where the two differ on administrator rights, this file wins.

## What the analysis found

| Area        | Finding                                                                                                                                                         |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Permissions | `Dust.exe` is built `asInvoker`. The prompt comes from our own code: `decideElevation` in `app/src/main/elevation.ts` returns `relaunch` on every normal start. |
| Permissions | If a standard user types another person's admin password, the restarted Dust sees that person's files.                                                          |
| Scan        | Walker on C:, 733k files, warm: about 5 s, about 700 MB peak, 75 MB of it is the final folder tree. More than half of the CPU time is inside Windows.           |
| Coverage    | About 6 GB of likely removable data on the reference PC is not offered.                                                                                         |
| Safety      | The whole Temp folder is `safe`, even files made seconds ago, and a custom `%TEMP%` is trusted blindly.                                                         |
| Safety      | The protected list assumes Documents, Desktop and so on are in their default place.                                                                             |
| Size        | 555 MB installed, 144 MB installer. About 180 MB is libraries already bundled by Vite; 49 MB is 55 language files.                                              |

## What moves to Rust, what stays

- **Rust:** only the folder walker, as a small program `dust-scan.exe` (crate `core/native/scanner`). It lists folders,
  adds up sizes and returns the same folder records and markers. It never deletes, never elevates, opens no network
  connection and uses no third-party crates.
- **TypeScript:** everything else. The current walker stays as the fallback, and the MFT reader stays for when Dust
  already runs as administrator.
- **Keep Rust only if** it gives the same files, folders and sizes as the TypeScript walker, uses less than half the
  peak memory, and is at least 30 % faster or clearly better with two workers. Otherwise it is removed.

## Permission model

1. Dust starts with the user's own rights and never asks at startup. Everything except the actions below works.
2. Each admin action starts a short-lived elevated helper: the same program with `--dust-elevated-task`, no window. It
   does one action, reports back and exits. The main window never becomes elevated for these.
3. The helper trusts nothing it is given. It accepts a fixed list of tasks, works out the allowed targets again
   itself, and refuses anything outside machine-wide locations. The request is in its command line, fixed when the
   user agrees. Results return over a random one-time named pipe; it writes no files into the user's folders.
4. Tasks: clean machine-wide items (today `C:\Windows\Temp`), and turn a machine-wide startup entry on or off.
5. Deep Uninstall keeps its restart as administrator, only on request, because its flow lives in the window. The
   restarted copy checks it is the same Windows account and stops with a plain message if not.
6. Saying No to the Windows prompt is a normal answer: nothing changes, the rest of the work still completes.

Known limit: Dust installs per user, so its program file can be changed by software already running as that user.
Code signing (roadmap) is the answer to that.

## Shared contracts

- `RuleMatch.adminRequired?: boolean`: carried to `PlanItem`, saved matches and `CleanItemPreview`.
- `Action` `delete-path` has optional `keepNewerThanMs`: the target folder itself stays, and only its direct children
  whose newest change (modified, created or changed time, at any depth) is older are deleted.
- Categories follow the kind of data, not the app. `windows-leftovers` and `dev-caches` never shipped and may change.
- `SessionOptions.native?: false | { exePath?: string }`; `ScanMethod` gains `native`. Order: MFT when elevated,
  then native, then the TypeScript walker. A failure falls back with an untouched tree.
- Built scanner: `core/native/bin/win32-x64/dust-scan.exe` (not committed). Packaged: `resources/native/dust-scan.exe`.

## Universal detection (owner decision, 2026-12-22)

Detection does not depend on which programs are installed. **No shipped rule names an application or its folders.**
Dust recognises removable data by what it is, wherever it sits on C:. This replaces T06 and T07 of the roadmap and the
first version of W4.

**Evidence, strongest first**

1. A standard marker: a valid `CACHEDIR.TAG` file.
2. Structure on disk: Chromium disk, code and GPU cache layouts, shader cache files, content-addressed stores (files
   named by hash), crash dump file headers.
3. Kind of file: dumps, logs and unfinished temporary files, by header or extension, size and age.
4. Place and name together: a folder named like a cache, log, crash or temp folder inside a place meant for such data.

**Grades.** `safe` needs evidence 1 or 2, or a place Windows itself defines as disposable, and no sign of user data.
Evidence 3 or 4 alone is `review`. A name alone is never enough.

**Signs that stop an offer:** databases, documents, pictures, saves, keys, profiles, settings, sign-in or site
storage, source code, a version-control folder, programs and libraries needed to run an app, links, cloud files. Also
off limits: personal folders, Windows component and installer stores, installed programs' own folders.

**Named on purpose, because Windows defines them, not an app:** Temp, Recycle Bin, error reports, system dumps, the
thumbnail cache. Developer projects (`node_modules`) stay as the separate feature they already are.

**Labels** come from the folder's own path. **Measured, not assumed:** the retired app rules live on only in tests, as an
answer key for how much the detector finds, next to a list of folders it must never offer.

**Scan contract:** `ScanResult.notableFiles` and `RuleContext.notableFiles`: `{ path, size, mtimeMs }[]`, files of at
least 1 MB ending in dmp, mdmp, hdmp, log, etl, tmp or temp, the 5,000 largest; and marker kind `cachedir-tag`. All
three scanners give the same answer.

## Work packages

| Id  | Work                                                                        | Files it owns                                                                                                                                                                       |
| --- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W1  | Rust scanner, adapter, parity tests, benchmark                              | `core/native/**`, `core/src/scan/native-*`, `core/src/scanner/session.ts`, `core/scripts/**`                                                                                        |
| W2  | Permission model                                                            | `app/src/main/{index,elevation,ipc}.ts`, new `app/src/main/elevated/**`, `host/cleanup.ts`, `host/startup.ts`, `shared/ipc.ts`, preload, startup, settings and Clean dialog screens |
| W3  | Clean-up safety: recent Temp files, custom Temp, moved personal folders     | `core/src/cleaner/**`, `core/src/rules/inventory/system-temp.ts`, `core/src/system/known-folders.ts`                                                                                |
| W4  | Universal detection (section above); app-specific rules removed             | `core/src/rules/**` (not `system-temp.ts`), category lists in `app`                                                                                                                 |
| W5  | Packaging: ship only what is loaded, two languages, include the scanner, CI | `app/package.json`, `app/electron-builder.yml`, `package-lock.json`, `.github/**`                                                                                                   |

## Not in this round

- Counting hard-linked files once (about 9 GB in `C:\Windows`): changes the sizes people see; decide separately.
- Windows Update files, `Windows.old` (T14), Docker (T26), project build folders (T08), large files (T09).
- Leftovers of apps already removed: easy to get wrong, needs its own design.
- Replacing Electron.

## Results

Checked on 2026-12-22 on the reference PC (Windows 11, NVMe, 736,000 files on C:, standard user).

| What                                      | Before | After                                   |
| ----------------------------------------- | ------ | --------------------------------------- |
| Scan of C:, 8 threads (median of 3, warm) | 6.2 s  | 2.9 s                                   |
| Scan of C:, 2 threads (1 run, warm)       | 15.4 s | 7.4 s                                   |
| Peak extra memory while scanning          | 561 MB | 146 MB (107 in Dust, 39 in the scanner) |
| Installer                                 | 144 MB | 104 MB                                  |
| Installed size                            | 555 MB | 328 MB                                  |
| Administrator prompt at start             | always | never                                   |

- Rust and TypeScript scanners gave identical results on `C:\Program Files` (69,485 files).
- Detection found 12.4 GB: 9.4 GB safe, 3.1 GB for review. Every safe item was checked by hand.
- 841 core tests (3 skipped), 578 app tests and 23 Rust tests pass; typecheck, lint and `bench:check` pass.
- The packaged app was started as a standard user: no prompt, a full scan with the Rust scanner, every main screen opened.

Not tested: a real administrator prompt, a real clean, uninstall or startup change; Windows 10; drives that are not NTFS;
the first scan after a restart; the MFT scan with its new fields; the Rust build with the MSVC toolchain (CI does that).
Dust is not signed yet (T17). Until it is, other software running as the same user could replace files of a per-user install.
