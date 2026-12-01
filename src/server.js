import 'dotenv/config';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runCapture, requestAbort } from './main.js';
import { parseArgs, DATA_DIR, MODULES } from './config.js';
import { MysqlSink } from './mysql-sink.js';
import yazl from 'yazl';

// The data directory IS the database: each run dir holds incidents.json,
// report.csv and screenshots. This server lists/serves them and can trigger a
// capture run in-process.

const PORT = process.env.PORT || 8080;
const OUTPUT_ROOT = path.resolve(DATA_DIR);
const WEB_ROOT = path.resolve('web');
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || 'http://localhost:8080';
const COOKIE_SECURE = PUBLIC_BASE_URL.startsWith('https');
const SESSION_TTL_MS = 24 * 3600 * 1000; // ~a workday, refreshed on activity

// ── login goes through techrisk-dashboard: it (running Entra SSO) mints a
// signed single-use link that starts a session here — one login total, no
// Entra registration on this side
const DASH_SECRET = process.env.DASHBOARD_SSO_SECRET || '';
const DASHBOARD_URL = process.env.DASHBOARD_URL || '';

// Daily incremental backup of new runs (see backupNewRuns at the bottom).
const BACKUP_DIR = process.env.BACKUP_DIR === '' ? null : process.env.BACKUP_DIR || path.join(OUTPUT_ROOT, 'backups');
const BACKUP_AT = process.env.BACKUP_DAILY_AT === '' ? null : process.env.BACKUP_DAILY_AT || '23:47';

const MIME = {
  '.html': 'text/html',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.js': 'text/javascript',
  '.css': 'text/css',
};

// Vendored CSS should be cacheable — it's the page's biggest asset.
const CACHEABLE = new Set(['.css', '.js', '.png']);

let running = false;
let lastRun = { finishedAt: null, ok: null, error: null };
let currentRun = null; // { startedAt, args, moduleList, steps: [{at, step, detail}] }

// One browser, one session — captures can only run one at a time. Requests
// that arrive mid-run queue FIFO instead of being rejected; drain() starts
// the next as each run finishes.
const queue = []; // { args, enqueuedAt }
const MAX_QUEUE = 20;

function startQueuedRun(job) {
  running = true;
  currentRun = { startedAt: new Date().toISOString(), args: job.args, steps: [] };
  broadcast('run-started', { startedAt: currentRun.startedAt, args: job.args });
  console.log(`[api] capture starting (${queue.length} queued behind): ${job.args.moduleList}`);
  runCapture(job.args, {
    onProgress: (p) => {
      currentRun?.steps.push({ at: p.at, step: p.step, detail: p.detail });
      broadcast('progress', p);
    },
  })
    .then((out) => {
      lastRun = { finishedAt: new Date().toISOString(), ok: !out.stopped, dir: out.dir };
      broadcast('run-finished', { ok: !out.stopped, stopped: !!out.stopped, dir: out.dir });
    })
    .catch((e) => {
      lastRun = { finishedAt: new Date().toISOString(), ok: false, error: e.message };
      broadcast('run-finished', { ok: false, error: e.message });
    })
    .finally(() => {
      running = false;
      currentRun = null;
      drain();
    });
}

function drain() {
  if (running || queue.length === 0) return;
  const job = queue.shift();
  try {
    startQueuedRun(job);
  } catch (e) {
    // runCapture threw synchronously (never returned a promise) — record it
    // and keep the queue flowing instead of freezing `running` forever.
    lastRun = { finishedAt: new Date().toISOString(), ok: false, error: e.message };
    broadcast('run-finished', { ok: false, error: e.message });
    drain();
  }
}

// Live updates via Server-Sent Events — the UI never needs a manual refresh.
const sseClients = new Set();
const HEARTBEAT = setInterval(() => {
  for (const res of sseClients) res.write(': ping\n\n');
}, 15000);
HEARTBEAT.unref();

function broadcast(type, data = {}) {
  const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) res.write(payload);
}

const json = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

