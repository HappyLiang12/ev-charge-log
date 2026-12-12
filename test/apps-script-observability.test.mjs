import test from 'node:test';
import assert from 'node:assert/strict';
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
