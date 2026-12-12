import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createAppsScriptEnv } from './fake-apps-script.mjs';
import { defaultSheets } from './integration-harness.mjs';

const codeSource = readFileSync(new URL('../apps-script/Code.gs', import.meta.url), 'utf8');

// createAppsScriptEnv already evaluates every apps-script/*.gs file; the runner
// only exists for ad-hoc overrides in a test.
const plain = (value) => JSON.parse(JSON.stringify(value));

function setup() {
  const env = createAppsScriptEnv({ sheets: defaultSheets(), props: {} });
  env.run = (source) => vm.runInContext(source, env.context);
  return env;
}

test('sanitizeLogEvent_ keeps only whitelisted fields', () => {
  const env = setup();
  assert.deepEqual(
    plain(env.context.sanitizeLogEvent_({
      evt: 'api', action: 'family', ms: 12, recordId: 'private', jid: 'private', secret: 'private',
    })),
    { evt: 'api', action: 'family', ms: 12 },
  );
  assert.deepEqual(plain(env.context.sanitizeLogEvent_(undefined)), {});
  assert.deepEqual(plain(env.context.sanitizeLogEvent_(null)), {});
});

test('sanitizeLogEvent_ keeps every planned timing and counter field', () => {
  const env = setup();
  const event = {
    evt: 'api', action: 'sync', ms: 1, lockWaitMs: 2, lockHoldMs: 3, ok: false,
    errorClass: 'error', records: 4, bytes: 5, cacheHit: true, driveMs: 6,
    imageBytes: 7, pending: 8, sent: 9, waStatus: 'connected', at: '2026-12-12T00:00:00.000Z',
  };
  assert.deepEqual(plain(env.context.sanitizeLogEvent_(event)), event);
});

test('errorClass_ maps known failure shapes', () => {
  const env = setup();
  assert.equal(env.context.errorClass_(new Error('lock timeout')), 'lock_timeout');
  assert.equal(env.context.errorClass_(new Error('Invalid car')), 'validation');
  assert.equal(env.context.errorClass_(new Error('Unknown action')), 'validation');
  assert.equal(env.context.errorClass_(new Error('Missing body')), 'validation');
  assert.equal(env.context.errorClass_(new Error('boom')), 'error');
  assert.equal(env.context.errorClass_('plain string'), 'error');
  assert.equal(env.context.errorClass_(undefined), 'error');
});

test('errorClass_ matches only lock wait and acquire failures', () => {
  const env = setup();
  for (const message of [
    'lock timeout',
    'Lock timeout: another process is running',
    'Could not acquire lock',
    'Failed to acquire lock',
    'waitLock timed out',
  ]) {
    assert.equal(env.context.errorClass_(new Error(message)), 'lock_timeout', message);
  }
  for (const message of ['request blocked by another client', 'clock skew detected', 'blocked']) {
    assert.notEqual(env.context.errorClass_(new Error(message)), 'lock_timeout', message);
  }
});

test('logEvent_ writes one sanitized JSON line', () => {
  const env = setup();
  const lines = [];
  env.context.console = { log: (line) => lines.push(line), warn() {}, error() {} };
  env.context.logEvent_({ evt: 'api', action: 'owner', ms: 9, recordId: 'rec-private' });
  assert.deepEqual(lines, ['{"evt":"api","action":"owner","ms":9}']);
});

test('logEvent_ never throws on unserializable input', () => {
  const env = setup();
  const lines = [];
  env.context.console = { log: (line) => lines.push(line), warn() {}, error() {} };
  const circular = {};
  circular.self = circular;
  assert.doesNotThrow(() => env.context.logEvent_({ evt: circular }));
  assert.deepEqual(lines, []);
  assert.doesNotThrow(() => env.context.logEvent_(undefined));
});

// API instrumentation: one evt:"api" event per request. logEvent_ is replaced
// with a collector so the test inspects the event object before sanitizing.
function instrumented(options = {}) {
  const env = createAppsScriptEnv({
    sheets: options.sheets || defaultSheets(),
    props: options.props || { SHEET_ID: 'fake-sheet' },
    fetch: options.fetch,
  });
  env.context.ContentService.MimeType = { JSON: 'application/json' };
  env.run = (source) => vm.runInContext(source, env.context);
  env.run(codeSource);
  const captured = [];
  env.context.logEvent_ = (event) => captured.push(event);
  return { env, captured };
}

