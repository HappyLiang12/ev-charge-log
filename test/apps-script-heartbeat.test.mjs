import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppsScriptEnv } from './fake-apps-script.mjs';

const plain = (value) => JSON.parse(JSON.stringify(value));

function hkRecord(hour, id) {
  return {
    id: id || `r-${hour}`,
    car: 'model3',
    startAt: `2026-12-01T${String((hour + 16) % 24).padStart(2, '0')}:00:00.000Z`,
    source: 'tesla',
  };
}

test('heartbeatPlan_ finds high-probability HKT hours and caps at six', () => {
  const records = [];
  for (let i = 0; i < 10; i += 1) records.push(hkRecord(21, `h21-${i}`));
  for (let i = 0; i < 8; i += 1) records.push(hkRecord(9, `h9-${i}`));
  for (let i = 0; i < 2; i += 1) records.push(hkRecord(13, `h13-${i}`));
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  const plan = plain(env.call('heartbeatPlan_', records, Date.parse('2026-12-05T02:00:00.000Z')));
  assert.deepEqual(plan.highHours, [21, 9]);
  assert.equal(plan.highMinutes, 1);
  assert.equal(plan.lowMinutes, 30);
});

test('heartbeatPlan_ uses the default plan for a small sample', () => {
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  const plan = plain(env.call('heartbeatPlan_', [hkRecord(9)], Date.parse('2026-12-05T02:00:00.000Z')));
  assert.deepEqual(plan.highHours, [9, 21, 22, 23]);
});

test('heartbeatPlan_ caps the derived high hours at six', () => {
  const records = [];
  for (let hour = 0; hour < 7; hour += 1) {
    for (let i = 0; i < 10; i += 1) records.push(hkRecord(hour, `h${hour}-${i}`));
  }
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  const plan = plain(env.call('heartbeatPlan_', records, Date.parse('2026-12-05T02:00:00.000Z')));
  // 70 starts -> threshold max(3, 70/24*1.5) = 4.375, so all seven hours qualify.
  assert.equal(plan.sampleStarts, 70);
  assert.deepEqual(plan.highHours, [0, 1, 2, 3, 4, 5]);
});

test('heartbeatPlan_ ignores starts older than the 90-day cutoff', () => {
  const now = Date.parse('2026-12-05T02:00:00.000Z');
  const cutoff = now - 90 * 86400000;
  const records = [];
  for (let i = 0; i < 30; i += 1) {
    records.push({ id: `old-${i}`, car: 'model3', startAt: '2026-09-05T13:00:00.000Z', source: 'tesla' });
  }
  records.push({ id: 'just-outside', car: 'model3', startAt: new Date(cutoff - 1).toISOString(), source: 'tesla' });
  records.push({ id: 'on-cutoff', car: 'model3', startAt: new Date(cutoff).toISOString(), source: 'tesla' });
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  const plan = plain(env.call('heartbeatPlan_', records, now));
  // Only the record exactly on the cutoff counts; without the cutoff this would be 32 samples.
  assert.equal(plan.sampleStarts, 1);
  assert.deepEqual(plan.highHours, [9, 21, 22, 23]);
});

test('heartbeatPlan_ excludes legacy-sourced starts', () => {
  const records = [];
  for (let i = 0; i < 30; i += 1) {
    records.push({ ...hkRecord(21, `legacy-${i}`), source: 'legacy' });
  }
  records.push(hkRecord(9, 'tesla-1'));
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  const plan = plain(env.call('heartbeatPlan_', records, Date.parse('2026-12-05T02:00:00.000Z')));
  // Without the legacy filter this would be 31 samples with hour 21 as the only high hour.
  assert.equal(plan.sampleStarts, 1);
  assert.deepEqual(plan.highHours, [9, 21, 22, 23]);
});

const tickTriggers = (env) => env.context.ScriptApp.getProjectTriggers()
  .filter((trigger) => trigger.getHandlerFunction() === 'heartbeatTick');

test('installHeartbeat creates exactly one one-minute trigger and writes the plan', () => {
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  assert.deepEqual(plain(env.call('installHeartbeat')), { ok: true, minutes: 1, replaced: 0 });
  const triggers = env.context.ScriptApp.getProjectTriggers();
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].getHandlerFunction(), 'heartbeatTick');
  assert.equal(triggers[0].minutes, 1); // fake exposes everyMinutes() on the trigger
  const stored = JSON.parse(env.props.HEARTBEAT_PLAN);
  assert.equal(stored.version, 1);
  assert.deepEqual(stored.highHours, [9, 21, 22, 23]);
  assert.equal(stored.highMinutes, 1);
  assert.equal(stored.lowMinutes, 30);
  assert.equal(stored.sampleStarts, 0);
  assert.equal(typeof stored.updatedAt, 'string');
});

