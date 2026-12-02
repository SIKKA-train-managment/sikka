// Builds results/report.md from results/scaling.json and results/browser.json (real measurements only).
// Works with missing or partial results (failed / timed-out runs) and never reports a failed or
// timed-out test as passed. Bottleneck rules are mechanical and stated in the report.
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, 'results');
fs.mkdirSync(dir, { recursive: true });
const load = f => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } };
const sc = load('scaling.json'), br = load('browser.json');
const fmt = x => x === null || x === undefined ? 'n/a' : (x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2));
const table = (head, rows) => ['| ' + head.join(' | ') + ' |', '|' + head.map(() => '---').join('|') + '|', ...rows.map(r => '| ' + r.join(' | ') + ' |')].join('\n');
const SLOW = 100;   // ms: perceptible lag threshold used to flag a bottleneck
const L = [];
const src = br || sc;
const profile = src ? src.profile || 'local' : 'unknown';
const isCI = !!src && src.runner === 'GitHub Actions';
const label = isCI ? 'CI (GitHub Actions runner)' : 'LOCAL (developer machine)';

const scStatus = !sc ? 'NOT RUN / no results file' : (sc.status || 'unknown').toUpperCase();
const brStatus = !br ? 'NOT RUN / no results file' : (br.status === 'running' ? 'INCOMPLETE (run did not finish)' : (br.status || 'unknown').toUpperCase());
const overallOk = !!sc && !!br && sc.status === 'passed' && br.status === 'passed';

L.push(`# SIKKA client-side performance report: ${label}`, '');
L.push(`**Overall result: ${overallOk ? 'PASSED' : 'NOT PASSED'}**`, '',
  table(['Test', 'Status'], [['Data-scaling test (Node, real app functions)', scStatus], ['Browser test (Playwright, real UI + DOM)', brStatus]]), '');
const problems = [...((sc && sc.problems) || []).map(p => 'scaling: ' + p), ...((br && br.problems) || []).map(p => 'browser: ' + p)];
if (br && br.timeouts && br.timeouts.length) {
  L.push('### Timeouts (these tests did NOT complete and are not counted as passed)', '',
    table(['Phase', 'Detail', 'Message'], br.timeouts.map(t => [t.phase, [t.users && t.users + ' users', t.records && t.records.toLocaleString() + ' records', t.operation].filter(Boolean).join(', ') || '-', t.message])), '');
}
if (problems.length) L.push('### Problems', '', ...problems.map(p => '- ' + p), '');

L.push(`**Results below were produced in: ${label}, profile \`${profile}\`.** Numbers from a local machine and from a CI runner are not comparable with each other; compare like with like.`, '');
if (profile === 'ci') {
  L.push((isCI ? '' : '(CI profile settings, run on a local machine.) ') + 'CI profile differences from the full local run: fewer ramp levels (no 20-user level), 15 s per level, 3 repetitions per DOM operation (**1 repetition at 100,000 records, so those values are single samples, not medians**), and shorter timeouts. The full run is reproduced locally with `npm run all` (profile `local`).', '');
} else {
  L.push('This is the full local profile. CI runs a reduced profile (see `loadtest/README.md`).', '');
}

L.push('## 1. Scope and limitation', '',
  'SIKKA is a **frontend-only** application: HTML/CSS/vanilla JavaScript, all data held in an in-memory `DB` object inside each browser tab, **no backend, no API, no database**.',
  'Therefore these tests measure **client-side performance** (JavaScript execution, DOM rendering and layout in one browser). They are **not server-side load tests**: there is no shared server, network latency, request throughput or server saturation to measure, and "concurrent users" below are independent browser instances on one machine, each with its own private data.', '');

