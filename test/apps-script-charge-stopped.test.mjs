import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppsScriptEnv } from './fake-apps-script.mjs';

const plain = (value) => JSON.parse(JSON.stringify(value));
const LOG_HEADER = [
  'id', 'startAt', '日期', '時間', 'car', 'kWh', 'durationSec',
  'teslaStartAt', 'teslaEndAt', 'peakKWh', 'offPeakKWh', 'teslaKey', 'source',
  'evidenceUrl', 'suggestedCar', 'suggestionConfidence', 'suggestionPlate',
  'suggestionStatus', 'identifiedAt', 'suggestionEngine', 'suggestionSnapshotId',
  'archivedAt',
];
const NOTIFICATIONS_HEADER = [
  'id', 'eventKey', 'type', 'recordId', 'car', 'carName', 'startAt', 'endAt',
  'kWh', 'cost', 'status', 'attempts', 'lastError', 'createdAt', 'sentAt', 'payload',
];
const CARS_HEADER = ['id', 'name', 'active', 'createdAt'];
const LIVE_ROW = [
  'live-1', '2026-12-08T13:20:44.000Z', '2026-12-08', '21:20', 'ix3', '', '',
  '2026-12-08T13:20:44.000Z', '', '', '', '', 'live', '', '', '', '', '', '', '', '', '',
];

function setup() {
  const env = createAppsScriptEnv({
    props: { SHEET_ID: 'fake-sheet' },
    sheets: {
      Log: [LOG_HEADER, LIVE_ROW],
      Notifications: [NOTIFICATIONS_HEADER],
      Cars: [CARS_HEADER, ['ix3', 'iX3', true, '2026-12-01T00:00:00.000Z']],
    },
  });
  env.call('appendNotification_', {
    id: 'n-start',
    eventKey: 'live-1:start',
    type: 'start',
    recordId: 'live-1',
    car: 'ix3',
    carName: 'iX3',
    startAt: '2026-12-08T13:20:44.000Z',
    status: 'sent',
  });
  return env;
}

test('enqueueChargeStoppedNotification_ writes one stopped row', () => {
  const env = setup();
  const claim = plain(env.call('readLog_'))[0];
  const created = env.call(
    'enqueueChargeStoppedNotification_',
    claim,
    '2026-12-08T14:12:40.753Z',
  );
  assert.equal(created.type, 'charge_stopped');
  assert.equal(created.eventKey, 'live-1:stopped');
  assert.equal(created.carName, 'iX3');
  assert.equal(created.startAt, '2026-12-08T13:20:44.000Z');
  assert.equal(created.endAt, '2026-12-08T14:12:40.753Z');
  assert.equal(created.kWh, null);
  assert.equal(created.cost, null);
  assert.equal(plain(env.call('readNotifications_')).filter(
    (row) => row.eventKey === 'live-1:stopped',
  ).length, 1);
});

test('enqueueChargeStoppedNotification_ dedupes and respects a final end row', () => {
  const env = setup();
  const claim = plain(env.call('readLog_'))[0];
  const first = env.call('enqueueChargeStoppedNotification_', claim, '2026-12-08T14:12:40.753Z');
  const second = env.call('enqueueChargeStoppedNotification_', claim, '2026-12-08T14:20:00.000Z');
  assert.equal(second.id, first.id);
  assert.equal(plain(env.call('readNotifications_')).filter(
    (row) => row.eventKey === 'live-1:stopped',
  ).length, 1);

  env.call('appendNotification_', {
    id: 'n-end',
    eventKey: 'live-1:end',
    type: 'end',
    recordId: 'live-1',
    car: 'ix3',
    status: 'pending',
  });
  const afterEnd = env.call('enqueueChargeStoppedNotification_', claim, '2026-12-08T14:30:00.000Z');
  assert.equal(afterEnd, null);
});

test('enqueueChargeStoppedNotification_ returns null without a start row', () => {
  const env = createAppsScriptEnv({
    props: { SHEET_ID: 'fake-sheet' },
    sheets: {
      Log: [LOG_HEADER, LIVE_ROW],
      Notifications: [NOTIFICATIONS_HEADER],
      Cars: [CARS_HEADER, ['ix3', 'iX3', true, '2026-12-01T00:00:00.000Z']],
    },
  });
  const claim = plain(env.call('readLog_'))[0];
  assert.equal(env.call('enqueueChargeStoppedNotification_', claim, ''), null);
});

