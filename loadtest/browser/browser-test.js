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
// It excludes GPU paint/compositing.
//
// Env: LEVELS=1,5,10,20  LEVEL_SECONDS=20  THINK_MS=150  SIZES=1000,10000,100000  DOM_REPS=5

const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { generateDataset } = require('../lib/dataset');

const LEVELS = (process.env.LEVELS || '1,5,10,20').split(',').map(Number);
const LEVEL_SECONDS = Number(process.env.LEVEL_SECONDS || 20);
const THINK_MS = Number(process.env.THINK_MS || 150);
const SIZES = (process.env.SIZES || '1000,10000,100000').split(',').map(Number);
const DOM_REPS = Number(process.env.DOM_REPS || 5);
const root = path.join(__dirname, '..', '..');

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

const sleep = ms => new Promise(r => setTimeout(r, ms));
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };
const round = x => x === null ? null : +x.toFixed(2);

// Runs an action in the page and times ONLY the action. Action source is split at CHECK:
//   <action>   : dispatches the real click/input event (timed)
//   CHECK      : verifies the expected outcome AFTER the timer stops (reading innerHTML serializes the
//                whole DOM, which would otherwise inflate large-table timings)
// Timed span = event dispatch -> synchronous handler (including the app's own re-render and DOM
// insertion) -> forced style + layout (document.body.offsetHeight). Excludes GPU paint/compositing,
// Playwright round-trip and think time.
async function step(page, body, arg) {
  return page.evaluate(async ({ body, arg }) => {
    const [act, check] = body.split('/*CHECK*/');
    const run = new Function('arg', 'return (async () => {' + act + '})()');
    const verify = new Function('arg', 'return (async () => {' + (check || 'return true;') + '})()');
    const t0 = performance.now();
    await run(arg);
    void document.body.offsetHeight;                // force style + layout
    const ms = performance.now() - t0;
    return { ms, ok: (await verify(arg)) !== false };
  }, { body, arg });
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
  const lat = {}, bad = {}; let ops = 0, failedOps = 0; const allErrors = [];
  const rec = (name, r) => { (lat[name] = lat[name] || []).push(r.ms); ops++; if (!r.ok) { failedOps++; bad[name] = (bad[name] || 0) + 1; } };
  const end = Date.now() + seconds * 1000;
  const rampMs = seconds * 1000 * 0.25;     // users join gradually over the first quarter of the level
  const t0 = Date.now();
  await Promise.all(Array.from({ length: users }, async (_, u) => {
    await sleep(users > 1 ? (rampMs * u) / (users - 1) : 0);
    const { ctx, page, errors } = await newUser(browser, url);
    try {
      rec('login', await step(page, A.login));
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
          rec(name, await step(page, body, arg)); await sleep(THINK_MS);
        }
      }
    } catch (e) { allErrors.push('user ' + u + ': ' + e.message.split('\n')[0]); }
    allErrors.push(...errors);
    await ctx.close();
  }));
  const elapsed = (Date.now() - t0) / 1000;
  const per = {};
  for (const [name, a] of Object.entries(lat)) per[name] = { count: a.length, failed: bad[name] || 0, mean_ms: round(a.reduce((s, x) => s + x, 0) / a.length), p50_ms: round(pct(a, 0.5)), p95_ms: round(pct(a, 0.95)), max_ms: round(Math.max(...a)) };
  const all = Object.values(lat).flat();
  return { concurrent_users: users, duration_s: +elapsed.toFixed(1), operations: ops, failed_operations: failedOps, error_events: allErrors.length,
    errors_sample: [...new Set(allErrors)].slice(0, 5), throughput_ops_per_s: +(ops / elapsed).toFixed(2),
    overall_mean_ms: round(all.reduce((s, x) => s + x, 0) / all.length), overall_p50_ms: round(pct(all, 0.5)), overall_p95_ms: round(pct(all, 0.95)), overall_max_ms: round(Math.max(...all)), operations_detail: per };
}

