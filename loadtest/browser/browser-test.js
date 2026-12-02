// SIKKA browser performance test (Playwright + headless Chromium).
// Everything here is CLIENT-SIDE: SIKKA has no backend, so "concurrent users" are separate browser
// contexts on ONE machine, each with its own private in-memory DB. There is no shared server,
// no network and no request throughput being measured.
//
// Part A  "ramp"    : N concurrent virtual users run a realistic workflow through the real UI.
// Part B  "dom"     : one user, DB grown to 1k / 10k / 100k reservations, real DOM render + layout.
//
// Timing: performance.now() inside the page, from the real click/input event until the browser has
// finished the synchronous work AND forced style + layout (reading document.body.offsetHeight).
// It excludes GPU paint/compositing, the pass/fail check, Playwright round-trips and think time.
//
// Profiles (LOADTEST_PROFILE=local|ci; defaults to ci when GITHUB_ACTIONS is set, else local):
//   local: levels 1,5,10,20 x 20s; DOM reps 5 (3 at 100k); per-op timeout 240s; overall timeout 25 min
//   ci   : levels 1,5,10   x 15s; DOM reps 3 (1 at 100k); per-op timeout  90s; overall timeout  9 min
//   The 100k test always runs; CI only uses fewer repetitions (a single sample is not a median).
// Any timeout is recorded in results/browser.json (status "timeout", `timeouts[]`) and fails the run.
//
// Env overrides: LEVELS  LEVEL_SECONDS  THINK_MS  SIZES  DOM_REPS  DOM_REPS_100K  OP_TIMEOUT_S  OVERALL_TIMEOUT_S

const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { generateDataset } = require('../lib/dataset');

const IS_CI = !!process.env.GITHUB_ACTIONS;
const PROFILE = process.env.LOADTEST_PROFILE || (IS_CI ? 'ci' : 'local');
const DEF = PROFILE === 'ci'
  ? { LEVELS: '1,5,10', LEVEL_SECONDS: 15, DOM_REPS: 3, DOM_REPS_100K: 1, OP_TIMEOUT_S: 90, OVERALL_TIMEOUT_S: 540 }
  : { LEVELS: '1,5,10,20', LEVEL_SECONDS: 20, DOM_REPS: 5, DOM_REPS_100K: 3, OP_TIMEOUT_S: 240, OVERALL_TIMEOUT_S: 1500 };
const env = (k) => process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : DEF[k];
const LEVELS = String(env('LEVELS')).split(',').map(Number);
const LEVEL_SECONDS = Number(env('LEVEL_SECONDS'));
const THINK_MS = Number(process.env.THINK_MS || 150);
const SIZES = (process.env.SIZES || '1000,10000,100000').split(',').map(Number);
const DOM_REPS = Number(env('DOM_REPS'));
const DOM_REPS_100K = Number(env('DOM_REPS_100K'));
const OP_TIMEOUT_S = Number(env('OP_TIMEOUT_S'));
const OVERALL_TIMEOUT_S = Number(env('OVERALL_TIMEOUT_S'));
const root = path.join(__dirname, '..', '..');
const outFile = path.join(__dirname, '..', 'results', 'browser.json');

