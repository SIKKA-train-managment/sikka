// SIKKA data-scaling test (client-side, no backend).
// Loads the real data.js + app.js in a Node vm (DOM stubbed), grows DB to N reservations and
// times the app's own functions. Measures JavaScript execution only: string building, array scans,
// state mutation. It does NOT include browser DOM parsing/layout (see browser/browser-test.js for that).
//
// Usage: node scaling/scaling-test.js [--sizes 1000,10000,100000] [--seed 7]

const vm = require('vm');
const fs = require('fs');
const path = require('path');
const { generateDataset } = require('../lib/dataset');

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const SIZES = opt('sizes', '1000,10000,100000').split(',').map(Number);
const SEED = Number(opt('seed', 7));
const IS_CI = !!process.env.GITHUB_ACTIONS;
const PROFILE = process.env.LOADTEST_PROFILE || (IS_CI ? 'ci' : 'local');
const T0 = Date.now();
const log = msg => console.log(`[+${((Date.now() - T0) / 1000).toFixed(1).padStart(6)}s] ${msg}`);
const root = path.join(__dirname, '..', '..');
const scripts = ['data.js', 'app.js'].map(f => new vm.Script(fs.readFileSync(path.join(root, f), 'utf8'), { filename: f }));

function createSandbox() {
  const els = {};
  const el = id => els[id] || (els[id] = { id, value: '', innerHTML: '', textContent: '', style: { display: '' }, dataset: {}, classList: { add() {}, remove() {} }, addEventListener() {} });
  const document = { getElementById: el, querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  const ctx = vm.createContext({ document, confirm: () => true, prompt: () => null, console: { log() {} } });
  for (const s of scripts) s.runInContext(ctx);
  return { ctx, el };
}

const now = () => Number(process.hrtime.bigint()) / 1e6;
function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const q = p => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { reps: s.length, min_ms: +s[0].toFixed(4), median_ms: +q(0.5).toFixed(4), p95_ms: +q(0.95).toFixed(4), max_ms: +s[s.length - 1].toFixed(4) };
}
// time(fn(i)) -> samples; fn may return a number (output size) that is recorded
function bench(reps, warm, fn) {
  let out;
  for (let i = 0; i < warm; i++) fn(-1 - i);
  const t = [];
  for (let i = 0; i < reps; i++) { const t0 = now(); out = fn(i); t.push(now() - t0); }
  const r = stats(t);
  if (typeof out === 'number') r.output_bytes = out;
  return r;
}