test('installHeartbeat replaces an existing heartbeatTick trigger instead of adding one', () => {
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  env.call('installHeartbeat');
  const first = tickTriggers(env)[0];
  assert.deepEqual(plain(env.call('installHeartbeat')), { ok: true, minutes: 1, replaced: 1 });
  const triggers = env.context.ScriptApp.getProjectTriggers();
  assert.equal(triggers.length, 1);
  assert.notEqual(tickTriggers(env)[0], first);
});

test('installHeartbeat replaces the legacy trigger and migrates old properties', () => {
  const env = createAppsScriptEnv({
    props: {
      SHEET_ID: 'fake-sheet',
      START_WATCH_EPISODE: '2026-12-05T01:00:00.000Z',
      START_WATCH_ATTEMPTED: 'true',
    },
  });
  env.context.ScriptApp.newTrigger('startWatchTick').timeBased().everyMinutes(1).create();
  assert.deepEqual(plain(env.call('installHeartbeat')), { ok: true, minutes: 1, replaced: 1 });
  assert.equal(tickTriggers(env).length, 1);
  assert.equal(env.context.ScriptApp.getProjectTriggers().filter((t) => t.getHandlerFunction() === 'startWatchTick').length, 0);
  assert.equal(env.props.HEARTBEAT_EPISODE, '2026-12-05T01:00:00.000Z');
  assert.equal(env.props.HEARTBEAT_ATTEMPTED, 'true');
  assert.equal(env.props.START_WATCH_EPISODE, undefined);
  assert.equal(env.props.START_WATCH_ATTEMPTED, undefined);
});

test('removeHeartbeat deletes only heartbeatTick triggers', () => {
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  env.context.ScriptApp.newTrigger('syncTick').timeBased().everyMinutes(5).create();
  env.call('installHeartbeat');
  assert.equal(env.context.ScriptApp.getProjectTriggers().length, 2);
  assert.deepEqual(plain(env.call('removeHeartbeat')), { ok: true, removed: 1 });
  const remaining = env.context.ScriptApp.getProjectTriggers();
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].getHandlerFunction(), 'syncTick');
  assert.equal(tickTriggers(env).length, 0);
  assert.deepEqual(plain(env.call('removeHeartbeat')), { ok: true, removed: 0 });
  assert.equal(env.context.ScriptApp.getProjectTriggers().length, 1);
});

test('heartbeatDue_ honors high and low intervals', () => {
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  const plan = { highHours: [9], highMinutes: 1, lowMinutes: 30 };
  const nine = Date.parse('2026-12-05T01:00:30.000Z'); // 09:00 HKT
  assert.equal(env.call('heartbeatDue_', plan, nine, nine - 60000), true);
  assert.equal(env.call('heartbeatDue_', plan, nine, nine - 30000), false);
  assert.equal(env.call('heartbeatDue_', plan, nine, nine - 20000), false);
  const eleven = Date.parse('2026-12-05T03:00:30.000Z'); // 11:00 HKT
  assert.equal(env.call('heartbeatDue_', plan, eleven, eleven - 29 * 60000), false);
  assert.equal(env.call('heartbeatDue_', plan, eleven, eleven - 31 * 60000), true);
});