// ---------- Part B: DOM scaling ----------
async function runDom(browser, url, n) {
  const { ctx, page, errors } = await newUser(browser, url);
  page.setDefaultTimeout(240000);
  const res = { records: n, error: null, operations: {} };
  try {
    await step(page, A.login);
    const tg = Date.now();
    await page.evaluate(({ src, n }) => {
      const d = new Function('return ' + src)()(n, 7);
      DB.reservations = d.reservations; DB.passengers = d.passengers; DB.nextRes = n + 2000; DB.nextPass = d.passengers.length + 1;
      DB.schedules.forEach(s => { s.seats = 1e9; s.booked = 0; s.status = 'ACTIVE'; });
    }, { src: generateDataset.toString(), n });
    res.inject_ms = Date.now() - tg;
    const reps = n >= 100000 ? Math.min(3, DOM_REPS) : DOM_REPS;
    const ops = [
      ['nav reservations (render all rows)', A.nav, 'reservations', 'resBody'],
      ['search reservations (hit)', A.searchRes, { term: 'fatima', hit: true }, null],
      ['search reservations (miss)', A.searchRes, { term: 'MAKKAH TO MADINAH', hit: false }, null],
      ['nav passengers (render all rows)', A.nav, 'passengers', null],
      ['search passengers (hit)', A.searchPass, { term: 'ahmad', hit: true }, null],
      ['nav booking (passenger dropdown)', A.nav, 'booking', null],
      ['book ticket', A.book, { pass: '1', train: 'TRN-001' }, null],
      ['nav reports', A.nav, 'reports', null],
      ['nav dashboard', A.nav, 'dashboard', null],
    ];
    for (const [name, body, arg] of ops) {
      if (name.startsWith('search reservations')) await step(page, A.nav, 'reservations');
      if (name.startsWith('search passengers')) await step(page, A.nav, 'passengers');
      if (name === 'book ticket') await step(page, A.nav, 'booking');
      const s = [], okAll = [];
      for (let i = 0; i < reps; i++) {
        if (name.startsWith('search reservations')) await page.evaluate(() => { document.getElementById('resSearch').value = ''; });
        const r = await step(page, body, arg); s.push(r.ms); okAll.push(r.ok);
      }
      res.operations[name] = { reps, median_ms: round(pct(s, 0.5)), min_ms: round(Math.min(...s)), max_ms: round(Math.max(...s)), all_ok: okAll.every(Boolean) };
      if (name.startsWith('nav reservations')) res.dom_nodes_reservations_page = await page.evaluate(() => document.querySelectorAll('*').length);
      process.stdout.write(`  ${n} | ${name}: median ${round(pct(s, 0.5))} ms\n`);
    }
    res.js_heap_mb = await page.evaluate(() => performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null);
  } catch (e) { res.error = e.message.split('\n')[0]; }
  res.page_errors = [...new Set(errors)].slice(0, 5);
  await ctx.close().catch(() => {});
  return res;
}

(async () => {
  const { server, url } = await serve();
  // BROWSER_CHANNEL=chrome uses an installed Google Chrome instead of Playwright's bundled Chromium
  const browser = await chromium.launch({ args: ['--disable-dev-shm-usage'], channel: process.env.BROWSER_CHANNEL || undefined });
  const out = { kind: 'client-side browser performance (Playwright/Chromium); SIKKA has no backend', started: new Date().toISOString(),
    browser: (process.env.BROWSER_CHANNEL ? 'installed Google Chrome ' : 'Playwright Chromium ') + browser.version(), platform: `${process.platform}/${process.arch}`, cpu: os.cpus()[0].model, cpus: os.cpus().length, memory_gb: +(os.totalmem() / 2 ** 30).toFixed(1),
    config: { LEVELS, LEVEL_SECONDS, THINK_MS, SIZES, DOM_REPS }, ramp: [], dom: [] };
  for (const users of LEVELS) {
    console.log(`ramp: ${users} concurrent user(s) for ${LEVEL_SECONDS}s ...`);
    const r = await runLevel(browser, url, users, LEVEL_SECONDS); out.ramp.push(r);
    console.log(`  ops ${r.operations}, failed ${r.failed_operations}, ${r.throughput_ops_per_s} ops/s, mean ${r.overall_mean_ms} ms, p95 ${r.overall_p95_ms} ms, errors ${r.error_events}`);
  }
  for (const n of SIZES) { console.log(`dom scaling: ${n} reservations ...`); out.dom.push(await runDom(browser, url, n)); }
  await browser.close(); server.close();
  fs.mkdirSync(path.join(__dirname, '..', 'results'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, '..', 'results', 'browser.json'), JSON.stringify(out, null, 2));
  console.log('wrote results/browser.json');
  // pass/fail gate for CI: every UI outcome as expected, no page errors, no failed DOM-scaling size
  const problems = [...out.ramp.filter(r => r.failed_operations || r.error_events).map(r => `ramp ${r.concurrent_users} users: ${r.failed_operations} failed ops, ${r.error_events} page errors`),
    ...out.dom.filter(d => d.error || d.page_errors.length || Object.values(d.operations).some(o => !o.all_ok)).map(d => `dom ${d.records}: ${d.error || 'unexpected UI outcome or page error'}`)];
  if (problems.length) { console.error('FAILED:\n' + problems.join('\n')); process.exit(1); }
  console.log('browser test PASSED (all UI outcomes as expected, no page errors)');
})().catch(e => { console.error(e); process.exit(1); });