// ── login via the TechRisk Portal — opaque server-side sessions; the cookie
// only carries the key. ponytail: sessions are in-memory — a restart logs
// everyone out (re-login is one silent bounce while the browser holds the
// portal session); move to a persisted store if that ever matters.
const sessions = new Map(); // sid → { name, email, expiresAt }
const usedLinks = new Map(); // link jti → expMs — a dashboard link signs in exactly once

const rnd = (n = 32) => crypto.randomBytes(n).toString('base64url');

// no cookie lib — one Cookie header of k=v pairs is all this app ever parses
function parseCookies(req) {
  const out = {};
  for (const pair of String(req.headers.cookie || '').split(';')) {
    const i = pair.indexOf('=');
    if (i > 0) out[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
  return out;
}

const cookieHeader = (sid) =>
  `sid=${sid}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}${COOKIE_SECURE ? '; Secure' : ''}`;

// valid session → user + sliding refresh (setHeader merges into every later
// writeHead, SSE included); missing/expired → null.
function requireSession(req, res) {
  const sid = parseCookies(req).sid;
  const s = sid && sessions.get(sid);
  if (!s) return null;
  if (s.expiresAt < Date.now()) { sessions.delete(sid); return null; }
  s.expiresAt = Date.now() + SESSION_TTL_MS;
  res.setHeader('Set-Cookie', cookieHeader(sid));
  return s;
}

function loginRedirect(req, res) {
  if (requireSession(req, res)) { res.writeHead(302, { Location: '/' }); return res.end(); } // already in
  if (!DASH_SECRET || !DASHBOARD_URL) {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('login is via the TechRisk Portal — set DASHBOARD_SSO_SECRET + DASHBOARD_URL to enable it');
  }
  // the portal's /monitor/redirect bounces guests to its login page and brings
  // them back signed in (Laravel url.intended round-trip) — one login, on the portal.
  // via=monitor tags the entry point, so logout can send the next login back here.
  res.writeHead(302, { Location: new URL('/monitor/redirect?via=monitor', DASHBOARD_URL).href });
  return res.end();
}

function logout(req, res) {
  const sid = parseCookies(req).sid;
  const entry = sid && sessions.get(sid)?.entry === 'monitor' ? 'monitor' : 'portal';
  sessions.delete(sid);
  res.setHeader('Set-Cookie', `sid=; HttpOnly; Path=/; SameSite=Lax${COOKIE_SECURE ? '; Secure' : ''}; Max-Age=0`);
  if (!DASH_SECRET || !DASHBOARD_URL) { // no portal wired up — plain page
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('Signed out of TechRisk Monitor.');
  }
  // full sign-out: also end the portal session and land on its login page —
  // otherwise the portal's still-live session would sign us right back in.
  // The exp timestamp is HMAC-signed with the shared secret so a third-party
  // page can't force-logout the user (logout CSRF). return= sends the next
  // login back to the user's entry point: monitor → its login chain again
  // (url.intended round-trip lands them on the monitor), portal → plain login.
  const exp = Math.floor(Date.now() / 1000) + 60;
  const sig = crypto.createHmac('sha256', DASH_SECRET).update(String(exp)).digest('hex');
  const back = entry === 'monitor' ? '&return=monitor' : '';
  res.writeHead(302, { Location: `${new URL('/monitor/signout', DASHBOARD_URL).href}?exp=${exp}&sig=${sig}${back}` });
  return res.end();
}

// Link-in from the dashboard: token = base64url(JSON claims) + '.' + hex HMAC.
// Claims: { name, email, jti, exp } — exp in unix seconds (60 s window is plenty
// for a redirect click). Signature checked timing-safe; jti marks it single-use.
function exchangeLogin(req, res, url) {
  if (!DASH_SECRET) {
    res.writeHead(503, { 'Content-Type': 'text/plain' });
    return res.end('dashboard link-in is not configured — set DASHBOARD_SSO_SECRET');
  }
  const token = url.searchParams.get('token') || '';
  const dot = token.lastIndexOf('.');
  const body = dot < 0 ? '' : token.slice(0, dot);
  const given = Buffer.from(dot < 0 ? '' : token.slice(dot + 1), 'hex');
  const expect = Buffer.from(crypto.createHmac('sha256', DASH_SECRET).update(body).digest('hex'), 'hex');
  const claims = given.length === expect.length && crypto.timingSafeEqual(given, expect)
    ? (() => { try { return JSON.parse(Buffer.from(body, 'base64url').toString('utf-8')); } catch { return null; } })()
    : null;
  if (!claims || typeof claims.exp !== 'number' || claims.exp < Date.now() / 1000) {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    return res.end('link invalid or expired — open TechRisk Monitor from the TechRisk Portal again');
  }
  const jti = claims.jti || body;
  for (const [k, v] of usedLinks) if (v < Date.now()) usedLinks.delete(k);
  if (usedLinks.has(jti)) {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    return res.end('link already used — open TechRisk Monitor from the TechRisk Portal again');
  }
  usedLinks.set(jti, claims.exp * 1000);
  const sid = rnd();
  for (const [k, v] of sessions) if (v.expiresAt < Date.now()) sessions.delete(k);
  sessions.set(sid, {
    name: claims.name || claims.email || 'user',
    email: claims.email || '',
    // where the session was entered from — logout sends the next login back there
    entry: claims.via === 'monitor' ? 'monitor' : 'portal',
  });
  res.setHeader('Set-Cookie', cookieHeader(sid));
  res.writeHead(302, { Location: '/' });
  return res.end();
}

// Runs are immutable once written — cache the parsed incidents.json keyed on
// mtime so each /api/runs request doesn't re-read every retained run's
// (tableRows-embedding, large) JSON. Corrupt files are skipped, not fatal.
const runCache = new Map(); // dir → { mtimeMs, meta }
function loadRunMeta(dir) {
  const file = path.join(OUTPUT_ROOT, dir, 'incidents.json');
  let mtimeMs;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    runCache.delete(dir);
    return null; // not a run dir (no incidents.json)
  }
  const hit = runCache.get(dir);
  if (hit && hit.mtimeMs === mtimeMs) return hit.meta;
  try {
    const meta = JSON.parse(fs.readFileSync(file, 'utf-8'));
    runCache.set(dir, { mtimeMs, meta });
    return meta;
  } catch (e) {
    console.log(`[api] skipping unreadable run ${dir}: ${e.message}`);
    return null;
  }
}

function listRuns() {
  const runs = [];
  // The in-flight capture is part of the list (marked running) — refreshing
  // the page mid-capture must not make it disappear.
  if (currentRun) {
    const last = currentRun.steps.at(-1);
    runs.push({
      dir: null,
      task: currentRun.args.task,
      running: true,
      startedAt: currentRun.startedAt,
      generatedAt: currentRun.startedAt,
      progress: { step: last?.step, detail: last?.detail, at: last?.at, steps: currentRun.steps.slice(-12) },
      entries: {
        from: currentRun.args.from,
        to: currentRun.args.to,
        start: currentRun.args.start,
        end: currentRun.args.end,
        windows: currentRun.args.windowList,
        modules: currentRun.args.moduleList,
      },
      summaries: currentRun.args.moduleList.map((m) => ({ module: m, incidentLevel: 'RUNNING', averagePercentage: null, durationMinutes: null, entriesWithData: 0, entriesWithDate: 0, reason: 'in progress' })),
    });
  }
  if (fs.existsSync(OUTPUT_ROOT)) {
    for (const dir of fs.readdirSync(OUTPUT_ROOT).sort().reverse()) {
      const meta = loadRunMeta(dir);
      if (!meta) continue;
      const windows = meta.results?.map((r) => r.entry) || [];
      runs.push({
        dir,
        task: meta.task,
        generatedAt: meta.generatedAt,
        running: false,
        entries: windows.length ? {
          ...windows[0],
          modules: [...new Set(meta.results?.map((r) => r.module) || [])],
          windows: [...new Map(windows.map((w) => [`${w.from}${w.to}${w.start}${w.end}`, w])).values()],
        } : undefined, // stopped-before-first-module run: no windows to describe
        summaries: meta.summaries?.map(({ rules, ...s }) => s) || [],
      });
    }
  }
  return runs;
}

// Files of the given run dirs as [absPath, zipEntryPath] — shared by the
// /api/backup endpoint and the daily backup job. Run dirs are flat.
function runDirFiles(dirs) {
  const files = [];
  for (const dir of dirs) {
    for (const f of fs.readdirSync(path.join(OUTPUT_ROOT, dir), { withFileTypes: true })) {
      if (f.isFile()) files.push([path.join(OUTPUT_ROOT, dir, f.name), `${dir}/${f.name}`]);
    }
  }
  return files;
}

// One incremental backup: every completed run newer than the watermark gets
// zipped; the watermark advances only after the zip lands, so a failure just
// retries the same runs next schedule. Calls are serialized — the boot
// catch-up and the scheduler (or a manual trigger) racing into the same
// filename would truncate each other's zip.
let backupQueue = Promise.resolve();
export function backupNewRuns() {
  backupQueue = backupQueue.then(doBackupNewRuns).catch(() => {});
  return backupQueue;
}

async function doBackupNewRuns() {
  if (!BACKUP_DIR || !fs.existsSync(OUTPUT_ROOT)) return;
  const mark = path.join(BACKUP_DIR, '.last-backup');
  const last = fs.existsSync(mark) ? fs.readFileSync(mark, 'utf-8').trim() : '';
  const dirs = fs
    .readdirSync(OUTPUT_ROOT)
    .filter((d) => /^\w+_\d{4}-\d{2}-\d{2}T/.test(d) && (!last || d > last)
      && fs.existsSync(path.join(OUTPUT_ROOT, d, 'incidents.json')))
    .sort();
  if (!dirs.length) return;
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    // Date + time in the name: a boot catch-up and the evening schedule can
    // both fire on the same day, and a shared name would truncate the earlier
    // (larger) backup with the later incremental.
    const now = new Date().toISOString();
    const dest = path.join(BACKUP_DIR, `daily-${now.slice(0, 10)}_${now.slice(11, 19).replace(/:/g, '')}.zip`);
    await new Promise((resolve, reject) => {
      const zip = new yazl.ZipFile();
      zip.on('error', reject);
      for (const [abs, entry] of runDirFiles(dirs)) zip.addFile(abs, entry);
      const out = fs.createWriteStream(dest);
      out.on('error', reject).on('close', resolve);
      zip.outputStream.pipe(out);
      zip.end();
    });
    fs.writeFileSync(mark, dirs.at(-1));
    console.log(`[backup] ${dirs.length} run(s) → ${dest}`);
  } catch (e) {
    console.log(`[backup] failed (${e.message}) — retried at the next schedule`);
  }
}

