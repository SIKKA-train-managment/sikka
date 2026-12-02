# SIKKA performance tests (client-side)

SIKKA has no backend, so these are **client-side** tests (browser and JavaScript performance), not server load tests.

- `scaling/scaling-test.js`: runs the real `data.js` + `app.js` in Node with DOM stubs at 1k / 10k / 100k records and times the app's functions (JavaScript cost only).
- `browser/browser-test.js`: Playwright drives the real UI: ramped concurrent browser users, then real DOM rendering at 1k / 10k / 100k records.
- `report.js`: builds `results/report.md` from the JSON results.

## Run locally (from this folder)
```
npm ci
npx playwright install chromium     # or set BROWSER_CHANNEL=chrome to use installed Chrome
npm run all                         # scaling -> browser -> report
```
## Profiles: local vs CI
| | `local` (default on your machine) | `ci` (default on GitHub Actions) |
|---|---|---|
| Ramp levels | 1, 5, 10, 20 users x 20 s | 1, 5, 10 users x 15 s |
| DOM repetitions | 5 (3 at 100k) | 3 (**1 at 100k, a single sample**) |
| 100k-record operations | all 9 operations | reduced set: 6 of 9, 1 repetition each (single samples). **Skipped (recorded as `skipped` with a reason, never silently dropped): `nav reservations (render all rows)`, `search reservations (hit)`, `search reservations (miss)`.** The 100k dataset is still loaded and passengers render/search, booking dropdown, book ticket, reports and dashboard run on it. Rendering the 100k-row Reservations table (~1.18M DOM nodes) took 15 s on the GitHub runner in one run and exceeded the 90 s limit in the next, so it is not reliably measurable in CI; it is measured locally (about 8 s on an M5 Mac) and as JavaScript-only cost in the data-scaling test |
| 1k / 10k operations | all 9 | all 9 (identical to local) |
| Per-operation timeout | 240 s | 90 s |
| Overall timeout (partial results saved) | 25 min | 9 min |

The 1k / 10k / 100k tests always run in both profiles. `npm run all` reproduces the full local results; `npm run all:ci-profile` runs the CI settings on your machine. The report states which environment and profile produced it. Results record passed, failed, timed-out, skipped and not-run tests separately; the report headline is only PASSED when nothing failed, timed out or was left unrun. On GitHub Actions the report step also emits `::error` / `::warning` annotations naming the exact operation, dataset size and reason. A timeout is recorded in `results/browser.json` (`status: "timeout"`, `timeouts[]`), shown in the report, and fails the run. Progress lines (`[+12.3s] ...`) show where a run is.

Env for the browser test (override the profile defaults): `LEVELS`, `LEVEL_SECONDS`, `THINK_MS`, `SIZES`, `DOM_REPS`, `DOM_REPS_100K`, `OP_TIMEOUT_S`, `OVERALL_TIMEOUT_S`, `LOADTEST_PROFILE`.
Results are written to `results/` (gitignored); CI uploads them as the `sikka-performance-report` artifact.
