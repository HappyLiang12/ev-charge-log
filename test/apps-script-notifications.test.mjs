import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createAppsScriptEnv } from './fake-apps-script.mjs';

const plain = (value) => JSON.parse(JSON.stringify(value));
const OUTBOX_SECRET = 'test-outbox-secret';

function signedOutbox(env) {
  const at = new Date().toISOString();
  const signature = crypto.createHmac('sha256', OUTBOX_SECRET).update(`outbox\n${at}`).digest('hex');
  return plain(env.call('outboxAction_', { action: 'outbox', at, signature }));
}

function setup() {
  return createAppsScriptEnv({
    props: { SHEET_ID: 'fake-sheet' },
    sheets: { Notifications: [['id', 'eventKey', 'type', 'recordId', 'car', 'status', 'attempts']] },
  });
}

test('appendNotification_ writes and reads a pending event', () => {
  const env = setup();
  const created = env.call('appendNotification_', {
    id: 'n-1',
    eventKey: 'live-1:start',
    type: 'start',
    recordId: 'live-1',
    car: 'vigo',
    carName: 'Vigo',
    startAt: '2026-12-05T02:31:39.555Z',
    status: 'pending',
  });
  assert.equal(created.eventKey, 'live-1:start');
  assert.equal(plain(env.call('readNotifications_'))[0].status, 'pending');
});

test('appendNotification_ is idempotent by eventKey', () => {
  const env = setup();
  const event = {
    id: 'n-1', eventKey: 'live-1:start', type: 'start', recordId: 'live-1',
    car: 'vigo', carName: 'Vigo', startAt: '2026-12-05T02:31:39.555Z', status: 'pending',
  };
  env.call('appendNotification_', event);
  const second = env.call('appendNotification_', { ...event, id: 'n-2' });
  assert.equal(second.id, 'n-1');
  assert.equal(env.call('readNotifications_').length, 1);
});

test('updateNotification_ marks sent and keeps attempts', () => {
  const env = setup();
  env.call('appendNotification_', {
    id: 'n-1', eventKey: 'live-1:start', type: 'start', recordId: 'live-1',
    car: 'vigo', carName: 'Vigo', startAt: '2026-12-05T02:31:39.555Z', status: 'pending',
  });
  const updated = env.call('updateNotification_', 'n-1', {
    status: 'sent', attempts: 1, sentAt: '2026-12-05T02:32:00.000Z',
  });
  assert.equal(updated.status, 'sent');
  assert.equal(updated.attempts, 1);
});

test('appendNotification_ round-trips a JSON payload', () => {
  const env = setup();
  const payload = {
    periodStart: '2026-10-03',
    periodEnd: '2026-11-04',
    rows: [{ id: 'model3', name: 'Model 3', kWh: 0, amount: 0 }],
  };
  const created = env.call('appendNotification_', {
    id: 'n-bill',
    eventKey: 'bill:2026-10-03:2026-11-04:fp-1',
    type: 'bill',
    status: 'pending',
    payload,
  });
  assert.deepEqual(plain(created.payload), payload);
  assert.deepEqual(plain(env.call('readNotifications_'))[0].payload, payload);
});

test('readNotifications_ ignores malformed payload JSON', () => {
  const env = createAppsScriptEnv({
    props: { SHEET_ID: 'fake-sheet' },
    sheets: {
      Notifications: [
        ['id', 'eventKey', 'type', 'status', 'payload'],
        ['n-bad', 'bad:key', 'bill', 'pending', '{not-json'],
      ],
    },
  });
  const rows = plain(env.call('readNotifications_'));
  assert.equal(rows[0].payload, null);
});

test('enqueueNotification_ requeues failed rows and does not duplicate sent rows', () => {
  const env = setup();
  env.call('appendNotification_', {
    id: 'n-1',
    eventKey: 'bill:2026-10-03:2026-11-04:fp-1',
    type: 'bill',
    status: 'failed',
    attempts: 3,
    lastError: 'network',
    payload: { rows: [] },
  });
  const requeued = env.call('enqueueNotification_', {
    eventKey: 'bill:2026-10-03:2026-11-04:fp-1',
    type: 'bill',
    status: 'pending',
    payload: { rows: [{ id: 'model3', kWh: 0, amount: 0 }] },
    requeueFailed: true,
  });
  assert.equal(requeued.id, 'n-1');
  assert.equal(requeued.status, 'pending');
  assert.equal(requeued.attempts, 0);
  assert.equal(requeued.lastError, '');
  assert.deepEqual(plain(requeued.payload), { rows: [{ id: 'model3', kWh: 0, amount: 0 }] });

  env.call('updateNotification_', 'n-1', { status: 'sent', attempts: 1 });
  const sent = env.call('enqueueNotification_', {
    eventKey: 'bill:2026-10-03:2026-11-04:fp-1',
    type: 'bill',
    status: 'pending',
    payload: { rows: [] },
    requeueFailed: true,
  });
  assert.equal(sent.status, 'sent');
  assert.equal(plain(env.call('readNotifications_')).length, 1);
});

test('enqueueNotification_ requeues a skipped row with a fresh createdAt so the outbox delivers it', () => {
  const env = createAppsScriptEnv({
    props: { SHEET_ID: 'fake-sheet', RELAY_HMAC_SECRET: OUTBOX_SECRET },
    sheets: {
      Notifications: [['id', 'eventKey', 'type', 'status', 'attempts']],
      Config: [['key', 'value', 'updatedAt', 'notes'], ['waBot.enabled', 'true', '', '']],
    },
  });
  const eventKey = 'bill:2026-10-03:2026-11-04:fp-1';
  env.call('appendNotification_', {
    id: 'n-bill',
    eventKey,
    type: 'bill',
    status: 'pending',
    payload: { rows: [{ id: 'model3', kWh: 0, amount: 0 }] },
    createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
  });

  // The stale sweep turns the old pending row into skipped and withholds it.
  assert.deepEqual(signedOutbox(env).notifications, []);
  assert.equal(plain(env.call('findNotificationByEventKey_', eventKey)).status, 'skipped');

  const requeued = env.call('enqueueNotification_', {
    eventKey,
    type: 'bill',
    status: 'pending',
    payload: { rows: [{ id: 'model3', kWh: 500, amount: 100 }] },
    requeueFailed: true,
  });
  assert.equal(requeued.status, 'pending');
  assert.ok(
    Date.now() - Date.parse(requeued.createdAt) < 5000,
    `requeued createdAt should be fresh, got ${requeued.createdAt}`,
  );

  const outbox = signedOutbox(env);
  assert.deepEqual(outbox.notifications.map((row) => row.id), ['n-bill']);
  assert.deepEqual(plain(outbox.notifications[0].payload), { rows: [{ id: 'model3', kWh: 500, amount: 100 }] });
  // The delivered row must not be re-skipped by the same call's sweep.
  assert.equal(plain(env.call('findNotificationByEventKey_', eventKey)).status, 'pending');
});