function tickEnv({ charging = true, vlm = null, engine = 'plate+vlm', photos, feedback, snapshotAt = '2026-12-05T01:31:00.000Z' } = {}) {
  let visionCalls = 0;
  let vlmCalls = 0;
  const sheets = {
    Config: [
      ['key', 'value', 'updatedAt', 'notes'],
      ['vision.engine', engine, '', ''],
      ['vision.vlmModel', 'deepseek-flash', '', ''],
      ['vision.minConfidence', '0.8', '', ''],
    ],
    Cars: [['id', 'name', 'active', 'createdAt'], ['vigo', 'Vigo', 'TRUE', '']],
    CarPhotos: photos || [['carId', 'fileId', 'lighting', 'active', 'createdAt', 'view'], ['vigo', 'ref-1', 'day', 'TRUE', '', 'side']],
    Snapshots: [['id', 'capturedAt', 'driveFileId'], ['snap-1', snapshotAt, 'file-1']],
  };
  if (feedback) sheets.Feedback = feedback;
  const env = createAppsScriptEnv({
    props: { SHEET_ID: 'fake-sheet', TESLA_SITE_ID: 'site-1', RELAY_HMAC_SECRET: 'secret', CLOUD_VISION_API_KEY: 'key', DEEPSEEK_API_KEY: 'key' },
    sheets,
    fetch: (url) => {
      if (url.includes('/token')) return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ access_token: 'a', expires_in: 3600 }) };
      if (url.includes('/charger_live_status')) {
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ response: { wall_connectors: [{ wall_connector_state: charging ? 1 : 0, wall_connector_power: charging ? 7000 : 0 }] } }) };
      }
      if (url.includes('vision.googleapis.com')) {
        visionCalls += 1;
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ responses: [{}] }) };
      }
      if (url.includes('api.deepseek.com')) {
        vlmCalls += 1;
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ choices: [{ message: { content: vlm || '{"carId":"vigo","confidence":0.99,"reason":"reference match"}' } }] }) };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  env.driveFiles.push({ id: 'file-1', getBlob: () => ({ getBytes: () => [255, 216, 1] }) });
  env.driveFiles.push({ id: 'ref-1', getBlob: () => ({ getBytes: () => [255, 216, 2] }) });
  return { env, calls: () => ({ visionCalls, vlmCalls }) };
}

test('heartbeatTick creates one live claim and one start notification', () => {
  const { env, calls } = tickEnv();
  const result = plain(env.call('heartbeatTick', Date.parse('2026-12-05T01:31:30.000Z')));
  assert.equal(result.claimed, true);
  assert.equal(result.status, 'matched');
  assert.equal(result.notification.type, 'start');
  // One VLM call with reference photos; heartbeat never runs plate OCR.
  assert.equal(calls().vlmCalls, 1);
  assert.equal(calls().visionCalls, 0);
  const records = plain(env.call('readLog_'));
  assert.equal(records.length, 1);
  assert.equal(records[0].source, 'live');
  assert.equal(records[0].car, 'vigo');
  assert.equal(plain(env.call('readNotifications_')).length, 1);
});

test('heartbeatTick accepts the time-driven trigger event object', () => {
  // Apps Script calls a time-driven handler with an event object, not a number.
  // The object must never reach `new Date(...)`; the numeric now path is used.
  const { env } = tickEnv({
    snapshotAt: new Date(Date.now() - 30000).toISOString(),
    photos: [['carId', 'fileId', 'lighting', 'active', 'createdAt', 'view'], ['vigo', 'ref-1', 'any', 'TRUE', '', 'side']],
  });
  const result = plain(env.call('heartbeatTick', { triggerUid: 't-1', authMode: 'FULL' }));
  assert.equal(result.ok, true);
  assert.equal(result.claimed, true);
  assert.equal(result.notification.type, 'start');
  const checkedAt = Date.parse(env.props.HEARTBEAT_LAST_CHECK_AT);
  assert.equal(Number.isNaN(checkedAt), false);
  assert.ok(Math.abs(Date.now() - checkedAt) < 60000);
  const records = plain(env.call('readLog_'));
  assert.equal(records.length, 1);
  assert.equal(records[0].source, 'live');
  assert.equal(Number.isNaN(Date.parse(records[0].startAt)), false);
});

test('heartbeatTick takes the event object skip path when the charger is idle', () => {
  const { env } = tickEnv({ charging: false });
  const result = plain(env.call('heartbeatTick', { triggerUid: 't-2', authMode: 'FULL' }));
  assert.equal(result.skipped, 'not_charging');
  assert.equal(plain(env.call('readLog_')).length, 0);
});

function forceEndDue(env, now, episode) {
  env.props.HEARTBEAT_PLAN = JSON.stringify({
    highHours: [9], highMinutes: 1, lowMinutes: 30, updatedAt: new Date(now).toISOString(),
  });
  env.props.HEARTBEAT_LAST_CHECK_AT = new Date(now - 60000).toISOString();
  if (episode) env.props.HEARTBEAT_EPISODE = new Date(now - 10 * 60000).toISOString();
}

