import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { createAppsScriptEnv } from './fake-apps-script.mjs';

const codeSource = readFileSync(new URL('../apps-script/Code.gs', import.meta.url), 'utf8');
const plain = (value) => JSON.parse(JSON.stringify(value));
const response = (status, body) => ({ getResponseCode: () => status, getContentText: () => body });
const TOKEN_URL = 'https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token';
const FUEL_URL = 'https://www.clp.com.hk/zh/help-support/bills-payment-tariffs/fuel-cost-adjustment';
const TARIFF_URL = 'https://www.clp.com.hk/zh/emobility/bills-payment-tariffs-emobility/tariff-for-ev/ev-residential-tariff';
const SESSION_START = '2026-11-14T05:05:00.000Z';

const LOG_HEADER = [
  'id', 'startAt', '日期', '時間', 'car', 'kWh', 'durationSec',
  'teslaStartAt', 'teslaEndAt', 'peakKWh', 'offPeakKWh', 'teslaKey', 'source',
];
const SNAPSHOTS_HEADER = [
  'id', 'capturedAt', 'driveFileId', 'driveUrl', 'width', 'height',
  'bytes', 'source', 'createdAt', 'crop',
];
const latestSnapshotRow = (overrides = {}) => [
  'snap-1', '2026-11-21T09:00:00.000Z', 'file-1',
  'https://drive.google.com/file/d/file-1/view', 1920, 1080, 400000, 'pi',
  '2026-11-21T09:00:05.000Z', 'full',
].map((value, index) => (overrides[index] !== undefined ? overrides[index] : value));
const CARS_HEADER = ['id', 'name', 'active', 'createdAt'];
const RATES_HEADER = [
  'month', 'basicOffPeak', 'basicPeak', 'fuelAdjustment', 'rebate',
  'peakStart', 'peakEnd', 'sourceUrl', 'fetchedAt', 'manualOverride',
];
const RATE_ROW = ['2026-11', 94.5, 137.5, 47.4, 0, '16:00', '23:00', 'clp', '2026-11-14T00:00:00.000Z', 'FALSE'];
const row = (overrides = {}) => [
  'rec-1', '2026-11-14T05:00:00.000Z', '2026-11-14', '13:00', 'model3',
  20, 7200, '2026-11-14T05:00:00.000Z', '2026-11-14T07:00:00.000Z',
  10, 10, 'din:rec-1', 'tesla+manual',
].map((value, index) => (overrides[index] !== undefined ? overrides[index] : value));

function setup({ sheets = {}, props = {}, fetch } = {}) {
  const env = createAppsScriptEnv({
    sheets,
    props: {
      MATCH_WINDOW_MINUTES: '30',
      TESLA_SITE_ID: 'site-1',
      TESLA_CLIENT_ID: 'id',
      TESLA_CLIENT_SECRET: 'secret',
      TESLA_REFRESH_TOKEN: 'refresh',
      ...props,
    },
    fetch,
  });
  env.context.ContentService.MimeType = { JSON: 'application/json' };
  env.run = (source) => vm.runInContext(source, env.context);
  env.run(codeSource);
  return env;
}

const send = (env, body) => JSON.parse(env.call('doPost', {
  postData: { contents: JSON.stringify(body) },
}).getContent());
const receive = (env, parameter) => JSON.parse(env.call('doGet', { parameter }).getContent());