if (src) {
  L.push('## 2. Test setup', '',
    `- Environment: ${label}; ${src.cpu}, ${src.cpus} logical CPUs, ${src.memory_gb} GB RAM, ${src.os || ''} ${src.platform}`);
  if (br && br.browser) L.push(`- Browser: ${br.browser} (headless, driven by Playwright)`);
  if (sc) L.push(`- Node: ${sc.node}`);
  L.push(`- Run started: ${src.started}`);
  if (br) L.push(`- Browser config: levels ${br.config.LEVELS.join(', ')} concurrent users, ${br.config.LEVEL_SECONDS}s per level, think time ${br.config.THINK_MS} ms, users join gradually over the first 25% of each level; DOM repetitions ${br.config.DOM_REPS} (${br.config.DOM_REPS_100K} at 100,000 records); per-operation timeout ${br.config.OP_TIMEOUT_S}s; overall timeout ${br.config.OVERALL_TIMEOUT_S}s`);
  L.push('- Data: deterministic seeded generator (`lib/dataset.js`): names, routes, seats A1-D40, ~85% Confirmed; about 1 passenger per 4 reservations',
    '- Timing: `performance.now()` inside the page from the real click/input event until the app\'s synchronous work and forced style+layout finish. Excludes GPU paint, the pass/fail check, Playwright round-trips and think time.', '');
}

if (br && br.ramp.length) {
  L.push('## 3. Browser test A: concurrent users through the real UI', '',
    'Workflow per user (repeated): sign in; open Dashboard, Schedules, Passengers; register a passenger; search passengers; open Booking; book a ticket; open Reservations; cancel a reservation; search (hit and miss); open Reports.', '',
    table(['Users', 'Duration s', 'Operations', 'Failed ops', 'Page errors', 'Timeouts', 'Ops/s', 'Mean ms', 'p50 ms', 'p95 ms', 'Max ms'],
      br.ramp.map(r => [r.concurrent_users, r.duration_s, r.operations, r.failed_operations, r.error_events, (r.timeouts || []).length, r.throughput_ops_per_s, fmt(r.overall_mean_ms), fmt(r.overall_p50_ms), fmt(r.overall_p95_ms), fmt(r.overall_max_ms)])), '',
    'Latency columns pool every operation type of the workflow, so they depend on the operation mix; per-operation values are below. p95 = value at index floor(0.95 x n) of the sorted samples. Ops/s includes think time, so it is bounded by the scripted pace, not by the app. Failed ops = the expected UI outcome was missing.', '');
  const names = [...new Set(br.ramp.flatMap(r => Object.keys(r.operations_detail)))];
  L.push('### p95 latency per operation (ms)', '',
    table(['Operation', ...br.ramp.map(r => r.concurrent_users + ' users')], names.map(n => [n, ...br.ramp.map(r => fmt((r.operations_detail[n] || {}).p95_ms))])), '');
  const errs = br.ramp.flatMap(r => (r.errors_sample || []).map(e => `${r.concurrent_users} users: ${e}`));
  if (errs.length) L.push('Errors captured:', ...errs.map(e => '- ' + e), '');
} else if (br) L.push('## 3. Browser test A', '', 'No ramp results were recorded.', '');

if (br && br.dom.length) {
  L.push('## 4. Browser test B: real DOM rendering at scale (1 user)', '',
    'DB grown to N reservations inside the page, then the real UI actions are run. Median of the repetitions shown (ms); where only 1 repetition ran, the value is a single sample. TIMEOUT / ERROR means that size did not complete.', '');
  const ops = [...new Set(br.dom.flatMap(d => Object.keys(d.operations)))];
  L.push(table(['Operation', ...br.dom.map(d => `${d.records.toLocaleString()} records (${d.reps || '?'} rep${d.reps === 1 ? '' : 's'})`)],
    ops.map(o => [o, ...br.dom.map(d => d.operations[o] ? fmt(d.operations[o].median_ms) : (d.status === 'complete' ? 'n/a' : String(d.status).toUpperCase()))])), '');
  L.push(table(['Records', 'Status', 'DOM nodes on Reservations page', 'JS heap MB', 'Error'], br.dom.map(d => [d.records.toLocaleString(), d.status, d.dom_nodes_reservations_page ?? 'n/a', d.js_heap_mb ?? 'n/a', d.error || 'none'])), '');
}