test('heartbeatTick runs one sync when an active charge ends', () => {
  const now = Date.parse('2026-12-05T01:31:30.000Z');
  const { env } = tickEnv({ charging: false });
  forceEndDue(env, now, true);
  let syncCalls = 0;
  env.context.syncAction_ = () => {
    syncCalls += 1;
    return { matched: 1, fetched: 1, skipped: false };
  };
  const result = plain(env.call('heartbeatTick', now));
  assert.equal(syncCalls, 1);
  assert.equal(result.skipped, 'not_charging');
  assert.equal(result.endSync.matched, 1);
  assert.equal(env.props.HEARTBEAT_EPISODE, undefined);
  assert.equal(plain(env.call('readLog_')).length, 0);
});

test('heartbeatTick does not sync on idle without an active episode', () => {
  const now = Date.parse('2026-12-05T01:31:30.000Z');
  const { env } = tickEnv({ charging: false });
  forceEndDue(env, now, false);
  let syncCalls = 0;
  env.context.syncAction_ = () => { syncCalls += 1; return { matched: 1 }; };
  plain(env.call('heartbeatTick', now));
  assert.equal(syncCalls, 0);
});

test('heartbeatTick keeps the trigger healthy when the end sync fails', () => {
  const now = Date.parse('2026-12-05T01:31:30.000Z');
  const { env } = tickEnv({ charging: false });
  forceEndDue(env, now, true);
  env.context.syncAction_ = () => { throw new Error('network'); };
  const result = plain(env.call('heartbeatTick', now));
  assert.equal(result.skipped, 'not_charging');
  assert.match(result.endSyncError, /network/);
  assert.equal(env.props.HEARTBEAT_EPISODE, undefined);
});

test('heartbeatTick retries the start row after a notification append failure', () => {
  const { env } = tickEnv();
  const appendNotification = env.context.appendNotification_;
  let failures = 0;
  env.context.appendNotification_ = (event) => {
    if (failures === 0) {
      failures += 1;
      throw new Error('Notifications sheet unavailable');
    }
    return appendNotification(event);
  };
  assert.throws(
    () => env.call('heartbeatTick', Date.parse('2026-12-05T01:31:30.000Z')),
    /Notifications sheet unavailable/,
  );
  // The live claim exists, but the episode stays retryable so the start row is
  // not lost; without clearing HEARTBEAT_ATTEMPTED the end gate would also
  // suppress the end row for this session.
  const claimed = plain(env.call('readLog_'));
  assert.equal(claimed.length, 1);
  assert.equal(env.props.HEARTBEAT_ATTEMPTED, undefined);
  assert.equal(plain(env.call('readNotifications_')).length, 0);

  const retry = plain(env.call('heartbeatTick', Date.parse('2026-12-05T01:32:30.000Z')));
  assert.equal(retry.claimed, true);
  assert.equal(retry.claim.id, claimed[0].id);
  const notifications = plain(env.call('readNotifications_'));
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].eventKey, claimed[0].id + ':start');
  assert.equal(notifications[0].recordId, claimed[0].id);
  // A third tick in the same episode neither re-identifies nor duplicates.
  assert.equal(plain(env.call('heartbeatTick', Date.parse('2026-12-05T01:33:30.000Z'))).skipped, 'attempted');
  assert.equal(plain(env.call('readNotifications_')).length, 1);
});

test('heartbeatTick is idempotent for the same charging episode', () => {
  const { env, calls } = tickEnv();
  env.call('heartbeatTick', Date.parse('2026-12-05T01:31:30.000Z'));
  const second = plain(env.call('heartbeatTick', Date.parse('2026-12-05T01:32:30.000Z')));
  assert.equal(second.skipped, 'attempted');
  // A repeated tick inside the episode neither re-identifies nor duplicates.
  assert.equal(calls().vlmCalls, 1);
  assert.equal(plain(env.call('readLog_')).length, 1);
  assert.equal(plain(env.call('readNotifications_')).length, 1);
});

test('heartbeatTick sends nothing when identification fails', () => {
  const { env, calls } = tickEnv({ vlm: '{"carId":"unknown","confidence":0.2,"reason":"unclear"}' });
  const result = plain(env.call('heartbeatTick', Date.parse('2026-12-05T01:31:30.000Z')));
  assert.equal(result.claimed, false);
  assert.equal(result.skipped, 'unknown');
  assert.equal(calls().vlmCalls, 1);
  assert.equal(calls().visionCalls, 0);
  assert.equal(plain(env.call('readLog_')).length, 0);
  assert.equal(plain(env.call('readNotifications_')).length, 0);
});

