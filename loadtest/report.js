// Builds results/report.md from results/scaling.json and results/browser.json (real measurements only)
// and, on GitHub Actions, prints ::error / ::warning annotations with the exact failed operation,
// dataset size and reason (visible on the run page without opening logs).
// Works with missing or partial results (failed / timed-out / killed runs) and never reports a
// failed, timed-out or incomplete test as passed. Passed, failed, timed-out, skipped and not-run
// are counted separately.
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

// ---------- tally: one "test" = one ramp level, or one (DOM size x operation) ----------
const KINDS = ['passed', 'failed', 'timeout', 'skipped', 'not_run'];
const KIND_LABEL = { passed: 'Passed', failed: 'Failed', timeout: 'Timed out', skipped: 'Skipped (documented)', not_run: 'Not run' };
const tally = { ramp: {}, dom: {} };
for (const g of ['ramp', 'dom']) for (const k of KINDS) tally[g][k] = 0;
const domOps = br ? [...new Set(br.dom.flatMap(d => Object.keys(d.operations)))] : [];
if (br) {
  for (const r of br.ramp) tally.ramp[r.status === 'passed' ? 'passed' : r.status === 'timeout' ? 'timeout' : 'failed']++;
  tally.ramp.not_run += Math.max(0, br.config.LEVELS.length - br.ramp.length);
  for (const d of br.dom) for (const o of Object.values(d.operations)) tally.dom[o.status in tally.dom ? o.status : 'failed']++;
  // sizes that never started, or operations that never got a result (run was cut off)
  const allOps = domOps.length ? domOps : [];
  for (const n of br.config.SIZES) {
    const d = br.dom.find(x => x.records === n);
    const recorded = d ? Object.keys(d.operations).length : 0;
    if (allOps.length) tally.dom.not_run += allOps.length - recorded;
  }
}
const total = g => KINDS.reduce((a, k) => a + tally[g][k], 0);
const sum = k => tally.ramp[k] + tally.dom[k];

const scStatus = !sc ? 'NOT RUN (no results file)' : (sc.status || 'unknown').toUpperCase();
const brStatus = !br ? 'NOT RUN (no results file)' : (br.status === 'running' ? 'INCOMPLETE (run did not finish; killed or cut off)' : (br.status || 'unknown').toUpperCase());
const brClean = !!br && br.status === 'passed' && sum('failed') === 0 && sum('timeout') === 0 && sum('not_run') === 0;
const overallOk = !!sc && sc.status === 'passed' && brClean;
const skippedN = sum('skipped');
const headline = overallOk ? (skippedN ? `PASSED, with ${skippedN} documented skipped operation(s) (not measured in this profile)` : 'PASSED') : 'NOT PASSED';

L.push(`# SIKKA client-side performance report: ${label}`, '');
L.push(`**Overall result: ${headline}**`, '',
  table(['Test', 'Status'], [['Data-scaling test (Node, real app functions)', scStatus], ['Browser test (Playwright, real UI + DOM)', brStatus]]), '');
if (br) {
  L.push('### Browser test outcome counts', '',
    table(['Outcome', 'Ramp levels', 'DOM size x operation', 'Total'], KINDS.map(k => [KIND_LABEL[k], tally.ramp[k], tally.dom[k], tally.ramp[k] + tally.dom[k]]).concat([['**All tests**', total('ramp'), total('dom'), total('ramp') + total('dom')]])), '',
    'Timed out, failed and not-run tests are never counted as passed. "Skipped" means the profile intentionally omits the operation (reason listed below); it was not measured.', '');
}
const problems = [...((sc && sc.problems) || []).map(p => 'scaling: ' + p), ...((br && br.problems) || []).map(p => 'browser: ' + p)];
if (br && br.timeouts && br.timeouts.length) {
  L.push('### Timeouts (these tests did NOT complete and are not counted as passed)', '',
    table(['Phase', 'Detail', 'Message'], br.timeouts.map(t => [t.phase, [t.users && t.users + ' users', t.records && t.records.toLocaleString() + ' records', t.operation && `"${t.operation}"`, t.operation_timeout_s && `limit ${t.operation_timeout_s}s`].filter(Boolean).join(', ') || '-', t.message])), '');
}
if (problems.length) L.push('### Problems', '', ...problems.map(p => '- ' + p), '');
if (br && br.status === 'running') L.push('### Incomplete run', '', 'The browser test did not finish and did not record a final status (killed by a step/job timeout or crash). Partial measurements below are valid only for what was recorded.', '');