if (sc && sc.results && sc.results.length) {
  L.push('## 5. Data-scaling test: real application functions (Node, no DOM)', '',
    'The real `data.js` + `app.js` run in a Node `vm` with a stubbed `document`. `DB` is grown to N reservations (and N/4 passengers). Median execution time in ms; this isolates JavaScript cost from browser rendering.', '');
  const names = Object.keys(sc.results[0].functions);
  L.push(table(['Function', ...sc.results.map(r => r.records.toLocaleString() + ' records'), 'Growth (per 10x data)'],
    names.map(n => [n, ...sc.results.map(r => fmt((r.functions[n] || {}).median_ms)), sc.growth[n].map(g => (g.time_x === null ? 'n/a' : g.time_x + 'x')).join(', ')])), '',
    'Growth: ratio of median time per 10x more data. About 10x means linear (O(n)); about 1x means constant.', '');
  L.push(table(['Records', 'Passengers', 'Dataset build ms', 'Node heap MB'], sc.results.map(r => [r.records.toLocaleString(), r.passengers.toLocaleString(), r.dataset_build_ms, r.heap_mb])), '');
}

L.push('## 6. Identified bottlenecks', '', `Rule used: a function is flagged when its median at the largest completed size is at least ${SLOW} ms (a delay users can perceive), in either test. Growth is read from the tables above.`, '');
const flags = [];
if (sc && sc.results && sc.results.length) { const last = sc.results[sc.results.length - 1]; for (const [n, s] of Object.entries(last.functions)) if (s.median_ms >= SLOW) flags.push(`- **${n}**: ${fmt(s.median_ms)} ms at ${last.records.toLocaleString()} records (Node, JS only), growth ${sc.growth[n].map(g => g.time_x + 'x').join(', ')}`); }
if (br && br.dom.length) {
  const done = br.dom.filter(d => d.status === 'complete');
  if (done.length) { const last = done[done.length - 1]; for (const [n, s] of Object.entries(last.operations)) if (s.median_ms >= SLOW) flags.push(`- **${n}**: ${fmt(s.median_ms)} ms at ${last.records.toLocaleString()} records (browser, incl. DOM and layout${last.reps === 1 ? '; single sample' : ''})`); }
  for (const d of br.dom.filter(d => d.status !== 'complete')) flags.push(`- **${d.records.toLocaleString()} records did not complete** (${d.status}): ${d.error}`);
}
if (br && br.ramp.length) { const worst = br.ramp[br.ramp.length - 1]; const base = br.ramp[0]; flags.push(`- Concurrency (browser instances on one machine): p95 latency was ${fmt(base.overall_p95_ms)} ms with ${base.concurrent_users} user and ${fmt(worst.overall_p95_ms)} ms with ${worst.concurrent_users} users, ${worst.failed_operations} failed operations at the top level. This reflects only this machine's CPU headroom, not server load.`); }
L.push(flags.length ? flags.join('\n') : '- No function reached the threshold in these runs.', '');
L.push('### Likely causes (from reading the code, not measured separately)', '',
  '- `renderReservations`, `renderPassengers`: build and insert one table row per record with no pagination (the pagination bar in `pgn()` is static text), so DOM size and render time grow with the data. The Reservations page holds about 12 DOM nodes per reservation.',
  '- `filterReservations`, `filterPassengers`: full linear scan of the array on every keystroke (`oninput`), then re-render every matching row. Many-hit searches are dominated by DOM insertion, misses by the scan only.',
  '- `cancelRes`: linear id lookup, then `navigate()` re-renders the whole reservations table.',
  '- `registerPass`: linear duplicate-ID scan, then re-renders the passengers table. `handleLogin` also scans all reservations through `renderDashboard`.',
  '- `renderBooking`: one `<option>` per registered passenger.', '');
L.push('## 7. Caveats', '',
  '- Results are from one run on one machine; timings vary with hardware and runner load.',
  '- Node scaling numbers exclude browser DOM/layout; the browser DOM test includes them but excludes GPU paint. Chrome timer resolution is 0.1 ms.',
  '- The data is synthetic (seeded), shaped like `data.js`. Real usage patterns may differ.',
  '- Because each browser tab holds its own data, no concurrency or contention bugs between users can occur or be detected by design.', '');
fs.writeFileSync(path.join(dir, 'report.md'), L.join('\n'));
console.log('wrote results/report.md');
