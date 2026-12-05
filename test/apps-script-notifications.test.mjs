import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppsScriptEnv } from './fake-apps-script.mjs';

const plain = (value) => JSON.parse(JSON.stringify(value));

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
