'use strict';

// WakeUp: periodically sends an authenticated request to each configured
// service so the services do not sleep. Target URLs and passwords come
// only from environment variables; nothing sensitive is hardcoded, logged,
// or exposed by the public pages.

const http = require('node:http');

// --- Tunables -------------------------------------------------------------
const EXPECTED_TARGETS = 2;
const PING_TIMEOUT_MS = 60_000; // a cold-starting target can be slow
const RETRY_DELAY_MS = 5_000; // one short retry after a transient failure
const MIN_INTERVAL_MS = 3 * 60_000; // normal cycle: random 3-9 minutes
const MAX_INTERVAL_MS = 9 * 60_000;
const FAILURE_INTERVAL_MS = 3 * 60_000; // after a failure, retry sooner
// A completed cycle is "fresh" for a bit longer than the longest normal
// gap between cycle completions (max interval + worst-case ping time).
const FRESHNESS_MS = 13 * 60_000;
// Optional expected-response marker: bounded so a large or streaming body
// can never make a ping read unbounded data.
const MAX_EXPECTED_TEXT_LENGTH = 200;
const MAX_BODY_BYTES = 16_384;
const USER_AGENT = 'WakeUp/1.3 (authenticated keep-alive ping)';
const MAX_PASSWORD_LENGTH = 1024;

// --- On/off switch --------------------------------------------------------
// WAKEUP_ENABLED is the bidirectional switch: only an explicit
// true/1/on/yes enables pinging. Unset, false, off, 0, no, or any other
// value is OFF (safe default): no ping is sent at all. Setting it back
// to true and restarting the service resumes the normal 3-9 minute
// ping cycle with no code change.
function parseEnabled(raw) {
  if (typeof raw !== 'string') return false;
  return ['true', '1', 'on', 'yes'].includes(raw.trim().toLowerCase());
}
const wakeUpEnabled = parseEnabled(process.env.WAKEUP_ENABLED);
console.log(
  wakeUpEnabled
    ? 'WakeUp switch: ON (WAKEUP_ENABLED), pings enabled'
    : 'WakeUp switch: OFF (WAKEUP_ENABLED not true), no pings will be sent',
);

// --- Configuration --------------------------------------------------------
// Only the generic variable names below are supported. Target URLs,
// passwords, and markers come from the host environment; no value is
// hardcoded or logged.
function usablePassword(value) {
  // Edge whitespace is trimmed deterministically: HTTP header
  // normalisation would strip it in transit anyway, so the trimmed
  // value is exactly what the receiving service can ever see. (Strict
  // rejection was tried and broke the live deployment, whose configured
  // password carries edge whitespace or excess length; trimming keeps
  // the sent value unambiguous without breaking existing setups.)
  // A password that is blank after trimming, longer than
  // MAX_PASSWORD_LENGTH, or not header-safe (control characters, CR/LF,
  // characters outside Latin-1) is treated as missing. Never logged.
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > MAX_PASSWORD_LENGTH) return null;
  if (/[^\t\x20-\x7e\x80-\xff]/.test(trimmed)) return null;
  return trimmed;
}

// Validate a target URL without ever echoing it back: callers only learn a
// coarse reason code. HTTPS is mandatory so the password header is never
// sent in clear text, embedded credentials are rejected, and a query
// string is rejected so no secret can ride in the URL (header only).
function parseTargetUrl(raw) {
  if (raw === null || raw === undefined) return { url: null, reason: 'missing' };
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { url: null, reason: 'blank' };
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return { url: null, reason: 'invalid' };
  }
  if (url.protocol !== 'https:') return { url: null, reason: 'not-https' };
  if (url.username !== '' || url.password !== '') {
    return { url: null, reason: 'embedded-credentials' };
  }
  if (url.hostname === '') return { url: null, reason: 'invalid' };
  if (url.search !== '') return { url: null, reason: 'query-string' };
  url.hash = '';
  return { url, reason: null };
}