const T0 = Date.now();
const log = msg => console.log(`[+${((Date.now() - T0) / 1000).toFixed(1).padStart(6)}s] ${msg}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };
const round = x => x === null ? null : +x.toFixed(2);

class TimeoutError extends Error {}
function withTimeout(promise, ms, label) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new TimeoutError(`TIMEOUT after ${ms / 1000}s: ${label}`)), ms); })]).finally(() => clearTimeout(t));
}

// ---- tiny static server for the repo root (no backend logic; just files) ----
function serve() {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0]); if (p === '/') p = '/index (2).html';
    const file = path.join(root, path.normalize(p));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, url: 'http://127.0.0.1:' + server.address().port + '/' })));
}

// Runs an action in the page and times ONLY the action. Action source is split at CHECK:
//   <action>   : dispatches the real click/input event (timed)
//   CHECK      : verifies the expected outcome AFTER the timer stops (reading innerHTML serializes the
//                whole DOM, which would otherwise inflate large-table timings)
// Timed span = event dispatch -> synchronous handler (including the app's own re-render and DOM
// insertion) -> forced style + layout (document.body.offsetHeight).
// A page.evaluate that never returns is abandoned after OP_TIMEOUT_S and reported as a TimeoutError.
async function step(page, body, arg, label) {
  return withTimeout(page.evaluate(async ({ body, arg }) => {
    const [act, check] = body.split('/*CHECK*/');
    const run = new Function('arg', 'return (async () => {' + act + '})()');
    const verify = new Function('arg', 'return (async () => {' + (check || 'return true;') + '})()');
    const t0 = performance.now();
    await run(arg);
    void document.body.offsetHeight;                // force style + layout
    const ms = performance.now() - t0;
    return { ms, ok: (await verify(arg)) !== false };
  }, { body, arg }), OP_TIMEOUT_S * 1000, label || 'operation');
}

// ---- UI actions (each clicks / types like a user; CHECK returns false if the expected outcome is missing) ----
const A = {
  login: `document.getElementById('loginUser').value='admin';document.getElementById('loginPass').value='admin123';
          document.querySelector('.login-btn').click(); /*CHECK*/ return document.getElementById('appPage').style.display==='flex';`,
  nav: `document.querySelector('.nav-link[data-page="'+arg+'"]').click(); /*CHECK*/ return document.getElementById('mainContent').innerHTML.length>0;`,
  register: `document.getElementById('pName').value='Load User';document.getElementById('pNid').value=arg;
             document.getElementById('pPhone').value='555000111';document.getElementById('pEmail').value='load@test.sa';
             document.querySelector('button[onclick="registerPass()"]').click();
             /*CHECK*/ return document.getElementById('passBody').innerHTML.indexOf(arg)!==-1;`,
  book: `document.getElementById('bPass').value=arg.pass;document.getElementById('bTrain').value=arg.train;
         document.querySelector('.bk-btn').click(); /*CHECK*/ return document.getElementById('bookConf').innerHTML.indexOf('Booking Confirmed')!==-1;`,
  cancel: `window.__n=document.querySelectorAll('#resBody .btn-cancel').length; var b=document.querySelectorAll('#resBody .btn-cancel'); if(b.length) b[b.length-1].click();
           /*CHECK*/ return window.__n>0 && document.querySelectorAll('#resBody .btn-cancel').length===window.__n-1;`,
  searchRes: `var i=document.getElementById('resSearch'); i.value=arg.term; i.dispatchEvent(new Event('input'));
              /*CHECK*/ var h=document.getElementById('resBody').innerHTML; return arg.hit ? h.indexOf('colspan')===-1 : h.indexOf('No reservations found')!==-1;`,
  searchPass: `var i=document.getElementById('passSearch'); i.value=arg.term; i.dispatchEvent(new Event('input'));
               /*CHECK*/ var h=document.getElementById('passBody').innerHTML; return arg.hit ? h.indexOf('colspan')===-1 : h.indexOf('No passengers found')!==-1;`,
};

// ---- results object, written after every level/size so a hang or timeout still leaves data behind ----
const out = {
  kind: 'client-side browser performance (Playwright/Chromium); SIKKA has no backend',
  profile: PROFILE, runner: IS_CI ? 'GitHub Actions' : 'local machine', status: 'running', started: new Date().toISOString(),
  platform: `${process.platform}/${process.arch}`, os: `${os.type()} ${os.release()}`, cpu: os.cpus()[0].model, cpus: os.cpus().length, memory_gb: +(os.totalmem() / 2 ** 30).toFixed(1),
  config: { PROFILE, LEVELS, LEVEL_SECONDS, THINK_MS, SIZES, DOM_REPS, DOM_REPS_100K, OP_TIMEOUT_S, OVERALL_TIMEOUT_S },
  browser: null, ramp: [], dom: [], timeouts: [], problems: [],
};
function save() { fs.mkdirSync(path.dirname(outFile), { recursive: true }); fs.writeFileSync(outFile, JSON.stringify(out, null, 2)); }

async function launch() {
  // BROWSER_CHANNEL=chrome uses an installed Google Chrome instead of Playwright's bundled Chromium
  const browser = await chromium.launch({ args: ['--disable-dev-shm-usage'], channel: process.env.BROWSER_CHANNEL || undefined });
  out.browser = (process.env.BROWSER_CHANNEL ? 'installed Google Chrome ' : 'Playwright Chromium ') + browser.version();
  return browser;
}
const closeQuietly = b => Promise.race([b.close().catch(() => {}), sleep(10000)]);

async function newUser(browser, url) {
  const ctx = await browser.newContext();
  await ctx.addInitScript(() => { window.confirm = () => true; window.prompt = () => null; });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/favicon/.test(m.location().url || '')) errors.push('console: ' + m.text()); });
  await page.goto(url + 'index%20(2).html');
  return { ctx, page, errors };
}

// ---------- Part A: ramp ----------
async function runLevel(browser, url, users, seconds) {
  const lat = {}, bad = {}; let ops = 0, failedOps = 0; const allErrors = []; const levelTimeouts = [];
  const rec = (name, r) => { (lat[name] = lat[name] || []).push(r.ms); ops++; if (!r.ok) { failedOps++; bad[name] = (bad[name] || 0) + 1; } };
  const end = Date.now() + seconds * 1000;
  const rampMs = seconds * 1000 * 0.25;     // users join gradually over the first quarter of the level
  const t0 = Date.now();
  const beat = setInterval(() => log(`  ... ramp ${users} users: ${ops} ops so far, ${failedOps} failed`), 5000);
  await Promise.all(Array.from({ length: users }, async (_, u) => {
    await sleep(users > 1 ? (rampMs * u) / (users - 1) : 0);
    let ctx, page, errors = [], where = 'start';
    try {
      ({ ctx, page, errors } = await withTimeout(newUser(browser, url), OP_TIMEOUT_S * 1000, `open page (user ${u})`));
      if (u === 0) log(`  user 0: login`);
      where = 'login'; rec('login', await step(page, A.login, undefined, `ramp ${users}u user ${u} login`));
      let it = 0;
      while (Date.now() < end) {
        it++;
        const nid = '9' + String(u).padStart(3, '0') + String(it).padStart(5, '0') + '0';
        const train = it % 2 ? 'TRN-003' : 'TRN-001';
        const flow = [
          ['nav dashboard', A.nav, 'dashboard'], ['nav schedules', A.nav, 'schedules'],
          ['nav passengers', A.nav, 'passengers'], ['register passenger', A.register, nid],
          ['search passengers (hit)', A.searchPass, { term: 'load', hit: true }],
          ['nav booking', A.nav, 'booking'], ['book ticket', A.book, { pass: '1', train }],
          ['nav reservations', A.nav, 'reservations'], ['cancel reservation', A.cancel],
          ['search reservations (hit)', A.searchRes, { term: 'fatima', hit: true }],
          ['search reservations (miss)', A.searchRes, { term: 'MAKKAH TO MADINAH', hit: false }],
          ['nav reports', A.nav, 'reports'],
        ];
        for (const [name, body, arg] of flow) {
          if (Date.now() >= end + 5000) break;
          where = name;
          if (u === 0 && it === 1) log(`  user 0: ${name}`);     // every operation type logged once per level
          rec(name, await step(page, body, arg, `ramp ${users}u user ${u} "${name}"`)); await sleep(THINK_MS);
        }
      }
    } catch (e) {
      if (e instanceof TimeoutError) levelTimeouts.push({ phase: 'ramp', users, user: u, operation: where, message: e.message });
      else allErrors.push(`user ${u} (${where}): ${e.message.split('\n')[0]}`);
    }
    allErrors.push(...errors);
    if (ctx) await Promise.race([ctx.close().catch(() => {}), sleep(10000)]);
  }));
  clearInterval(beat);
  const elapsed = (Date.now() - t0) / 1000;
  const per = {};
  for (const [name, a] of Object.entries(lat)) per[name] = { count: a.length, failed: bad[name] || 0, mean_ms: round(a.reduce((s, x) => s + x, 0) / a.length), p50_ms: round(pct(a, 0.5)), p95_ms: round(pct(a, 0.95)), max_ms: round(Math.max(...a)) };
  const all = Object.values(lat).flat();
  return { concurrent_users: users, duration_s: +elapsed.toFixed(1), operations: ops, failed_operations: failedOps, error_events: allErrors.length,
    timeouts: levelTimeouts, errors_sample: [...new Set(allErrors)].slice(0, 5), throughput_ops_per_s: +(ops / elapsed).toFixed(2),
    overall_mean_ms: all.length ? round(all.reduce((s, x) => s + x, 0) / all.length) : null, overall_p50_ms: round(pct(all, 0.5)), overall_p95_ms: round(pct(all, 0.95)), overall_max_ms: all.length ? round(Math.max(...all)) : null, operations_detail: per };
}

// ---------- Part B: DOM scaling (own browser per size so a wedged renderer cannot affect the next size) ----------
async function runDom(url, n) {
  const res = { records: n, status: 'running', error: null, timed_out: false, operations: {}, page_errors: [] };
  const browser = await launch();
  let ctx, page, errors = [], where = 'open page';
  try {
    ({ ctx, page, errors } = await withTimeout(newUser(browser, url), OP_TIMEOUT_S * 1000, `dom ${n}: open page`));
    where = 'login'; log(`  dom ${n}: login`); await step(page, A.login, undefined, `dom ${n} login`);
    where = 'generate+inject data'; log(`  dom ${n}: generating and injecting ${n} reservations`);
    const tg = Date.now();
    await withTimeout(page.evaluate(({ src, n }) => {
      const d = new Function('return ' + src)()(n, 7);
      DB.reservations = d.reservations; DB.passengers = d.passengers; DB.nextRes = n + 2000; DB.nextPass = d.passengers.length + 1;
      DB.schedules.forEach(s => { s.seats = 1e9; s.booked = 0; s.status = 'ACTIVE'; });
    }, { src: generateDataset.toString(), n }), OP_TIMEOUT_S * 1000, `dom ${n}: inject data`);
    res.inject_ms = Date.now() - tg;
    const reps = n >= 100000 ? Math.min(DOM_REPS_100K, DOM_REPS) : DOM_REPS;
    res.reps = reps;
    const ops = [
      ['nav reservations (render all rows)', A.nav, 'reservations'],
      ['search reservations (hit)', A.searchRes, { term: 'fatima', hit: true }],
      ['search reservations (miss)', A.searchRes, { term: 'MAKKAH TO MADINAH', hit: false }],
      ['nav passengers (render all rows)', A.nav, 'passengers'],
      ['search passengers (hit)', A.searchPass, { term: 'ahmad', hit: true }],
      ['nav booking (passenger dropdown)', A.nav, 'booking'],
      ['book ticket', A.book, { pass: '1', train: 'TRN-001' }],
      ['nav reports', A.nav, 'reports'],
      ['nav dashboard', A.nav, 'dashboard'],
    ];
    for (const [name, body, arg] of ops) {
      where = name + ' (setup)';
      if (name.startsWith('search reservations')) await step(page, A.nav, 'reservations', `dom ${n} "${name}" setup`);
      if (name.startsWith('search passengers')) await step(page, A.nav, 'passengers', `dom ${n} "${name}" setup`);
      if (name === 'book ticket') await step(page, A.nav, 'booking', `dom ${n} "${name}" setup`);
      const s = [], okAll = [];
      for (let i = 0; i < reps; i++) {
        where = name;
        if (name.startsWith('search reservations')) await page.evaluate(() => { document.getElementById('resSearch').value = ''; });
        log(`  dom ${n}: START "${name}" rep ${i + 1}/${reps}`);
        const r = await step(page, body, arg, `dom ${n} "${name}" rep ${i + 1}`); s.push(r.ms); okAll.push(r.ok);
        log(`  dom ${n}: DONE  "${name}" rep ${i + 1}/${reps}: ${round(r.ms)} ms${r.ok ? '' : ' (UNEXPECTED UI OUTCOME)'}`);
      }
      res.operations[name] = { reps, median_ms: round(pct(s, 0.5)), min_ms: round(Math.min(...s)), max_ms: round(Math.max(...s)), all_ok: okAll.every(Boolean) };
      if (name.startsWith('nav reservations')) res.dom_nodes_reservations_page = await page.evaluate(() => document.querySelectorAll('*').length);
    }
    res.js_heap_mb = await page.evaluate(() => performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null);
    res.status = 'complete';
  } catch (e) {
    if (e instanceof TimeoutError) { res.timed_out = true; res.status = 'timeout'; res.error = e.message + ` (during: ${where})`; out.timeouts.push({ phase: 'dom', records: n, operation: where, message: e.message }); }
    else { res.status = 'error'; res.error = `${where}: ${e.message.split('\n')[0]}`; }
    log(`  dom ${n}: ${res.status.toUpperCase()} - ${res.error}`);
  }
  res.page_errors = [...new Set(errors)].slice(0, 5);
  await closeQuietly(browser);
  return res;
}

function finish(code) { save(); process.exit(code); }

(async () => {
  // overall watchdog: write whatever was measured, mark the run as timed out, and fail
  setTimeout(() => {
    out.status = 'timeout';
    out.timeouts.push({ phase: 'overall', message: `TIMEOUT: overall limit of ${OVERALL_TIMEOUT_S}s reached before the test finished` });
    log(`OVERALL TIMEOUT (${OVERALL_TIMEOUT_S}s): saving partial results and exiting with failure`);
    finish(1);
  }, OVERALL_TIMEOUT_S * 1000);

  log(`profile=${PROFILE} runner=${out.runner} levels=${LEVELS} level_s=${LEVEL_SECONDS} sizes=${SIZES} reps=${DOM_REPS}/${DOM_REPS_100K}@100k op_timeout=${OP_TIMEOUT_S}s overall=${OVERALL_TIMEOUT_S}s`);
  const { server, url } = await serve();
  const browser = await launch(); save();
  for (const users of LEVELS) {
    log(`RAMP level: ${users} concurrent user(s) for ${LEVEL_SECONDS}s`);
    const r = await runLevel(browser, url, users, LEVEL_SECONDS); out.ramp.push(r); out.timeouts.push(...r.timeouts); save();
    log(`  level done: ops ${r.operations}, failed ${r.failed_operations}, ${r.throughput_ops_per_s} ops/s, mean ${r.overall_mean_ms} ms, p95 ${r.overall_p95_ms} ms, errors ${r.error_events}, timeouts ${r.timeouts.length}`);
  }
  await closeQuietly(browser);
  for (const n of SIZES) { log(`DOM scaling: ${n} reservations`); out.dom.push(await runDom(url, n)); save(); }
  server.close();

  // pass/fail gate: every UI outcome as expected, no page errors, no timeouts, every size completed
  out.problems = [
    ...out.ramp.filter(r => r.failed_operations || r.error_events || r.timeouts.length).map(r => `ramp ${r.concurrent_users} users: ${r.failed_operations} failed ops, ${r.error_events} page errors, ${r.timeouts.length} timeouts`),
    ...out.dom.filter(d => d.status !== 'complete' || d.page_errors.length || Object.values(d.operations).some(o => !o.all_ok)).map(d => `dom ${d.records}: ${d.status}${d.error ? ' - ' + d.error : ''}`),
  ];
  out.status = out.timeouts.length ? 'timeout' : out.problems.length ? 'failed' : 'passed';
  save();
  if (out.status !== 'passed') { console.error(`browser test ${out.status.toUpperCase()}:\n` + out.problems.join('\n')); log('wrote results/browser.json'); finish(1); }
  log('browser test PASSED (all UI outcomes as expected, no page errors, no timeouts); wrote results/browser.json');
  finish(0);
})().catch(e => { console.error(e); out.status = 'error'; out.problems.push('unhandled: ' + e.message); finish(1); });
