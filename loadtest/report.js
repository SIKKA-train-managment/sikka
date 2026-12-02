// Builds results/report.md from results/scaling.json and results/browser.json (real measurements only).
// Bottleneck rules are mechanical and stated in the report; nothing here is hand-written data.
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, 'results');
const load = f => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } };
const sc = load('scaling.json'), br = load('browser.json');
const fmt = x => x === null || x === undefined ? 'n/a' : (x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2));
const table = (head, rows) => ['| ' + head.join(' | ') + ' |', '|' + head.map(() => '---').join('|') + '|', ...rows.map(r => '| ' + r.join(' | ') + ' |')].join('\n');
const SLOW = 100;   // ms: perceptible lag threshold used to flag a bottleneck
const L = [];

L.push('# SIKKA client-side performance report', '');
L.push('## 1. Scope and limitation', '',
  'SIKKA is a **frontend-only** application: HTML/CSS/vanilla JavaScript, all data held in an in-memory `DB` object inside each browser tab, **no backend, no API, no database**.',
  'Therefore these tests measure **client-side performance** (JavaScript execution, DOM rendering and layout in one browser). They are **not server-side load tests**: there is no shared server, network latency, request throughput or server saturation to measure, and "concurrent users" below are independent browser instances on one machine, each with its own private data.', '');

if (br) {
  L.push('## 2. Test setup', '',
    `- Machine: ${br.cpu}, ${br.cpus} logical CPUs, ${br.memory_gb} GB RAM, ${br.platform}`,
    `- Browser: ${br.browser} (headless, driven by Playwright)`,
    sc ? `- Node: ${sc.node}` : '', `- Run started: ${br.started}`,
    `- Ramp config: levels ${br.config.LEVELS.join(', ')} concurrent users, ${br.config.LEVEL_SECONDS}s per level, think time ${br.config.THINK_MS} ms between actions, users join gradually over the first 25% of each level`,
    '- Data: deterministic seeded generator (`lib/dataset.js`): names, routes, seats A1-D40, ~85% Confirmed; about 1 passenger per 4 reservations',
    '- Timing: `performance.now()` inside the page from the real click/input event until synchronous work and forced style+layout finish (GPU paint excluded)', '');
}

if (br) {
  L.push('## 3. Browser test A: concurrent users through the real UI', '',
    'Workflow per user (repeated): sign in; open Dashboard, Schedules, Passengers; register a passenger; search passengers; open Booking; book a ticket; open Reservations; search (hit and miss); cancel a reservation; open Reports.', '',
    table(['Users', 'Duration s', 'Operations', 'Failed ops', 'Page errors', 'Ops/s', 'Mean ms', 'p50 ms', 'p95 ms', 'Max ms'],
      br.ramp.map(r => [r.concurrent_users, r.duration_s, r.operations, r.failed_operations, r.error_events, r.throughput_ops_per_s, fmt(r.overall_mean_ms), fmt(r.overall_p50_ms), fmt(r.overall_p95_ms), fmt(r.overall_max_ms)])), '',
    'Timer resolution in Chrome is 0.1 ms, so values near 0 are rounded. Ops/s includes think time, so it is bounded by the scripted pace, not by the app. Failed ops = the expected UI outcome was missing (e.g. no confirmation shown).', '');
  const names = Object.keys(br.ramp[br.ramp.length - 1].operations_detail);
  L.push('### p95 latency per operation (ms)', '',
    table(['Operation', ...br.ramp.map(r => r.concurrent_users + ' users')], names.map(n => [n, ...br.ramp.map(r => fmt((r.operations_detail[n] || {}).p95_ms))])), '');
  const errs = br.ramp.flatMap(r => r.errors_sample.map(e => `${r.concurrent_users} users: ${e}`));
  if (errs.length) L.push('Errors captured: ', ...errs.map(e => '- ' + e), '');
}

if (br && br.dom.length) {
  L.push('## 4. Browser test B: real DOM rendering at scale (1 user)', '',
    'DB grown to N reservations inside the page, then the real UI actions are run; median of the repetitions shown (ms).', '');
  const ops = Object.keys(br.dom[0].operations);
  L.push(table(['Operation', ...br.dom.map(d => d.records.toLocaleString() + ' records')], ops.map(o => [o, ...br.dom.map(d => d.error && !d.operations[o] ? 'FAILED' : fmt((d.operations[o] || {}).median_ms))])), '');
  L.push(table(['Records', 'DOM nodes on Reservations page', 'JS heap MB', 'Error'], br.dom.map(d => [d.records.toLocaleString(), d.dom_nodes_reservations_page ?? 'n/a', d.js_heap_mb ?? 'n/a', d.error || 'none'])), '');
}