test('heartbeatTick resets the episode flags when the charger is idle', () => {
  const { env } = tickEnv({ charging: false });
  env.props.HEARTBEAT_EPISODE = '2026-12-05T01:00:00.000Z';
  env.props.HEARTBEAT_ATTEMPTED = 'true';
  const result = plain(env.call('heartbeatTick', Date.parse('2026-12-05T01:31:30.000Z')));
  assert.equal(result.skipped, 'not_charging');
  assert.equal(env.props.HEARTBEAT_EPISODE, undefined);
  assert.equal(env.props.HEARTBEAT_ATTEMPTED, undefined);
});

test('heartbeatTick rejects a text-only VLM match that used no reference photos', () => {
  // Header-only CarPhotos: no references are attached, so the VLM call is text-only.
  const { env, calls } = tickEnv({
    photos: [['carId', 'fileId', 'lighting', 'active', 'createdAt', 'view']],
  });
  const result = plain(env.call('heartbeatTick', Date.parse('2026-12-05T01:31:30.000Z')));
  assert.equal(calls().vlmCalls, 1);
  assert.equal(calls().visionCalls, 0);
  assert.notEqual(result.claimed, true);
  assert.equal(result.skipped, 'unknown');
  assert.equal(plain(env.call('readLog_')).length, 0);
  assert.equal(plain(env.call('readNotifications_')).length, 0);
});

test('heartbeatTick rejects a VLM match blocked by the feedback policy gate', () => {
  const feedback = [['id', 'recordId', 'startAt', 'engine', 'suggestedCar', 'chosenCar', 'confidence', 'plate', 'snapshotId', 'lighting', 'actor', 'createdAt']];
  for (let i = 0; i < 5; i += 1) {
    feedback.push([`f-${i}`, `r-${i}`, '', 'vlm', 'vigo', 'guest', '0.99', '', '', 'day', 'owner', '']);
  }
  const { env, calls } = tickEnv({ feedback });
  const result = plain(env.call('heartbeatTick', Date.parse('2026-12-05T01:31:30.000Z')));
  assert.equal(calls().vlmCalls, 1);
  assert.equal(calls().visionCalls, 0);
  assert.notEqual(result.claimed, true);
  assert.equal(result.skipped, 'unknown');
  assert.equal(plain(env.call('readLog_')).length, 0);
  assert.equal(plain(env.call('readNotifications_')).length, 0);
});

test('heartbeatTick does nothing and calls no provider when vision.engine is off', () => {
  const { env, calls } = tickEnv({ engine: 'off' });
  const result = plain(env.call('heartbeatTick', Date.parse('2026-12-05T01:31:30.000Z')));
  assert.equal(result.skipped, 'vision_off');
  assert.equal(calls().vlmCalls, 0);
  assert.equal(calls().visionCalls, 0);
  assert.equal(env.props.HEARTBEAT_ATTEMPTED, 'true');
  assert.equal(plain(env.call('readLog_')).length, 0);
  assert.equal(plain(env.call('readNotifications_')).length, 0);
});

test('enqueueEndNotification_ writes an end row only when a start exists', () => {
  const env = createAppsScriptEnv({
    props: { SHEET_ID: 'fake-sheet' },
    sheets: {
      Rates: [
        ['month', 'basicOffPeak', 'basicPeak', 'fuelAdjustment', 'rebate', 'peakStart', 'peakEnd'],
        ['2026-12', 94.5, 137.5, 47.4, 0, '16:00', '23:00'],
      ],
      Notifications: [
        ['id', 'eventKey', 'type', 'recordId', 'car', 'carName', 'startAt', 'endAt', 'kWh', 'cost', 'status', 'attempts'],
        ['n-1', 'rec-1:start', 'start', 'rec-1', 'vigo', 'Vigo', '2026-12-01T02:00:00.000Z', '', '', 'sent', 1],
      ],
    },
  });
  const created = env.call('enqueueEndNotification_', {
    id: 'rec-1', car: 'vigo', startAt: '2026-12-01T02:00:00.000Z',
    teslaStartAt: '2026-12-01T02:00:00.000Z', teslaEndAt: '2026-12-01T04:00:00.000Z',
    kWh: 20, peakKWh: 0, offPeakKWh: 20, durationSec: 7200, source: 'tesla+live',
  });
  assert.equal(created.type, 'end');
  assert.equal(created.eventKey, 'rec-1:end');
  assert.equal(created.startAt, '2026-12-01T02:00:00.000Z');
  assert.equal(created.endAt, '2026-12-01T04:00:00.000Z');
  assert.equal(created.kWh, 20);
  assert.equal(created.cost, 28.38);
});