// Optional non-secret marker the target's 2xx response body must contain.
// This distinguishes the real authenticated endpoint from a catch-all 200
// (login page, SPA fallback, intermediary cache). Absent/blank means the
// ping is judged on HTTP status alone. An over-long marker is a config
// error (fail closed) rather than being silently truncated.
function parseExpectedText(raw) {
  if (raw === null || raw === undefined || raw.trim() === '') {
    return { text: null, reason: null };
  }
  // Edge whitespace (e.g. a pasted trailing newline) is trimmed: it is
  // never part of a useful marker and would otherwise mismatch forever.
  const text = raw.trim();
  if (text.length > MAX_EXPECTED_TEXT_LENGTH) {
    return { text: null, reason: 'expected-text-too-long' };
  }
  return { text, reason: null };
}

function buildTarget({ name, urlEnv, passwordEnv, expectedTextEnv }, env = process.env) {
  const rawUrl = Object.prototype.hasOwnProperty.call(env, urlEnv) ? env[urlEnv] : null;
  const parsedUrl = parseTargetUrl(rawUrl);
  // Per-service password: present (even blank/invalid) wins over the
  // shared one, so a half-finished migration to distinct passwords is
  // visible as degraded instead of silently falling back to shared.
  let password;
  let passwordSource;
  if (Object.prototype.hasOwnProperty.call(env, passwordEnv)) {
    password = usablePassword(env[passwordEnv]);
    passwordSource = 'per-service';
  } else {
    password = usablePassword(env.WAKEUP_PASSWORD);
    passwordSource = 'shared';
  }
  const expected = parseExpectedText(env[expectedTextEnv]);
  const target = {
    name,
    url: expected.reason === null ? parsedUrl.url : null,
    password,
    expectedText: expected.text,
  };
  console.log(
    `WakeUp config: ${name} URL source=${rawUrl === null ? 'absent' : 'generic'}` +
      `${parsedUrl.reason ? ` (${parsedUrl.reason})` : ''}, ` +
      `password source=${passwordSource}${password ? '' : ' (missing or unusable)'}, ` +
      `expected-text=${expected.text ? 'set' : 'not set'}` +
      `${expected.reason ? ` (${expected.reason})` : ''}`,
  );
  return target;
}

const targets = [
  buildTarget({
    name: 'Service 1',
    urlEnv: 'SERVICE_1_WAKEUP_URL',
    passwordEnv: 'SERVICE_1_PASSWORD',
    expectedTextEnv: 'SERVICE_1_EXPECTED_TEXT',
  }),
  buildTarget({
    name: 'Service 2',
    urlEnv: 'SERVICE_2_WAKEUP_URL',
    passwordEnv: 'SERVICE_2_PASSWORD',
    expectedTextEnv: 'SERVICE_2_EXPECTED_TEXT',
  }),
];

// Two slots pointing at the same URL is a copy-paste error: the other
// service would sleep while status claimed 2/2. Refuse that
// configuration as complete and ping the duplicated URL only once.
function duplicateTargetUrls(list) {
  const seen = new Set();
  const duplicates = new Set();
  for (const t of list) {
    if (!t.url) continue;
    if (seen.has(t.url.href)) duplicates.add(t.url.href);
    seen.add(t.url.href);
  }
  return duplicates;
}

const duplicateUrls = duplicateTargetUrls(targets);
if (duplicateUrls.size > 0) {
  console.error(
    'WakeUp config ERROR: both service slots point at the same target URL; ' +
      'fix the duplicated environment variable, status will report degraded',
  );
}
const configuredTargets = targets.filter(
  (t, i) =>
    t.url &&
    t.password &&
    targets.findIndex((other) => other.url && other.url.href === t.url.href) === i,
);
const configComplete =
  targets.length === EXPECTED_TARGETS &&
  configuredTargets.length === EXPECTED_TARGETS &&
  duplicateUrls.size === 0;

if (!configComplete) {
  console.log('WakeUp config: incomplete, status will report degraded');
}