function assertWhitelisted(env, event) {
  const keys = Object.keys(event).filter((key) => event[key] !== undefined);
  for (const key of keys) {
    assert.ok(env.context.LOG_KEYS_.includes(key), `unexpected log key: ${key}`);
  }
}

const send = (env, body) => JSON.parse(env.call('doPost', {
  postData: { contents: JSON.stringify(body) },
}).getContent());

test('doGet emits one api timing event without identifiers', () => {
  const { env, captured } = instrumented();
  env.call('doGet', { parameter: { car: 'model3' } });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].evt, 'api');
  assert.equal(captured[0].action, 'family');
  assert.equal(typeof captured[0].ms, 'number');
  assert.equal(captured[0].ok, true);
  assert.equal(captured[0].errorClass, undefined);
  assert.equal(typeof captured[0].lockWaitMs, 'number');
  assert.equal(typeof captured[0].lockHoldMs, 'number');
  assert.equal(captured[0].lockWaitMs >= 0, true);
  assert.equal(captured[0].lockHoldMs >= 0, true);
  assertWhitelisted(env, captured[0]);
  assert.equal(Object.hasOwn(captured[0], 'recordId'), false);
  assert.equal(JSON.stringify(captured[0]).includes('model3'), false);
});

test('doGet status skips the lock and logs lockWaitMs 0', () => {
  const { env, captured } = instrumented();
  let lockCalls = 0;
  env.context.LockService = {
    getScriptLock: () => {
      lockCalls += 1;
      return { waitLock() {}, releaseLock() {} };
    },
  };
  env.call('doGet', { parameter: { status: '1' } });
  assert.equal(lockCalls, 0);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].action, 'status');
  assert.equal(captured[0].lockWaitMs, 0);
  assert.equal(captured[0].lockHoldMs, 0);
  assertWhitelisted(env, captured[0]);
});

test('doGet failure logs ok false and a validation error class', () => {
  const { env, captured } = instrumented();
  const response = JSON.parse(env.call('doGet', { parameter: {} }).getContent());
  assert.equal(response.ok, false);
  assert.match(response.error, /Missing car or owner/);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].action, 'unknown');
  assert.equal(captured[0].ok, false);
  assert.equal(captured[0].errorClass, 'validation');
});

test('doPost locked action emits one api event with lock timings', () => {
  const { env, captured } = instrumented();
  const response = send(env, { action: 'delete', id: 'missing-record' });
  assert.equal(response.ok, true);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].evt, 'api');
  assert.equal(captured[0].action, 'delete');
  assert.equal(captured[0].ok, true);
  assert.equal(typeof captured[0].ms, 'number');
  assert.equal(captured[0].lockWaitMs >= 0, true);
  assert.equal(captured[0].lockHoldMs >= 0, true);
  assertWhitelisted(env, captured[0]);
  assert.equal(JSON.stringify(captured[0]).includes('missing-record'), false);
});

test('doPost validation failure logs the action and ok false', () => {
  const { env, captured } = instrumented();
  const response = send(env, { action: 'delete' });
  assert.equal(response.ok, false);
  assert.match(response.error, /Invalid id/);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].action, 'delete');
  assert.equal(captured[0].ok, false);
  assert.equal(captured[0].errorClass, 'validation');
});

test('doPost never logs an unrecognized action value', () => {
  const { env, captured } = instrumented();
  const response = send(env, { action: 'private-value-123' });
  assert.equal(response.ok, false);
  assert.match(response.error, /Invalid action/);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].action, 'unknown');
  assert.equal(captured[0].ok, false);
  assert.equal(captured[0].errorClass, 'validation');
  assert.equal(JSON.stringify(captured[0]).includes('private-value-123'), false);
});

test('image and outbox paths emit the monitoring fields', () => {
  const source = readFileSync(new URL('../apps-script/Code.gs', import.meta.url), 'utf8');
  assert.match(source, /evt:\s*'image'/);
  assert.match(source, /action:\s*'latestImage'/);
  assert.match(source, /action:\s*'recordImage'/);
  assert.match(source, /imageBytes/);
  assert.match(source, /cacheHit/);
  assert.match(source, /evt:\s*'outbox'/);
  // The outbox event reads the row list defensively: a result shape without a
  // notifications field must not break the request.
  assert.match(source, /pending:\s*\(result\.notifications \|\| \[\]\)\.length/);
  assert.doesNotMatch(source, /pending:\s*result\.notifications\.length/);
});

