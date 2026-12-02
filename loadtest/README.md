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
Env for the browser test: `LEVELS` (default `1,5,10,20`), `LEVEL_SECONDS` (20), `THINK_MS` (150), `SIZES`, `DOM_REPS`.
Results are written to `results/` (gitignored); CI uploads them as the `sikka-performance-report` artifact.
