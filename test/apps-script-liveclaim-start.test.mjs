import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppsScriptEnv } from './fake-apps-script.mjs';

const plain = (value) => JSON.parse(JSON.stringify(value));

const CARS_HEADER = ['id', 'name', 'active', 'createdAt'];

function liveRecord(overrides = {}) {
  return {
    id: 'live-1',
    car: 'ix3',
    startAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    kWh: null,
    teslaKey: '',
    source: 'live',
    ...overrides,
  };
}

function setup(sheets = {}) {
  return createAppsScriptEnv({
    props: { SHEET_ID: 'fake-sheet' },
    sheets: {
      Cars: [CARS_HEADER, ['ix3', 'iX3', 'TRUE', 'x']],
      Notifications: [['id', 'eventKey', 'type', 'recordId', 'car', 'carName', 'startAt', 'status', 'attempts']],
      ...sheets,
    },
  });
}

test('ensureStartNotification_ appends one start row for an open live claim', () => {
  const env = setup();
  const record = liveRecord();
  const created = plain(env.call('ensureStartNotification_', record));
  assert.equal(created.eventKey, 'live-1:start');
  assert.equal(created.type, 'start');
  assert.equal(created.recordId, 'live-1');
  assert.equal(created.carName, 'iX3');
  assert.equal(created.status, 'pending');
  assert.equal(plain(env.call('readNotifications_')).length, 1);
});

test('ensureStartNotification_ returns the existing row without appending', () => {
  const env = setup();
  const first = plain(env.call('ensureStartNotification_', liveRecord()));
  const second = plain(env.call('ensureStartNotification_', liveRecord()));
  assert.equal(second.id, first.id);
  assert.equal(plain(env.call('readNotifications_')).length, 1);
});

test('ensureStartNotification_ skips a record that already has an end row', () => {
  const env = setup();
  env.call('appendNotification_', {
    eventKey: 'live-1:end', type: 'end', recordId: 'live-1', car: 'ix3', status: 'sent',
  });
  const result = env.call('ensureStartNotification_', liveRecord());
  assert.equal(result, null);
  assert.equal(plain(env.call('readNotifications_')).length, 1);
});

test('ensureStartNotification_ skips completed and Tesla-key records', () => {
  const env = setup();
  assert.equal(env.call('ensureStartNotification_', liveRecord({ kWh: 12.5 })), null);
  assert.equal(env.call('ensureStartNotification_', liveRecord({ teslaKey: 'tesla-1' })), null);
  assert.equal(plain(env.call('readNotifications_')).length, 0);
});

test('ensureStartNotification_ retries after an append failure without touching the claim', () => {
  const env = setup();
  const append = env.context.appendNotification_;
  let failed = false;
  env.context.appendNotification_ = (event) => {
    if (!failed) {
      failed = true;
      throw new Error('Notifications sheet unavailable');
    }
    return append(event);
  };
  assert.throws(() => env.call('ensureStartNotification_', liveRecord()), /Notifications sheet unavailable/);
  assert.equal(plain(env.call('readNotifications_')).length, 0);

  const retried = plain(env.call('ensureStartNotification_', liveRecord()));
  assert.equal(retried.eventKey, 'live-1:start');
  assert.equal(plain(env.call('readNotifications_')).length, 1);
});

function liveClaimEnv({ chargerState = 1, vlmCar = 'ix3', snapshots = true, snapshotAgeMinutes = 0 } = {}) {
  const env = createAppsScriptEnv({
    props: { DEEPSEEK_API_KEY: 'key-1', CLOUD_VISION_API_KEY: 'key-1', TESLA_SITE_ID: 'site-1' },
    sheets: {
      Config: [
        ['key', 'value', 'updatedAt', 'notes'],
        ['vision.engine', 'plate+vlm', '', ''],
        ['vision.vlmModel', 'deepseek-flash', '', ''],
      ],
      Cars: [CARS_HEADER, ['ix3', 'iX3', 'TRUE', 'x'], ['vigo', 'Vigo', 'TRUE', 'x']],
      CarPhotos: [['carId', 'fileId', 'lighting', 'active', 'createdAt'], ['ix3', 'ref-1', 'any', 'TRUE', '']],
      Snapshots: snapshots
        ? [['id', 'capturedAt', 'driveFileId'], ['snap-1', new Date(Date.now() - snapshotAgeMinutes * 60000).toISOString(), 'file-1']]
        : [['id', 'capturedAt', 'driveFileId']],
      Notifications: [['id', 'eventKey', 'type', 'recordId', 'car', 'carName', 'startAt', 'status', 'attempts']],
    },
    fetch: (url) => {
      if (url.includes('/oauth2/v3/token')) {
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ access_token: 'a', expires_in: 3600 }) };
      }
      if (url.includes('/charger_live_status')) {
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({
            response: { wall_connectors: [{ wall_connector_state: chargerState, wall_connector_power: chargerState === 1 ? 7000 : 0 }] },
          }),
        };
      }
      if (url.includes('vision.googleapis.com')) {
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ responses: [{}] }) };
      }
      if (url.includes('api.deepseek.com')) {
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({
            choices: [{ message: { content: `{"carId":"${vlmCar}","confidence":0.99,"reason":"reference match"}` } }],
          }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  env.driveFiles.push({ id: 'file-1', getBlob: () => ({ getBytes: () => [255, 216, 1] }) });
  env.driveFiles.push({ id: 'ref-1', getBlob: () => ({ getBytes: () => [255, 216, 2] }) });
  return env;
}

test('liveClaim ensures one start row for a new claim and keeps the envelope', () => {
  const env = liveClaimEnv();
  const result = plain(env.call('liveClaimAction_', { car: 'ix3' }));
  assert.equal(result.status, 'claimed');
  assert.equal(result.existing, false);
  assert.equal(result.snapshotId, 'snap-1');
  const notifications = plain(env.call('readNotifications_'));
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].eventKey, result.claimId + ':start');
});