// --- Ping cycle -----------------------------------------------------------
let lastCycle = null; // { startedAt, completedAt, results: [{name, ok, status, errorCode}] }
let nextPingAt = null;
let cycleRunning = null;
let timer = null;
let shuttingDown = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Reduce an error to a coarse, safe code for logs. Error messages are never
// stored or exposed: a parse error message can contain the configured URL.
function errorCode(err) {
  if (err && err.name === 'TimeoutError') return 'TIMEOUT';
  if (err && err.name === 'AbortError') return 'ABORTED';
  const code = err && err.cause && err.cause.code;
  if (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)) return code;
  return 'NETWORK_ERROR';
}

// Read at most MAX_BODY_BYTES of the response body as text. The marker
// only has to appear within that prefix; anything beyond is not read.
async function readBodyPrefix(response) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (bytes < MAX_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const kept = value.subarray(0, MAX_BODY_BYTES - bytes);
      chunks.push(kept);
      bytes += kept.byteLength;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

async function attemptPing(target) {
  try {
    const response = await fetch(target.url, {
      method: 'GET',
      headers: {
        'X-WakeUp-Password': target.password,
        'User-Agent': USER_AGENT,
      },
      // Never follow redirects: following one could forward the password
      // header to a different origin. A 3xx is recorded as a failure.
      redirect: 'manual',
      signal: AbortSignal.timeout(PING_TIMEOUT_MS),
    });
    const status = response.status;
    const statusOk = status >= 200 && status < 300;
    if (!statusOk) {
      // Release the socket promptly; the body is not needed.
      if (response.body) response.body.cancel().catch(() => {});
      return { name: target.name, ok: false, status, errorCode: `HTTP_${status}` };
    }
    if (target.expectedText) {
      // Content check on top of the status: a 2xx whose bounded body
      // prefix lacks the configured marker is a failure, not a success.
      // The body itself is never logged or exposed.
      const body = await readBodyPrefix(response);
      if (!body.includes(target.expectedText)) {
        return { name: target.name, ok: false, status, errorCode: 'CONTENT_MISMATCH' };
      }
    } else if (response.body) {
      response.body.cancel().catch(() => {});
    }
    return { name: target.name, ok: true, status, errorCode: null };
  } catch (err) {
    return { name: target.name, ok: false, status: 0, errorCode: errorCode(err) };
  }
}

async function pingTarget(target, retryDelayMs = RETRY_DELAY_MS) {
  let result = await attemptPing(target);
  // One short retry for transient failures only (network error, 5xx, or a
  // content mismatch, which a cold-starting catch-all can cause briefly).
  // Auth failures and redirects will not fix themselves within seconds.
  if (
    !result.ok &&
    (result.status === 0 || result.status >= 500 || result.errorCode === 'CONTENT_MISMATCH')
  ) {
    await sleep(retryDelayMs);
    result = await attemptPing(target);
  }
  return result;
}

async function runCycle() {
  const startedAt = new Date();
  let results = [];
  if (!wakeUpEnabled) {
    // Switch OFF: send nothing, ever, until WAKEUP_ENABLED=true + restart.
    lastCycle = { startedAt, completedAt: new Date(), results };
    console.log('WakeUp ping cycle: skipped, switch OFF');
    return lastCycle;
  }
  if (configuredTargets.length > 0) {
    // Ping in parallel so a slow target does not delay the other. A
    // partially configured deployment still pings the usable target;
    // the detailed status reports degraded until configuration is whole.
    results = await Promise.all(configuredTargets.map((t) => pingTarget(t)));
  }
  lastCycle = { startedAt, completedAt: new Date(), results };
  const summary = results
    .map((r) => `${r.name}: ${r.ok ? `ok (${r.status})` : `failed (${r.errorCode})`}`)
    .join(', ');
  if (results.some((r) => !r.ok)) {
    console.error(`WakeUp ping cycle FAILED: ${summary}`);
  } else {
    console.log(`WakeUp ping cycle: ${summary || 'skipped, no usable target configured'}`);
  }
  return lastCycle;
}

function nextDelayMs(allOk, random = Math.random) {
  // Success: random 3-9 minutes. Failure: about 3 minutes plus up to
  // 30 seconds of jitter, so retries never line up in a fixed rhythm.
  return allOk
    ? MIN_INTERVAL_MS + random() * (MAX_INTERVAL_MS - MIN_INTERVAL_MS)
    : FAILURE_INTERVAL_MS + random() * 30_000;
}

function scheduleNext() {
  if (shuttingDown || !wakeUpEnabled) return;
  const allOk =
    configComplete &&
    lastCycle !== null &&
    lastCycle.results.length === EXPECTED_TARGETS &&
    lastCycle.results.every((r) => r.ok);
  const delay = nextDelayMs(allOk);
  nextPingAt = new Date(Date.now() + delay);
  console.log(`WakeUp next ping in ${Math.round(delay / 1000)} seconds`);
  timer = setTimeout(() => {
    timer = null;
    startCycle();
  }, delay);
}

function startCycle() {
  if (shuttingDown || cycleRunning || !wakeUpEnabled) return;
  cycleRunning = runCycle()
    .catch(() => {
      // Per-target errors are already handled; this guards the scheduler
      // itself so an unexpected rejection can never stop future cycles.
      console.log('WakeUp ping cycle: unexpected error');
    })
    .finally(() => {
      cycleRunning = null;
      scheduleNext();
    });
}

// --- Health reporting -----------------------------------------------------
// Two deliberately separate signals:
// - Liveness (/healthz, and the /WakeUp alias): the process is up. Always
//   200 while the server can answer, whatever the targets are doing. This
//   is the hosting platform's health check, so a target outage can never
//   block a deployment or restart-loop this service.
// - Detailed status (/status): honest readiness. 200 only when the
//   configuration is complete, the last cycle is fresh, and every target
//   answered successfully; 503 starting/degraded otherwise. This is the
//   endpoint an external monitor should watch.
// Public output is deliberately coarse: overall status and counts only.
// Per-service statuses, exact timestamps, and error details stay in logs.
function liveness() {
  return { ok: true, service: 'WakeUp', status: 'up' };
}

function health(now = Date.now(), cycle = lastCycle, complete = configComplete, configured = configuredTargets.length, enabled = wakeUpEnabled) {
  const completedAt = cycle ? cycle.completedAt.getTime() : null;
  const fresh = completedAt !== null && now - completedAt <= FRESHNESS_MS;
  const healthy = cycle === null ? null : cycle.results.filter((r) => r.ok).length;
  const ok =
    complete &&
    fresh &&
    cycle !== null &&
    cycle.results.length === EXPECTED_TARGETS &&
    healthy === EXPECTED_TARGETS;
  return {
    ok: enabled && ok,
    enabled,
    service: 'WakeUp',
    status: !enabled ? 'disabled' : ok ? 'ok' : cycle === null ? 'starting' : 'degraded',
    targets: {
      expected: EXPECTED_TARGETS,
      configured,
      healthy,
    },
    // Clamped at 0: a clock step backwards must not publish a negative age.
    lastPingAgeMinutes:
      completedAt === null ? null : Math.max(0, Math.floor((now - completedAt) / 60_000)),
  };
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy':
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

function sendJson(res, statusCode, payload, headOnly) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(headOnly ? undefined : body);
}

function sendHome(res, headOnly) {
  const h = health();
  const age =
    h.lastPingAgeMinutes === null
      ? 'not yet'
      : h.lastPingAgeMinutes === 0
        ? 'less than a minute ago'
        : `${h.lastPingAgeMinutes} minute(s) ago`;
  const body =
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>WakeUp</title>' +
    '<style>body{font-family:system-ui;background:#111;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0}main{text-align:center;padding:1rem}</style>' +
    '</head><body>' +
    '<main><h1>WakeUp</h1>' +
     (h.enabled ? '<p>Keeping configured services awake with an authenticated ping every 3-9 minutes.</p>' : '<p>Ping switch is OFF: no pings are being sent.</p>') +
    `<p>Status: <strong>${escapeHtml(h.status)}</strong></p>` +
    `<p>Services configured: ${escapeHtml(h.targets.configured)}/${escapeHtml(h.targets.expected)}` +
    ` &middot; healthy at last ping: ${escapeHtml(h.targets.healthy === null ? 'unknown' : h.targets.healthy)}</p>` +
    `<p>Last ping: ${escapeHtml(age)}</p>` +
    '</main></body></html>';
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(headOnly ? undefined : body);
}

// --- HTTP server ----------------------------------------------------------
function parsePort(raw) {
  if (raw === undefined || raw === '') return 3000;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  return port;
}

const port = parsePort(process.env.PORT);
if (port === null) {
  console.error('WakeUp: PORT environment variable is not a valid port number');
  process.exit(1);
}

const server = http.createServer((req, res) => {
  let pathname;
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch {
    pathname = '';
  }
  const headOnly = req.method === 'HEAD';
  if (req.method !== 'GET' && !headOnly) {
    res.setHeader('Allow', 'GET, HEAD');
    return sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, false);
  }
  // Liveness for the hosting platform's health check and deployment gate:
  // 200 whenever this process can answer, independent of target health.
  // '/WakeUp' is the same liveness signal for the external keep-alive
  // caller that already uses it (the inbound request itself is the wake-up;
  // it never triggers a ping), so that caller never sees a target outage
  // reported as this service being down.
  if (pathname === '/healthz' || pathname === '/WakeUp') {
    return sendJson(res, 200, liveness(), headOnly);
  }
  // Honest detailed status for external monitoring: 503 unless the last
  // fresh cycle reached every configured target successfully.
  if (pathname === '/status') {
    const h = health();
    return sendJson(res, h.ok ? 200 : 503, h, headOnly);
  }
  if (pathname === '/') {
    return sendHome(res, headOnly);
  }
  return sendJson(res, 404, { ok: false, error: 'not_found' }, headOnly);
});
// Bound slow or idle clients explicitly instead of relying on defaults;
// legitimate traffic here is a health check, a keep-alive caller, and the
// occasional homepage view. The 100-connection ceiling is a deliberate
// compromise: it bounds slow-client resource use, while the short
// timeouts below recycle held connections quickly; a much lower ceiling
// would be easier for a third party to fill and block the health check.
server.headersTimeout = 10_000;
server.requestTimeout = 15_000;
server.keepAliveTimeout = 5_000;
server.maxConnections = 100;