test('enqueueEndNotification_ does nothing without a start notification', () => {
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' }, sheets: { Notifications: [['id', 'eventKey', 'type', 'recordId', 'status']] } });
  const created = env.call('enqueueEndNotification_', {
    id: 'rec-2', car: 'vigo', startAt: '2026-12-01T02:00:00.000Z',
    teslaStartAt: '2026-12-01T02:00:00.000Z', teslaEndAt: '2026-12-01T04:00:00.000Z',
    kWh: 20, peakKWh: 0, offPeakKWh: 20, durationSec: 7200,
  });
  assert.equal(created, null);
  assert.equal(env.call('readNotifications_').length, 0);
});

test('sync enqueues an end notification for a live claim with a start notification', () => {
  const env = createAppsScriptEnv({
    props: { SHEET_ID: 'fake-sheet' },
    sheets: {
      Log: [
        ['id', 'startAt', '日期', '時間', 'car', 'kWh', 'durationSec', 'teslaKey', 'source'],
        ['live-9', '2026-12-01T02:30:00.000Z', '2026-12-01', '10:30', 'vigo', '', '', '', 'live'],
      ],
      Cars: [['id', 'name', 'active', 'createdAt'], ['vigo', 'Vigo', 'TRUE', '']],
      Rates: [
        ['month', 'basicOffPeak', 'basicPeak', 'fuelAdjustment', 'rebate', 'peakStart', 'peakEnd'],
        ['2026-12', 94.5, 137.5, 47.4, 0, '16:00', '23:00'],
      ],
      Notifications: [
        ['id', 'eventKey', 'type', 'recordId', 'car', 'carName', 'startAt', 'endAt', 'kWh', 'cost', 'status', 'attempts'],
        ['n-1', 'live-9:start', 'start', 'live-9', 'vigo', 'Vigo', '2026-12-01T02:30:00.000Z', '', '', 'pending', 0],
      ],
      Snapshots: [['id', 'capturedAt', 'driveFileId']],
    },
  });
  const result = plain(env.call('syncApply_', [{
    startAt: '2026-12-01T02:00:00.000Z',
    endAt: '2026-12-01T04:00:00.000Z',
    kWh: 10,
    durationSec: 7200,
    teslaKey: 'k-live',
  }], '2026-12-05T00:00:00.000Z'));
  assert.equal(result.matched, 1);
  assert.equal(plain(env.call('readLog_'))[0].source, 'tesla+live');
  const notifications = plain(env.call('readNotifications_'));
  assert.equal(notifications.length, 2);
  const end = notifications.find((row) => row.eventKey === 'live-9:end');
  assert.equal(end.type, 'end');
  assert.equal(end.recordId, 'live-9');
  assert.equal(end.startAt, '2026-12-01T02:00:00.000Z');
  assert.equal(end.endAt, '2026-12-01T04:00:00.000Z');
  assert.equal(end.kWh, 10);
  assert.equal(end.cost, 14.19);
});

test('notificationCost_ charges peak energy at the peak rate', () => {
  const env = createAppsScriptEnv({
    props: { SHEET_ID: 'fake-sheet' },
    sheets: {
      Rates: [
        ['month', 'basicOffPeak', 'basicPeak', 'fuelAdjustment', 'rebate', 'peakStart', 'peakEnd'],
        ['2026-12', 94.5, 137.5, 47.4, 0, '16:00', '23:00'],
      ],
    },
  });
  const cost = env.call('notificationCost_', {
    id: 'rec-3', car: 'vigo', startAt: '2026-12-01T02:00:00.000Z',
    teslaStartAt: '2026-12-01T02:00:00.000Z', kWh: 20, peakKWh: 4, offPeakKWh: 16,
  }, env.call('readRates_'));
  // off-peak 16 x 141.9 = 2270.4, peak 4 x 184.9 = 739.6 -> HK$30.10.
  // An off-peak-only formula would return 22.70, so the peak term is load-bearing.
  assert.equal(Math.round(cost * 100) / 100, 30.1);
});

