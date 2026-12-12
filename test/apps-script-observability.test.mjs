import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createAppsScriptEnv } from './fake-apps-script.mjs';
import { defaultSheets } from './integration-harness.mjs';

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