// waitLock throws on the real 30-second lock timeout. The wait must still be
// measured, and the response envelope must stay the plain error body.
function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* measurable lock wait */ }
}

function throwingLock(env, delayMs = 20) {
  let releaseCalls = 0;
  env.context.LockService = {
    getScriptLock: () => ({
      waitLock() {
        sleepSync(delayMs);
        throw new Error('Lock timeout: another process is running');
      },
      releaseLock() { releaseCalls += 1; },
    }),
  };
  return () => releaseCalls;
}

function assertLockTimeout(env, captured, action) {
  assert.equal(captured.length, 1);
  assert.equal(captured[0].evt, 'api');
  assert.equal(captured[0].action, action);
  assert.equal(captured[0].ok, false);
  assert.equal(captured[0].errorClass, 'lock_timeout');
  assert.equal(captured[0].lockWaitMs > 0, true);
  assert.equal(captured[0].lockHoldMs, 0);
  assertWhitelisted(env, captured[0]);
}

test('doGet records the lock wait when waitLock throws', () => {
  const { env, captured } = instrumented();
  const releaseCalls = throwingLock(env);
  const response = JSON.parse(env.call('doGet', { parameter: { car: 'model3' } }).getContent());
  assert.equal(response.ok, false);
  assert.match(response.error, /Lock timeout/);
  // doGet names the action inside the locked section, so a lock timeout is
  // reported as "unknown"; the wait and class are still measured.
  assertLockTimeout(env, captured, 'unknown');
  assert.equal(JSON.stringify(captured[0]).includes('model3'), false);
  assert.equal(releaseCalls(), 0);
});

test('doPost locked action records the lock wait when waitLock throws', () => {
  const { env, captured } = instrumented();
  const releaseCalls = throwingLock(env);
  const response = send(env, { action: 'delete', id: 'missing-record' });
  assert.equal(response.ok, false);
  assert.match(response.error, /Lock timeout/);
  assertLockTimeout(env, captured, 'delete');
  assert.equal(JSON.stringify(captured[0]).includes('missing-record'), false);
  assert.equal(releaseCalls(), 0);
});

test('doPost snapshot records the lock wait when waitLock throws', () => {
  const { env, captured } = instrumented({ props: { RELAY_HMAC_SECRET: RELAY_SECRET } });
  const releaseCalls = throwingLock(env);
  const response = send(env, snapshotBody());
  assert.equal(response.ok, false);
  assert.match(response.error, /Lock timeout/);
  assertLockTimeout(env, captured, 'snapshot');
  assert.equal(releaseCalls(), 0);
});

test('outbox without a notifications field still returns the envelope', () => {
  const { env, captured } = instrumented({ props: { RELAY_HMAC_SECRET: RELAY_SECRET } });
  // Early-return shapes (for example a future lock-free read) may answer
  // without a row list; the monitoring line must not throw.
  env.context.outboxAction_ = () => ({ enabled: false });
  const response = send(env, { action: 'outbox' });
  assert.deepEqual(response, { ok: true, enabled: false });
  const events = captured.filter((event) => event.evt === 'outbox');
  assert.equal(events.length, 1);
  assert.equal(events[0].pending, 0);
  assert.equal(captured.filter((event) => event.evt === 'api').length, 1);
  assert.equal(captured.filter((event) => event.evt === 'api')[0].ok, true);
  assertWhitelisted(env, events[0]);
});

const RELAY_SECRET = 'observability-relay-secret';
const SNAPSHOT_BYTES = 4;

function snapshotBody(overrides = {}) {
  const body = {
    action: 'snapshot',
    id: 'snap-' + Math.floor(Date.now() / 1000),
    capturedAt: new Date().toISOString(),
    width: 1920,
    height: 1080,
    image: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
    ...overrides,
  };
  const canonical = [body.id, body.capturedAt, body.width, body.height, body.image].join('\n');
  body.signature = crypto.createHmac('sha256', RELAY_SECRET).update(canonical).digest('hex');
  return body;
}

function imageEvents(captured) {
  return captured.filter((event) => event.evt === 'image');
}