test('openLiveClaimWithStart_ requires exactly one open live claim', () => {
  const env = setup();
  assert.equal(plain(env.call('openLiveClaimWithStart_')).id, 'live-1');

  env.call('appendLog_', {
    id: 'live-2',
    car: 'ix3',
    startAt: '2026-12-08T15:00:00.000Z',
    date: '2026-12-08',
    time: '23:00',
    kWh: null,
    durationSec: null,
    teslaStartAt: '',
    teslaEndAt: '',
    peakKWh: null,
    offPeakKWh: null,
    teslaKey: '',
    source: 'live',
  });
  env.call('appendNotification_', {
    eventKey: 'live-2:start',
    type: 'start',
    recordId: 'live-2',
    car: 'ix3',
    status: 'sent',
  });
  assert.equal(env.call('openLiveClaimWithStart_'), null);
});

function heartbeatEnv(status, freshStatus = status) {
  const env = setup();
  env.props.HEARTBEAT_PLAN = JSON.stringify({
    highHours: [],
    highMinutes: 1,
    lowMinutes: 30,
    updatedAt: new Date().toISOString(),
  });
  env.props.HEARTBEAT_LAST_CHECK_AT = new Date(Date.now() - 3600000).toISOString();
  env.props.HEARTBEAT_EPISODE = new Date(Date.now() - 3600000).toISOString();
  env.statusCalls = [];
  env.context.chargerLiveStatus_ = (forceFresh) => {
    env.statusCalls.push(Boolean(forceFresh));
    if (!forceFresh) return status;
    return typeof freshStatus === 'function' ? freshStatus() : freshStatus;
  };
  env.context.syncAction_ = () => ({ skipped: true });
  return env;
}

const stoppedRows = (env) => plain(env.call('readNotifications_')).filter(
  (row) => row.eventKey === 'live-1:stopped',
);

test('heartbeatTick enqueues one charge_stopped notification for state 4', () => {
  const env = heartbeatEnv({
    charging: false,
    powerW: 0,
    state: '4',
    available: true,
    sampledAt: '2026-12-08T14:12:40.753Z',
  });
  env.call('heartbeatTick', Date.now());
  assert.deepEqual(env.statusCalls, [false, true]);
  assert.equal(stoppedRows(env).length, 1);
});

test('heartbeatTick does not enqueue for state 2', () => {
  const env = heartbeatEnv({
    charging: false,
    powerW: 0,
    state: '2',
    available: true,
    sampledAt: '2026-12-08T14:12:40.753Z',
  });
  env.call('heartbeatTick', Date.now());
  assert.deepEqual(env.statusCalls, [false, true]);
  assert.equal(stoppedRows(env).length, 0);
});

test('heartbeatTick does not enqueue for state 1 or an unknown state', () => {
  for (const state of ['1', '']) {
    const env = heartbeatEnv({
      charging: false,
      powerW: 0,
      state,
      available: true,
      sampledAt: '2026-12-08T14:12:40.753Z',
    });
    env.call('heartbeatTick', Date.now());
    assert.deepEqual(env.statusCalls, [false, true]);
    assert.equal(stoppedRows(env).length, 0);
  }
});

test('heartbeatTick skips charge_stopped when the forced fresh read throws', () => {
  const env = heartbeatEnv(
    {
      charging: false,
      powerW: 0,
      state: '4',
      available: true,
      sampledAt: '2026-12-08T14:00:00.000Z',
    },
    () => {
      throw new Error('fresh read failed');
    },
  );
  env.call('heartbeatTick', Date.now());
  assert.deepEqual(env.statusCalls, [false, true]);
  assert.equal(stoppedRows(env).length, 0);
  assert.ok(env.warnings.some((line) => line.includes('charge-stopped status failed')));
});

test('maybeEnqueueChargeStopped_ treats state 5 like state 4', () => {
  const env = setup();
  const created = env.call('maybeEnqueueChargeStopped_', {
    charging: false,
    powerW: 0,
    state: '5',
    available: true,
    sampledAt: '2026-12-08T14:12:40.753Z',
  });
  assert.equal(created.type, 'charge_stopped');
  assert.equal(created.eventKey, 'live-1:stopped');
});