test('sync still records the live claim when end notification enqueue throws', () => {
  const env = createAppsScriptEnv({
    props: { SHEET_ID: 'fake-sheet' },
    sheets: {
      Log: [
        ['id', 'startAt', '日期', '時間', 'car', 'kWh', 'durationSec', 'teslaKey', 'source'],
        ['live-9', '2026-12-01T02:30:00.000Z', '2026-12-01', '10:30', 'vigo', '', '', '', 'live'],
      ],
      Cars: [['id', 'name', 'active', 'createdAt'], ['vigo', 'Vigo', 'TRUE', '']],
      Rates: [
        ['month', 'basicOffPeak', 'basicPeak', 'fuelAdjustment', 'rebate', 'peakStart', 'peakEnd'],
        ['2026-12', 94.5, 137.5, 47.4, 0, '16:00', '23:00'],
      ],
      Notifications: [
        ['id', 'eventKey', 'type', 'recordId', 'car', 'carName', 'startAt', 'endAt', 'kWh', 'cost', 'status', 'attempts'],
        ['n-1', 'live-9:start', 'start', 'live-9', 'vigo', 'Vigo', '2026-12-01T02:30:00.000Z', '', '', 'pending', 0],
      ],
      Snapshots: [['id', 'capturedAt', 'driveFileId']],
    },
  });
  env.context.enqueueEndNotification_ = () => {
    throw new Error('notifications sheet unavailable');
  };
  const result = plain(env.call('syncApply_', [{
    startAt: '2026-12-01T02:00:00.000Z',
    endAt: '2026-12-01T04:00:00.000Z',
    kWh: 10,
    durationSec: 7200,
    teslaKey: 'k-live',
  }], '2026-12-05T00:00:00.000Z'));
  // The Tesla sync must finish: the filled record still carries its Tesla key,
  // so a later sync skips it instead of trying and failing to notify forever.
  assert.equal(result.matched, 1);
  const records = plain(env.call('readLog_'));
  assert.equal(records.length, 1);
  assert.equal(records[0].id, 'live-9');
  assert.equal(records[0].source, 'tesla+live');
  assert.equal(records[0].teslaKey, 'k-live');
  assert.equal(env.props.SYNC_CURSOR, '2026-12-05T00:00:00.000Z');
  // The enqueue was attempted and failed, so no end row exists.
  const notifications = plain(env.call('readNotifications_'));
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].eventKey, 'live-9:start');
  // One concise warning, no credentials or sheet identifiers.
  assert.equal(env.warnings.length, 1);
  assert.match(env.warnings[0], /end notification/);
  assert.doesNotMatch(env.warnings[0], /fake-sheet/);
});

test('sync does not enqueue an end notification for a session assigned after completion', () => {
  const env = createAppsScriptEnv({
    props: { SHEET_ID: 'fake-sheet' },
    sheets: {
      Log: [
        ['id', 'startAt', '日期', '時間', 'car', 'kWh', 'durationSec', 'teslaKey', 'source'],
        ['man-1', '2026-12-01T02:00:00.000Z', '2026-12-01', '10:00', 'vigo', '', '', '', 'manual'],
      ],
      Cars: [['id', 'name', 'active', 'createdAt'], ['vigo', 'Vigo', 'TRUE', '']],
      Rates: [
        ['month', 'basicOffPeak', 'basicPeak', 'fuelAdjustment', 'rebate', 'peakStart', 'peakEnd'],
        ['2026-12', 94.5, 137.5, 47.4, 0, '16:00', '23:00'],
      ],
      Notifications: [['id', 'eventKey', 'type', 'recordId', 'status']],
      Snapshots: [['id', 'capturedAt', 'driveFileId']],
    },
  });
  const result = plain(env.call('syncApply_', [{
    startAt: '2026-12-01T02:00:00.000Z',
    endAt: '2026-12-01T04:00:00.000Z',
    kWh: 10,
    durationSec: 7200,
    teslaKey: 'k-man',
  }], '2026-12-05T00:00:00.000Z'));
  // Positive control: the late assignment itself succeeded.
  assert.equal(result.matched, 1);
  const records = plain(env.call('readLog_'));
  assert.equal(records.length, 1);
  assert.equal(records[0].source, 'tesla+manual');
  assert.equal(records[0].teslaKey, 'k-man');
  assert.equal(plain(env.call('readNotifications_')).length, 0);
});