L.push(`**Results below were produced in: ${label}, profile \`${profile}\`.** Numbers from a local machine and from a CI runner are not comparable with each other; compare like with like.`, '');
if (profile === 'ci') {
  L.push((isCI ? '' : '(CI profile settings, run on a local machine.) ') + 'CI profile differences from the full local run: no 20-user ramp level (levels 1, 5, 10), 15 s per level, 3 repetitions per DOM operation, and shorter timeouts. The 1,000 and 10,000-record browser tests are the same full operation set as local. **At 100,000 records the CI profile uses a reduced operation set with 1 repetition (single samples, not medians); skipped operations are listed in section 4.** The full run is reproduced locally with `npm run all` (profile `local`).', '');
} else {
  L.push('This is the full local profile (all operations at 1k, 10k and 100k records). CI runs a reduced profile (see `loadtest/README.md`).', '');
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
    '- Timing: `performance.now()` inside the page from the real click/input event until the app\'s synchronous work and forced style+layout finish. Excludes GPU paint, the pass/fail check, setup steps, Playwright round-trips and think time.', '');
}

if (br && br.ramp.length) {
  L.push('## 3. Browser test A: concurrent users through the real UI', '',
    'Workflow per user (repeated): sign in; open Dashboard, Schedules, Passengers; register a passenger; search passengers; open Booking; book a ticket; open Reservations; cancel a reservation; search (hit and miss); open Reports.', '',
    table(['Users', 'Status', 'Duration s', 'Operations', 'Failed ops', 'Page errors', 'Timeouts', 'Ops/s', 'Mean ms', 'p50 ms', 'p95 ms', 'Max ms'],
      br.ramp.map(r => [r.concurrent_users, (r.status || 'n/a').toUpperCase(), r.duration_s, r.operations, r.failed_operations, r.error_events, (r.timeouts || []).length, r.throughput_ops_per_s, fmt(r.overall_mean_ms), fmt(r.overall_p50_ms), fmt(r.overall_p95_ms), fmt(r.overall_max_ms)])), '',
    'Latency columns pool every operation type of the workflow, so they depend on the operation mix; per-operation values are below. p95 = value at index floor(0.95 x n) of the sorted samples. Ops/s includes think time, so it is bounded by the scripted pace, not by the app. Failed ops = the expected UI outcome was missing.', '');
  const names = [...new Set(br.ramp.flatMap(r => Object.keys(r.operations_detail)))];
  L.push('### p95 latency per operation (ms)', '',
    table(['Operation', ...br.ramp.map(r => r.concurrent_users + ' users')], names.map(n => [n, ...br.ramp.map(r => fmt((r.operations_detail[n] || {}).p95_ms))])), '');
  const errs = br.ramp.flatMap(r => (r.errors_sample || []).map(e => `${r.concurrent_users} users: ${e}`));
  if (errs.length) L.push('Errors captured:', ...errs.map(e => '- ' + e), '');
} else if (br) L.push('## 3. Browser test A', '', 'No ramp results were recorded.', '');