const hkParts = (iso) => {
  const d = new Date(Date.parse(iso) + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return {
    date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    time: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`,
  };
};

const appendBody = (id, startIso, car = 'model3') => {
  const parts = hkParts(startIso);
  return { action: 'append', id, car, startAt: startIso, date: parts.date, time: parts.time };
};

const pendingLogRow = (id, car, startIso) => {
  const parts = hkParts(startIso);
  return [id, startIso, parts.date, parts.time, car, '', '', '', '', '', '', '', 'manual'];
};

const rateRowFor = (iso) => {
  const parts = hkParts(iso);
  return [parts.date.slice(0, 7), 94.5, 137.5, 47.4, 0, '16:00', '23:00', 'clp', iso, 'FALSE'];
};

test('removed manual append action is rejected', () => {
  const env = setup({
    sheets: {
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
      Log: [LOG_HEADER],
    },
  });
  const result = send(env, appendBody('a-1', new Date().toISOString()));
  assert.equal(result.ok, false);
  assert.match(result.error, /Invalid action/);
});

test('delete removes an unassigned manual start', () => {
  const env = setup({ sheets: {
    Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
    Log: [LOG_HEADER, pendingLogRow('m-1', 'unassigned', new Date(Date.now() - 3600 * 1000).toISOString())],
  } });
  const result = send(env, { action: 'delete', id: 'm-1', car: 'unassigned' });
  assert.equal(result.ok, true);
  assert.equal(result.deleted, true);
  assert.equal(plain(env.call('readLog_')).length, 0);
});

test('ignoring an unassigned manual start deletes it without feedback', () => {
  const env = setup({ sheets: {
    Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
    Log: [LOG_HEADER, pendingLogRow('m-2', 'unassigned', new Date(Date.now() - 3600 * 1000).toISOString())],
  } });
  const result = send(env, { action: 'ignore', id: 'm-2' });
  assert.equal(result.ok, true);
  assert.equal(result.ignored, true);
  assert.equal(plain(env.call('readLog_')).length, 0);
  assert.deepEqual(env.values('Feedback').slice(1), []);
});

test('sync prunes pending starts older than the configured age', () => {
  const now = Date.now();
  const stale = new Date(now - 48 * 3600 * 1000).toISOString();
  const env = setup({ sheets: {
    Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
    Log: [LOG_HEADER, pendingLogRow('stale-1', 'model3', stale)],
    Rates: [RATES_HEADER, rateRowFor(stale)],
    Snapshots: [SNAPSHOTS_HEADER],
  } });
  const result = plain(env.call('syncApply_', [], new Date(now).toISOString()));
  assert.equal(result.pendingPruned, 1);
  assert.equal(plain(env.call('readLog_')).length, 0);
});

test('sync merges a session into an old pending start before pruning', () => {
  const now = Date.now();
  const start = new Date(now - 30 * 3600 * 1000).toISOString();
  const session = {
    startAt: start,
    endAt: new Date(Date.parse(start) + 3600 * 1000).toISOString(),
    kWh: 10,
    durationSec: 3600,
    teslaKey: 'k-1',
  };
  const env = setup({ sheets: {
    Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
    Log: [LOG_HEADER, pendingLogRow('pend-1', 'model3', start)],
    Rates: [RATES_HEADER, rateRowFor(start)],
    Snapshots: [SNAPSHOTS_HEADER],
  } });
  const result = plain(env.call('syncApply_', [session], new Date(now).toISOString()));
  assert.equal(result.matched, 1);
  assert.equal(result.pendingPruned, 0);
  const records = plain(env.call('readLog_'));
  assert.equal(records.length, 1);
  assert.equal(records[0].id, 'pend-1');
  assert.equal(records[0].car, 'model3');
  assert.equal(records[0].kWh, 10);
});

test('pending max age config clamps to the accepted range', () => {
  const env = setup();
  assert.equal(env.call('configInt_', { 'manual.pendingMaxAgeHours': '100' }, 'manual.pendingMaxAgeHours', 24), 72);
  assert.equal(env.call('configInt_', { 'manual.pendingMaxAgeHours': '1' }, 'manual.pendingMaxAgeHours', 24), 6);
  assert.equal(env.call('configInt_', {}, 'manual.pendingMaxAgeHours', 24), 24);
});

test('setup creates all three tabs and reports counts', () => {
  const env = setup();
  const result = plain(env.call('setup'));
  assert.equal(result.ok, true);
  assert.equal(result.cars, 0);
  assert.equal(result.records, 0);
  assert.equal(result.rates, 0);
  assert.match(result.sheetUrl, /\/d\/fake-sheet\/edit$/);
  for (const name of ['Log', 'Cars', 'Rates']) {
    assert.ok(env.spreadsheet.getSheetByName(name), name);
  }
  assert.equal(env.spreadsheet.getSheetByName('Ignored'), null);
});

test('charger status returns live power and charging state', () => {
  const env = setup({
    fetch: (url) => {
      if (url === TOKEN_URL) {
        return response(200, JSON.stringify({ access_token: 'access-1', expires_in: 3600 }));
      }
      if (url.includes('/charger_live_status')) {
        return response(200, JSON.stringify({
          response: {
            wall_connectors: [{
              wall_connector_state: 1,
              wall_connector_power: 7200,
              vin: '5YJ3E111111111111',
            }],
          },
        }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  let waits = 0;
  env.context.LockService = {
    getScriptLock: () => ({
      waitLock: () => { waits += 1; },
      releaseLock: () => {},
    }),
  };
  const result = receive(env, { status: '1' });
  assert.equal(result.ok, true);
  assert.equal(result.charging, true);
  assert.equal(result.powerW, 7200);
  assert.equal(result.available, true);
  assert.equal(result.energyWh, null);
  assert.ok(result.keys.includes('wall_connector_power'));
  assert.equal(result.keys.includes('vin'), true);
  assert.equal(waits, 0);
});

test('liveClaim creates one evidence-backed claim without repeated provider calls', () => {
  let visionCalls = 0;
  let vlmCalls = 0;
  const env = setup({
    props: { DEEPSEEK_API_KEY: 'key-1', CLOUD_VISION_API_KEY: 'key-1' },
    sheets: {
      Config: [
        ['key', 'value', 'updatedAt', 'notes'],
        ['vision.engine', 'plate+vlm', '', ''],
        ['vision.vlmModel', 'deepseek-flash', '', ''],
      ],
      Cars: [CARS_HEADER, ['ix3', 'iX3', 'TRUE', 'x']],
      CarPhotos: [['carId', 'fileId', 'lighting', 'active', 'createdAt'], ['ix3', 'ref-1', 'any', 'TRUE', '']],
      Snapshots: [['id', 'capturedAt', 'driveFileId'], ['snap-1', new Date().toISOString(), 'file-1']],
    },
    fetch: (url) => {
      if (url === TOKEN_URL) return response(200, JSON.stringify({ access_token: 'a', expires_in: 3600 }));
      if (url.includes('/charger_live_status')) {
        return response(200, JSON.stringify({
          response: { wall_connectors: [{ wall_connector_state: 1, wall_connector_power: 7000 }] },
        }));
      }
      if (url.includes('vision.googleapis.com')) {
        visionCalls += 1;
        return response(200, JSON.stringify({ responses: [{}] }));
      }
      if (url.includes('api.deepseek.com')) {
        vlmCalls += 1;
        return response(200, JSON.stringify({
          choices: [{ message: { content: '{"carId":"ix3","confidence":0.99,"reason":"reference match"}' } }],
        }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  env.driveFiles.push({ id: 'file-1', getBlob: () => ({ getBytes: () => [255, 216, 1] }) });
  env.driveFiles.push({ id: 'ref-1', getBlob: () => ({ getBytes: () => [255, 216, 2] }) });
  const first = plain(env.call('liveClaimAction_', { car: 'ix3' }));
  assert.equal(first.status, 'claimed');
  assert.equal(first.existing, false);
  assert.equal(vlmCalls, 1);
  const log = plain(env.call('readLog_'));
  assert.equal(log.length, 1);
  assert.equal(log[0].source, 'live');
  assert.equal(log[0].car, 'ix3');
  assert.equal(log[0].kWh, null);
  const second = plain(env.call('liveClaimAction_', { car: 'ix3' }));
  assert.equal(second.existing, true);
  assert.equal(vlmCalls, 1);
  assert.equal(visionCalls, 1);
});

test('liveClaim refuses when the charger is not charging', () => {
  let vlmCalls = 0;
  const env = setup({
    props: { DEEPSEEK_API_KEY: 'key-1', CLOUD_VISION_API_KEY: 'key-1' },
    sheets: {
      Config: [
        ['key', 'value', 'updatedAt', 'notes'],
        ['vision.engine', 'plate+vlm', '', ''],
        ['vision.vlmModel', 'deepseek-flash', '', ''],
      ],
      Cars: [CARS_HEADER, ['ix3', 'iX3', 'TRUE', 'x']],
      Snapshots: [['id', 'capturedAt', 'driveFileId'], ['snap-1', new Date().toISOString(), 'file-1']],
    },
    fetch: (url) => {
      if (url === TOKEN_URL) return response(200, JSON.stringify({ access_token: 'a', expires_in: 3600 }));
      if (url.includes('/charger_live_status')) {
        return response(200, JSON.stringify({ response: { wall_connectors: [{ wall_connector_state: 0, wall_connector_power: 0 }] } }));
      }
      if (url.includes('vision.googleapis.com') || url.includes('api.deepseek.com')) {
        vlmCalls += 1;
        throw new Error('provider must not be called when idle');
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  env.driveFiles.push({ id: 'file-1', getBlob: () => ({ getBytes: () => [255, 216, 1] }) });
  const result = plain(env.call('liveClaimAction_', { car: 'ix3' }));
  assert.equal(result.status, 'not_charging');
  assert.equal(vlmCalls, 0);
  assert.equal(plain(env.call('readLog_')).length, 0);
});

test('liveClaim refuses a match for another car', () => {
  const env = setup({
    props: { DEEPSEEK_API_KEY: 'key-1', CLOUD_VISION_API_KEY: 'key-1' },
    sheets: {
      Config: [
        ['key', 'value', 'updatedAt', 'notes'],
        ['vision.engine', 'plate+vlm', '', ''],
        ['vision.vlmModel', 'deepseek-flash', '', ''],
      ],
      Cars: [CARS_HEADER, ['ix3', 'iX3', 'TRUE', 'x'], ['vigo', 'Vigo', 'TRUE', 'x']],
      Snapshots: [['id', 'capturedAt', 'driveFileId'], ['snap-1', new Date().toISOString(), 'file-1']],
    },
    fetch: (url) => {
      if (url === TOKEN_URL) return response(200, JSON.stringify({ access_token: 'a', expires_in: 3600 }));
      if (url.includes('/charger_live_status')) {
        return response(200, JSON.stringify({ response: { wall_connectors: [{ wall_connector_state: 1, wall_connector_power: 7000 }] } }));
      }
      if (url.includes('vision.googleapis.com')) return response(200, JSON.stringify({ responses: [{}] }));
      if (url.includes('api.deepseek.com')) {
        return response(200, JSON.stringify({
          choices: [{ message: { content: '{"carId":"vigo","confidence":0.97,"reason":"silver suv"}' } }],
        }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  env.driveFiles.push({ id: 'file-1', getBlob: () => ({ getBytes: () => [255, 216, 1] }) });
  const result = plain(env.call('liveClaimAction_', { car: 'ix3' }));
  assert.equal(result.status, 'other_car');
  assert.equal(result.car, 'vigo');
  assert.equal(plain(env.call('readLog_')).length, 0);
});

test('sync fills a live claim whose time falls inside the session', () => {
  const now = Date.now();
  const sessionStart = new Date(now - 3 * 3600 * 1000).toISOString();
  const sessionEnd = new Date(now - 2 * 3600 * 1000).toISOString();
  const claimAt = new Date(now - 2.5 * 3600 * 1000).toISOString();
  const claimParts = hkParts(claimAt);
  const env = setup({
    sheets: {
      Log: [LOG_HEADER, ['live-1', claimAt, claimParts.date, claimParts.time, 'ix3', '', '', '', '', '', '', '', 'live']],
      Cars: [CARS_HEADER, ['ix3', 'iX3', 'TRUE', 'x', 1, '']],
      Rates: [RATES_HEADER, rateRowFor(claimAt)],
      Snapshots: [SNAPSHOTS_HEADER],
    },
  });
  const result = plain(env.call('syncApply_', [{
    startAt: sessionStart,
    endAt: sessionEnd,
    kWh: 10,
    durationSec: 3600,
    teslaKey: 'k-live',
  }], new Date(now).toISOString()));
  assert.equal(result.matched, 1);
  const records = plain(env.call('readLog_'));
  assert.equal(records.length, 1);
  assert.equal(records[0].id, 'live-1');
  assert.equal(records[0].car, 'ix3');
  assert.equal(records[0].source, 'tesla+live');
  assert.equal(records[0].startAt, sessionStart);
  assert.equal(records[0].kWh, 10);
});

test('sync uses a late live claim as the effective start for a plug-in session', () => {
  const sessionStart = '2026-12-06T09:31:33.000Z';
  const sessionEnd = '2026-12-06T15:13:59.000Z';
  const claimAt = '2026-12-06T15:03:01.000Z';
  const claimParts = hkParts(claimAt);
  const notificationHeader = [
    'id', 'eventKey', 'type', 'recordId', 'car', 'carName', 'startAt', 'endAt',
    'kWh', 'cost', 'status', 'attempts', 'lastError', 'createdAt', 'sentAt',
  ];
  const env = setup({
    sheets: {
      Log: [LOG_HEADER, ['live-1', claimAt, claimParts.date, claimParts.time, 'vigo', '', '', '', '', '', '', '', 'live']],
      Cars: [CARS_HEADER, ['vigo', 'Vigo', 'TRUE', 'x', 1, '']],
      Rates: [RATES_HEADER, rateRowFor(claimAt)],
      Snapshots: [SNAPSHOTS_HEADER],
      Notifications: [
        notificationHeader,
        ['n-start', 'live-1:start', 'start', 'live-1', 'vigo', 'Vigo', claimAt, '', '', '', 'sent', 1, '', claimAt, claimAt],
      ],
    },
  });
  const result = plain(env.call('syncApply_', [{
    startAt: sessionStart,
    endAt: sessionEnd,
    kWh: 39.658,
    durationSec: 20546,
    teslaKey: 'k-vigo',
  }], new Date().toISOString()));
  assert.equal(result.matched, 1);
  const record = plain(env.call('readLog_'))[0];
  assert.equal(record.startAt, claimAt);
  assert.equal(record.date, claimParts.date);
  assert.equal(record.time, claimParts.time);
  assert.equal(record.teslaStartAt, sessionStart);
  assert.equal(record.teslaEndAt, '2026-12-06T20:45:27.000Z');
  assert.equal(record.peakKWh, 0);
  assert.equal(record.offPeakKWh, 39.658);
  const split = plain(env.call('splitRecordForCar_', record, { id: 'vigo', peakFactor: 1 }, env.call('readRates_')));
  assert.equal(split.peakKWh, 0);
  assert.equal(split.offPeakKWh, 39.658);
  const end = plain(env.call('readNotifications_')).find((row) => row.eventKey === 'live-1:end');
  assert.equal(end.endAt, record.teslaEndAt);
});

test('latestImage returns the latest snapshot bytes', () => {
  const env = setup({ sheets: {
    Snapshots: [['id', 'capturedAt', 'driveFileId'], ['snap-1', new Date().toISOString(), 'file-1']],
  } });
  env.driveFiles.push({ id: 'file-1', getBlob: () => ({ getBytes: () => [255, 216, 9] }) });
  const result = plain(receive(env, { latestImage: '1' }));
  assert.equal(result.snapshot.id, 'snap-1');
  assert.equal(Buffer.from(result.image, 'base64')[0], 255);
});

test('hkStamp_ converts UTC into Hong Kong local time', () => {
  const env = setup();
  assert.equal(env.call('hkStamp_', '2026-11-22T09:33:20.000Z'), '2026-11-22 17:33:20');
  assert.equal(env.call('hkStamp_', 'not-a-date'), '');
});

test('snapshots store a Hong Kong local stamp column', () => {
  const env = setup();
  env.call('appendSnapshot_', {
    id: 'snap-1',
    capturedAt: '2026-11-22T09:33:20.000Z',
    driveFileId: 'f',
    driveUrl: 'u',
    width: 960,
    height: 750,
    bytes: 1,
    source: 'pi',
    createdAt: '2026-11-22T09:33:32.534Z',
    crop: '0:550:960:750',
  });
  const rows = env.values('Snapshots');
  const header = rows[0];
  assert.equal(rows[1][header.indexOf('本地時間（HKT）')], '2026-11-22 17:33:20');
});

test('backfillLocalTimeStamps fills missing local stamps', () => {
  const env = setup({ sheets: {
    Snapshots: [
      ['id', 'capturedAt', 'driveFileId', 'driveUrl', 'width', 'height', 'bytes', 'source', 'createdAt', 'crop'],
      ['snap-1', '2026-11-22T09:33:20.000Z', 'f', 'u', 960, 750, 1, 'pi', '2026-11-22T09:33:32.534Z', ''],
    ],
  } });
  const result = plain(env.call('backfillLocalTimeStamps'));
  assert.ok(result.filled >= 1);
  const rows = env.values('Snapshots');
  const header = rows[0];
  assert.equal(rows[1][header.indexOf('本地時間（HKT）')], '2026-11-22 17:33:20');
});

test('scheduled sync installs one idempotent trigger and can be removed', () => {
  const env = setup();
  const first = plain(env.call('installScheduledSync'));
  assert.equal(first.ok, true);
  assert.equal(first.minutes, 30);
  const second = plain(env.call('installScheduledSync'));
  assert.equal(second.replaced, 1);
  const triggers = env.context.ScriptApp._triggers;
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].getHandlerFunction(), 'scheduledSync');
  assert.equal(triggers[0].minutes, 30);
  const removed = plain(env.call('removeScheduledSync'));
  assert.equal(removed.removed, 1);
  assert.equal(env.context.ScriptApp._triggers.length, 0);
});

test('scheduled sync runs the normal sync path', () => {
  const env = setup();
  let calls = 0;
  env.context.syncAction_ = (data) => {
    calls += 1;
    return { matched: 0, scheduledArgs: Object.keys(data).length };
  };
  const result = plain(env.call('scheduledSync'));
  assert.equal(calls, 1);
  assert.equal(result.matched, 0);
  assert.equal(result.scheduledArgs, 0);
});

test('scheduled sync skips a full sync that ran in the last 30 minutes', () => {
  const env = setup();
  env.props.LAST_SYNC_AT = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  let calls = 0;
  env.context.syncAction_ = () => {
    calls += 1;
    return { matched: 0 };
  };
  const skipped = plain(env.call('scheduledSync'));
  assert.equal(calls, 0);
  assert.equal(skipped.skipped, 'recent');
  env.props.LAST_SYNC_AT = new Date(Date.now() - 31 * 60 * 1000).toISOString();
  const ran = plain(env.call('scheduledSync'));
  assert.equal(calls, 1);
  assert.equal(ran.matched, 0);
});

test('charger status is cached across concurrent polls', () => {
  let statusCalls = 0;
  const env = setup({
    fetch: (url) => {
      if (url === TOKEN_URL) {
        return response(200, JSON.stringify({ access_token: 'access-1', expires_in: 3600 }));
      }
      if (url.includes('/charger_live_status')) {
        statusCalls += 1;
        return response(200, JSON.stringify({
          response: { wall_connectors: [{ wall_connector_state: 1, wall_connector_power: 7200 }] },
        }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  const first = receive(env, { status: '1' });
  const second = receive(env, { status: '1' });
  assert.equal(first.charging, true);
  assert.equal(statusCalls, 1);
  assert.equal(first.sampledAt, second.sampledAt);
});

test('identify candidates retry provider errors only after the cooldown', () => {
  const env = setup();
  const now = Date.now();
  const base = { car: 'unassigned', teslaKey: 'k', suggestionStatus: 'error' };
  assert.equal(env.call('isIdentifyCandidate_', {
    ...base, identifiedAt: new Date(now - 3600 * 1000).toISOString(),
  }, now), false);
  assert.equal(env.call('isIdentifyCandidate_', {
    ...base, identifiedAt: new Date(now - 7 * 3600 * 1000).toISOString(),
  }, now), true);
  assert.equal(env.call('isIdentifyCandidate_', {
    ...base, suggestionStatus: 'rate_limited', identifiedAt: new Date(now).toISOString(),
  }, now), false);
  assert.equal(env.call('isIdentifyCandidate_', {
    ...base, suggestionStatus: 'matched', identifiedAt: new Date(now).toISOString(),
  }, now), false);
  assert.equal(env.call('isIdentifyCandidate_', { ...base, suggestionStatus: '', identifiedAt: null }, now), true);
  assert.equal(env.call('isIdentifyCandidate_', { car: 'model3', teslaKey: 'k', suggestionStatus: '' }, now), false);
});

test('doGet returns only the requested car records and the owner returns all records', () => {
  const env = setup({
    sheets: {
      Log: [
        LOG_HEADER,
        row(),
        row({ 0: 'leaf-1', 4: 'leaf', 11: 'din:leaf-1' }),
        row({ 0: 'unassigned-1', 4: 'unassigned', 11: 'din:u', 12: 'tesla' }),
        ['old-1', '2026-11-01T00:00:00.000Z', '2026-11-01', '08:00', '', '', '', '', '', '', '', '', 'legacy'],
      ],
      Cars: [
        CARS_HEADER,
        ['model3', 'Model 3', 'TRUE', 'x'],
        ['leaf', 'Leaf', 'TRUE', 'x'],
      ],
      Rates: [RATES_HEADER, RATE_ROW],
    },
  });
  const family = receive(env, { car: 'model3' });
  assert.equal(family.ok, true);
  assert.equal(family.car.name, 'Model 3');
  assert.equal(family.records.length, 1);
  assert.equal(family.records[0].id, 'rec-1');
  assert.equal(family.unassigned.length, 1);
  assert.equal(family.unassigned[0].id, 'unassigned-1');
  assert.equal(family.rates.length, 1);
  assert.ok(family.serverTime);

  const owner = receive(env, { owner: '1' });
  assert.equal(owner.ok, true);
  assert.equal(owner.cars.length, 2);
  assert.equal(owner.records.length, 4);
  assert.equal(owner.sheetUrl, 'https://docs.google.com/spreadsheets/d/fake-sheet/edit');
  assert.equal(receive(env, { owner: '' }).ok, true);
  assert.equal(receive(env, { car: 'missing' }).ok, false);
  assert.match(receive(env, { car: 'missing' }).error, /Unknown car: missing/);
  assert.match(receive(env, { car: 'BAD CAR' }).error, /Invalid car id/);
});

test('archiveOldUnassignedSessions hides old unassigned from family and preserves rows', () => {
  const oldIso = new Date(Date.now() - 60 * 86400000).toISOString();
  const recentIso = new Date(Date.now() - 2 * 86400000).toISOString();
  const archivedHeader = [...LOG_HEADER, 'archivedAt'];
  const env = setup({
    sheets: {
      Log: [
        archivedHeader,
        row({ 0: 'u-old', 1: oldIso, 4: 'unassigned', 11: 'din:old', 12: 'tesla' }),
        row({ 0: 'u-recent', 1: recentIso, 4: 'unassigned', 11: 'din:recent', 12: 'tesla' }),
        row({ 0: 'assigned-old', 1: oldIso, 4: 'model3', 5: 20, 6: 3600, 11: 'din:a', 12: 'tesla' }),
      ],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
      Rates: [RATES_HEADER, RATE_ROW],
    },
  });
  const result = plain(env.call('archiveOldUnassignedSessions', 30));
  assert.equal(result.ok, true);
  assert.equal(result.archived, 1);

  const records = plain(env.call('readLog_'));
  assert.ok(records.find((record) => record.id === 'u-old').archivedAt);
  assert.equal(records.find((record) => record.id === 'u-recent').archivedAt, null);
  assert.equal(records.find((record) => record.id === 'assigned-old').archivedAt, null);

  const family = receive(env, { car: 'model3' });
  assert.deepEqual(family.unassigned.map((record) => record.id), ['u-recent']);
  const owner = receive(env, { owner: '1' });
  assert.equal(owner.records.length, 2);
  assert.equal(owner.records.some((record) => record.id === 'u-old'), false);

  const again = plain(env.call('archiveOldUnassignedSessions', 30));
  assert.equal(again.archived, 0);
});

test('doGet latest returns the newest snapshot and its crop', () => {
  const env = setup({
    sheets: {
      Snapshots: [
        SNAPSHOTS_HEADER,
        latestSnapshotRow({ 0: 'snap-old', 1: '2026-11-21T08:00:00.000Z' }),
        latestSnapshotRow({ 0: 'snap-new', 1: '2026-11-21T09:07:07.000Z', 2: 'file-new' }),
      ],
    },
  });
  const result = receive(env, { latest: '1' });
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.id, 'snap-new');
  assert.equal(result.snapshot.capturedAt, '2026-11-21T09:07:07.000Z');
  assert.equal(result.snapshot.crop, 'full');
  assert.equal(Object.hasOwn(result.snapshot, 'driveFileId'), false);
  assert.equal(Object.hasOwn(result.snapshot, 'driveUrl'), false);
  assert.ok(result.serverTime);
});

test('doGet latest returns null when no snapshot exists', () => {
  const env = setup();
  const result = receive(env, { latest: '1' });
  assert.equal(result.ok, true);
  assert.equal(result.snapshot, null);
});

test('doGet latest picks the newest capturedAt when recent rows are unordered', () => {
  const env = setup({
    sheets: {
      Snapshots: [
        SNAPSHOTS_HEADER,
        latestSnapshotRow({ 0: 'snap-mid', 1: '2026-11-21T08:30:00.000Z' }),
        latestSnapshotRow({ 0: 'snap-newest', 1: '2026-11-21T09:07:07.000Z' }),
        latestSnapshotRow({ 0: 'snap-old', 1: '2026-11-21T08:00:00.000Z' }),
      ],
    },
  });
  assert.equal(receive(env, { latest: '1' }).snapshot.id, 'snap-newest');
});

test('doGet and doPost both serialize on the script lock', () => {
  const events = [];
  const env = setup({
    sheets: {
      Log: [LOG_HEADER],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
    },
  });
  env.context.LockService = {
    getScriptLock: () => ({
      waitLock: () => events.push('wait'),
      releaseLock: () => events.push('release'),
    }),
  };
  receive(env, { car: 'model3' });
  send(env, { id: 'lock-1', car: 'model3', startAt: '2026-11-14T05:00:00.000Z', date: '2026-11-14', time: '13:00' });
  assert.deepEqual(events, ['wait', 'release', 'wait', 'release']);
});

test('family delete is scoped to its car and releases a Tesla session to unassigned', () => {
  const env = setup({
    sheets: {
      Log: [
        LOG_HEADER,
        row(),
        row({ 0: 'leaf-1', 4: 'leaf', 11: 'din:leaf-1' }),
      ],
      Cars: [
        CARS_HEADER,
        ['model3', 'Model 3', 'TRUE', 'x'],
        ['leaf', 'Leaf', 'TRUE', 'x'],
      ],
    },
  });
  const wrong = send(env, { action: 'delete', id: 'leaf-1', car: 'model3' });
  assert.equal(wrong.ok, false);
  const result = send(env, { action: 'delete', id: 'rec-1', car: 'model3' });
  assert.equal(result.ok, true);
  assert.equal(result.deleted, true);
  assert.equal(result.released, true);
  const records = plain(env.call('readLog_'));
  const released = records.find((record) => record.id === 'rec-1');
  assert.equal(released.car, 'unassigned');
  assert.equal(released.source, 'tesla');
  assert.equal(released.kWh, 20);
  assert.equal(released.teslaKey, 'din:rec-1');
  assert.equal(released.startAt, '2026-11-14T05:00:00.000Z');

  const again = send(env, { action: 'delete', id: 'rec-1', car: 'model3' });
  assert.equal(again.ok, true);
  assert.equal(again.released, true);
  assert.equal(plain(env.call('readLog_')).length, 2);
});

test('family delete removes a manual start', () => {
  const env = setup({
    sheets: {
      Log: [
        LOG_HEADER,
        row({
          0: 'manual-1', 4: 'model3', 5: '', 6: '', 7: '', 8: '',
          9: '', 10: '', 11: '', 12: 'manual',
        }),
      ],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
    },
  });
  const result = send(env, { action: 'delete', id: 'manual-1', car: 'model3' });
  assert.equal(result.ok, true);
  assert.equal(result.deleted, true);
  assert.equal(result.released, false);
  assert.equal(plain(env.call('readLog_')).length, 0);
});

test('owner assign merges a nearby pending manual row', () => {
  const env = setup({
    sheets: {
      Log: [
        LOG_HEADER,
        row({
          0: 'unassigned-1', 4: 'unassigned', 11: 'din:a',
          7: '2026-11-14T05:05:00.000Z', 8: '2026-11-14T07:05:00.000Z',
        }),
        row({
          0: 'manual-1', 4: 'leaf', 5: '', 6: '', 7: '', 8: '',
          9: '', 10: '', 11: '', 12: 'manual',
        }),
      ],
      Cars: [
        CARS_HEADER,
        ['model3', 'Model 3', 'TRUE', 'x'],
        ['leaf', 'Leaf', 'TRUE', 'x'],
      ],
    },
  });
  const result = send(env, {
    action: 'assign',
    id: 'unassigned-1',
    car: 'leaf',
  });
  assert.equal(result.ok, true);
  assert.equal(result.merged, true);
  const records = plain(env.call('readLog_'));
  const target = records.find((record) => record.id === 'manual-1');
  assert.equal(target.car, 'leaf');
  assert.equal(target.source, 'tesla+manual');
  assert.equal(target.startAt, '2026-11-14T05:00:00.000Z');
  assert.equal(target.kWh, 20);
  assert.equal(target.teslaKey, 'din:a');
  assert.equal(records.some((record) => record.id === 'unassigned-1'), false);
  assert.equal(records.some((record) => record.id === 'manual-1'), true);
});

test('family claim merges an unassigned session into its nearby manual row', () => {
  const env = setup({
    sheets: {
      Log: [
        LOG_HEADER,
        row({
          0: 'unassigned-1', 4: 'unassigned', 11: 'din:a',
          7: '2026-11-14T05:05:00.000Z', 8: '2026-11-14T07:05:00.000Z',
        }),
        row({
          0: 'manual-1', 4: 'leaf', 5: '', 6: '', 7: '', 8: '',
          9: '', 10: '', 11: '', 12: 'manual',
        }),
      ],
      Cars: [
        CARS_HEADER,
        ['model3', 'Model 3', 'TRUE', 'x'],
        ['leaf', 'Leaf', 'TRUE', 'x'],
      ],
    },
  });
  const result = send(env, { action: 'claim', car: 'leaf', id: 'unassigned-1' });
  assert.equal(result.ok, true);
  assert.equal(result.merged, true);
  const records = plain(env.call('readLog_'));
  const target = records.find((record) => record.id === 'manual-1');
  assert.equal(target.car, 'leaf');
  assert.equal(target.source, 'tesla+manual');
  assert.equal(target.startAt, '2026-11-14T05:00:00.000Z');
  assert.equal(target.kWh, 20);
  assert.equal(target.teslaKey, 'din:a');
  assert.equal(records.some((record) => record.id === 'unassigned-1'), false);
});

test('family claim assigns an unassigned session directly when there is no manual row', () => {
  const env = setup({
    sheets: {
      Log: [
        LOG_HEADER,
        row({ 0: 'unassigned-1', 4: 'unassigned', 11: 'din:a', 12: 'tesla' }),
      ],
      Cars: [
        CARS_HEADER,
        ['model3', 'Model 3', 'TRUE', 'x'],
        ['leaf', 'Leaf', 'TRUE', 'x'],
      ],
    },
  });
  const result = send(env, { action: 'claim', car: 'leaf', id: 'unassigned-1' });
  assert.equal(result.ok, true);
  assert.equal(result.merged, false);
  const records = plain(env.call('readLog_'));
  const target = records.find((record) => record.id === 'unassigned-1');
  assert.equal(target.car, 'leaf');
  assert.equal(target.source, 'tesla');
  assert.equal(records.length, 1);
});

test('family claim rejects unknown cars and already-assigned records', () => {
  const env = setup({
    sheets: {
      Log: [
        LOG_HEADER,
        row({ 0: 'unassigned-1', 4: 'unassigned', 11: 'din:a', 12: 'tesla' }),
        row({ 0: 'assigned-1', 4: 'leaf', 11: 'din:b' }),
      ],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x'], ['leaf', 'Leaf', 'TRUE', 'x']],
    },
  });
  assert.equal(send(env, { action: 'claim', car: 'missing', id: 'unassigned-1' }).ok, false);
  assert.equal(send(env, { action: 'claim', car: 'leaf', id: 'assigned-1' }).ok, false);
});

test('unknown actions report an invalid action', () => {
  const env = setup({ sheets: { Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']] } });
  const result = send(env, { action: 'nope' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Invalid action/);
});

test('ignore records guest feedback and removes the session', () => {
  const env = setup({
    sheets: {
      Log: [LOG_HEADER, row({ 0: 'unassigned-1', 4: 'unassigned', 11: 'din:u', 12: 'tesla' })],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
      Rates: [RATES_HEADER, RATE_ROW],
    },
  });
  assert.equal(send(env, { action: 'ignore', id: 'unassigned-1' }).ok, true);
  const feedback = env.values('Feedback');
  assert.equal(feedback[1][3], 'manual');
  assert.equal(feedback[1][5], 'guest');
  const ignored = env.values('Ignored');
  assert.equal(ignored.length, 2);
  assert.equal(ignored[1][0], 'din:u');
  assert.equal(ignored[1][2], 'owner');
  assert.ok(ignored[1][1]);
  assert.equal(plain(env.call('readLog_')).length, 0);
});

test('ignore rejects an unknown record without recording feedback', () => {
  const env = setup({
    sheets: {
      Log: [LOG_HEADER, row({ 0: 'unassigned-1', 4: 'unassigned', 11: 'din:a' })],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
    },
  });
  const result = send(env, { action: 'ignore', id: 'missing-1' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Unknown record/);
  assert.equal(result.ignored, undefined);
  assert.equal(plain(env.call('readLog_')).length, 1);
  assert.equal(plain(env.call('readFeedback_')).length, 0);
});

test('ignore rejects an assigned record without deleting or recording feedback', () => {
  const env = setup({
    sheets: {
      Log: [LOG_HEADER, row({ 0: 'rec-1', 4: 'model3', 11: 'din:r', 12: 'tesla' })],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
      Rates: [RATES_HEADER, RATE_ROW],
    },
  });
  const result = send(env, { action: 'ignore', id: 'rec-1' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Only unassigned sessions can be ignored/);
  const records = plain(env.call('readLog_'));
  assert.equal(records.length, 1);
  assert.equal(records[0].car, 'model3');
  assert.equal(plain(env.call('readFeedback_')).length, 0);
});

test('reassign updates the car and records a correction', () => {
  const env = setup({
    sheets: {
      Log: [LOG_HEADER, row({ 0: 'rec-1', 4: 'model3', 11: 'din:r', 12: 'tesla' })],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x'], ['ix3', 'iX3', 'TRUE', 'x']],
      Rates: [RATES_HEADER, RATE_ROW],
    },
  });
  assert.equal(send(env, { action: 'reassign', id: 'rec-1', car: 'ix3' }).ok, true);
  assert.equal(plain(env.call('readLog_'))[0].car, 'ix3');
  assert.equal(env.values('Feedback')[1][5], 'ix3');
});

test('reassign recomputes the peak split with the new car peak factor', () => {
  const env = setup({
    sheets: {
      Log: [
        LOG_HEADER,
        row({
          0: 'rec-split', 1: '2026-11-14T09:00:00.000Z', 4: 'model3',
          5: 10, 6: 3600, 7: '2026-11-14T09:00:00.000Z',
          8: '2026-11-14T10:00:00.000Z', 9: 10, 10: 0, 11: 'din:split', 12: 'tesla',
        }),
      ],
      Cars: [
        [...CARS_HEADER, 'peakFactor'],
        ['model3', 'Model 3', 'TRUE', 'x', 1],
        ['ix3', 'iX3', 'TRUE', 'x', 0.25],
      ],
      Rates: [RATES_HEADER, RATE_ROW],
    },
  });
  const result = send(env, { action: 'reassign', id: 'rec-split', car: 'ix3' });
  assert.equal(result.ok, true);
  const record = plain(env.call('readLog_'))[0];
  assert.equal(record.car, 'ix3');
  assert.equal(record.peakKWh, 2.5);
  assert.equal(record.offPeakKWh, 7.5);
  assert.equal(env.values('Feedback')[1][5], 'ix3');
});

test('reassign rejects a same-car reassign without appending feedback', () => {
  const env = setup({
    sheets: {
      Log: [LOG_HEADER, row({ 0: 'rec-1', 4: 'model3', 11: 'din:r', 12: 'tesla' })],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x'], ['ix3', 'iX3', 'TRUE', 'x']],
      Rates: [RATES_HEADER, RATE_ROW],
    },
  });
  const result = send(env, { action: 'reassign', id: 'rec-1', car: 'model3' });
  assert.equal(result.ok, false);
  assert.match(result.error, /already belongs to this car/);
  assert.equal(plain(env.call('readLog_'))[0].car, 'model3');
  assert.equal(plain(env.call('readFeedback_')).length, 0);
});

test('reassign rejects an unassigned record and leaves it unassigned', () => {
  const env = setup({
    sheets: {
      Log: [LOG_HEADER, row({ 0: 'unassigned-1', 4: 'unassigned', 11: 'din:u', 12: 'tesla' })],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x'], ['ix3', 'iX3', 'TRUE', 'x']],
      Rates: [RATES_HEADER, RATE_ROW],
    },
  });
  const result = send(env, { action: 'reassign', id: 'unassigned-1', car: 'ix3' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Only assigned records can be reassigned/);
  assert.equal(plain(env.call('readLog_'))[0].car, 'unassigned');
  assert.equal(plain(env.call('readFeedback_')).length, 0);
});

test('sync matches a manual row, updates the cursor, and exposes the full result shape', () => {
  const env = setup({
    sheets: {
      Log: [
        LOG_HEADER,
        row({
          0: 'manual-1', 4: 'model3', 5: '', 6: '', 7: '', 8: '',
          9: '', 10: '', 11: '', 12: 'manual',
        }),
      ],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
      Rates: [RATES_HEADER, RATE_ROW],
    },
    fetch: (url) => {
      if (url === TOKEN_URL) {
        return response(200, JSON.stringify({ access_token: 'access-1', expires_in: 3600, refresh_token: 'refresh-2' }));
      }
      if (url.includes('/api/1/energy_sites/site-1/telemetry_history')) {
        return response(200, JSON.stringify({
          response: {
            telemetry_history: [{
              charge_start_time: { seconds: Math.floor(Date.parse(SESSION_START) / 1000) },
              charge_duration: { seconds: 7200 },
              energy_added_wh: 20000,
              target_id: 'target-1',
              din: 'din:sync',
            }],
          },
        }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  const result = send(env, { action: 'sync' });
  assert.equal(result.ok, true);
  assert.equal(result.matched, 1);
  assert.equal(result.unassigned, 0);
  assert.equal(result.fetched, 1);
  assert.equal(result.skipped, false);
  assert.equal(result.reconciled, 0);
  assert.equal(result.skippedExisting, 0);
  assert.equal(result.pendingManual, 0);
  const target = plain(env.call('readLog_')).find((record) => record.id === 'manual-1');
  assert.equal(target.kWh, 20);
  assert.equal(target.source, 'tesla+manual');
  assert.equal(target.teslaKey, `din:sync:${Math.floor(Date.parse(SESSION_START) / 1000)}`);
  assert.equal(target.startAt, '2026-11-14T05:00:00.000Z');
  assert.equal(target.teslaStartAt, SESSION_START);
  assert.ok(env.props.SYNC_CURSOR);
});

test('sync fetches Tesla outside the script lock and applies Sheet work under it', () => {
  const lock = {
    held: false,
    waits: 0,
    waitLock() {
      this.waits += 1;
      this.held = true;
    },
    releaseLock() {
      this.held = false;
    },
  };
  let telemetryLocked = null;
  const env = setup({
    sheets: {
      Log: [
        LOG_HEADER,
        row({
          0: 'manual-1', 4: 'model3', 5: '', 6: '', 7: '', 8: '',
          9: '', 10: '', 11: '', 12: 'manual',
        }),
      ],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
      Rates: [RATES_HEADER, RATE_ROW],
    },
    fetch: (url) => {
      if (url === TOKEN_URL) {
        return response(200, JSON.stringify({ access_token: 'access-1', expires_in: 3600 }));
      }
      if (url.includes('/api/1/energy_sites/site-1/telemetry_history')) {
        telemetryLocked = lock.held;
        return response(200, JSON.stringify({
          response: {
            telemetry_history: [{
              charge_start_time: { seconds: Math.floor(Date.parse(SESSION_START) / 1000) },
              charge_duration: { seconds: 7200 },
              energy_added_wh: 20000,
              target_id: 'target-1',
              din: 'din:sync',
            }],
          },
        }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  env.context.LockService = { getScriptLock: () => lock };

  const result = send(env, { action: 'sync' });
  assert.equal(result.ok, true);
  assert.equal(result.matched, 1);
  assert.equal(telemetryLocked, false);
  assert.equal(lock.held, false);
  // syncWindow_ + syncApply_ + identifyPending_'s locked candidate read.
  // Identify no longer reads the Sheet lock-free after the Tesla sync.
  assert.equal(lock.waits, 3);

  const again = send(env, { action: 'sync' });
  assert.equal(again.ok, true);
  assert.equal(again.matched, 0);
  assert.equal(again.skippedExisting, 1);
  assert.equal(plain(env.call('readLog_')).length, 1);
});

test('a failed Tesla fetch releases the sync lock and leaves Log unchanged', () => {
  const lock = {
    held: false,
    waitLock() { this.held = true; },
    releaseLock() { this.held = false; },
  };
  const env = setup({
    sheets: {
      Log: [
        LOG_HEADER,
        row({
          0: 'manual-1', 4: 'model3', 5: '', 6: '', 7: '', 8: '',
          9: '', 10: '', 11: '', 12: 'manual',
        }),
      ],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
    },
    fetch: (url) => {
      if (url === TOKEN_URL) {
        return response(200, JSON.stringify({ access_token: 'access-1', expires_in: 3600 }));
      }
      throw new Error('Tesla unavailable');
    },
  });
  env.context.LockService = { getScriptLock: () => lock };

  const result = send(env, { action: 'sync' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Tesla unavailable/);
  assert.equal(lock.held, false);
  const records = plain(env.call('readLog_'));
  assert.equal(records.length, 1);
  assert.equal(records[0].kWh, null);
  assert.equal(records[0].source, 'manual');
});

test('sync skips a session whose key is already in the Ignored tab', () => {
  const key = `din:legacy:${Math.floor(Date.parse(SESSION_START) / 1000)}`;
  const env = setup({
    sheets: {
      Log: [LOG_HEADER],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
      Rates: [RATES_HEADER, RATE_ROW],
      Ignored: [['teslaKey', 'createdAt', 'actor'], [key, '2026-11-14T00:00:00.000Z', 'owner']],
    },
    fetch: (url) => {
      if (url === TOKEN_URL) {
        return response(200, JSON.stringify({ access_token: 'access-1', expires_in: 3600 }));
      }
      if (url.includes('/api/1/energy_sites/site-1/telemetry_history')) {
        return response(200, JSON.stringify({
          response: {
            telemetry_history: [{
              charge_start_time: { seconds: Math.floor(Date.parse(SESSION_START) / 1000) },
              charge_duration: { seconds: 7200 },
              energy_added_wh: 20000,
              target_id: 'target-1',
              din: 'din:legacy',
            }],
          },
        }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  const result = send(env, { action: 'sync' });
  assert.equal(result.ok, true);
  assert.equal(result.fetched, 1);
  assert.equal(result.unassigned, 0);
  assert.equal(result.skippedExisting, 1);
  assert.equal(plain(env.call('readLog_')).length, 0);
});

test('an ignored session is not re-imported by the next owner sync', () => {
  const key = `din:u:${Math.floor(Date.parse(SESSION_START) / 1000)}`;
  const env = setup({
    sheets: {
      Log: [LOG_HEADER, row({ 0: 'unassigned-1', 4: 'unassigned', 11: key, 12: 'tesla' })],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
      Rates: [RATES_HEADER, RATE_ROW],
    },
    fetch: (url) => {
      if (url === TOKEN_URL) {
        return response(200, JSON.stringify({ access_token: 'access-1', expires_in: 3600 }));
      }
      if (url.includes('/api/1/energy_sites/site-1/telemetry_history')) {
        return response(200, JSON.stringify({
          response: {
            telemetry_history: [{
              charge_start_time: { seconds: Math.floor(Date.parse(SESSION_START) / 1000) },
              charge_duration: { seconds: 7200 },
              energy_added_wh: 20000,
              target_id: 'target-1',
              din: 'din:u',
            }],
          },
        }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  assert.equal(send(env, { action: 'ignore', id: 'unassigned-1' }).ok, true);
  assert.equal(plain(env.call('readLog_')).length, 0);

  const result = send(env, { action: 'sync' });
  assert.equal(result.ok, true);
  assert.equal(result.fetched, 1);
  assert.equal(result.unassigned, 0);
  assert.equal(result.skippedExisting, 1);
  assert.equal(plain(env.call('readLog_')).length, 0);
  assert.equal(env.values('Ignored').length, 2);
});

test('owner sync initializes a 30-day window; family sync without a manual row stays skipped', () => {
  const makeEnv = () => setup({
    sheets: { Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']] },
    fetch: (url) => {
      if (url === TOKEN_URL) {
        return response(200, JSON.stringify({ access_token: 'access-1', expires_in: 3600 }));
      }
      if (url.includes('/api/1/energy_sites/site-1/telemetry_history')) {
        return response(200, JSON.stringify({
          response: {
            telemetry_history: [{
              charge_start_time: { seconds: Math.floor(Date.parse(SESSION_START) / 1000) },
              charge_duration: { seconds: 3600 },
              energy_added_wh: 12000,
              target_id: 'target-1',
              din: 'din:init',
            }],
          },
        }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  const ownerEnv = makeEnv();
  const owner = send(ownerEnv, { action: 'sync' });
  assert.equal(owner.ok, true);
  assert.equal(owner.skipped, false);
  assert.equal(owner.fetched, 1);
  assert.equal(owner.unassigned, 1);
  assert.equal(plain(ownerEnv.call('readLog_'))[0].car, 'unassigned');

  const familyEnv = makeEnv();
  const family = send(familyEnv, { action: 'sync', car: 'model3' });
  assert.equal(family.ok, true);
  assert.equal(family.skipped, true);
  assert.equal(family.fetched, 0);
  assert.equal(plain(familyEnv.call('readLog_')).length, 0);
});

test('a family-triggered full sync identifies and stamps LAST_SYNC_AT without opening the initial window', () => {
  const makeEnv = () => setup({
    sheets: { Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']] },
    fetch: (url) => {
      if (url === TOKEN_URL) {
        return response(200, JSON.stringify({ access_token: 'access-1', expires_in: 3600 }));
      }
      if (url.includes('/api/1/energy_sites/site-1/telemetry_history')) {
        return response(200, JSON.stringify({
          response: {
            telemetry_history: [{
              charge_start_time: { seconds: Math.floor(Date.parse(SESSION_START) / 1000) },
              charge_duration: { seconds: 3600 },
              energy_added_wh: 12000,
              target_id: 'target-1',
              din: 'din:init',
            }],
          },
        }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  const fresh = makeEnv();
  const skipped = send(fresh, { action: 'sync', family: true });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.skipped, true);
  assert.equal(fresh.props.LAST_SYNC_AT, undefined);

  const env = makeEnv();
  env.props.SYNC_CURSOR = SESSION_START;
  const result = send(env, { action: 'sync', family: true });
  assert.equal(result.ok, true);
  assert.equal(result.skipped, false);
  assert.equal(result.fetched, 1);
  assert.ok(result.vision);
  assert.ok(env.props.LAST_SYNC_AT);

  const carEnv = makeEnv();
  carEnv.props.SYNC_CURSOR = SESSION_START;
  send(carEnv, { action: 'sync', car: 'model3' });
  assert.equal(carEnv.props.LAST_SYNC_AT, undefined);
});

test('sync reconciles an existing unassigned session into the matching manual row', () => {
  const env = setup({
    sheets: {
      Log: [
        LOG_HEADER,
        row({
          0: 'unassigned-old', 4: 'unassigned', 11: 'din:old', 12: 'tesla',
          7: '2026-11-14T05:05:00.000Z', 8: '2026-11-14T07:05:00.000Z',
        }),
        row({
          0: 'manual-new', 4: 'leaf', 5: '', 6: '', 7: '', 8: '',
          9: '', 10: '', 11: '', 12: 'manual',
        }),
      ],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x'], ['leaf', 'Leaf', 'TRUE', 'x']],
    },
    fetch: (url) => {
      if (url === TOKEN_URL) {
        return response(200, JSON.stringify({ access_token: 'access-1', expires_in: 3600 }));
      }
      if (url.includes('/api/1/energy_sites/site-1/telemetry_history')) {
        return response(200, JSON.stringify({ response: { telemetry_history: [] } }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  const result = send(env, { action: 'sync' });
  assert.equal(result.ok, true);
  assert.equal(result.reconciled, 1);
  assert.equal(result.matched, 0);
  assert.equal(result.unassigned, 0);
  assert.equal(result.fetched, 0);
  assert.equal(result.skipped, false);
  assert.equal(result.skippedExisting, 0);
  assert.equal(result.pendingManual, 0);
  const records = plain(env.call('readLog_'));
  const target = records.find((record) => record.id === 'manual-new');
  assert.equal(target.car, 'leaf');
  assert.equal(target.source, 'tesla+manual');
  assert.equal(target.startAt, '2026-11-14T05:00:00.000Z');
  assert.equal(target.teslaKey, 'din:old');
  assert.equal(target.kWh, 20);
  assert.equal(records.some((record) => record.id === 'unassigned-old'), false);
});

test('refreshRates updates the Rates tab', () => {
  const fuelPage = `
2026年每月燃料調整費
2026年
1月
2月
3月
4月
5月
6月
7月
8月
9月
10月
11月
燃料調整費
(每度電港仙)
39.4
39.4
39.2
39.8
40.4
42.6
43.5
45.0*
45.1*
46.2*
47.4
2026年11月1日起，燃料調整費為每度電47.4港仙。
`;
  const tariffPage = `
非高峰用電時間
（每日晚上十一時至翌日下午四時）
94.5
高峰用電時間
（每日下午四時至晚上十一時）
137.5
`;
  const env = setup({
    sheets: { Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']] },
    fetch: (url) => {
      if (url === FUEL_URL) return response(200, fuelPage);
      if (url === TARIFF_URL) return response(200, tariffPage);
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  const result = send(env, { action: 'refreshRates' });
  assert.equal(result.ok, true);
  assert.equal(result.updated, 11);
  assert.equal(plain(env.call('readRates_')).length, 11);
});

test('refreshRates rejects implausible tariff values without writing', () => {
  const env = setup({
    sheets: { Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']] },
    fetch: (url) => {
      if (url === FUEL_URL) {
        return response(200, `
2026年11月1日起，燃料調整費為**每度電47.4港仙**。
## 2026年每月燃料調整費
2026年
1月
2月
3月
4月
5月
6月
7月
8月
9月
10月
11月
燃料調整費
(每度電港仙)
39.4
39.4
39.2
39.8
40.4
42.6
43.5
45.0*
45.1*
46.2*
47.4
`);
      }
      if (url === TARIFF_URL) {
        return response(200, '非高峰用電時間\n94.5\n高峰用電時間\n80.5\n');
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  const result = send(env, { action: 'refreshRates' });
  assert.equal(result.ok, false);
  assert.match(result.error, /CLP/);
  assert.equal(plain(env.call('readRates_')).length, 0);
});

test('bill action saves a bill and the owner payload returns it without duplicates', () => {
  const env = setup();
  const bill = {
    periodStart: '2026-10-03',
    periodEnd: '2026-11-04',
    cutoff: '2026-11-04T14:59:27.000Z',
    units: 886,
    peakKWh: 77,
    offPeakKWh: 809,
    energyCharge: 870.39,
    fuelCharge: 410.32,
    others: -0.71,
    total: 1280,
    fileName: 'clp-bill.pdf',
  };
  const saved = send(env, { action: 'bill', bill });
  assert.equal(saved.ok, true);
  assert.equal(saved.bill.units, 886);
  assert.equal(saved.bill.total, 1280);
  assert.ok(saved.bill.savedAt);

  const owner = receive(env, { owner: '1' });
  assert.equal(owner.bills.length, 1);
  assert.equal(owner.bills[0].periodEnd, '2026-11-04');
  assert.equal(owner.bills[0].peakKWh, 77);

  send(env, { action: 'bill', bill: { ...bill, total: 1281 } });
  const again = receive(env, { owner: '1' });
  assert.equal(again.bills.length, 1);
  assert.equal(again.bills[0].total, 1281);
});

test('saving a bill calibrates per-car peak factors and recomputes splits', () => {
  const env = setup({
    sheets: {
      Log: [
        LOG_HEADER,
        ['ix3-oct', '2026-10-10T10:00:00.000Z', '2026-10-10', '18:00', 'ix3', 100, 7200,
          '2026-10-10T10:00:00.000Z', '2026-10-10T12:00:00.000Z', 100, 0, 'din:ix3-oct', 'tesla'],
        ['m3-oct', '2026-10-20T10:00:00.000Z', '2026-10-20', '18:00', 'model3', 80, 7200,
          '2026-10-20T10:00:00.000Z', '2026-10-20T12:00:00.000Z', 80, 0, 'din:m3-oct', 'tesla'],
      ],
      Cars: [
        [...CARS_HEADER, 'peakFactor'],
        ['ix3', 'iX3', 'TRUE', 'x', 1],
        ['model3', 'Model 3', 'TRUE', 'x', 1],
      ],
      Rates: [
        RATES_HEADER,
        ['2026-10', 94.5, 137.5, 46.2, 0, '16:00', '23:00', 'clp', '2026-10-01T00:00:00.000Z', 'FALSE'],
      ],
    },
  });
  const saved = send(env, {
    action: 'bill',
    bill: {
      periodStart: '2026-10-03',
      periodEnd: '2026-11-04',
      cutoff: '2026-11-04T14:59:27.000Z',
      units: 180,
      peakKWh: 98,
      offPeakKWh: 82,
      total: 500,
    },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.calibration.applied, true);
  assert.equal(saved.calibration.billsUsed, 1);
  assert.deepEqual(
    saved.calibration.updatedCars.map((car) => [car.id, car.from, car.to]),
    [['model3', 1, 0]],
  );
  assert.deepEqual(
    plain(env.call('readCars_')).map((car) => [car.id, car.peakFactor]),
    [['ix3', 1], ['model3', 0]],
  );
  const log = plain(env.call('readLog_'));
  const model3 = log.find((record) => record.id === 'm3-oct');
  assert.equal(model3.peakKWh, 0);
  assert.equal(model3.offPeakKWh, 80);
  const ix3 = log.find((record) => record.id === 'ix3-oct');
  assert.equal(ix3.peakKWh, 100);
  assert.equal(ix3.offPeakKWh, 0);
});

test('claiming an unassigned session applies the car peak factor', () => {
  const env = setup({
    sheets: {
      Log: [
        LOG_HEADER,
        ['u-1', '2026-11-14T10:00:00.000Z', '2026-11-14', '18:00', 'unassigned', 12, 3600,
          '2026-11-14T10:00:00.000Z', '2026-11-14T11:00:00.000Z', 12, 0, 'din:u-1', 'tesla'],
      ],
      Cars: [
        [...CARS_HEADER, 'peakFactor'],
        ['model3', 'Model 3', 'TRUE', 'x', 0],
      ],
      Rates: [RATES_HEADER, RATE_ROW],
    },
  });
  const claimed = send(env, { action: 'claim', car: 'model3', id: 'u-1' });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.assigned, true);
  const record = plain(env.call('readLog_')).find((item) => item.id === 'u-1');
  assert.equal(record.car, 'model3');
  assert.equal(record.peakKWh, 0);
  assert.equal(record.offPeakKWh, 12);
});

test('bill calibration skips periods without assigned car labels', () => {
  const env = setup({
    sheets: {
      Log: [
        LOG_HEADER,
        ['u-1', '2026-10-10T10:00:00.000Z', '2026-10-10', '18:00', 'unassigned', 100, 7200,
          '2026-10-10T10:00:00.000Z', '2026-10-10T12:00:00.000Z', 100, 0, 'din:u-1', 'tesla'],
      ],
      Cars: [...CARS_HEADER],
      Rates: [
        RATES_HEADER,
        ['2026-10', 94.5, 137.5, 46.2, 0, '16:00', '23:00', 'clp', '2026-10-01T00:00:00.000Z', 'FALSE'],
      ],
    },
  });
  const saved = send(env, {
    action: 'bill',
    bill: {
      periodStart: '2026-10-03',
      periodEnd: '2026-11-04',
      cutoff: '2026-11-04T14:59:27.000Z',
      units: 100,
      peakKWh: 60,
      offPeakKWh: 40,
      total: 300,
    },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.calibration.applied, false);
  assert.equal(saved.calibration.reason, 'insufficient labeled data');
  assert.deepEqual(
    saved.calibration.skipped.map((item) => [item.label, item.reason]),
    [['2026-11-04', 'unlabeled sessions']],
  );
});

test('bill action rejects missing and invalid bills', () => {
  const env = setup();
  const missing = send(env, { action: 'bill' });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /Missing bill/);

  const badCutoff = send(env, {
    action: 'bill',
    bill: {
      periodStart: '2026-10-03',
      periodEnd: '2026-11-04',
      cutoff: 'not-a-date',
      units: 886,
      total: 1280,
    },
  });
  assert.equal(badCutoff.ok, false);
  assert.match(badCutoff.error, /cutoff/i);

  const badSplit = send(env, {
    action: 'bill',
    bill: {
      periodStart: '2026-10-03',
      periodEnd: '2026-11-04',
      cutoff: '2026-11-04T14:59:27.000Z',
      units: 886,
      peakKWh: 70,
      offPeakKWh: 700,
      total: 1280,
    },
  });
  assert.equal(badSplit.ok, false);
  assert.match(badSplit.error, /do not add up/);
});

test('publishBill blocks unassigned sessions and family sees only published shares', () => {
  const env = setup({
    sheets: {
      Log: [
        LOG_HEADER,
        ['ix3-1', '2026-10-10T10:00:00.000Z', '2026-10-10', '18:00', 'ix3', 100, 7200,
          '2026-10-10T10:00:00.000Z', '2026-10-10T12:00:00.000Z', 100, 0, 'din:ix3-1', 'tesla'],
        ['u-1', '2026-10-12T10:00:00.000Z', '2026-10-12', '18:00', 'unassigned', 20, 3600,
          '2026-10-12T10:00:00.000Z', '2026-10-12T11:00:00.000Z', 20, 0, 'din:u-1', 'tesla'],
      ],
      Cars: [
        [...CARS_HEADER, 'peakFactor'],
        ['ix3', 'iX3', 'TRUE', 'x', 1],
        ['model3', 'Model 3', 'TRUE', 'x', 1],
      ],
      Rates: [
        RATES_HEADER,
        ['2026-10', 94.5, 137.5, 46.2, 0, '16:00', '23:00', 'clp', '2026-10-01T00:00:00.000Z', 'FALSE'],
      ],
    },
  });
  const bill = {
    periodStart: '2026-10-03',
    periodEnd: '2026-11-04',
    cutoff: '2026-11-04T14:59:27.000Z',
    units: 120,
    peakKWh: 120,
    offPeakKWh: 0,
    total: 300,
  };
  const saved = send(env, { action: 'bill', bill });
  assert.equal(saved.ok, true);
  assert.equal(saved.bill.publishedAt, '');
  assert.deepEqual(receive(env, { car: 'ix3' }).bills, []);

  const blocked = send(env, { action: 'publishBill', periodStart: '2026-10-03', periodEnd: '2026-11-04' });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /unassigned/);

  const claimed = send(env, { action: 'claim', car: 'ix3', id: 'u-1' });
  assert.equal(claimed.ok, true);
  const published = send(env, { action: 'publishBill', periodStart: '2026-10-03', periodEnd: '2026-11-04' });
  assert.equal(published.ok, true);
  assert.ok(published.bill.publishedAt);
  assert.equal(receive(env, { owner: '1' }).bills[0].publishedAt, published.bill.publishedAt);

  const family = receive(env, { car: 'ix3' });
  assert.equal(family.bills.length, 1);
  assert.equal(family.bills[0].periodEnd, '2026-11-04');
  assert.equal(family.bills[0].myKWh, 120);
  assert.equal(family.bills[0].myShare, 1);
  assert.equal(family.bills[0].myAmount, 300);
  assert.equal(receive(env, { car: 'model3' }).bills[0].myAmount, 0);

  env.spreadsheet.getSheetByName('Log').appendRow([
    'u-2', '2026-10-15T10:00:00.000Z', '2026-10-15', '18:00', 'unassigned', 10, 3600,
    '2026-10-15T10:00:00.000Z', '2026-10-15T11:00:00.000Z', 10, 0, 'din:u-2', 'tesla',
  ]);
  assert.deepEqual(receive(env, { car: 'ix3' }).bills, []);
  const republish = send(env, { action: 'publishBill', periodStart: '2026-10-03', periodEnd: '2026-11-04' });
  assert.equal(republish.ok, false);
  assert.match(republish.error, /unassigned/);

  send(env, { action: 'bill', bill: { ...bill, total: 310 } });
  assert.equal(receive(env, { owner: '1' }).bills[0].publishedAt, '');
});

test('publishBill enqueues one bill notification with active zero cars', () => {
  const env = setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET },
    sheets: {
      Cars: [
        CARS_HEADER,
        ['vigo', 'Vigo', 'TRUE', 'x'],
        ['ix3', 'iX3', 'TRUE', 'x'],
        ['model3', 'Model 3', 'TRUE', 'x'],
        ['leaf', 'Leaf', 'FALSE', 'x'],
      ],
      Log: [
        LOG_HEADER,
        ['vigo-1', '2026-10-10T10:00:00.000Z', '2026-10-10', '18:00', 'vigo', 60, 3600,
          '2026-10-10T10:00:00.000Z', '2026-10-10T11:00:00.000Z', 0, 60, 'din:vigo-1', 'tesla'],
        ['ix3-1', '2026-10-11T10:00:00.000Z', '2026-10-11', '18:00', 'ix3', 40, 3600,
          '2026-10-11T10:00:00.000Z', '2026-10-11T11:00:00.000Z', 0, 40, 'din:ix3-1', 'tesla'],
      ],
      Rates: [RATES_HEADER, rateRowFor('2026-10-10T10:00:00.000Z')],
      Snapshots: [SNAPSHOTS_HEADER],
    },
  });
  const bill = {
    periodStart: '2026-10-03',
    periodEnd: '2026-11-04',
    cutoff: '2026-11-04T22:59:27+08:00',
    units: 100,
    peakKWh: 0,
    offPeakKWh: 100,
    total: 100,
  };
  assert.equal(send(env, { action: 'bill', bill }).ok, true);
  const published = send(env, {
    action: 'publishBill', periodStart: bill.periodStart, periodEnd: bill.periodEnd,
  });
  assert.equal(published.ok, true);
  assert.equal(published.notificationQueued, true);

  const notes = plain(env.call('readNotifications_')).filter((row) => row.type === 'bill');
  assert.equal(notes.length, 1);
  assert.match(notes[0].eventKey, /^bill:2026-10-03:2026-11-04:[0-9a-f]{64}$/);
  assert.deepEqual(notes[0].payload.rows.map((row) => [row.id, row.kWh, row.amount]), [
    ['vigo', 60, 60],
    ['ix3', 40, 40],
    ['model3', 0, 0],
  ]);

  const again = send(env, {
    action: 'publishBill', periodStart: bill.periodStart, periodEnd: bill.periodEnd,
  });
  assert.equal(again.ok, true);
  assert.equal(plain(env.call('readNotifications_')).filter((row) => row.type === 'bill').length, 1);

  env.call('updateNotification_', notes[0].id, {
    status: 'failed', attempts: 3, lastError: 'network',
  });
  const retried = send(env, {
    action: 'publishBill', periodStart: bill.periodStart, periodEnd: bill.periodEnd,
  });
  assert.equal(retried.ok, true);
  const retriedNotes = plain(env.call('readNotifications_')).filter((row) => row.type === 'bill');
  assert.equal(retriedNotes.length, 1);
  assert.equal(retriedNotes[0].status, 'pending');
  assert.equal(retriedNotes[0].attempts, 0);
  assert.equal(retriedNotes[0].lastError, '');

  assert.equal(send(env, { action: 'bill', bill: { ...bill, total: 200 } }).ok, true);
  const changed = send(env, {
    action: 'publishBill', periodStart: bill.periodStart, periodEnd: bill.periodEnd,
  });
  assert.equal(changed.ok, true);
  const changedNotes = plain(env.call('readNotifications_')).filter((row) => row.type === 'bill');
  assert.equal(changedNotes.length, 2);
  assert.notEqual(changedNotes[1].eventKey, notes[0].eventKey);
  assert.deepEqual(changedNotes[1].payload.rows.map((row) => [row.id, row.amount]), [
    ['vigo', 120],
    ['ix3', 80],
    ['model3', 0],
  ]);

  const at = new Date().toISOString();
  const signature = crypto.createHmac('sha256', SNAPSHOT_SECRET)
    .update(`outbox\n${at}`).digest('hex');
  const outbox = send(env, { action: 'outbox', at, signature });
  const pendingBillRows = plain(outbox.notifications).filter((item) => item.type === 'bill');
  assert.equal(pendingBillRows.length, 2);
  const changedPending = pendingBillRows.find((item) => (
    JSON.stringify(item.payload.rows.map((row) => row.amount)) === JSON.stringify([120, 80, 0])
  ));
  assert.ok(changedPending, 'the changed allocation is the pending row with 120/80/0');
  assert.equal(changedPending.eventKey, changedNotes[1].eventKey);
  assert.deepEqual(changedPending.payload.rows.map((row) => row.id), [
    'vigo', 'ix3', 'model3',
  ]);
});

test('billNotificationRows_ keeps usage, drops inactive zero cars, and appends active zero cars in Cars order', () => {
  const env = setup();
  const allocation = {
    rows: [
      { id: 'ix3', name: 'iX3', kWh: 40, amount: 80 },
      { id: 'leaf', name: 'Leaf', kWh: 10, amount: 20 },
    ],
  };
  const cars = [
    { id: 'model3', name: 'Model 3', active: true },
    { id: 'vigo', name: 'Vigo', active: true },
    { id: 'ix3', name: 'iX3', active: true },
    { id: 'leaf', name: 'Leaf', active: false },
    { id: 'spare', name: 'Spare', active: false },
  ];
  const rows = plain(env.call('billNotificationRows_', allocation, cars));
  assert.deepEqual(rows.map((row) => [row.id, row.kWh, row.amount]), [
    ['ix3', 40, 80],
    ['leaf', 10, 20],
    ['model3', 0, 0],
    ['vigo', 0, 0],
  ]);
});

test('billNotificationRows_ never duplicates a zero-usage car or a duplicate Cars row', () => {
  const env = setup();
  const allocation = { rows: [{ id: 'model3', name: 'Model 3', kWh: 0, amount: 0 }] };
  const cars = [
    { id: 'model3', name: 'Model 3', active: true },
    { id: 'vigo', name: 'Vigo', active: true },
    { id: 'vigo', name: 'Vigo duplicate row', active: true },
    { id: 'constructor', name: 'Constructor', active: true },
  ];
  const rows = plain(env.call('billNotificationRows_', allocation, cars));
  assert.deepEqual(rows.map((row) => [row.id, row.kWh, row.amount]), [
    ['model3', 0, 0],
    ['vigo', 0, 0],
    ['constructor', 0, 0],
  ]);
});

test('billNotificationEventKey_ ignores car names so a name-only correction does not re-broadcast', () => {
  const env = setup();
  const bill = { periodStart: '2026-10-03', periodEnd: '2026-11-04' };
  const rows = [
    { id: 'vigo', name: 'Vigo', kWh: 60, amount: 60 },
    { id: 'ix3', name: 'iX3', kWh: 40, amount: 40 },
  ];
  const renamed = [
    { id: 'vigo', name: 'Vigo (new plate)', kWh: 60, amount: 60 },
    { id: 'ix3', name: 'iX3 Long Range', kWh: 40, amount: 40 },
  ];
  const key = env.call('billNotificationEventKey_', bill, rows);
  assert.match(key, /^bill:2026-10-03:2026-11-04:[0-9a-f]{64}$/);
  assert.equal(env.call('billNotificationEventKey_', bill, renamed), key);
  assert.equal(env.call('billNotificationEventKey_', bill, renamed.slice().reverse()), key);
  assert.notEqual(
    env.call('billNotificationEventKey_', bill, [{ id: 'vigo', name: 'Vigo', kWh: 60, amount: 61 }]),
    key,
  );
});

test('publishBill does not enqueue when blocked or when enqueue throws', () => {
  const env = setup({
    sheets: {
      Cars: [CARS_HEADER, ['vigo', 'Vigo', 'TRUE', 'x']],
      Log: [
        LOG_HEADER,
        ['u-1', '2026-10-12T10:00:00.000Z', '2026-10-12', '18:00', 'unassigned', 20, 3600,
          '2026-10-12T10:00:00.000Z', '2026-10-12T11:00:00.000Z', 0, 20, 'din:u-1', 'tesla'],
      ],
      Rates: [RATES_HEADER, rateRowFor('2026-10-12T10:00:00.000Z')],
      Snapshots: [SNAPSHOTS_HEADER],
    },
  });
  const bill = {
    periodStart: '2026-10-03', periodEnd: '2026-11-04', cutoff: '2026-11-04T22:59:27+08:00',
    units: 100, peakKWh: 0, offPeakKWh: 100, total: 100,
  };
  send(env, { action: 'bill', bill });
  const blocked = send(env, { action: 'publishBill', periodStart: bill.periodStart, periodEnd: bill.periodEnd });
  assert.equal(blocked.ok, false);
  assert.equal(plain(env.call('readNotifications_')).filter((row) => row.type === 'bill').length, 0);

  send(env, { action: 'claim', car: 'vigo', id: 'u-1' });
  env.run("enqueueNotification_ = function () { throw new Error('notification down'); };");
  const published = send(env, { action: 'publishBill', periodStart: bill.periodStart, periodEnd: bill.periodEnd });
  assert.equal(published.ok, true);
  assert.equal(published.notificationQueued, false);
  assert.equal(plain(env.call('readNotifications_')).filter((row) => row.type === 'bill').length, 0);
  // ok:true alone is the generic doPost envelope, so prove the publish happened
  // even though the enqueue threw: the response bill and the stored bill must
  // both carry a publishedAt timestamp.
  assert.ok(published.bill && published.bill.publishedAt, 'published bill should carry publishedAt');
  const storedBill = plain(env.call('readBills_')).filter(
    (row) => row.periodStart === bill.periodStart && row.periodEnd === bill.periodEnd,
  )[0];
  assert.ok(storedBill && storedBill.publishedAt, 'stored bill should remain published after enqueue failure');
});

const SNAPSHOT_SECRET = 'test-relay-secret';

function snapshotBody(overrides = {}) {
  const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
  const body = {
    action: 'snapshot',
    id: 'snap-' + Math.floor(Date.now() / 1000),
    capturedAt: new Date().toISOString(),
    width: 1920,
    height: 1080,
    image,
    ...overrides,
  };
  const canonical = [body.id, body.capturedAt, body.width, body.height, body.image].join('\n');
  body.signature = crypto.createHmac('sha256', SNAPSHOT_SECRET).update(canonical).digest('hex');
  return body;
}

test('snapshot ingest verifies HMAC, stores one Drive file, and is idempotent', () => {
  const env = setup({ props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET } });
  const body = snapshotBody();
  const first = send(env, body);
  assert.equal(first.ok, true);
  assert.equal(first.stored, true);
  assert.equal(env.driveFiles.length, 1);
  assert.equal(env.values('Snapshots').length, 2);

  const second = send(env, body);
  assert.equal(second.ok, true);
  assert.equal(second.existing, true);
  assert.equal(env.driveFiles.length, 1);
});

test('snapshot ingest stores the current Config crop on the Snapshots row', () => {
  const env = setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET },
    sheets: {
      Config: [
        ['key', 'value', 'updatedAt', 'notes'],
        ['relay.crop', '10:20:800:600', '', ''],
      ],
    },
  });
  assert.equal(send(env, snapshotBody()).ok, true);
  const rows = env.values('Snapshots');
  const crop = rows[0].indexOf('crop');
  assert.notEqual(crop, -1);
  assert.equal(rows[1][crop], '10:20:800:600');

  const blank = setup({ props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET } });
  assert.equal(send(blank, snapshotBody()).ok, true);
  const blankRows = blank.values('Snapshots');
  assert.equal(blankRows[1][blankRows[0].indexOf('crop')], '');
});

test('snapshot ingest rejects a bad signature and an old timestamp', () => {
  const env = setup({ props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET } });
  const bad = snapshotBody();
  bad.signature = '00';
  assert.equal(send(env, bad).ok, false);
  assert.match(send(env, bad).error, /signature/i);

  const old = snapshotBody({ capturedAt: '2026-11-01T00:00:00.000Z' });
  assert.equal(send(env, old).ok, false);
  assert.match(send(env, old).error, /timestamp/i);
});

test('sync attaches the nearest snapshot URL to a new unassigned session', () => {
  const env = setup({
    sheets: {
      Log: [LOG_HEADER],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
      Rates: [RATES_HEADER, RATE_ROW],
      Snapshots: [
        ['id', 'capturedAt', 'driveFileId', 'driveUrl', 'width', 'height', 'bytes', 'source', 'createdAt'],
        ['snap-1', '2026-11-14T05:04:00.000Z', 'file-1', 'https://drive.google.com/file/d/file-1/view', 1920, 1080, 1000, 'pi', '2026-11-14T05:04:01.000Z'],
      ],
    },
    fetch: (url) => {
      if (url === TOKEN_URL) {
        return response(200, JSON.stringify({ access_token: 'access-1', expires_in: 3600, refresh_token: 'refresh-2' }));
      }
      if (url.includes('/api/1/energy_sites/site-1/telemetry_history')) {
        return response(200, JSON.stringify({
          response: {
            telemetry_history: [{
              charge_start_time: { seconds: Math.floor(Date.parse(SESSION_START) / 1000) },
              charge_duration: { seconds: 3600 },
              energy_added_wh: 12000,
              target_id: 'target-1',
              din: 'din:evidence',
            }],
          },
        }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  const result = send(env, { action: 'sync' });
  assert.equal(result.ok, true);
  assert.equal(result.unassigned, 1);
  const record = plain(env.call('readLog_'))[0];
  assert.equal(record.car, 'unassigned');
  assert.equal(record.evidenceUrl, 'https://drive.google.com/file/d/file-1/view');
});

test('family payload omits the evidence URL, engine, and snapshot id', () => {
  const record = [
    ...row({ 0: 'rec-1', 4: 'model3' }),
    'https://drive.google.com/file/d/x/view', 'model3', 0.9, 'AB1234', 'matched',
    SESSION_START, 'plate', 'snap-1',
  ];
  const env = setup({
    sheets: {
      Log: [IDENTIFY_HEADER, record],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
      Rates: [RATES_HEADER, RATE_ROW],
    },
  });
  const family = receive(env, { car: 'model3' });
  assert.equal(family.records.length, 1);
  for (const hidden of ['evidenceUrl', 'suggestionEngine', 'suggestionSnapshotId']) {
    assert.equal(hidden in family.records[0], false, hidden);
  }
  assert.equal(family.records[0].suggestedCar, 'model3');
  assert.equal(family.records[0].suggestionConfidence, 0.9);
  const owner = receive(env, { owner: '1' });
  assert.equal(owner.records[0].evidenceUrl, 'https://drive.google.com/file/d/x/view');
  assert.equal(owner.records[0].suggestionEngine, 'plate');
  assert.equal(owner.records[0].suggestionSnapshotId, 'snap-1');
});

const CONFIG_HEADER = ['key', 'value', 'updatedAt', 'notes'];

function relayConfigBody(at = new Date().toISOString(), secret = SNAPSHOT_SECRET) {
  return {
    action: 'relayConfig',
    at,
    signature: crypto.createHmac('sha256', secret).update('relayConfig\n' + at).digest('hex'),
  };
}

test('relayConfig returns defaults, applies overrides, and clamps values', () => {
  const env = setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET },
    sheets: {
      Config: [
        CONFIG_HEADER,
        ['relay.intervalSeconds', '120', '', ''],
        ['relay.imageWidth', '99999', '', ''],
        ['snapshot.retentionDays', '45', '', ''],
        ['vision.engine', 'plate+vlm', '', ''],
      ],
    },
  });
  const result = send(env, relayConfigBody());
  assert.equal(result.ok, true);
  assert.equal(result.config['relay.intervalSeconds'], 120);
  assert.equal(result.config['relay.imageWidth'], 2560);
  assert.equal(result.config['relay.crop'], '');
  assert.equal(result.config['relay.enabled'], true);
  assert.equal(result.config['snapshot.retentionDays'], undefined);
  assert.equal(result.config['vision.engine'], undefined);
});

test('relayConfig uses the default for blank numeric cells and still clamps low values', () => {
  const blank = setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET },
    sheets: {
      Config: [
        CONFIG_HEADER,
        ['relay.intervalSeconds', '', '', ''],
        ['relay.imageWidth', '   ', '', ''],
        ['relay.crop', '', '', ''],
      ],
    },
  });
  const blankResult = send(blank, relayConfigBody());
  assert.equal(blankResult.ok, true);
  assert.equal(blankResult.config['relay.intervalSeconds'], 300);
  assert.equal(blankResult.config['relay.imageWidth'], 1920);
  assert.equal(blankResult.config['relay.crop'], '');

  const low = setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET },
    sheets: {
      Config: [
        CONFIG_HEADER,
        ['relay.intervalSeconds', '30', '', ''],
      ],
    },
  });
  const lowResult = send(low, relayConfigBody());
  assert.equal(lowResult.ok, true);
  assert.equal(lowResult.config['relay.intervalSeconds'], 60);
});

test('relayConfig rejects a bad signature and an old timestamp', () => {
  const env = setup({ props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET } });
  const bad = relayConfigBody();
  bad.signature = '00';
  assert.equal(send(env, bad).ok, false);
  assert.match(send(env, bad).error, /signature/i);
  const old = relayConfigBody('2026-11-01T00:00:00.000Z');
  assert.equal(send(env, old).ok, false);
  assert.match(send(env, old).error, /timestamp/i);
});

test('cleanupSnapshots_ removes expired rows in batches', () => {
  const env = setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET },
    sheets: {
      Config: [
        ['key', 'value', 'updatedAt', 'notes'],
        ['snapshot.retentionDays', '30', '', ''],
      ],
      Snapshots: [
        ['id', 'capturedAt', 'driveFileId', 'driveUrl', 'width', 'height', 'bytes', 'source', 'createdAt', 'crop'],
        ['snap-old-1', '2026-10-01T00:00:00.000Z', 'file-1', 'u1', 1280, 720, 1, 'pi', '', ''],
        ['snap-old-2', '2026-10-02T00:00:00.000Z', 'file-2', 'u2', 1280, 720, 1, 'pi', '', ''],
        ['snap-new', '2026-11-15T00:00:00.000Z', 'file-3', 'u3', 1280, 720, 1, 'pi', '', ''],
      ],
    },
  });
  const result = env.call('cleanupSnapshots_', new Date('2026-11-15T00:00:00.000Z'), 1);
  assert.equal(result.deleted, 1);
  assert.equal(plain(env.call('readSnapshots_')).length, 2);
  const ids = plain(env.call('readSnapshots_')).map((snapshot) => snapshot.id);
  assert.deepEqual(ids, ['snap-old-2', 'snap-new']);
});

const CLEANUP_HEADER = ['id', 'capturedAt', 'driveFileId', 'driveUrl', 'width', 'height', 'bytes', 'source', 'createdAt', 'crop'];

function fakeDriveFile(id) {
  const file = {
    id,
    trashed: false,
    getBlob: () => ({ getBytes: () => [] }),
    setTrashed(value) { file.trashed = Boolean(value); },
    isTrashed: () => file.trashed,
  };
  return file;
}

function expiredSnapshotsEnv(rows) {
  return setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET },
    sheets: {
      Config: [CONFIG_HEADER, ['snapshot.retentionDays', '30', '', '']],
      Snapshots: [CLEANUP_HEADER, ...rows],
    },
  });
}

test('cleanup trashes the Drive file, then removes its row', () => {
  const env = expiredSnapshotsEnv([
    ['snap-old', '2026-10-01T00:00:00.000Z', 'file-1', 'u1', 1280, 720, 1, 'pi', '', ''],
  ]);
  const file = fakeDriveFile('file-1');
  env.driveFiles.push(file);
  const result = env.call('cleanupSnapshots_', new Date('2026-11-15T00:00:00.000Z'), 10);
  assert.equal(result.deleted, 1);
  assert.equal(result.failed, 0);
  assert.equal(file.isTrashed(), true);
  assert.equal(plain(env.call('readSnapshots_')).length, 0);
  assert.deepEqual(env.warnings, []);
});

test('cleanup keeps the row and reports failed when the Drive trash fails', () => {
  const env = expiredSnapshotsEnv([
    ['snap-old', '2026-10-01T00:00:00.000Z', 'file-1', 'u1', 1280, 720, 1, 'pi', '', ''],
  ]);
  const file = fakeDriveFile('file-1');
  file.setTrashed = () => { throw new Error('Service error: Drive rate limit exceeded'); };
  env.driveFiles.push(file);
  const result = env.call('cleanupSnapshots_', new Date('2026-11-15T00:00:00.000Z'), 10);
  assert.equal(result.deleted, 0);
  assert.equal(result.failed, 1);
  assert.equal(file.isTrashed(), false);
  assert.deepEqual(plain(env.call('readSnapshots_')).map((snapshot) => snapshot.id), ['snap-old']);
  assert.equal(env.warnings.length, 1);
  assert.match(env.warnings[0], /snap-old/);
  assert.match(env.warnings[0], /rate limit/);
});

test('cleanup deletes only the rows whose files were trashed or already missing', () => {
  const env = expiredSnapshotsEnv([
    ['snap-old-1', '2026-10-01T00:00:00.000Z', 'file-1', 'u1', 1280, 720, 1, 'pi', '', ''],
    ['snap-old-2', '2026-10-02T00:00:00.000Z', 'file-2', 'u2', 1280, 720, 1, 'pi', '', ''],
  ]);
  const file = fakeDriveFile('file-1');
  file.setTrashed = () => { throw new Error('Service error: Drive transient failure'); };
  env.driveFiles.push(file);
  // file-2 is absent from Drive, so it is treated as already removed.
  const result = env.call('cleanupSnapshots_', new Date('2026-11-15T00:00:00.000Z'), 10);
  assert.equal(result.deleted, 1);
  assert.equal(result.failed, 1);
  assert.deepEqual(plain(env.call('readSnapshots_')).map((snapshot) => snapshot.id), ['snap-old-1']);
});

test('cleanup treats a not-found Drive file as already removed', () => {
  const env = expiredSnapshotsEnv([
    ['snap-old', '2026-10-01T00:00:00.000Z', 'file-gone', 'u1', 1280, 720, 1, 'pi', '', ''],
  ]);
  env.run("DriveApp.getFileById = function () { throw new Error('No item with the given ID could be found, or you do not have permission to access it.'); };");
  const result = env.call('cleanupSnapshots_', new Date('2026-11-15T00:00:00.000Z'), 10);
  assert.equal(result.deleted, 1);
  assert.equal(result.failed, 0);
  assert.equal(plain(env.call('readSnapshots_')).length, 0);
  assert.deepEqual(env.warnings, []);
});

function cleanupBody(at = new Date().toISOString(), limit = 1, secret = SNAPSHOT_SECRET) {
  return {
    action: 'cleanup',
    at,
    limit,
    signature: crypto.createHmac('sha256', secret).update('cleanup\n' + at).digest('hex'),
  };
}

test('cleanup action verifies the signature and timestamp and deletes expired rows', () => {
  const old = new Date(Date.now() - 40 * 86400000).toISOString();
  const fresh = new Date().toISOString();
  const env = setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET },
    sheets: {
      Config: [CONFIG_HEADER, ['snapshot.retentionDays', '30', '', '']],
      Snapshots: [
        CLEANUP_HEADER,
        ['snap-old', old, 'file-1', 'u1', 1280, 720, 1, 'pi', '', ''],
        ['snap-fresh', fresh, 'file-2', 'u2', 1280, 720, 1, 'pi', '', ''],
      ],
    },
  });
  const bad = cleanupBody();
  bad.signature = '00';
  assert.equal(send(env, bad).ok, false);
  assert.match(send(env, bad).error, /signature/i);

  const stale = cleanupBody('2026-01-01T00:00:00.000Z');
  assert.equal(send(env, stale).ok, false);
  assert.match(send(env, stale).error, /timestamp/i);
  assert.equal(plain(env.call('readSnapshots_')).length, 2);

  const result = send(env, cleanupBody(undefined, 1));
  assert.equal(result.ok, true);
  assert.equal(result.deleted, 1);
  assert.deepEqual(plain(env.call('readSnapshots_')).map((snapshot) => snapshot.id), ['snap-fresh']);
});

test('setup seeds the Config tab with defaults', () => {
  const env = setup();
  env.call('setup');
  const rows = env.values('Config');
  assert.equal(rows[0][0], 'key');
  assert.ok(rows.some((row) => row[0] === 'relay.intervalSeconds' && row[1] === '300'));
  assert.ok(rows.some((row) => row[0] === 'snapshot.retentionDays' && row[1] === '30'));
});

test('identify auto-assigns a plate match and stores the suggestion', () => {
  const at = SESSION_START;
  const env = setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET, CLOUD_VISION_API_KEY: 'key-1' },
    sheets: {
      Log: [LOG_HEADER, row({ 0: 'u-1', 4: 'unassigned', 11: 'din:u', 12: 'tesla' })],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
      Plates: [['plate', 'car', 'active', 'createdAt'], ['AB1234', 'model3', 'TRUE', '']],
      Rates: [RATES_HEADER, RATE_ROW],
      Snapshots: [
        ['id', 'capturedAt', 'driveFileId', 'driveUrl', 'width', 'height', 'bytes', 'source', 'createdAt', 'crop'],
        ['snap-1', at, 'file-1', 'https://drive.google.com/file/d/file-1/view', 1280, 720, 100, 'pi', at, ''],
      ],
    },
    fetch: (url) => {
      if (url.includes('vision.googleapis.com')) {
        return response(200, JSON.stringify({
          responses: [{ textAnnotations: [{ description: 'AB 1234\nHONG KONG' }] }],
        }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  env.driveFiles.push({ id: 'file-1', getBlob: () => ({ getBytes: () => [0xff, 0xd8, 0xff, 0xd9] }) });
  const result = send(env, { action: 'identify', id: 'u-1' });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'matched');
  assert.equal(result.assigned, true);
  const record = plain(env.call('readLog_'))[0];
  assert.equal(record.car, 'model3');
  assert.equal(record.suggestedCar, 'model3');
  assert.equal(record.suggestionEngine, 'plate');
});

test('policy suppresses a low-precision VLM combination', () => {
  const feedbackHeader = ['id', 'recordId', 'startAt', 'engine', 'suggestedCar', 'chosenCar', 'confidence', 'plate', 'snapshotId', 'lighting', 'actor', 'createdAt'];
  const wrong = [1, 2, 3, 4, 5].map((n) => [
    `fb-${n}`, `r-${n}`, SESSION_START, 'vlm', 'model3', 'ix3', 0.85, '', 'snap-1', 'day', 'owner', SESSION_START,
  ]);
  const env = setup({ sheets: { Feedback: [feedbackHeader, ...wrong] } });
  assert.equal(env.call('policyAllowsSuggestion_', 'vlm', 'model3', 'day'), false);
  assert.equal(env.call('policyAllowsSuggestion_', 'vlm', 'ix3', 'day'), true);
});

const IDENTIFY_HEADER = [
  ...LOG_HEADER, 'evidenceUrl', 'suggestedCar', 'suggestionConfidence',
  'suggestionPlate', 'suggestionStatus', 'identifiedAt', 'suggestionEngine',
  'suggestionSnapshotId', 'archivedAt',
];

const SNAPSHOT_HEADER = [
  'id', 'capturedAt', 'driveFileId', 'driveUrl', 'width', 'height', 'bytes',
  'source', 'createdAt', 'crop',
];

test('identify skips a stored result unless force is set', () => {
  let visionCalls = 0;
  const env = setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET, CLOUD_VISION_API_KEY: 'key-1' },
    sheets: {
      Log: [
        IDENTIFY_HEADER,
        [
          ...row({ 0: 'u-1', 4: 'unassigned', 11: 'din:u', 12: 'tesla' }),
          '', 'ix3', 0.9, '', 'matched', SESSION_START, 'vlm', 'snap-1',
        ],
      ],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x'], ['ix3', 'iX3', 'TRUE', 'x']],
      Plates: [['plate', 'car', 'active', 'createdAt'], ['AB1234', 'model3', 'TRUE', '']],
      Rates: [RATES_HEADER, RATE_ROW],
      Snapshots: [
        SNAPSHOT_HEADER,
        ['snap-1', SESSION_START, 'file-1', 'https://drive.google.com/file/d/file-1/view', 1280, 720, 100, 'pi', SESSION_START, ''],
      ],
    },
    fetch: (url) => {
      visionCalls += 1;
      if (!url.includes('vision.googleapis.com')) throw new Error(`Unexpected URL: ${url}`);
      return response(200, JSON.stringify({
        responses: [{ textAnnotations: [{ description: 'AB 1234\nHONG KONG' }] }],
      }));
    },
  });
  env.driveFiles.push({ id: 'file-1', getBlob: () => ({ getBytes: () => [0xff, 0xd8, 0xff, 0xd9] }) });
  const before = plain(env.values('Log'));
  const skipped = send(env, { action: 'identify', id: 'u-1' });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.status, 'matched');
  assert.equal(skipped.reason, 'skipped');
  assert.equal(skipped.engine, 'vlm');
  assert.equal(skipped.car, 'ix3');
  assert.equal(skipped.confidence, 0.9);
  assert.equal(skipped.snapshotId, 'snap-1');
  assert.equal(visionCalls, 0);
  assert.deepEqual(plain(env.values('Log')), before);

  const forced = send(env, { action: 'identify', id: 'u-1', force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.status, 'matched');
  assert.equal(forced.engine, 'plate');
  assert.equal(forced.car, 'model3');
  assert.equal(visionCalls, 1);
  const record = plain(env.call('readLog_'))[0];
  assert.equal(record.car, 'model3');
  assert.equal(record.suggestionStatus, 'matched');
  assert.equal(record.suggestionEngine, 'plate');
  assert.equal(record.suggestedCar, 'model3');
});

test('identify marks an error when the Drive file cannot be read', () => {
  let visionCalls = 0;
  const env = setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET, CLOUD_VISION_API_KEY: 'key-1' },
    sheets: {
      Log: [LOG_HEADER, row({ 0: 'u-2', 4: 'unassigned', 11: 'din:u2', 12: 'tesla' })],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
      Plates: [['plate', 'car', 'active', 'createdAt'], ['AB1234', 'model3', 'TRUE', '']],
      Rates: [RATES_HEADER, RATE_ROW],
      Snapshots: [
        SNAPSHOT_HEADER,
        ['snap-1', SESSION_START, 'file-1', 'https://drive.google.com/file/d/file-1/view', 1280, 720, 100, 'pi', SESSION_START, ''],
      ],
    },
    fetch: (url) => {
      visionCalls += 1;
      if (!url.includes('vision.googleapis.com')) throw new Error(`Unexpected URL: ${url}`);
      return response(200, JSON.stringify({
        responses: [{ textAnnotations: [{ description: 'AB 1234\nHONG KONG' }] }],
      }));
    },
  });
  env.driveFiles.push({ id: 'file-1', getBlob: () => { throw new Error('drive unavailable'); } });
  const result = send(env, { action: 'identify', id: 'u-2' });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'error');
  assert.equal(result.reason, 'drive unavailable');
  assert.equal(result.engine, '');
  assert.equal(result.car, '');
  assert.equal(result.confidence, 0);
  assert.equal(result.plate, '');
  // Even when no crop could be read, evidence points at the nearest candidate.
  assert.equal(result.snapshotId, 'snap-1');
  assert.equal(visionCalls, 0);
  const record = plain(env.call('readLog_'))[0];
  assert.equal(record.car, 'unassigned');
  assert.equal(record.suggestionStatus, 'error');
  assert.ok(record.identifiedAt);
  assert.equal(record.suggestedCar, '');
  assert.equal(record.suggestionSnapshotId, 'snap-1');
});

const identifyRow = (id, overrides = {}) => [
  ...row({ 0: id, 4: 'unassigned', 11: `din:${id}`, 12: 'tesla', ...overrides }),
  '', '', '', '', '', '', '', '',
];

const snapshotRow = (id, capturedAt, fileId) => [
  id, capturedAt, fileId, `https://drive.google.com/file/d/${fileId}/view`,
  1280, 720, 100, 'pi', capturedAt, '',
];

const snapshotDriveFile = (id) => ({ id, getBlob: () => ({ getBytes: () => [0xff, 0xd8, 0xff, 0xd9] }) });

test('identify keeps a VLM match when a later candidate plate is unknown', () => {
  let visionCalls = 0;
  let vlmCalls = 0;
  const at = (seconds) => new Date(Date.parse(SESSION_START) + seconds * 1000).toISOString();
  const env = setup({
    props: {
      RELAY_HMAC_SECRET: SNAPSHOT_SECRET,
      CLOUD_VISION_API_KEY: 'key-1',
      DEEPSEEK_API_KEY: 'key-1',
    },
    sheets: {
      Config: [
        ['key', 'value', 'updatedAt', 'notes'],
        ['vision.engine', 'plate+vlm', '', ''],
        ['vision.vlmModel', 'deepseek-flash', '', ''],
      ],
      Log: [IDENTIFY_HEADER, identifyRow('u-3')],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x', '', 'blue Tesla Model 3']],
      Plates: [['plate', 'car', 'active', 'createdAt'], ['AB1234', 'model3', 'TRUE', '']],
      Rates: [RATES_HEADER, RATE_ROW],
      Snapshots: [
        SNAPSHOT_HEADER,
        snapshotRow('snap-1', at(0), 'file-1'),
        snapshotRow('snap-2', at(60), 'file-2'),
      ],
    },
    fetch: (url) => {
      if (url.includes('vision.googleapis.com')) {
        visionCalls += 1;
        // Candidate 1 would also be unreadable; it must never be reached.
        return response(200, JSON.stringify({
          responses: [{ textAnnotations: [{ description: 'HONG KONG' }] }],
        }));
      }
      if (url.includes('api.deepseek.com')) {
        vlmCalls += 1;
        return response(200, JSON.stringify({
          choices: [{ message: { content: '{"carId":"model3","confidence":0.95,"reason":"blue tesla"}' } }],
        }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  env.driveFiles.push(snapshotDriveFile('file-1'), snapshotDriveFile('file-2'));
  const result = send(env, { action: 'identify', id: 'u-3' });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'matched');
  assert.equal(result.engine, 'vlm');
  assert.equal(result.car, 'model3');
  assert.equal(result.snapshotId, 'snap-1');
  assert.equal(result.usedReferences, false);
  assert.ok(!result.assigned);
  assert.equal(visionCalls, 1);
  assert.equal(vlmCalls, 1);
  const record = plain(env.call('readLog_'))[0];
  assert.equal(record.car, 'unassigned');
  assert.equal(record.suggestionStatus, 'matched');
  assert.equal(record.suggestionEngine, 'vlm');
  assert.equal(record.suggestionSnapshotId, 'snap-1');
  assert.equal(record.evidenceUrl, 'https://drive.google.com/file/d/file-1/view');
});

test('identify stores the snapshot that produced a later plate match', () => {
  let visionCalls = 0;
  const at = (seconds) => new Date(Date.parse(SESSION_START) + seconds * 1000).toISOString();
  const env = setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET, CLOUD_VISION_API_KEY: 'key-1' },
    sheets: {
      Log: [IDENTIFY_HEADER, identifyRow('u-4')],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
      Plates: [['plate', 'car', 'active', 'createdAt'], ['AB1234', 'model3', 'TRUE', '']],
      Rates: [RATES_HEADER, RATE_ROW],
      Snapshots: [
        SNAPSHOT_HEADER,
        snapshotRow('snap-1', at(0), 'file-1'),
        snapshotRow('snap-2', at(30), 'file-2'),
        snapshotRow('snap-3', at(60), 'file-3'),
      ],
    },
    fetch: (url) => {
      if (!url.includes('vision.googleapis.com')) throw new Error(`Unexpected URL: ${url}`);
      visionCalls += 1;
      const description = visionCalls === 3 ? 'AB 1234\nHONG KONG' : 'HONG KONG';
      return response(200, JSON.stringify({ responses: [{ textAnnotations: [{ description }] }] }));
    },
  });
  env.driveFiles.push(
    snapshotDriveFile('file-1'),
    snapshotDriveFile('file-2'),
    snapshotDriveFile('file-3'),
  );
  const result = send(env, { action: 'identify', id: 'u-4' });
  assert.equal(result.status, 'matched');
  assert.equal(result.engine, 'plate');
  assert.equal(result.car, 'model3');
  assert.equal(result.snapshotId, 'snap-3');
  assert.equal(visionCalls, 3);
  const record = plain(env.call('readLog_'))[0];
  assert.equal(record.car, 'model3');
  assert.equal(record.suggestionSnapshotId, 'snap-3');
  assert.equal(record.evidenceUrl, 'https://drive.google.com/file/d/file-3/view');
});

test('identify records a VLM provider error when the plate is unknown', () => {
  let visionCalls = 0;
  let vlmCalls = 0;
  const env = setup({
    props: {
      RELAY_HMAC_SECRET: SNAPSHOT_SECRET,
      CLOUD_VISION_API_KEY: 'key-1',
      DEEPSEEK_API_KEY: 'key-1',
    },
    sheets: {
      Config: [
        ['key', 'value', 'updatedAt', 'notes'],
        ['vision.engine', 'plate+vlm', '', ''],
        ['vision.vlmModel', 'deepseek-flash', '', ''],
      ],
      Log: [IDENTIFY_HEADER, identifyRow('u-5')],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
      Plates: [['plate', 'car', 'active', 'createdAt'], ['AB1234', 'model3', 'TRUE', '']],
      Rates: [RATES_HEADER, RATE_ROW],
      Snapshots: [SNAPSHOT_HEADER, snapshotRow('snap-1', SESSION_START, 'file-1')],
    },
    fetch: (url) => {
      if (url.includes('vision.googleapis.com')) {
        visionCalls += 1;
        return response(200, JSON.stringify({
          responses: [{ textAnnotations: [{ description: 'HONG KONG' }] }],
        }));
      }
      if (url.includes('api.deepseek.com')) {
        vlmCalls += 1;
        return response(500, 'upstream exploded');
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  env.driveFiles.push(snapshotDriveFile('file-1'));
  const result = send(env, { action: 'identify', id: 'u-5' });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'error');
  assert.equal(result.engine, 'vlm');
  assert.equal(result.car, '');
  assert.match(result.reason, /DeepSeek 500/);
  assert.equal(visionCalls, 1);
  assert.equal(vlmCalls, 1);
  const record = plain(env.call('readLog_'))[0];
  assert.equal(record.car, 'unassigned');
  assert.equal(record.suggestionStatus, 'error');
  assert.equal(record.suggestionEngine, 'vlm');
  assert.equal(record.suggestedCar, '');
  assert.equal(record.suggestionSnapshotId, 'snap-1');
  assert.equal(record.evidenceUrl, 'https://drive.google.com/file/d/file-1/view');
});

test('identify lets a later plate match override an earlier VLM error', () => {
  let visionCalls = 0;
  let vlmCalls = 0;
  const at = (seconds) => new Date(Date.parse(SESSION_START) + seconds * 1000).toISOString();
  const env = setup({
    props: {
      RELAY_HMAC_SECRET: SNAPSHOT_SECRET,
      CLOUD_VISION_API_KEY: 'key-1',
      DEEPSEEK_API_KEY: 'key-1',
    },
    sheets: {
      Config: [
        ['key', 'value', 'updatedAt', 'notes'],
        ['vision.engine', 'plate+vlm', '', ''],
        ['vision.vlmModel', 'deepseek-flash', '', ''],
      ],
      Log: [IDENTIFY_HEADER, identifyRow('u-6')],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
      Plates: [['plate', 'car', 'active', 'createdAt'], ['AB1234', 'model3', 'TRUE', '']],
      Rates: [RATES_HEADER, RATE_ROW],
      Snapshots: [
        SNAPSHOT_HEADER,
        snapshotRow('snap-1', at(0), 'file-1'),
        snapshotRow('snap-2', at(30), 'file-2'),
      ],
    },
    fetch: (url) => {
      if (url.includes('vision.googleapis.com')) {
        visionCalls += 1;
        const description = visionCalls === 2 ? 'AB 1234\nHONG KONG' : 'HONG KONG';
        return response(200, JSON.stringify({
          responses: [{ textAnnotations: [{ description }] }],
        }));
      }
      if (url.includes('api.deepseek.com')) {
        vlmCalls += 1;
        return response(503, 'vlm down');
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  env.driveFiles.push(snapshotDriveFile('file-1'), snapshotDriveFile('file-2'));
  const result = send(env, { action: 'identify', id: 'u-6' });
  assert.equal(result.status, 'matched');
  assert.equal(result.engine, 'plate');
  assert.equal(result.car, 'model3');
  assert.equal(result.snapshotId, 'snap-2');
  assert.equal(visionCalls, 2);
  assert.equal(vlmCalls, 1);
});

test('identify keeps an unknown suggestion when policy suppresses a VLM match', () => {
  let vlmCalls = 0;
  const feedbackHeader = [
    'id', 'recordId', 'startAt', 'engine', 'suggestedCar', 'chosenCar',
    'confidence', 'plate', 'snapshotId', 'lighting', 'actor', 'createdAt',
  ];
  const wrong = [1, 2, 3, 4, 5].map((n) => [
    `fb-${n}`, `r-${n}`, SESSION_START, 'vlm', 'model3', 'ix3',
    0.85, '', 'snap-1', 'day', 'owner', SESSION_START,
  ]);
  const env = setup({
    props: {
      RELAY_HMAC_SECRET: SNAPSHOT_SECRET,
      CLOUD_VISION_API_KEY: 'key-1',
      DEEPSEEK_API_KEY: 'key-1',
    },
    sheets: {
      Config: [
        ['key', 'value', 'updatedAt', 'notes'],
        ['vision.engine', 'plate+vlm', '', ''],
        ['vision.vlmModel', 'deepseek-flash', '', ''],
      ],
      Log: [IDENTIFY_HEADER, identifyRow('u-7')],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
      Plates: [['plate', 'car', 'active', 'createdAt'], ['AB1234', 'model3', 'TRUE', '']],
      Rates: [RATES_HEADER, RATE_ROW],
      Feedback: [feedbackHeader, ...wrong],
      Snapshots: [SNAPSHOT_HEADER, snapshotRow('snap-1', SESSION_START, 'file-1')],
    },
    fetch: (url) => {
      if (url.includes('vision.googleapis.com')) {
        return response(200, JSON.stringify({
          responses: [{ textAnnotations: [{ description: 'HONG KONG' }] }],
        }));
      }
      if (url.includes('api.deepseek.com')) {
        vlmCalls += 1;
        return response(200, JSON.stringify({
          choices: [{ message: { content: '{"carId":"model3","confidence":0.95,"reason":"blue tesla"}' } }],
        }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  env.driveFiles.push(snapshotDriveFile('file-1'));
  const result = send(env, { action: 'identify', id: 'u-7' });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'unknown');
  assert.equal(result.car, '');
  assert.equal(vlmCalls, 1);
  const record = plain(env.call('readLog_'))[0];
  assert.equal(record.car, 'unassigned');
  assert.equal(record.suggestionStatus, 'unknown');
  assert.equal(record.suggestedCar, '');
});

test('identify takes short locks and keeps provider calls outside them', () => {
  const lock = {
    held: false,
    waits: 0,
    waitLock() { this.waits += 1; this.held = true; },
    releaseLock() { this.held = false; },
  };
  let fetchedUnderLock = null;
  let readUnderLock = null;
  let writeUnderLock = null;
  const env = setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET, CLOUD_VISION_API_KEY: 'key-1' },
    sheets: {
      Log: [IDENTIFY_HEADER, identifyRow('u-8')],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
      Plates: [['plate', 'car', 'active', 'createdAt'], ['AB1234', 'model3', 'TRUE', '']],
      Rates: [RATES_HEADER, RATE_ROW],
      Snapshots: [SNAPSHOT_HEADER, snapshotRow('snap-1', SESSION_START, 'file-1')],
    },
    fetch: () => {
      fetchedUnderLock = lock.held;
      return response(200, JSON.stringify({
        responses: [{ textAnnotations: [{ description: 'AB 1234' }] }],
      }));
    },
  });
  const readImage = env.context.readDriveImageBase64_;
  env.context.readDriveImageBase64_ = (fileId) => {
    readUnderLock = lock.held;
    return readImage(fileId);
  };
  const updateLog = env.context.updateLog_;
  env.context.updateLog_ = (id, patch) => {
    writeUnderLock = lock.held;
    return updateLog(id, patch);
  };
  // Every Config access (including a first-run header write) must happen under
  // the prepare lock; the provider stage must not read Config.
  const configAccessUnderLock = [];
  const sheetNamed = env.context.sheetNamed_;
  env.context.sheetNamed_ = (spreadsheet, name, columns) => {
    if (name === 'Config') configAccessUnderLock.push(lock.held);
    return sheetNamed(spreadsheet, name, columns);
  };
  env.context.LockService = { getScriptLock: () => lock };
  env.driveFiles.push(snapshotDriveFile('file-1'));
  const result = send(env, { action: 'identify', id: 'u-8' });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'matched');
  // doPost's general lock is bypassed for identify; only the Sheet read lock
  // and the suggestion write lock are taken.
  assert.equal(lock.waits, 2);
  assert.equal(fetchedUnderLock, false);
  assert.equal(readUnderLock, false);
  assert.equal(writeUnderLock, true);
  assert.equal(lock.held, false);
  assert.ok(configAccessUnderLock.length > 0);
  assert.ok(configAccessUnderLock.every(Boolean), 'Config read outside the lock');
});

test('identify reads VLM config under the lock, never in the provider stage', () => {
  const lock = {
    held: false,
    waitLock() { this.held = true; },
    releaseLock() { this.held = false; },
  };
  let providerUnderLock = null;
  const configAccessUnderLock = [];
  const env = setup({
    props: {
      RELAY_HMAC_SECRET: SNAPSHOT_SECRET,
      CLOUD_VISION_API_KEY: 'key-1',
      DEEPSEEK_API_KEY: 'key-1',
    },
    sheets: {
      Config: [
        ['key', 'value', 'updatedAt', 'notes'],
        ['vision.engine', 'plate+vlm', '', ''],
        ['vision.vlmModel', 'deepseek-flash', '', ''],
      ],
      Log: [IDENTIFY_HEADER, identifyRow('u-vlm-lock')],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x', '', 'blue Tesla Model 3']],
      Plates: [['plate', 'car', 'active', 'createdAt']],
      Rates: [RATES_HEADER, RATE_ROW],
      Snapshots: [SNAPSHOT_HEADER, snapshotRow('snap-1', SESSION_START, 'file-1')],
    },
    fetch: (url) => {
      if (url.includes('vision.googleapis.com')) {
        providerUnderLock = lock.held;
        return response(200, JSON.stringify({
          responses: [{ textAnnotations: [{ description: 'HONG KONG' }] }],
        }));
      }
      if (url.includes('api.deepseek.com')) {
        providerUnderLock = lock.held;
        return response(200, JSON.stringify({
          choices: [{ message: { content: '{"carId":"model3","confidence":0.95,"reason":"blue tesla"}' } }],
        }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  const sheetNamed = env.context.sheetNamed_;
  env.context.sheetNamed_ = (spreadsheet, name, columns) => {
    if (name === 'Config') configAccessUnderLock.push(lock.held);
    return sheetNamed(spreadsheet, name, columns);
  };
  env.context.LockService = { getScriptLock: () => lock };
  env.driveFiles.push(snapshotDriveFile('file-1'));
  const result = send(env, { action: 'identify', id: 'u-vlm-lock' });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'matched');
  assert.equal(result.engine, 'vlm');
  assert.equal(providerUnderLock, false);
  assert.ok(configAccessUnderLock.length > 0);
  assert.ok(configAccessUnderLock.every(Boolean), 'Config read outside the lock');
  assert.equal(lock.held, false);
});

test('sync runs identify under short locks with provider calls outside', () => {
  const lock = {
    held: false,
    waits: 0,
    waitLock() { this.waits += 1; this.held = true; },
    releaseLock() { this.held = false; },
  };
  let visionUnderLock = null;
  const env = setup({
    props: { CLOUD_VISION_API_KEY: 'key-1' },
    sheets: {
      Log: [
        IDENTIFY_HEADER,
        identifyRow('u-sync', { 5: 20, 6: 7200, 7: SESSION_START, 8: '2026-11-14T07:05:00.000Z', 11: 'din:u-sync' }),
      ],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
      Plates: [['plate', 'car', 'active', 'createdAt'], ['AB1234', 'model3', 'TRUE', '']],
      Rates: [RATES_HEADER, RATE_ROW],
      Snapshots: [SNAPSHOT_HEADER, snapshotRow('snap-1', SESSION_START, 'file-1')],
    },
    fetch: (url) => {
      if (url === TOKEN_URL) {
        return response(200, JSON.stringify({ access_token: 'access-1', expires_in: 3600 }));
      }
      if (url.includes('/telemetry_history')) {
        return response(200, JSON.stringify({ response: { telemetry_history: [] } }));
      }
      if (url.includes('vision.googleapis.com')) {
        visionUnderLock = lock.held;
        return response(200, JSON.stringify({
          responses: [{ textAnnotations: [{ description: 'AB 1234\nHONG KONG' }] }],
        }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  env.context.LockService = { getScriptLock: () => lock };
  env.driveFiles.push(snapshotDriveFile('file-1'));
  const result = send(env, { action: 'sync' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.vision, { identified: 1, unknown: 0 });
  // syncWindow_ + syncApply_ + identifyPending_ candidate read
  // + identifySession_ read lock + identifySession_ write lock.
  assert.equal(lock.waits, 5);
  assert.equal(visionUnderLock, false);
  assert.equal(lock.held, false);
  const record = plain(env.call('readLog_')).find((entry) => entry.id === 'u-sync');
  assert.equal(record.suggestionStatus, 'matched');
  assert.equal(record.suggestedCar, 'model3');
  assert.equal(record.suggestionSnapshotId, 'snap-1');
});

const suggestionRow = (id, suggestion = {}, base = {}) => {
  const values = identifyRow(id, base);
  values[14] = suggestion.car || '';
  values[15] = suggestion.confidence ?? '';
  values[16] = suggestion.plate || '';
  values[17] = suggestion.status || '';
  values[18] = suggestion.identifiedAt || '';
  values[19] = suggestion.engine || '';
  values[20] = suggestion.snapshotId || '';
  return values;
};

test('an assign correction records feedback and upserts the plate map', () => {
  const env = setup({
    sheets: {
      Log: [
        IDENTIFY_HEADER,
        suggestionRow('u-plate', {
          car: 'model3', confidence: 0.92, plate: 'AB-12 34', status: 'matched',
          identifiedAt: '2026-11-14T05:06:00.000Z', engine: 'plate', snapshotId: 'snap-7',
        }),
      ],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x'], ['ix3', 'iX3', 'TRUE', 'x']],
      Plates: [['plate', 'car', 'active', 'createdAt']],
    },
  });
  const result = send(env, { action: 'assign', id: 'u-plate', car: 'ix3' });
  assert.equal(result.ok, true);
  assert.equal(plain(env.call('readLog_'))[0].car, 'ix3');
  const feedback = plain(env.call('readFeedback_'));
  assert.equal(feedback.length, 1);
  assert.equal(feedback[0].engine, 'plate');
  assert.equal(feedback[0].suggestedCar, 'model3');
  assert.equal(feedback[0].chosenCar, 'ix3');
  assert.equal(feedback[0].confidence, 0.92);
  assert.equal(feedback[0].plate, 'AB1234');
  assert.equal(feedback[0].snapshotId, 'snap-7');
  assert.equal(feedback[0].lighting, 'day');
  assert.equal(feedback[0].actor, 'owner');
  assert.deepEqual(plain(env.call('readPlates_')), [{ plate: 'AB1234', car: 'ix3', active: true }]);
});

test('claim feedback carries the engine, snapshot id, lighting, and actor', () => {
  const env = setup({
    sheets: {
      Log: [
        IDENTIFY_HEADER,
        suggestionRow('u-meta', {
          car: 'model3', confidence: 0.88, status: 'matched',
          identifiedAt: '2026-11-14T13:31:00.000Z', engine: 'vlm', snapshotId: 'snap-8',
        }, {
          7: '2026-11-14T13:30:00.000Z',
          8: '2026-11-14T15:30:00.000Z',
        }),
      ],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x'], ['ix3', 'iX3', 'TRUE', 'x']],
    },
  });
  const result = send(env, { action: 'claim', car: 'ix3', id: 'u-meta' });
  assert.equal(result.ok, true);
  const feedback = plain(env.call('readFeedback_'));
  assert.equal(feedback.length, 1);
  assert.equal(feedback[0].engine, 'vlm');
  assert.equal(feedback[0].suggestedCar, 'model3');
  assert.equal(feedback[0].chosenCar, 'ix3');
  assert.equal(feedback[0].snapshotId, 'snap-8');
  assert.equal(feedback[0].lighting, 'night');
  assert.equal(feedback[0].actor, 'family');
  assert.equal(plain(env.call('readLog_'))[0].car, 'ix3');
});

test('family claim records its feedback but never rewrites the plate map', () => {
  const env = setup({
    sheets: {
      Log: [
        IDENTIFY_HEADER,
        suggestionRow('u-family-plate', {
          car: 'model3', confidence: 0.93, plate: 'AB-12 34', status: 'matched',
          identifiedAt: '2026-11-14T05:06:00.000Z', engine: 'plate', snapshotId: 'snap-9',
        }),
      ],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x'], ['ix3', 'iX3', 'TRUE', 'x']],
      Plates: [['plate', 'car', 'active', 'createdAt'], ['AB1234', 'model3', 'TRUE', '']],
    },
  });
  const result = send(env, { action: 'claim', car: 'ix3', id: 'u-family-plate' });
  assert.equal(result.ok, true);
  assert.equal(plain(env.call('readLog_'))[0].car, 'ix3');
  const feedback = plain(env.call('readFeedback_'));
  assert.equal(feedback.length, 1);
  assert.equal(feedback[0].actor, 'family');
  assert.equal(feedback[0].engine, 'plate');
  assert.equal(feedback[0].plate, 'AB1234');
  assert.equal(feedback[0].suggestedCar, 'model3');
  assert.equal(feedback[0].chosenCar, 'ix3');
  // The owner-only plate map is untouched by the family claim.
  assert.deepEqual(plain(env.call('readPlates_')), [{ plate: 'AB1234', car: 'model3', active: true }]);
});

const imageBytes = [0xff, 0xd8, 0xff, 0xd9];
const imageResponse = () => ({
  getResponseCode: () => 200,
  getContentText: () => '',
  getBlob: () => ({ getBytes: () => [...imageBytes] }),
});
const imageRecordRow = () => suggestionRow('rec-img', {
  car: 'model3',
  confidence: 0.9,
  status: 'matched',
  identifiedAt: SESSION_START,
  engine: 'vlm',
  snapshotId: 'snap-evidence',
}, { car: 'model3' });

test('record image prefers the stored suggestion snapshot', () => {
  const env = setup({
    sheets: {
      Log: [IDENTIFY_HEADER, imageRecordRow()],
      Snapshots: [
        SNAPSHOT_HEADER,
        snapshotRow('snap-near', '2026-11-14T05:05:00.000Z', 'file-near'),
        snapshotRow('snap-evidence', '2026-11-14T05:08:00.000Z', 'file-evidence'),
      ],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
    },
    fetch: (url) => {
      if (url.indexOf('/drive/v3/files/file-evidence?') !== -1) {
        return response(200, JSON.stringify({ thumbnailLink: 'https://lh3.googleusercontent.com/d/file-evidence=s220' }));
      }
      if (url === 'https://lh3.googleusercontent.com/d/file-evidence=s480') return imageResponse();
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  env.driveFiles.push(snapshotDriveFile('file-near'), snapshotDriveFile('file-evidence'));
  const result = receive(env, { recordImage: 'rec-img' });
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.id, 'snap-evidence');
  assert.equal(result.image, Buffer.from(imageBytes).toString('base64'));
});

test('record image prefers the live evidence file over a nearer snapshot', () => {
  const evidenceUrl = 'https://drive.google.com/file/d/file-evidence/view?usp=drivesdk';
  const env = setup({
    sheets: {
      Log: [
        IDENTIFY_HEADER,
        [
          ...row({ 0: 'rec-evidence', 4: 'ix3', 11: 'din:evidence', 12: 'tesla+live' }),
          evidenceUrl, '', null, '', '', '', '', '',
        ],
      ],
      Snapshots: [
        SNAPSHOT_HEADER,
        snapshotRow('snap-near', '2026-11-14T05:03:00.000Z', 'file-near'),
        snapshotRow('snap-evidence', '2026-11-14T05:08:00.000Z', 'file-evidence'),
      ],
      Cars: [CARS_HEADER, ['ix3', 'iX3', 'TRUE', 'x']],
    },
    fetch: (url) => {
      if (url.indexOf('/drive/v3/files/file-evidence?') !== -1) {
        return response(200, JSON.stringify({ thumbnailLink: 'https://lh3.googleusercontent.com/d/file-evidence=s220' }));
      }
      if (url === 'https://lh3.googleusercontent.com/d/file-evidence=s480') return imageResponse();
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  env.driveFiles.push(snapshotDriveFile('file-near'), snapshotDriveFile('file-evidence'));
  const result = receive(env, { recordImage: 'rec-evidence' });
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.id, 'snap-evidence');
});

test('record image ignores a pre-session suggestion snapshot', () => {
  const record = [
    ...row({ 0: 'rec-pre', 4: 'ix3', 11: 'din:pre', 12: 'tesla' }),
    '', 'ix3', 0.9, '', 'matched', SESSION_START, 'vlm', 'snap-pre',
  ];
  const env = setup({
    sheets: {
      Log: [IDENTIFY_HEADER, record],
      Snapshots: [
        SNAPSHOT_HEADER,
        snapshotRow('snap-pre', '2026-11-14T04:58:00.000Z', 'file-pre'),
        snapshotRow('snap-after', '2026-11-14T05:04:00.000Z', 'file-after'),
      ],
      Cars: [CARS_HEADER, ['ix3', 'iX3', 'TRUE', 'x']],
    },
    fetch: (url) => {
      if (url.indexOf('/drive/v3/files/file-pre?') !== -1) {
        return response(200, JSON.stringify({ thumbnailLink: 'https://lh3.googleusercontent.com/d/file-pre=s220' }));
      }
      if (url === 'https://lh3.googleusercontent.com/d/file-pre=s480') return imageResponse();
      if (url.indexOf('/drive/v3/files/file-after?') !== -1) {
        return response(200, JSON.stringify({ thumbnailLink: 'https://lh3.googleusercontent.com/d/file-after=s220' }));
      }
      if (url === 'https://lh3.googleusercontent.com/d/file-after=s480') return imageResponse();
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  env.driveFiles.push(snapshotDriveFile('file-pre'), snapshotDriveFile('file-after'));
  const result = receive(env, { recordImage: 'rec-pre' });
  assert.equal(result.snapshot.id, 'snap-after');
});

test('identify candidates prefer snapshots after the session start', () => {
  const env = setup();
  const record = {
    id: 'rec-candidates',
    startAt: SESSION_START,
    teslaStartAt: SESSION_START,
    source: 'tesla',
  };
  const snapshots = [
    { id: 'snap-pre', capturedAt: '2026-11-14T05:03:00.000Z' },
    { id: 'snap-after-1', capturedAt: '2026-11-14T05:06:00.000Z' },
    { id: 'snap-after-2', capturedAt: '2026-11-14T05:09:00.000Z' },
  ];
  const result = plain(env.call('selectCandidateSnapshots_', record, snapshots));
  assert.deepEqual(result.map((s) => s.id), ['snap-after-1', 'snap-after-2']);
});

test('record image falls back to the nearest snapshot inside the window', () => {
  const env = setup({
    sheets: {
      Log: [LOG_HEADER, row({ 0: 'rec-near', 4: 'model3', 11: 'din:near', 12: 'tesla' })],
      Snapshots: [
        SNAPSHOT_HEADER,
        snapshotRow('snap-far', '2026-11-14T05:40:00.000Z', 'file-far'),
        snapshotRow('snap-best', '2026-11-14T05:03:00.000Z', 'file-best'),
      ],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
    },
    fetch: (url) => {
      if (url.indexOf('/drive/v3/files/file-best?') !== -1) {
        return response(200, JSON.stringify({ thumbnailLink: 'https://lh3.googleusercontent.com/d/file-best=s220' }));
      }
      if (url === 'https://lh3.googleusercontent.com/d/file-best=s480') return imageResponse();
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  env.driveFiles.push(snapshotDriveFile('file-best'));
  const result = receive(env, { recordImage: 'rec-near' });
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.id, 'snap-best');
});

test('record image reports no snapshot when none is inside the window', () => {
  const env = setup({
    sheets: {
      Log: [LOG_HEADER, row({ 0: 'rec-none', 4: 'model3', 11: 'din:none', 12: 'tesla' })],
      Snapshots: [SNAPSHOT_HEADER, snapshotRow('snap-far', '2026-11-14T06:00:00.000Z', 'file-far')],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
    },
  });
  const result = receive(env, { recordImage: 'rec-none' });
  assert.equal(result.ok, true);
  assert.equal(result.snapshot, null);
});

test('record image falls back to the full file when the thumbnail path fails', () => {
  const env = setup({
    sheets: {
      Log: [LOG_HEADER, row({ 0: 'rec-full', 4: 'model3', 11: 'din:full', 12: 'tesla' })],
      Snapshots: [SNAPSHOT_HEADER, snapshotRow('snap-full', '2026-11-14T05:03:00.000Z', 'file-full')],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
    },
    fetch: (url) => {
      throw new Error(`Offline: ${url}`);
    },
  });
  env.driveFiles.push({ id: 'file-full', getBlob: () => ({ getBytes: () => [1, 2, 3, 4] }) });
  const result = receive(env, { recordImage: 'rec-full' });
  assert.equal(result.ok, true);
  assert.equal(result.image, Buffer.from([1, 2, 3, 4]).toString('base64'));
});

test('record image is cached by snapshot id and size', () => {
  let thumbCalls = 0;
  const env = setup({
    sheets: {
      Log: [LOG_HEADER, row({ 0: 'rec-cache', 4: 'model3', 11: 'din:cache', 12: 'tesla' })],
      Snapshots: [SNAPSHOT_HEADER, snapshotRow('snap-cache', '2026-11-14T05:03:00.000Z', 'file-cache')],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
    },
    fetch: (url) => {
      if (url.indexOf('/drive/v3/files/file-cache?') !== -1) {
        return response(200, JSON.stringify({ thumbnailLink: 'https://lh3.googleusercontent.com/d/file-cache=s220' }));
      }
      if (url === 'https://lh3.googleusercontent.com/d/file-cache=s480') {
        thumbCalls += 1;
        return imageResponse();
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  env.driveFiles.push(snapshotDriveFile('file-cache'));
  const first = receive(env, { recordImage: 'rec-cache' });
  env.context.UrlFetchApp.fetch = () => { throw new Error('cache miss'); };
  const second = receive(env, { recordImage: 'rec-cache' });
  assert.equal(thumbCalls, 1);
  assert.equal(first.image, second.image);
});

test('family payload includes cars for the reassign picker', () => {
  const env = setup({
    sheets: {
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x'], ['ix3', 'iX3', 'TRUE', 'x']],
    },
  });
  const family = receive(env, { car: 'model3' });
  assert.deepEqual(family.cars.map((car) => car.id).sort(), ['ix3', 'model3']);
});

test('family reassign records family feedback and leaves the plate map alone', () => {
  const env = setup({
    sheets: {
      Log: [
        IDENTIFY_HEADER,
        suggestionRow('rec-fam', {
          car: 'model3', confidence: 0.9, plate: 'AB-12 34', status: 'matched',
          identifiedAt: SESSION_START, engine: 'plate', snapshotId: 'snap-1',
        }, { 4: 'model3' }),
      ],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x'], ['ix3', 'iX3', 'TRUE', 'x']],
      Rates: [RATES_HEADER, RATE_ROW],
      Plates: [['plate', 'car', 'active', 'createdAt'], ['AB1234', 'model3', 'TRUE', '']],
    },
  });
  const result = send(env, { action: 'reassign', id: 'rec-fam', car: 'ix3', actor: 'family' });
  assert.equal(result.ok, true, result.error);
  const feedback = plain(env.call('readFeedback_'));
  assert.equal(feedback[0].actor, 'family');
  assert.equal(feedback[0].chosenCar, 'ix3');
  assert.deepEqual(plain(env.call('readPlates_')), [{ plate: 'AB1234', car: 'model3', active: true }]);
});

test('payloads expose cached snapshot coverage', () => {
  const env = setup({
    sheets: {
      Snapshots: [
        SNAPSHOT_HEADER,
        snapshotRow('s1', '2026-11-22T00:00:00.000Z', 'f1'),
        snapshotRow('s2', '2026-11-22T02:00:00.000Z', 'f2'),
      ],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
    },
  });
  const family = receive(env, { car: 'model3' });
  assert.deepEqual(family.snapshotCoverage, {
    from: '2026-11-22T00:00:00.000Z',
    to: '2026-11-22T02:00:00.000Z',
    windowMinutes: 10,
  });
  const owner = receive(env, { owner: '1' });
  assert.deepEqual(owner.snapshotCoverage, family.snapshotCoverage);
  env.spreadsheet.getSheetByName('Snapshots').appendRow(
    snapshotRow('s3', '2026-11-22T03:00:00.000Z', 'f3'),
  );
  const again = receive(env, { owner: '1' });
  assert.equal(again.snapshotCoverage.to, '2026-11-22T02:00:00.000Z');
});

test('record image resolution is cached per record', () => {
  const env = setup({
    sheets: {
      Log: [LOG_HEADER, row({ 0: 'rec-rc', 4: 'model3', 11: 'din:rc', 12: 'tesla' })],
      Snapshots: [SNAPSHOT_HEADER, snapshotRow('snap-rc', '2026-11-14T05:03:00.000Z', 'file-rc')],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
    },
    fetch: (url) => {
      if (url.indexOf('/drive/v3/files/file-rc?') !== -1) {
        return response(200, JSON.stringify({ thumbnailLink: 'https://lh3.googleusercontent.com/d/file-rc=s220' }));
      }
      if (url === 'https://lh3.googleusercontent.com/d/file-rc=s480') return imageResponse();
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  env.driveFiles.push(snapshotDriveFile('file-rc'));
  const first = receive(env, { recordImage: 'rec-rc' });
  assert.equal(first.snapshot.id, 'snap-rc');
  env.spreadsheet.getSheetByName('Snapshots').deleteRow(2);
  const second = receive(env, { recordImage: 'rec-rc' });
  assert.equal(second.snapshot.id, 'snap-rc');

  const missEnv = setup({
    sheets: {
      Log: [LOG_HEADER, row({ 0: 'rec-none2', 4: 'model3', 11: 'din:none2', 12: 'tesla' })],
      Snapshots: [SNAPSHOT_HEADER],
      Cars: [CARS_HEADER, ['model3', 'Model 3', 'TRUE', 'x']],
    },
  });
  const miss1 = receive(missEnv, { recordImage: 'rec-none2' });
  assert.equal(miss1.snapshot, null);
  missEnv.spreadsheet.getSheetByName('Snapshots').appendRow(
    snapshotRow('snap-late', '2026-11-14T05:03:00.000Z', 'file-late'),
  );
  const miss2 = receive(missEnv, { recordImage: 'rec-none2' });
  assert.equal(miss2.snapshot, null);
});

test('family sync skips within five minutes of a full sync', () => {
  const env = setup();
  env.props.LAST_SYNC_AT = new Date(Date.now() - 60 * 1000).toISOString();
  let teslaCalls = 0;
  env.context.syncTesla_ = () => {
    teslaCalls += 1;
    return { skipped: false };
  };
  const skipped = send(env, { action: 'sync', family: true });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'recent');
  assert.equal(teslaCalls, 0);
  env.props.LAST_SYNC_AT = new Date(Date.now() - 6 * 60 * 1000).toISOString();
  const ran = send(env, { action: 'sync', family: true });
  assert.equal(ran.ok, true);
  assert.equal(teslaCalls, 1);
});

test('identify only considers records inside the snapshot coverage', () => {
  const snapAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const env = setup({
    sheets: {
      Log: [
        LOG_HEADER,
        row({ 0: 'old-1', 1: '2026-04-22T10:50:43.000Z', 4: 'unassigned', 11: 'din:old', 12: 'tesla' }),
        row({ 0: 'new-1', 1: snapAt, 7: snapAt, 4: 'unassigned', 11: 'din:new', 12: 'tesla' }),
      ],
      Snapshots: [SNAPSHOT_HEADER, snapshotRow('snap-now', snapAt, 'file-now')],
    },
  });
  const seen = [];
  env.context.identifySession_ = (record) => {
    seen.push(record.id);
    return { status: 'unknown' };
  };
  env.call('identifyPending_');
  assert.deepEqual(seen, ['new-1']);
});

test('a manual family sync bypasses the recent-sync gate', () => {
  const env = setup();
  env.props.LAST_SYNC_AT = new Date().toISOString();
  let teslaCalls = 0;
  env.context.syncTesla_ = () => {
    teslaCalls += 1;
    return { skipped: false };
  };
  const result = send(env, { action: 'sync', family: true, manual: true });
  assert.equal(result.ok, true);
  assert.equal(teslaCalls, 1);
});

test('outbox action requires a valid signature and returns pending rows', () => {
  const at = new Date().toISOString();
  const signature = crypto.createHmac('sha256', SNAPSHOT_SECRET)
    .update(`outbox\n${at}`).digest('hex');
  const env = setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET },
    sheets: {
      Notifications: [
        ['id', 'eventKey', 'type', 'recordId', 'car', 'carName', 'startAt', 'status', 'attempts'],
        ['n-1', 'live-1:start', 'start', 'live-1', 'vigo', 'Vigo', '2026-12-05T02:31:39.555Z', 'pending', 0],
      ],
      Config: [['key', 'value', 'updatedAt', 'notes'], ['waBot.enabled', 'true', '', '']],
    },
  });
  const result = send(env, { action: 'outbox', at, signature });
  assert.equal(result.ok, true);
  assert.equal(result.enabled, true);
  assert.equal(result.notifications.length, 1);
});

test('outbox marks pending rows older than 24 hours skipped and returns only fresh rows', () => {
  const at = new Date().toISOString();
  const signature = crypto.createHmac('sha256', SNAPSHOT_SECRET)
    .update(`outbox\n${at}`).digest('hex');
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  const env = setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET },
    sheets: {
      Notifications: [
        ['id', 'eventKey', 'type', 'recordId', 'car', 'carName', 'startAt', 'status', 'attempts', 'lastError', 'createdAt'],
        ['n-stale', 'live-old:start', 'start', 'live-old', 'vigo', 'Vigo', '2026-12-05T02:31:39.555Z', 'pending', 0, '', ago(25 * 60 * 60 * 1000)],
        ['n-fresh', 'live-new:start', 'start', 'live-new', 'vigo', 'Vigo', '2026-12-05T02:41:39.555Z', 'pending', 0, '', ago(23 * 60 * 60 * 1000)],
      ],
      Config: [['key', 'value', 'updatedAt', 'notes'], ['waBot.enabled', 'true', '', '']],
    },
  });
  const result = send(env, { action: 'outbox', at, signature });
  assert.deepEqual(plain(result.notifications).map((item) => item.id), ['n-fresh']);
  const rows = plain(env.call('readNotifications_'));
  assert.equal(rows.find((row) => row.id === 'n-stale').status, 'skipped');
  assert.equal(rows.find((row) => row.id === 'n-fresh').status, 'pending');
});

test('outbox reads waBot.enabled as a case-insensitive config boolean', () => {
  const outboxEnabled = (value) => {
    const at = new Date().toISOString();
    const signature = crypto.createHmac('sha256', SNAPSHOT_SECRET)
      .update(`outbox\n${at}`).digest('hex');
    const env = setup({
      props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET },
      sheets: {
        Config: [['key', 'value', 'updatedAt', 'notes'], ['waBot.enabled', value, '', '']],
      },
    });
    return send(env, { action: 'outbox', at, signature }).enabled;
  };
  assert.equal(outboxEnabled('TRUE'), true);
  assert.equal(outboxEnabled('True'), true);
  assert.equal(outboxEnabled('FALSE'), false);
  assert.equal(outboxEnabled('False'), false);
});

test('outbox action rejects a bad signature', () => {
  const env = setup({ props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET } });
  const result = send(env, { action: 'outbox', at: new Date().toISOString(), signature: 'bad' });
  assert.equal(result.ok, false);
  assert.match(result.error, /signature/i);
});

test('ackNotification marks sent and keeps failures pending until three attempts', () => {
  const at = new Date().toISOString();
  const signature = crypto.createHmac('sha256', SNAPSHOT_SECRET)
    .update(`ackNotification\nn-1\nfailed\n${at}\nnetwork`).digest('hex');
  const env = setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET },
    sheets: {
      Notifications: [
        ['id', 'eventKey', 'type', 'recordId', 'car', 'carName', 'startAt', 'status', 'attempts', 'lastError'],
        ['n-1', 'live-1:start', 'start', 'live-1', 'vigo', 'Vigo', '2026-12-05T02:31:39.555Z', 'pending', 0, ''],
      ],
    },
  });
  const first = send(env, { action: 'ackNotification', id: 'n-1', status: 'failed', at, error: 'network', signature });
  assert.equal(first.ok, true);
  assert.equal(first.notification.status, 'pending');
  assert.equal(first.notification.attempts, 1);
});

test('ackNotification signs the raw error and truncates only the stored lastError', () => {
  const at = new Date().toISOString();
  const rawError = 'E'.repeat(300);
  const signature = crypto.createHmac('sha256', SNAPSHOT_SECRET)
    .update(`ackNotification\nn-1\nfailed\n${at}\n${rawError}`).digest('hex');
  const env = setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET },
    sheets: {
      Notifications: [
        ['id', 'eventKey', 'type', 'recordId', 'car', 'carName', 'startAt', 'status', 'attempts', 'lastError'],
        ['n-1', 'live-1:start', 'start', 'live-1', 'vigo', 'Vigo', '2026-12-05T02:31:39.555Z', 'pending', 0, ''],
      ],
    },
  });
  const result = send(env, { action: 'ackNotification', id: 'n-1', status: 'failed', at, error: rawError, signature });
  // The Pi signs the raw error string, so truncating before the HMAC would
  // reject every long error forever.
  assert.equal(result.ok, true);
  assert.equal(result.notification.attempts, 1);
  assert.equal(result.notification.lastError.length, 200);
  assert.equal(result.notification.lastError, rawError.slice(0, 200));
});

test('ackNotification gives up after three failures and marks a sent row', () => {
  const notificationRow = () => [
    'id', 'eventKey', 'type', 'recordId', 'car', 'carName', 'startAt', 'status', 'attempts', 'lastError',
  ];
  const env = setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET },
    sheets: {
      Notifications: [
        notificationRow(),
        ['n-1', 'live-1:start', 'start', 'live-1', 'vigo', 'Vigo', '2026-12-05T02:31:39.555Z', 'pending', 0, ''],
        ['n-2', 'live-2:start', 'start', 'live-2', 'vigo', 'Vigo', '2026-12-05T02:41:39.555Z', 'pending', 0, ''],
      ],
    },
  });
  const ack = (body) => {
    lastAt = new Date().toISOString();
    const canonical = ['ackNotification', body.id, body.status, lastAt, body.error].join('\n');
    const signature = crypto.createHmac('sha256', SNAPSHOT_SECRET).update(canonical).digest('hex');
    return send(env, { action: 'ackNotification', ...body, at: lastAt, signature });
  };
  let lastAt = '';
  assert.equal(ack({ id: 'n-1', status: 'failed', error: 'network' }).notification.attempts, 1);
  assert.equal(ack({ id: 'n-1', status: 'failed', error: 'network' }).notification.attempts, 2);
  const third = ack({ id: 'n-1', status: 'failed', error: 'timeout' });
  assert.equal(third.notification.attempts, 3);
  assert.equal(third.notification.status, 'failed');
  assert.equal(third.notification.lastError, 'timeout');
  const sent = ack({ id: 'n-2', status: 'sent', error: '' });
  assert.equal(sent.notification.status, 'sent');
  assert.equal(sent.notification.attempts, 1);
  assert.equal(sent.notification.sentAt, lastAt);
  // Only unsent rows are returned to the bot.
  const at = new Date().toISOString();
  const signature = crypto.createHmac('sha256', SNAPSHOT_SECRET).update(`outbox\n${at}`).digest('hex');
  const outbox = send(env, { action: 'outbox', at, signature });
  assert.deepEqual(plain(outbox.notifications).map((item) => item.id), []);
});

test('outbox and ackNotification reject stale timestamps and unknown ids', () => {
  const env = setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET },
    sheets: {
      Notifications: [
        ['id', 'eventKey', 'type', 'recordId', 'car', 'carName', 'startAt', 'status', 'attempts', 'lastError'],
        ['n-1', 'live-1:start', 'start', 'live-1', 'vigo', 'Vigo', '2026-12-05T02:31:39.555Z', 'pending', 0, ''],
      ],
    },
  });
  const staleAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const staleOutbox = crypto.createHmac('sha256', SNAPSHOT_SECRET).update(`outbox\n${staleAt}`).digest('hex');
  const stale = send(env, { action: 'outbox', at: staleAt, signature: staleOutbox });
  assert.equal(stale.ok, false);
  assert.match(stale.error, /window/i);

  const at = new Date().toISOString();
  const missingSignature = crypto.createHmac('sha256', SNAPSHOT_SECRET)
    .update(`ackNotification\nn-404\nsent\n${at}\n`).digest('hex');
  const missing = send(env, { action: 'ackNotification', id: 'n-404', status: 'sent', at, error: '', signature: missingSignature });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /unknown notification/i);

  const badStatus = send(env, { action: 'ackNotification', id: 'n-1', status: 'pending', at, error: '' });
  assert.equal(badStatus.ok, false);
  assert.match(badStatus.error, /status/i);
});
