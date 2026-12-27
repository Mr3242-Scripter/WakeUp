'use strict';

// Unit tests for the ping/config logic with a stubbed fetch. No real
// service, URL, or password is involved.

const assert = require('node:assert');

// Import with a clean configuration so module state is deterministic.
for (const key of Object.keys(process.env)) {
  if (key.includes('WAKEUP') || key.startsWith('SERVICE_')) delete process.env[key];
}

const {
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
} = require('../server.js');

const target = {
  name: 'Service 1',
  url: new URL('https://service-one.invalid/WakeUp'),
  password: 'fake-test-password',
  expectedText: null,
};

async function main() {
  // Target URL validation: https only, no credentials, no query string.
  assert.strictEqual(parseTargetUrl('https://a.invalid/WakeUp').reason, null);
  assert.strictEqual(parseTargetUrl('http://a.invalid/WakeUp').reason, 'not-https');
  assert.strictEqual(
    parseTargetUrl('https://user:pass@a.invalid/WakeUp').reason,
    'embedded-credentials',
  );
  assert.strictEqual(
    parseTargetUrl('https://a.invalid/WakeUp?x=1').reason,
    'query-string',
  );
  assert.strictEqual(parseTargetUrl('   ').reason, 'blank');
  assert.strictEqual(parseTargetUrl(null).reason, 'missing');
  assert.strictEqual(parseTargetUrl('not a url').reason, 'invalid');

  // Passwords must be header-safe.
  assert.strictEqual(usablePassword('  '), null);
  assert.strictEqual(usablePassword('bad\npassword'), null);
  assert.strictEqual(usablePassword('bad\u2603password'), null);
  assert.strictEqual(usablePassword('fake-test-password'), 'fake-test-password');
  // Edge whitespace is trimmed deterministically (header normalisation
  // would strip it anyway); over-long passwords are config errors.
  assert.strictEqual(usablePassword(' fake-test-password'), 'fake-test-password');
  assert.strictEqual(usablePassword('fake-test-password '), 'fake-test-password');
  assert.strictEqual(usablePassword('\tfake-test-password\n'), 'fake-test-password');
  assert.strictEqual(usablePassword('x'.repeat(1025)), null);
  assert.strictEqual(usablePassword('x'.repeat(1024)), 'x'.repeat(1024));

  // Expected-text marker bounds.
  assert.deepStrictEqual(parseExpectedText(''), { text: null, reason: null });
  assert.deepStrictEqual(parseExpectedText('awake'), { text: 'awake', reason: null });
  assert.strictEqual(parseExpectedText('x'.repeat(201)).reason, 'expected-text-too-long');
  // A pasted trailing newline is trimmed, not a permanent mismatch.
  assert.deepStrictEqual(parseExpectedText('  awake\n'), { text: 'awake', reason: null });

  // Liveness never depends on targets; detailed health does.
  assert.deepStrictEqual(liveness(), { ok: true, service: 'WakeUp', status: 'up' });
  const now = Date.now();
  const freshOk = {
    completedAt: new Date(now),
    results: [
      { name: 'Service 1', ok: true },
      { name: 'Service 2', ok: true },
    ],
  };
  assert.strictEqual(health(now, freshOk, true, 2, true).ok, true);
  assert.strictEqual(health(now, freshOk, false, 2, true).status, 'degraded');
  const stale = { ...freshOk, completedAt: new Date(now - 14 * 60_000) };
  assert.strictEqual(health(now, stale, true, 2, true).status, 'degraded');
  const partial = {
    completedAt: new Date(now),
    results: [{ name: 'Service 1', ok: true }],
  };
  assert.strictEqual(health(now, partial, true, 2, true).status, 'degraded');
  assert.strictEqual(health(now, null, true, 2, true).status, 'starting');


  // On/off switch: only explicit true/1/on/yes enables; unset or
  // anything else is OFF (safe default), disabled health is honest.
  assert.strictEqual(parseEnabled('true'), true);
  assert.strictEqual(parseEnabled(' ON '), true);
  assert.strictEqual(parseEnabled('1'), true);
  assert.strictEqual(parseEnabled('false'), false);
  assert.strictEqual(parseEnabled('off'), false);
  assert.strictEqual(parseEnabled(undefined), false);
  assert.strictEqual(parseEnabled('banana'), false);
  assert.strictEqual(health(now, freshOk, true, 2, false).status, 'disabled');
  assert.strictEqual(health(now, freshOk, true, 2, false).ok, false);
  assert.strictEqual(health(now, freshOk, true, 2, false).enabled, false);

  // buildTarget: per-service password wins over shared; a blank
  // per-service value overrides instead of falling back; an over-long
  // marker fails the slot closed.
  const slot = {
    name: 'Service 1',
    urlEnv: 'SERVICE_1_WAKEUP_URL',
    passwordEnv: 'SERVICE_1_PASSWORD',
    expectedTextEnv: 'SERVICE_1_EXPECTED_TEXT',
  };
  const baseEnv = {
    SERVICE_1_WAKEUP_URL: 'https://service-one.invalid/WakeUp',
    WAKEUP_PASSWORD: 'shared-fake-password',
  };
  assert.strictEqual(buildTarget(slot, baseEnv).password, 'shared-fake-password');
  assert.strictEqual(
    buildTarget(slot, { ...baseEnv, SERVICE_1_PASSWORD: 'own-fake-password' }).password,
    'own-fake-password',
  );
  assert.strictEqual(buildTarget(slot, { ...baseEnv, SERVICE_1_PASSWORD: '  ' }).password, null);
  assert.strictEqual(
    buildTarget(slot, { ...baseEnv, SERVICE_1_EXPECTED_TEXT: 'x'.repeat(201) }).url,
    null,
  );
  assert.strictEqual(buildTarget(slot, {}).url, null);

  // Duplicate target URLs are detected for the config refusal.
  const dupA = buildTarget(slot, baseEnv);
  const dupB = buildTarget(
    { ...slot, name: 'Service 2', urlEnv: 'SERVICE_2_WAKEUP_URL' },
    { SERVICE_2_WAKEUP_URL: 'https://service-one.invalid/WakeUp', WAKEUP_PASSWORD: 'shared-fake-password' },
  );
  assert.strictEqual(duplicateTargetUrls([dupA, dupB]).size, 1);
  assert.strictEqual(duplicateTargetUrls([dupA]).size, 0);

  // Scheduler delays and PORT parsing.
  assert.strictEqual(nextDelayMs(true, () => 0), 3 * 60_000);
  assert.strictEqual(nextDelayMs(true, () => 1), 9 * 60_000);
  assert.strictEqual(nextDelayMs(false, () => 0), 3 * 60_000);
  assert.ok(nextDelayMs(false, () => 1) > 3 * 60_000);
  assert.strictEqual(parsePort(undefined), 3000);
  assert.strictEqual(parsePort('8080'), 8080);
  assert.strictEqual(parsePort('0'), null);
  assert.strictEqual(parsePort('70000'), null);
  assert.strictEqual(parsePort('abc'), null);

  // Health: configured count is honoured and a backwards clock cannot
  // publish a negative age.
  assert.strictEqual(health(now, freshOk, true, 2, true).targets.configured, 2);
  const future = { ...freshOk, completedAt: new Date(now + 5 * 60_000) };
  assert.strictEqual(health(now, future, true, 2, true).lastPingAgeMinutes, 0);

  // Ping behaviour with stubbed fetch.
  const calls = [];
  let responder = () => new Response('awake', { status: 200 });
  global.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return responder();
  };

  // Status-only success; password in header, redirects never followed.
  let result = await attemptPing(target);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(calls[0].options.headers['X-WakeUp-Password'], 'fake-test-password');
  assert.strictEqual(calls[0].options.redirect, 'manual');
  assert.doesNotMatch(calls[0].url, /fake-test-password/);

  // Content check: marker present passes, catch-all 200 without it fails.
  const marked = { ...target, expectedText: 'awake' };
  assert.strictEqual((await attemptPing(marked)).ok, true);
  responder = () => new Response('<html>login</html>', { status: 200 });
  result = await attemptPing(marked);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.errorCode, 'CONTENT_MISMATCH');

  // Marker beyond the bounded body prefix does not count.
  responder = () => new Response('x'.repeat(20_000) + 'awake', { status: 200 });
  result = await attemptPing(marked);
  assert.strictEqual(result.errorCode, 'CONTENT_MISMATCH');

  // Redirect is a failure and is not retried.
  calls.length = 0;
  responder = () =>
    new Response(null, { status: 302, headers: { Location: 'https://elsewhere.invalid/' } });
  result = await pingTarget(target, 1);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.errorCode, 'HTTP_302');
  assert.strictEqual(calls.length, 1);

  // Transient 5xx and content mismatch get exactly one retry.
  calls.length = 0;
  let attempt = 0;
  responder = () => (++attempt === 1 ? new Response('err', { status: 500 }) : new Response('awake', { status: 200 }));
  result = await pingTarget(target, 1);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(calls.length, 2);

  calls.length = 0;
  attempt = 0;
  responder = () =>
    ++attempt === 1 ? new Response('login', { status: 200 }) : new Response('awake', { status: 200 });
  result = await pingTarget(marked, 1);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(calls.length, 2);

  // Network error gets exactly one retry.
  calls.length = 0;
  attempt = 0;
  responder = () => {
    if (++attempt === 1) throw new TypeError('fetch failed');
    return new Response('awake', { status: 200 });
  };
  result = await pingTarget(target, 1);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(calls.length, 2);

  // Auth failure is not retried.
  calls.length = 0;
  responder = () => new Response('no', { status: 401 });
  result = await pingTarget(target, 1);
  assert.strictEqual(result.errorCode, 'HTTP_401');
  assert.strictEqual(calls.length, 1);

  console.log('unit test passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