const cell = (d, o) => {
  const r = d && d.operations[o];
  if (!r) return d ? 'NOT RUN' : 'NOT RUN';
  if (r.status === 'passed') return fmt(r.median_ms);
  if (r.status === 'failed') return 'FAILED' + (r.median_ms !== undefined ? ` (${fmt(r.median_ms)})` : '');
  return String(r.status).replace('_', ' ').toUpperCase();
};
if (br && (br.dom.length || br.config.SIZES.length)) {
  L.push('## 4. Browser test B: real DOM rendering at scale (1 user)', '',
    'DB grown to N reservations inside the page, then the real UI actions are run. Median of the repetitions in ms; where only 1 repetition ran, the value is a single sample. Cells show the status instead of a number when an operation was SKIPPED (profile omits it), TIMED OUT, FAILED, or NOT RUN (earlier failure/cut-off).', '');
  const sizes = br.config.SIZES;
  const ops = domOps.length ? domOps : [];
  const head = sizes.map(n => { const d = br.dom.find(x => x.records === n); return `${n.toLocaleString()} records (${d && d.reps ? d.reps + ' rep' + (d.reps === 1 ? '' : 's') : 'not started'}${d && d.reduced_operation_set ? ', reduced set' : ''})`; });
  L.push(table(['Operation', ...head], ops.map(o => [o, ...sizes.map(n => cell(br.dom.find(x => x.records === n), o))])), '');
  L.push(table(['Records', 'Status', 'DOM nodes on Reservations page', 'JS heap MB', 'Error'], sizes.map(n => { const d = br.dom.find(x => x.records === n); return d ? [n.toLocaleString(), String(d.status).toUpperCase(), d.dom_nodes_reservations_page ?? 'n/a', d.js_heap_mb ?? 'n/a', d.error || 'none'] : [n.toLocaleString(), 'NOT RUN', 'n/a', 'n/a', 'run ended before this size']; })), '');
  const skipped = br.dom.flatMap(d => Object.entries(d.operations).filter(([, o]) => o.status === 'skipped').map(([name, o]) => `- **${d.records.toLocaleString()} records, "${name}"**: ${o.reason}`));
  if (br.dom.some(d => d.reduced_operation_set)) L.push('**Not comparable with the local profile at 100,000 records:** in the reduced CI set the Reservations page is rendered once and reused, so `search reservations (miss)` runs directly on the freshly rendered 100k-row table and its time includes discarding that table (locally the page is re-opened first, so the miss search only replaces a small result). Compare 100k values only between runs of the same profile.', '');
  if (skipped.length) L.push('### Skipped operations (documented, not measured in this profile)', '', ...skipped, '', 'These are measured in the local profile (`npm run all`).', '');
}

if (sc && sc.results && sc.results.length) {
  L.push('## 5. Data-scaling test: real application functions (Node, no DOM)', '',
    'The real `data.js` + `app.js` run in a Node `vm` with a stubbed `document`. `DB` is grown to N reservations (and N/4 passengers). Median execution time in ms; this isolates JavaScript cost from browser rendering. Same test in local and CI.', '');
  const names = Object.keys(sc.results[0].functions);
  L.push(table(['Function', ...sc.results.map(r => r.records.toLocaleString() + ' records'), 'Growth (per 10x data)'],
    names.map(n => [n, ...sc.results.map(r => fmt((r.functions[n] || {}).median_ms)), sc.growth[n].map(g => (g.time_x === null ? 'n/a' : g.time_x + 'x')).join(', ')])), '',
    'Growth: ratio of median time per 10x more data. About 10x means linear (O(n)); about 1x means constant.', '');
  L.push(table(['Records', 'Passengers', 'Dataset build ms', 'Node heap MB'], sc.results.map(r => [r.records.toLocaleString(), r.passengers.toLocaleString(), r.dataset_build_ms, r.heap_mb])), '');
}

