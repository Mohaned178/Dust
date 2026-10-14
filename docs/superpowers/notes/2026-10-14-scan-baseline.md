# Scan speed baseline (2026-10-14)

Baseline for the "one pass, no slowdown" rule in `docs/CLEANUP-AND-STORE-PLAN.md` (workstream 0). Raw numbers are in
`scan-baseline-walk.json` next to this file; `npm run bench:check -w core` compares against it.

Machine: same as `2026-09-23-scan-performance-measurements.md` (12 logical CPUs, 16 GB RAM, C: = T-FORCE 256 GB SATA SSD).
Commit: `73f2edf`. Shell not elevated, so only the directory walker was measured.

## Walker, C:\, scan + rules (`--method walk --runs 3 --rules`)

| Run | Cache | Scan | Rules |
| --- | ----- | ---- | ----- |
| 1   | cold  | 79,260 ms | 3,531 ms |
| 2   | warm  | 9,701 ms  | 468 ms   |
| 3   | warm  | 8,957 ms  | 392 ms   |

765k files, 278k folders, 96 rule matches. **Median: 9,701 ms scan + 468 ms rules = 10,169 ms.**

A repeat run on unchanged code gave 9,855 ms (-3.1 %). Warm runs vary by about ±4 %, close to the 5 % limit, so
`bench:check` uses 5 runs, and a FAIL should be re-run once before acting on it.

## How to read it

- The median is the warm-cache time: the first run of a session is cold and is outvoted. Cold times depend on what
  Windows happens to have cached and are not a stable guard.
- "Rules" covers project classification, every inventory rule and cache discovery. Installed apps are read once before
  the runs and the Recycle Bin query is stubbed (fixed costs that do not grow with the tree).

## Still to record

- [ ] MFT path: run from an **administrator** shell, then commit the result as `scan-baseline-mft.json`:
      `npx tsx core/scripts/bench-scan.ts --root "C:\" --runs 5 --rules --out docs/superpowers/notes/scan-baseline-mft.json`