function serveFile(res, root, relPath) {
  const file = path.resolve(root, '.' + relPath);
  if (!file.startsWith(root)) return json(res, 403, { error: 'forbidden' }); // traversal guard
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return json(res, 404, { error: 'not found' });
  const ext = path.extname(file);
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    // reports download instead of opening inline; images stay inline
    ...( ['.csv', '.json'].includes(ext) ? { 'Content-Disposition': `attachment; filename="${path.basename(file)}"` } : {}),
    ...(CACHEABLE.has(ext) ? { 'Cache-Control': 'public, max-age=86400' } : {}),
  });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const route = `${req.method} ${url.pathname}`;

  try {
    // auth routes + healthz — no session needed
    if (route === 'GET /healthz') return json(res, 200, { ok: true });
    if (route === 'GET /auth/login') return loginRedirect(req, res);
    if (route === 'GET /auth/exchange') return exchangeLogin(req, res, url);
    if (route === 'GET /auth/logout') return logout(req, res);

    // session gate: json 401 for api + screenshots, browser 302 to login otherwise
    const user = requireSession(req, res);
    if (!user) {
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/output/'))
        return json(res, 401, { error: 'unauthorized' });
      res.writeHead(302, { Location: '/auth/login' });
      return res.end();
    }
    if (route === 'GET /api/me') return json(res, 200, { name: user.name, email: user.email });

    if (route === 'GET /api/runs') return json(res, 200, listRuns());

    if (req.method === 'GET' && url.pathname.startsWith('/api/runs/')) {
      return serveFile(res, OUTPUT_ROOT, url.pathname.replace('/api/runs', '') + '/incidents.json');
    }

    // Backup: one ZIP of everything (screenshots + incidents.json + report.csv)
    // for a date range — the archival answer to pruneRuns deleting old runs.
    // Runs are picked by the UTC date embedded in the dir name; incidents.json
    // presence marks a completed run (in-flight captures and audit dirs are
    // skipped), so the ZIP holds exactly the runs /api/runs lists.
    if (route === 'GET /api/backup') {
      const from = url.searchParams.get('from') || '';
      const to = url.searchParams.get('to') || '';
      if ((from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) || (to && !/^\d{4}-\d{2}-\d{2}$/.test(to)))
        return json(res, 400, { error: 'invalid date — use YYYY-MM-DD' });
      // Snapshot before writeHead: any throw here still answers as JSON.
      const picked = [];
      if (fs.existsSync(OUTPUT_ROOT)) {
        for (const dir of fs.readdirSync(OUTPUT_ROOT).sort()) {
          const date = dir.match(/^[A-Za-z0-9_.-]+_(\d{4}-\d{2}-\d{2})T/)?.[1];
          if (!date || (from && date < from) || (to && date > to)) continue;
          if (!fs.existsSync(path.join(OUTPUT_ROOT, dir, 'incidents.json'))) continue;
          picked.push({ dir, date });
        }
      }
      if (picked.length === 0) return json(res, 404, { error: 'no runs in this date range' });
      const zip = new yazl.ZipFile();
      for (const [abs, entry] of runDirFiles(picked.map((p) => p.dir))) zip.addFile(abs, entry);
      const name = `techrisk-backup_${from || picked[0].date}_to_${to || picked.at(-1).date}.zip`;
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${name}"` });
      // A dir vanishing mid-stream (prune/delete race) kills the response —
      // the UI's retry feedback covers it; no partial archive.
      zip.on('error', () => res.destroy());
      zip.outputStream.on('error', () => res.destroy());
      zip.end();
      zip.outputStream.pipe(res);
      console.log(`[api] backup zip: ${picked.length} runs (${name})`);
      return;
    }

    if (route === 'POST /api/capture') {
      if (queue.length >= MAX_QUEUE) return json(res, 429, { error: `queue full (${MAX_QUEUE} waiting) — try again later` });
      const args = parseArgs((url.searchParams.get('args') || '').split(/\s+/).filter(Boolean));
      const startedNow = !running; // drain() below starts it immediately when idle
      queue.push({ args, enqueuedAt: new Date().toISOString() });
      console.log(`[api] capture requested: ${url.search} (queue: ${queue.length})`);
      drain();
      json(res, 202, { started: true, queued: startedNow ? 0 : queue.length });
      return;
    }

    // Stop the in-flight capture — it unwinds at the next loop boundary
    // (between modules/window attempts); completed modules stay on disk.
    if (route === 'POST /api/capture/stop') {
      if (!running) return json(res, 409, { error: 'no capture running' });
      console.log('[api] stop requested — finishing current step');
      requestAbort();
      return json(res, 202, { stopping: true });
    }

    // Delete a stored run (screenshots + CSV + JSON). Refused mid-capture: the
    // running capture writes into its own new dir, but a stop-then-delete in
    // one breath is the honest order.
    if (route.startsWith('DELETE /api/runs/')) {
      if (running) return json(res, 409, { error: 'a capture is running — stop it first' });
      const dir = decodeURIComponent(url.pathname.replace('/api/runs/', ''));
      if (!/^[A-Za-z0-9_.-]+$/.test(dir)) return json(res, 400, { error: 'invalid run dir' });
      const target = path.join(OUTPUT_ROOT, dir);
      if (!fs.existsSync(target)) return json(res, 404, { error: 'run not found' });
      fs.rmSync(target, { recursive: true, force: true });
      runCache.delete(dir);
      console.log(`[api] deleted run ${dir}`);
      return json(res, 200, { deleted: dir });
    }

    if (route === 'GET /api/modules') {
      // Single source of truth: the form chips, the Module filter, and the
      // P-levels legend all render from this — rules included, so the legend
      // can never drift from the classifier.
      return json(res, 200, Object.keys(MODULES).map((m) =>
        ({ name: m, retentionDays: MODULES[m].retentionDays ?? null, rules: MODULES[m].rules ?? null })));
    }

    if (route === 'GET /api/status') {
      return json(res, 200, {
        running,
        queueLength: queue.length,
        ...(currentRun
          ? { progress: currentRun.steps.at(-1), startedAt: currentRun.startedAt, args: currentRun.args }
          : {}),
        ...lastRun,
      });
    }

    if (route === 'GET /api/events') {
      // a connection opened before the session expired keeps streaming until it
      // drops — read-only; any page interaction 401s and the UI redirects to login
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write('retry: 5000\n\n');
      if (currentRun) {
        // late joiner: catch it up on the current run
        res.write(`event: run-started\ndata: ${JSON.stringify({ startedAt: currentRun.startedAt, args: currentRun.args })}\n\n`);
        for (const s of currentRun.steps.slice(-30)) {
          res.write(`event: progress\ndata: ${JSON.stringify(s)}\n\n`);
        }
      }
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (url.pathname.startsWith('/output/')) {
      return serveFile(res, OUTPUT_ROOT, url.pathname.replace('/output', ''));
    }

    // Static web viewer ( / or /index.html )
    return serveFile(res, WEB_ROOT, url.pathname === '/' ? '/index.html' : url.pathname);
  } catch (e) {
    return json(res, 500, { error: e.message });
  }
});

