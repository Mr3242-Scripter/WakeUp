'use strict';

// Smoke test: boots the server with fake configuration only and checks the
// public surface. No real service, URL, or password is involved; fake
// targets use the reserved .invalid TLD and are never expected to answer.

const { spawn } = require('node:child_process');
const assert = require('node:assert');

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.includes('WAKEUP') ||
      key.startsWith('SERVICE_')
    ) {
      delete env[key];
    }
  }
  return { ...env, ...extra };
}

async function boot(extraEnv, attempt = 0) {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js'], {
    env: cleanEnv({ PORT: String(port), ...extraEnv }),
    stdio: 'pipe',
  });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (child.exitCode !== null) {
      // A random-port collision is retried on a fresh port, not a failure.
      if (attempt < 5 && /EADDRINUSE/.test(output)) return boot(extraEnv, attempt + 1);
      throw new Error(`server exited early:\n${output}`);
    }
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.status === 200) break;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error(`server did not start:\n${output}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  return { child, base, output: () => output };
}

async function stop(child, signal = 'SIGTERM') {
  if (child.exitCode !== null) return;
  child.kill(signal);
  await Promise.race([
    new Promise((r) => child.once('exit', r)),
    new Promise((r) => setTimeout(r, 12_000)),
  ]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function main() {
  // 1. Unconfigured: liveness is up, detailed status is honestly degraded.
  {
    const { child, base } = await boot({});
    try {
      const live = await fetch(`${base}/healthz`);
      assert.strictEqual(live.status, 200);
      assert.deepStrictEqual(await live.json(), {
        ok: true,
        service: 'WakeUp',
        status: 'up',
      });
      assert.strictEqual(live.headers.get('cache-control'), 'no-store');
      assert.strictEqual(live.headers.get('x-content-type-options'), 'nosniff');
      assert.ok(live.headers.get('strict-transport-security'));

      // The keep-alive alias is liveness too: never a target-driven 503.
      const alias = await fetch(`${base}/WakeUp`);
      assert.strictEqual(alias.status, 200);
      assert.strictEqual((await alias.json()).status, 'up');

      const status = await fetch(`${base}/status`);
      assert.strictEqual(status.status, 503);
      const statusBody = await status.json();
      assert.strictEqual(statusBody.ok, false);
      assert.strictEqual(statusBody.status, 'disabled');
      assert.strictEqual(statusBody.enabled, false);
      assert.strictEqual(statusBody.targets.configured, 0);

      // Query strings must not break routing.
      assert.strictEqual((await fetch(`${base}/healthz?probe=1`)).status, 200);
      assert.strictEqual((await fetch(`${base}/status?probe=1`)).status, 503);

      // Homepage is coarse: no per-service detail, no error messages.
      const home = await fetch(`${base}/`);
      assert.strictEqual(home.status, 200);
      const homeBody = await home.text();
      assert.match(homeBody, /WakeUp/);
      assert.match(homeBody, /disabled/);
      assert.doesNotMatch(homeBody, /Service 1|Service 2|error|next ping/i);

      // Strict routing and methods.
      assert.strictEqual((await fetch(`${base}/nope`)).status, 404);
      assert.strictEqual((await fetch(`${base}/healthz/`)).status, 404);
      assert.strictEqual((await fetch(`${base}/status`, { method: 'POST' })).status, 405);
      const headLive = await fetch(`${base}/healthz`, { method: 'HEAD' });
      assert.strictEqual(headLive.status, 200);
      assert.strictEqual(await headLive.text(), '');
      const headStatus = await fetch(`${base}/status`, { method: 'HEAD' });
      assert.strictEqual(headStatus.status, 503);
      assert.strictEqual(await headStatus.text(), '');
    } finally {
      await stop(child);
    }
  }

  // 2. Invalid or blank generic values fail closed: nothing is
  // configured, nothing secret or target-like is logged or exposed.
  {
    const { child, base, output } = await boot({
      WAKEUP_ENABLED: 'true',
      SERVICE_1_WAKEUP_URL: 'http://service-one.invalid/WakeUp',
      SERVICE_2_WAKEUP_URL: '   ',
      WAKEUP_PASSWORD: 'fake-test-password',
    });
    try {
      assert.strictEqual((await fetch(`${base}/healthz`)).status, 200);
      const status = await fetch(`${base}/status`);
      assert.strictEqual(status.status, 503);
      const body = await status.json();
      assert.strictEqual(body.targets.configured, 0);
      assert.doesNotMatch(JSON.stringify(body), /invalid|fake-test-password/);
      await new Promise((r) => setTimeout(r, 200));
      const logs = output();
      assert.match(logs, /Service 1 URL source=generic \(not-https\)/);
      assert.match(logs, /Service 2 URL source=generic \(blank\)/);
      assert.doesNotMatch(logs, /service-one|fake-test-password/);
    } finally {
      await stop(child);
    }
  }

  // 3. Both generic slots configured: counted as configured even though
  // the fake targets cannot answer, and SIGTERM shuts down gracefully
  // (exit code 0) with a ping cycle in flight.
  {
    const { child, base, output } = await boot({
      WAKEUP_ENABLED: 'true',
      SERVICE_1_WAKEUP_URL: 'https://service-one.invalid/WakeUp',
      SERVICE_2_WAKEUP_URL: 'https://service-two.invalid/WakeUp',
      WAKEUP_PASSWORD: 'fake-test-password',
    });
    try {
      assert.strictEqual((await fetch(`${base}/healthz`)).status, 200);
      const status = await fetch(`${base}/status`);
      assert.strictEqual(status.status, 503); // fake targets cannot succeed
      const body = await status.json();
      assert.strictEqual(body.targets.configured, 2);
      await new Promise((r) => setTimeout(r, 200));
      assert.doesNotMatch(output(), /service-one|service-two|fake-test-password/);
    } finally {
      await stop(child);
      assert.strictEqual(child.exitCode, 0);
    }
  }

  // 4. The same URL in both slots is refused as a complete
  // configuration: only one copy is counted/pinged and status degrades.
  {
    const { child, base, output } = await boot({
      WAKEUP_ENABLED: 'true',
      SERVICE_1_WAKEUP_URL: 'https://service-one.invalid/WakeUp',
      SERVICE_2_WAKEUP_URL: 'https://service-one.invalid/WakeUp',
      WAKEUP_PASSWORD: 'fake-test-password',
    });
    try {
      const status = await fetch(`${base}/status`);
      assert.strictEqual(status.status, 503);
      const body = await status.json();
      assert.strictEqual(body.targets.configured, 1);
      await new Promise((r) => setTimeout(r, 200));
      assert.match(output(), /same target URL/);
    } finally {
      await stop(child);
    }
  }

  console.log('smoke test passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