L.push('## 6. Identified bottlenecks', '', `Rule used: a function is flagged when its median at the largest completed size is at least ${SLOW} ms (a delay users can perceive), in either test. Growth is read from the tables above.`, '');
const flags = [];
if (sc && sc.results && sc.results.length) { const last = sc.results[sc.results.length - 1]; for (const [n, s] of Object.entries(last.functions)) if (s.median_ms >= SLOW) flags.push(`- **${n}**: ${fmt(s.median_ms)} ms at ${last.records.toLocaleString()} records (Node, JS only), growth ${sc.growth[n].map(g => g.time_x + 'x').join(', ')}`); }
if (br) {
  for (const d of br.dom) for (const [n, o] of Object.entries(d.operations)) if (o.status === 'passed' && o.median_ms >= SLOW && d === br.dom[br.dom.length - 1])
    flags.push(`- **${n}**: ${fmt(o.median_ms)} ms at ${d.records.toLocaleString()} records (browser, incl. DOM and layout${d.reps === 1 ? '; single sample' : ''})`);
  for (const d of br.dom) for (const [n, o] of Object.entries(d.operations)) if (o.status === 'timeout') flags.push(`- **${n}** at ${d.records.toLocaleString()} records **timed out** (${o.reason})`);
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

// ---------- GitHub Actions annotations (exact operation, dataset size, reason) ----------
if (process.env.GITHUB_ACTIONS || process.env.FORCE_ANNOTATIONS) {
  const esc = s => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  const errors = [], warns = [];
  if (!sc) errors.push(['SIKKA scaling test: no results', 'scaling.json missing; the data-scaling test did not produce results']);
  else if (sc.status !== 'passed') errors.push(['SIKKA scaling test ' + sc.status, (sc.problems || []).join('; ') || 'status ' + sc.status]);
  if (!br) errors.push(['SIKKA browser test: no results', 'browser.json missing; the browser test did not start or crashed before saving']);
  else {
    if (br.status === 'running') errors.push(['SIKKA browser test did not finish', 'No final status was recorded (killed by the step/job timeout or crashed). Partial results only. Passed so far: ' + sum('passed')]);
    for (const t of br.timeouts || []) errors.push([`SIKKA browser test TIMEOUT (${t.phase})`, [t.records && `dataset: ${t.records.toLocaleString()} records`, t.users && `users: ${t.users}`, t.operation && `operation: "${t.operation}"`, t.operation_timeout_s && `limit: ${t.operation_timeout_s}s`, `reason: ${t.message}`].filter(Boolean).join(' | ')]);
    for (const r of br.ramp) if (r.status === 'failed') errors.push([`SIKKA browser ramp FAILED`, `${r.concurrent_users} users | ${r.failed_operations} failed operations, ${r.error_events} page errors${r.errors_sample && r.errors_sample[0] ? ' | ' + r.errors_sample[0] : ''}`]);
    for (const d of br.dom) for (const [n, o] of Object.entries(d.operations)) {
      if (o.status === 'failed') errors.push(['SIKKA browser DOM test FAILED', `dataset: ${d.records.toLocaleString()} records | operation: "${n}" | reason: ${o.reason || 'unexpected result'}`]);
      if (o.status === 'skipped') warns.push(['SIKKA browser DOM test SKIPPED (CI profile)', `dataset: ${d.records.toLocaleString()} records | operation: "${n}" | ${o.reason}`]);
    }
  }
  if (br) for (const d of br.dom) {
    const nr = Object.entries(d.operations).filter(([, o]) => o.status === 'not_run');
    if (nr.length) errors.push(['SIKKA browser DOM test: operations NOT RUN', `dataset: ${d.records.toLocaleString()} records | ${nr.length} operation(s) did not run, counted as NOT passed: ${nr.map(([n]) => '"' + n + '"').join(', ')} | reason: ${nr[0][1].reason}`]);
  }
  for (const [title, msg] of errors.slice(0, 10)) console.log(`::error title=${esc(title)}::${esc(msg)}`);
  for (const [title, msg] of warns.slice(0, 10)) console.log(`::warning title=${esc(title)}::${esc(msg)}`);
}