test('liveClaim reload returns the existing claim and adds no start row', () => {
  const env = liveClaimEnv();
  const first = plain(env.call('liveClaimAction_', { car: 'ix3' }));
  const second = plain(env.call('liveClaimAction_', { car: 'ix3' }));
  assert.equal(second.status, 'claimed');
  assert.equal(second.existing, true);
  assert.equal(second.claimId, first.claimId);
  assert.equal(plain(env.call('readNotifications_')).length, 1);
});

test('liveClaim backfills a missing start row on an existing open claim', () => {
  const env = liveClaimEnv();
  env.call('appendLog_', liveRecord());
  let providerCalls = 0;
  env.context.chargerLiveStatus_ = () => { providerCalls += 1; return { available: true, charging: true }; };

  const result = plain(env.call('liveClaimAction_', { car: 'ix3' }));
  assert.equal(result.existing, true);
  assert.equal(providerCalls, 0);
  const notifications = plain(env.call('readNotifications_'));
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].eventKey, 'live-1:start');
});

test('liveClaim keeps the claim when the start append fails and retries later', () => {
  const env = liveClaimEnv();
  const append = env.context.appendNotification_;
  env.context.appendNotification_ = () => { throw new Error('Notifications sheet unavailable'); };
  const result = plain(env.call('liveClaimAction_', { car: 'ix3' }));
  assert.equal(result.status, 'claimed');
  assert.equal(plain(env.call('readLog_')).length, 1);
  assert.equal(plain(env.call('readNotifications_')).length, 0);

  env.context.appendNotification_ = append;
  const retried = plain(env.call('liveClaimAction_', { car: 'ix3' }));
  assert.equal(retried.existing, true);
  assert.equal(retried.claimId, result.claimId);
  const notifications = plain(env.call('readNotifications_'));
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].eventKey, result.claimId + ':start');
});

test('snapshotIsFresh_ accepts only snapshots inside the camera window', () => {
  const env = setup();
  const now = Date.parse('2026-12-15T15:05:00.000Z');
  assert.equal(env.call('snapshotIsFresh_', { id: 's', capturedAt: new Date(now - 600000).toISOString() }, now), true);
  assert.equal(env.call('snapshotIsFresh_', { id: 's', capturedAt: new Date(now - 600001).toISOString() }, now), false);
  assert.equal(env.call('snapshotIsFresh_', { id: 's', capturedAt: 'not-a-date' }, now), false);
  assert.equal(env.call('snapshotIsFresh_', null, now), false);
});

test('liveClaim refuses a stale snapshot and leaves the session unclaimed', () => {
  const env = liveClaimEnv({ snapshotAgeMinutes: 30 });
  const result = plain(env.call('liveClaimAction_', { car: 'ix3' }));
  assert.equal(result.status, 'no_snapshot');
  assert.equal(result.reason, 'snapshot stale');
  assert.equal(plain(env.call('readLog_')).length, 0);
  assert.equal(plain(env.call('readNotifications_')).length, 0);
});

test('liveClaim writes no start row for not charging, no snapshot, or another car', () => {
  const idle = liveClaimEnv({ chargerState: 0 });
  assert.equal(plain(idle.call('liveClaimAction_', { car: 'ix3' })).status, 'not_charging');
  assert.equal(plain(idle.call('readNotifications_')).length, 0);

  const noSnapshot = liveClaimEnv({ snapshots: false });
  assert.equal(plain(noSnapshot.call('liveClaimAction_', { car: 'ix3' })).status, 'no_snapshot');
  assert.equal(plain(noSnapshot.call('readNotifications_')).length, 0);

  const otherCar = liveClaimEnv({ vlmCar: 'vigo' });
  assert.equal(plain(otherCar.call('liveClaimAction_', { car: 'ix3' })).status, 'other_car');
  assert.equal(plain(otherCar.call('readNotifications_')).length, 0);
});