const results = [];
for (const n of SIZES) {
  const tb = now();
  const data = generateDataset(n, SEED);
  const { ctx, el } = createSandbox();
  ctx.DB.reservations = data.reservations;
  ctx.DB.passengers = data.passengers;
  ctx.DB.nextRes = n + 2000; ctx.DB.nextPass = data.passengers.length + 1;
  ctx.DB.schedules.forEach(s => { s.seats = 1e9; s.booked = 0; s.status = 'ACTIVE'; });   // never "full" during timing
  const buildMs = now() - tb;
  const before = { passengers: data.passengers.length, cancelled: data.reservations.filter(r => r.status === 'Cancelled').length };  // captured BEFORE timing (the app mutates these arrays)
  if (global.gc) global.gc();
  const heapMB = +(process.memoryUsage().heapUsed / 1048576).toFixed(1);

  // reps scale down for the heavy functions so the whole run stays within CI limits
  const heavy = n >= 100000 ? 7 : n >= 10000 ? 15 : 30;
  const light = 30;
  log(`size ${n}: START (dataset built in ${buildMs.toFixed(0)} ms)`);
  const f = new Proxy({}, { set(t, k, v) { t[k] = v; log(`  ${n} | ${k}: median ${v.median_ms} ms`); return true; } });

  // --- reads / renders ---
  const search = (fn, boxId, bodyId, term) => bench(heavy, 2, () => { el(boxId).value = term; ctx.resFilter = 'All'; ctx[fn](); return el(bodyId).innerHTML.length; });
  f['filterReservations (passenger name, many hits)'] = search('filterReservations', 'resSearch', 'resBody', 'fatima');
  f['filterReservations (booking id, 1 hit)'] = search('filterReservations', 'resSearch', 'resBody', '01500');
  f['filterReservations (no match)'] = search('filterReservations', 'resSearch', 'resBody', 'MAKKAH TO MADINAH');
  f['filterPassengers (name, many hits)'] = search('filterPassengers', 'passSearch', 'passBody', 'ahmad');
  f['filterPassengers (no match)'] = search('filterPassengers', 'passSearch', 'passBody', 'zzz-nobody');
  f['renderReservations (full table)'] = bench(heavy, 1, () => { ctx.resFilter = 'All'; return ctx.renderReservations().length; });
  f['renderPassengers (full table)'] = bench(heavy, 1, () => ctx.renderPassengers().length);
  f['renderReports'] = bench(heavy, 1, () => ctx.renderReports().length);
  f['renderDashboard'] = bench(light, 2, () => ctx.renderDashboard().length);

  // --- writes (each rep uses a distinct valid target) ---
  f['bookTicket'] = bench(light, 2, i => { el('bPass').value = String(1 + (Math.abs(i) % 2)); el('bTrain').value = 'TRN-001'; ctx.bookTicket(); });
  // cancel records from the END of the array = worst case for the linear id scan
  let k = ctx.DB.reservations.length;
  f['cancelRes (id near end of list)'] = bench(heavy, 1, () => { let r; do { r = ctx.DB.reservations[--k]; } while (r.status !== 'Confirmed'); ctx.cancelRes(r.id); });
  f['registerPass (duplicate-ID scan)'] = bench(heavy, 1, i => {
    el('pName').value = 'Test User'; el('pNid').value = '9' + (900000000 + Math.abs(i) + Math.floor(now() * 1000)); el('pPhone').value = '555000111'; el('pEmail').value = 'x@y.com'; ctx.registerPass();
  });
  f['handleLogin'] = bench(light, 2, () => { el('loginUser').value = 'admin'; el('loginPass').value = 'admin123'; ctx.handleLogin(); });

  // sanity: confirm the writes really took effect (guards against timing a no-op)
  const checks = { passengers_before: before.passengers, cancelled_before: before.cancelled, reservations_after: ctx.DB.reservations.length, passengers_after: ctx.DB.passengers.length,
    cancelled_total: ctx.DB.reservations.filter(r => r.status === 'Cancelled').length };
  results.push({ records: n, passengers: before.passengers, dataset_build_ms: +buildMs.toFixed(1), heap_mb: heapMB, functions: f, state_checks: checks });
  log(`size ${n}: done (heap ${heapMB} MB)`);
}

// growth factor of median time between consecutive sizes (10x data => ~10x time means linear)
const growth = {};
for (const name of Object.keys(results[0].functions)) {
  growth[name] = results.slice(1).map((r, i) => {
    const prev = results[i].functions[name].median_ms, cur = r.functions[name].median_ms;
    return { from: results[i].records, to: r.records, data_x: +(r.records / results[i].records).toFixed(1), time_x: prev > 0 ? +(cur / prev).toFixed(1) : null };
  });
}

// pass/fail gate: the write operations must really have changed state (guards against timing no-ops)
const bad = results.filter(r => !(r.state_checks.reservations_after > r.records && r.state_checks.passengers_after > r.state_checks.passengers_before && r.state_checks.cancelled_total > r.state_checks.cancelled_before));
const out = {
  kind: 'client-side data scaling (Node vm, real data.js + app.js, DOM stubbed)', profile: PROFILE, runner: IS_CI ? 'GitHub Actions' : 'local machine',
  status: bad.length ? 'failed' : 'passed', problems: bad.map(r => `size ${r.records}: writes did not take effect`), started: new Date().toISOString(),
  node: process.version, platform: `${process.platform}/${process.arch}`, os: `${require('os').type()} ${require('os').release()}`, cpu: require('os').cpus()[0].model, cpus: require('os').cpus().length, memory_gb: +(require('os').totalmem() / 2 ** 30).toFixed(1), seed: SEED, sizes: SIZES, results, growth,
};
fs.mkdirSync(path.join(__dirname, '..', 'results'), { recursive: true });
fs.writeFileSync(path.join(__dirname, '..', 'results', 'scaling.json'), JSON.stringify(out, null, 2));
for (const r of results) {
  console.log(`\n=== ${r.records} reservations / ${r.passengers} passengers ===`);
  for (const [name, s] of Object.entries(r.functions)) console.log(`${name.padEnd(48)} median ${String(s.median_ms).padStart(10)} ms   p95 ${String(s.p95_ms).padStart(10)}   max ${String(s.max_ms).padStart(10)}`);
}

if (bad.length) { console.error('FAILED: writes did not take effect for sizes ' + bad.map(r => r.records).join(', ')); process.exit(1); }
log('scaling test PASSED (all functions ran; writes verified)');