test('latestImage logs Drive cost and image size without identifiers', () => {
  const { env, captured } = instrumented({ props: { RELAY_HMAC_SECRET: RELAY_SECRET } });
  assert.equal(send(env, snapshotBody()).ok, true);
  captured.length = 0;
  const response = JSON.parse(env.call('doGet', { parameter: { latestImage: '1' } }).getContent());
  assert.equal(response.ok, true);
  const events = imageEvents(captured);
  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'latestImage');
  assert.equal(events[0].imageBytes, SNAPSHOT_BYTES);
  assert.equal(events[0].cacheHit, false);
  assert.equal(events[0].driveMs >= 0, true);
  assertWhitelisted(env, events[0]);
  assert.equal(JSON.stringify(events[0]).includes('file-'), false);
});

test('recordImage logs the cache miss and the cache hit', () => {
  const capturedAt = new Date().toISOString();
  const sheets = defaultSheets();
  sheets.Log.push([
    'rec-observability', capturedAt, '', '', 'model3', 0, 0, '', '', '', '', '',
    'live', '', '', '', '', '', '', '', '', '',
  ]);
  const { env, captured } = instrumented({
    sheets,
    props: { RELAY_HMAC_SECRET: RELAY_SECRET },
  });
  assert.equal(send(env, snapshotBody({ capturedAt })).ok, true);

  captured.length = 0;
  const miss = JSON.parse(env.call('doGet', { parameter: { recordImage: 'rec-observability' } }).getContent());
  assert.equal(miss.ok, true);
  assert.equal(miss.image.length > 0, true);
  const missEvents = imageEvents(captured);
  assert.equal(missEvents.length, 1);
  assert.equal(missEvents[0].action, 'recordImage');
  assert.equal(missEvents[0].cacheHit, false);
  assert.equal(missEvents[0].imageBytes, SNAPSHOT_BYTES);
  assert.equal(missEvents[0].driveMs >= 0, true);

  captured.length = 0;
  const hit = JSON.parse(env.call('doGet', { parameter: { recordImage: 'rec-observability' } }).getContent());
  assert.equal(hit.image, miss.image);
  const hitEvents = imageEvents(captured);
  assert.equal(hitEvents.length, 1);
  assert.equal(hitEvents[0].cacheHit, true);
  assert.equal(hitEvents[0].driveMs, 0);
  // imageBytes is raw image bytes on both paths; the cache stores base64, whose
  // character length is ~4/3 of the image size, so it must be converted back.
  assert.equal(hitEvents[0].imageBytes, SNAPSHOT_BYTES);
  assert.equal(hitEvents[0].imageBytes, Buffer.from(hit.image, 'base64').length);
  assert.equal(hitEvents[0].imageBytes, missEvents[0].imageBytes);
  assert.equal(hitEvents[0].imageBytes === hit.image.length, false);
  assertWhitelisted(env, hitEvents[0]);
});

test('base64ByteLength_ matches the decoded byte count for base64 output', () => {
  const { env } = instrumented();
  for (const size of [1, 2, 3, 4, 5, 6, 480, 1024]) {
    const encoded = Buffer.alloc(size, 0xab).toString('base64');
    assert.equal(env.context.base64ByteLength_(encoded), size, `size ${size}`);
  }
  assert.equal(env.context.base64ByteLength_(''), 0);
  assert.equal(env.context.base64ByteLength_(null), 0);
});

test('outbox logs only the pending count', () => {
  const { env, captured } = instrumented({ props: { RELAY_HMAC_SECRET: RELAY_SECRET } });
  const at = new Date().toISOString();
  const signature = crypto.createHmac('sha256', RELAY_SECRET).update('outbox\n' + at).digest('hex');
  const response = send(env, { action: 'outbox', at, signature });
  assert.equal(response.ok, true);
  assert.deepEqual(response.notifications, []);
  const events = captured.filter((event) => event.evt === 'outbox');
  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'outbox');
  assert.equal(events[0].pending, 0);
  assert.equal(JSON.stringify(events[0]).includes(at), false);
  assertWhitelisted(env, events[0]);
});

test('outbox logs nothing when the signature is rejected', () => {
  const { env, captured } = instrumented({ props: { RELAY_HMAC_SECRET: RELAY_SECRET } });
  const at = new Date().toISOString();
  const response = send(env, { action: 'outbox', at, signature: 'deadbeef' });
  assert.equal(response.ok, false);
  assert.match(response.error, /Invalid signature/);
  assert.deepEqual(captured.filter((event) => event.evt === 'outbox'), []);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].evt, 'api');
  assert.equal(captured[0].ok, false);
});