function heartbeatEnv({ snapshotAt = '2026-12-05T01:31:00.000Z' } = {}) {
  return createAppsScriptEnv({
    props: {
      SHEET_ID: 'fake-sheet',
      TESLA_SITE_ID: 'site-1',
      CLOUD_VISION_API_KEY: 'key',
      DEEPSEEK_API_KEY: 'key',
    },
    sheets: {
      Config: [
        ['key', 'value', 'updatedAt', 'notes'],
        ['vision.engine', 'plate+vlm', '', ''],
        ['vision.vlmModel', 'deepseek-flash', '', ''],
      ],
      Cars: [CARS_HEADER, ['ix3', 'iX3', 'TRUE', 'x']],
      CarPhotos: [['carId', 'fileId', 'lighting', 'active', 'createdAt', 'view'], ['ix3', 'ref-1', 'day', 'TRUE', '', 'side']],
      Snapshots: [['id', 'capturedAt', 'driveFileId'], ['snap-1', snapshotAt, 'file-1']],
      Notifications: [['id', 'eventKey', 'type', 'recordId', 'car', 'carName', 'startAt', 'status', 'attempts']],
    },
    fetch: (url) => {
      if (url.includes('/token')) {
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ access_token: 'a', expires_in: 3600 }) };
      }
      if (url.includes('/charger_live_status')) {
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({ response: { wall_connectors: [{ wall_connector_state: 1, wall_connector_power: 7000 }] } }),
        };
      }
      if (url.includes('vision.googleapis.com')) {
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ responses: [{}] }) };
      }
      if (url.includes('api.deepseek.com')) {
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({
            choices: [{ message: { content: '{"carId":"ix3","confidence":0.99,"reason":"reference match"}' } }],
          }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
}

test('heartbeat existing-claim path ensures a missing start row', () => {
  const env = heartbeatEnv();
  env.driveFiles.push({ id: 'file-1', getBlob: () => ({ getBytes: () => [255, 216, 1] }) });
  env.driveFiles.push({ id: 'ref-1', getBlob: () => ({ getBytes: () => [255, 216, 2] }) });
  env.call('appendLog_', liveRecord({ startAt: '2026-12-05T01:20:00.000Z' }));

  const result = plain(env.call('heartbeatTick', Date.parse('2026-12-05T01:31:30.000Z')));
  assert.equal(result.claimed, true);
  assert.equal(result.claim.id, 'live-1');
  assert.equal(result.notification.eventKey, 'live-1:start');
  assert.equal(plain(env.call('readNotifications_')).length, 1);
});

test('heartbeat skips a stale snapshot without consuming the episode attempt', () => {
  const env = heartbeatEnv({ snapshotAt: '2026-12-05T00:00:00.000Z' });
  env.driveFiles.push({ id: 'file-1', getBlob: () => ({ getBytes: () => [255, 216, 1] }) });
  env.driveFiles.push({ id: 'ref-1', getBlob: () => ({ getBytes: () => [255, 216, 2] }) });

  const result = plain(env.call('heartbeatTick', Date.parse('2026-12-05T01:31:30.000Z')));
  assert.equal(result.skipped, 'no_snapshot');
  assert.equal(result.claimed, false);
  assert.equal(env.props.HEARTBEAT_ATTEMPTED, undefined);
  assert.equal(plain(env.call('readLog_')).length, 0);
  assert.equal(plain(env.call('readNotifications_')).length, 0);
});

test('heartbeat claims once a fresh snapshot arrives in the same episode', () => {
  const env = heartbeatEnv({ snapshotAt: '2026-12-05T00:00:00.000Z' });
  env.driveFiles.push({ id: 'file-1', getBlob: () => ({ getBytes: () => [255, 216, 1] }) });
  env.driveFiles.push({ id: 'ref-1', getBlob: () => ({ getBytes: () => [255, 216, 2] }) });
  assert.equal(plain(env.call('heartbeatTick', Date.parse('2026-12-05T01:31:30.000Z'))).skipped, 'no_snapshot');

  env.call('appendSnapshot_', {
    id: 'snap-2',
    capturedAt: '2026-12-05T01:32:20.000Z',
    driveFileId: 'file-1',
    width: 960,
    height: 750,
    crop: '0:550:960:750',
  });
  const result = plain(env.call('heartbeatTick', Date.parse('2026-12-05T01:32:30.000Z')));
  assert.equal(result.claimed, true);
  assert.equal(result.notification.eventKey, result.claim.id + ':start');
  assert.equal(plain(env.call('readLog_')).length, 1);
  assert.equal(plain(env.call('readNotifications_')).length, 1);
});

test('heartbeat after a liveClaim does not duplicate the start row', () => {
  const env = heartbeatEnv();
  env.driveFiles.push({ id: 'file-1', getBlob: () => ({ getBytes: () => [255, 216, 1] }) });
  env.driveFiles.push({ id: 'ref-1', getBlob: () => ({ getBytes: () => [255, 216, 2] }) });
  env.call('appendLog_', liveRecord({ startAt: '2026-12-05T01:20:00.000Z' }));
  env.call('ensureStartNotification_', liveRecord({ startAt: '2026-12-05T01:20:00.000Z' }));

  const result = plain(env.call('heartbeatTick', Date.parse('2026-12-05T01:31:30.000Z')));
  assert.equal(result.claimed, true);
  assert.equal(plain(env.call('readNotifications_')).length, 1);
});