if (sc) {
  L.push('## 5. Data-scaling test: real application functions (Node, no DOM)', '',
    'The real `data.js` + `app.js` run in a Node `vm` with a stubbed `document`. `DB` is grown to N reservations (and N/4 passengers). Median execution time in ms; this isolates JavaScript cost from browser rendering.', '');
  const names = Object.keys(sc.results[0].functions);
  L.push(table(['Function', ...sc.results.map(r => r.records.toLocaleString() + ' records'), 'Growth (1k→10k, 10k→100k)'],
    names.map(n => [n, ...sc.results.map(r => fmt(r.functions[n].median_ms)), sc.growth[n].map(g => (g.time_x === null ? 'n/a' : g.time_x + 'x')).join(', ')])), '',
    'Growth: ratio of median time per 10x more data. About 10x means linear (O(n)); about 1x means constant.', '');
  L.push(table(['Records', 'Passengers', 'Dataset build ms', 'Node heap MB'], sc.results.map(r => [r.records.toLocaleString(), r.passengers.toLocaleString(), r.dataset_build_ms, r.heap_mb])), '');
}

L.push('## 6. Identified bottlenecks', '', `Rule used: a function is flagged when its median at the largest size is at least ${SLOW} ms (a delay users can perceive), in either test. Growth is read from the tables above.`, '');
const flags = [];
if (sc) { const last = sc.results[sc.results.length - 1]; for (const [n, s] of Object.entries(last.functions)) if (s.median_ms >= SLOW) flags.push(`- **${n}**: ${fmt(s.median_ms)} ms at ${last.records.toLocaleString()} records (Node, JS only), growth ${sc.growth[n].map(g => g.time_x + 'x').join(', ')}`); }
if (br && br.dom.length) { const last = br.dom[br.dom.length - 1]; if (last.error) flags.push(`- At ${last.records.toLocaleString()} records the browser run failed: ${last.error}`); for (const [n, s] of Object.entries(last.operations)) if (s.median_ms >= SLOW) flags.push(`- **${n}**: ${fmt(s.median_ms)} ms at ${last.records.toLocaleString()} records (browser, incl. DOM and layout)`); }
if (br) { const worst = br.ramp[br.ramp.length - 1]; const base = br.ramp[0]; flags.push(`- Concurrency (browser instances on one machine): p95 latency was ${fmt(base.overall_p95_ms)} ms with ${base.concurrent_users} user and ${fmt(worst.overall_p95_ms)} ms with ${worst.concurrent_users} users, ${worst.failed_operations} failed operations at the top level. This reflects only this machine's CPU headroom, not server load.`); }
L.push(flags.length ? flags.join('\n') : '- No function reached the threshold in these runs.', '');
L.push('### Likely causes (from reading the code, not measured separately)', '',
  '- `renderReservations`, `renderPassengers`: build and insert one table row per record with no pagination (the pagination bar in `pgn()` is static text), so DOM size and render time grow with the data. The Reservations page holds about 12 DOM nodes per reservation.',
  '- `filterReservations`, `filterPassengers`: full linear scan of the array on every keystroke (`oninput`), then re-render every matching row. Many-hit searches are dominated by DOM insertion, misses by the scan only.',
  '- `cancelRes`: linear id lookup, then `navigate()` re-renders the whole reservations table.',
  '- `registerPass`: linear duplicate-ID scan, then re-renders the passengers table. `handleLogin` also scans all reservations through `renderDashboard`.',
  '- `renderBooking`: one `<option>` per registered passenger.', '');
L.push('## 7. Caveats', '',
  '- Results are from one machine and one run; timings vary with hardware and CI runner load. Compare CI numbers only with other CI runs.',
  '- Node scaling numbers exclude browser DOM/layout; the browser DOM test includes them but excludes GPU paint.',
  '- The data is synthetic (seeded), shaped like `data.js`. Real usage patterns may differ.',
  '- Because each browser tab holds its own data, no concurrency or contention bugs between users can occur or be detected by design.', '');
fs.writeFileSync(path.join(dir, 'report.md'), L.join('\n'));
console.log('wrote results/report.md');