// --- Lifecycle ------------------------------------------------------------
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`WakeUp received ${signal}, shutting down`);
  if (timer !== null) clearTimeout(timer);
  // Stop accepting new connections, give an in-flight ping a bounded
  // chance to finish, then exit. The hard deadline always wins.
  let exited = false;
  const exit = () => {
    if (!exited) {
      exited = true;
      process.exit(0);
    }
  };
  setTimeout(exit, 10_000);
  // Wait (bounded) for both an in-flight ping cycle and in-flight HTTP
  // requests: server.close's callback only fires once every connection
  // has finished, and idle keep-alive connections are closed at once.
  const serverClosed = new Promise((resolve) => server.close(() => resolve()));
  if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
  Promise.race([
    Promise.all([cycleRunning || Promise.resolve(), serverClosed]),
    sleep(9_000),
  ]).then(exit, exit);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

if (require.main === module) {
  server.on('error', (err) => {
    // Coarse code only, never a stack or message that could echo config.
    console.error(`WakeUp server error: ${errorCode(err)}`);
    if (!server.listening) process.exit(1);
  });
  server.listen(port, () => {
    console.log(`WakeUp site listening on ${port}`);
    startCycle();
  });
}

// Exported for the secret-free unit tests; importing this file does not
// listen or ping.
module.exports = {
  parseTargetUrl,
  parseExpectedText,
  usablePassword,
  buildTarget,
  duplicateTargetUrls,
  nextDelayMs,
  parsePort,
  attemptPing,
  pingTarget,
  liveness,
  health,
  parseEnabled,
  wakeUpEnabled,
};