server.listen(PORT, () => console.log(`techrisk-capture UI on http://localhost:${PORT}`));

// Graceful stop (docker stop / instance reboot sends SIGTERM): close the HTTP
// server, give in-flight requests 3s, then exit. An active capture's chromium
// is a child of this process and dies with it; `init: true` in compose reaps
// anything left — no ghost browsers.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    console.log(`received ${sig} — shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}

// Retry any capture rows that couldn't reach MySQL during earlier runs.
const sink = new MysqlSink();
if (sink.enabled) sink.flushPending();

// Daily backup schedule (same pattern as the capture scheduler below):
// BACKUP_DAILY_AT=HH:MM, default 23:47. Boot catch-up makes it
// restart-proof — anything missed while down is picked up on start.
backupNewRuns();
if (BACKUP_AT) {
  const [bh, bm] = BACKUP_AT.split(':').map(Number);
  let lastFired = null;
  setInterval(() => {
    const now = new Date();
    if (lastFired === now.toISOString().slice(0, 10)) return;
    if (now.getHours() !== bh || now.getMinutes() !== bm) return;
    lastFired = now.toISOString().slice(0, 10);
    backupNewRuns();
  }, 20000);
}

// Self-contained daily schedule — no host cron needed on the server.
// CAPTURE_DAILY_AT=HH:MM (container-local time; set TZ=Asia/Jakarta),
// CAPTURE_ARGS passes CLI flags (default "--modules all").
const DAILY_AT = process.env.CAPTURE_DAILY_AT;
if (DAILY_AT) {
  const [h, m] = DAILY_AT.split(':').map(Number);
  let lastFired = null;
  console.log(`scheduler: daily capture at ${DAILY_AT} (TZ=${process.env.TZ || 'system'})`);
  setInterval(() => {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    if (running || queue.length > 0 || lastFired === today) return; // don't jump queued manual runs
    if (now.getHours() !== h || now.getMinutes() !== m) return;
    lastFired = today;
    console.log(`[scheduler] starting daily capture: ${process.env.CAPTURE_ARGS || '--modules all'}`);
    // Through the same queue as manual runs — the scheduled capture gets the
    // running card, progress log and SSE events like any other.
    queue.push({ args: parseArgs((process.env.CAPTURE_ARGS || '--modules all').split(/\s+/)), enqueuedAt: new Date().toISOString() });
    drain();
  }, 20000);
}
