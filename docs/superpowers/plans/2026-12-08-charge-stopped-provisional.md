# Charge-Stopped Provisional Notification Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a neutral WhatsApp "charging stopped" message when the charger is still plugged but no longer delivering power, keep the separate final settlement message, and default owner/family period selectors to the latest month.

**Architecture:** `heartbeatTick` detects the end of an active charging episode, reads one fresh charger status, and enqueues a `charge_stopped` notification only for `wall_connector_state` 4/5. The existing end sync and `end` notification remain untouched. The WhatsApp sender adds a formatter for the new type. Owner/family rendering adds a pending-settlement hint and changes the period fallback from the latest bill to the latest month.

**Tech Stack:** Google Apps Script, Google Sheets, Node.js test runner, static ES modules, Baileys sender tests.

**Spec:** `docs/superpowers/specs/2026-12-08-charge-stopped-provisional-design.md`

## Global Constraints

- The iX3 is a BMW. Do not use Tesla Fleet Telemetry or `vehicle_data` for iX3 full-charge detection.
- `wall_connector_state` 4/5 means "plugged but no power"; state 2 means "unplugged". Do not claim "full" from EVSE state.
- Send one `charge_stopped` message only for state 4/5. Send no WhatsApp message for state 2.
- Keep the existing final `end` notification and its start-row prerequisite.
- Do not add Notifications rows to family or owner payloads.
- Keep the configured WhatsApp group unchanged. Do not deploy, push, or merge without explicit owner approval.
- "Latest month" means the first month option (normally the current month), even when it has no records. Bill options remain selectable.
- Required checks: `npm test`, `npm --prefix tools/wa-bot test`, `npm run test:relay`.

---

## File Structure

- `apps-script/Heartbeat.gs` — charge-stopped helper, open-claim lookup, heartbeat wiring.
- `apps-script/Tesla.gs` — optional fresh charger status read.
- `tools/wa-bot/src/messages.mjs` — `formatChargeStopped`; revised `formatEnd` copy.
- `tools/wa-bot/src/poller.mjs` — register the new notification type.
- `logic.js` — `defaultPeriodValue` period fallback helper.
- `owner.js` — latest-month fallback and live hint.
- `family.js` — latest-month fallback and live hint.
- `README.md` — notification and period-selector behavior.
- `test/apps-script-charge-stopped.test.mjs` — new Apps Script helper/heartbeat tests.
- `test/logic.test.mjs` — period fallback tests.
- `test/integration-harness.mjs` — `liveState` harness option.
- `test/integration-ui.test.mjs` — live hint and latest-month UI tests.
- `tools/wa-bot/test/messages.test.mjs` — formatter tests.
- `tools/wa-bot/test/poller.test.mjs` — registry test.

## Task 0: Commit the approved design and plan

**Files:**
- Add: `docs/superpowers/specs/2026-12-08-charge-stopped-provisional-design.md`
- Add: `docs/superpowers/plans/2026-12-08-charge-stopped-provisional.md`

**Interfaces:**
- Consumes: none.
- Produces: approved design and plan in git history.

- [ ] **Step 1: Verify the repo state**

Run:

```bash
git status --short
```

Expected: only the two design/plan files are untracked.

- [ ] **Step 2: Commit the design and plan**

```bash
git add docs/superpowers/specs/2026-12-08-charge-stopped-provisional-design.md docs/superpowers/plans/2026-12-08-charge-stopped-provisional.md
git commit -m "docs: add charge-stopped provisional design and plan"
```

Expected: commit succeeds; no push.

## Task 1: Add the charge-stopped notification helpers

**Files:**
- Modify: `apps-script/Heartbeat.gs` (after `enqueueEndNotification_`)
- Add: `test/apps-script-charge-stopped.test.mjs`

**Interfaces:**
- Consumes: `readLog_()`, `readNotifications_()`, `findNotificationByEventKey_()`, `appendNotification_()`, `findCar_()`, `effectiveStartIso_()`.
- Produces:
  - `openLiveClaimWithStart_(): object|null` — returns the single open live claim with a start row, otherwise `null`.
  - `enqueueChargeStoppedNotification_(record, observedAt): object|null` — creates/dedupes a `charge_stopped` row, or returns `null` if no start row or a final `end` row exists.

- [ ] **Step 1: Write the failing helper tests**

Create `test/apps-script-charge-stopped.test.mjs` with:

```js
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
```

- [ ] **Step 2: Run the tests and verify they fail**

Run:

```bash
node --test test/apps-script-charge-stopped.test.mjs
```

Expected: `TypeError`/`ReferenceError` because `enqueueChargeStoppedNotification_` and `openLiveClaimWithStart_` do not exist.

- [ ] **Step 3: Add the helpers after `enqueueEndNotification_`**

Add this code after `enqueueEndNotification_` in `apps-script/Heartbeat.gs`:

```js
function openLiveClaimWithStart_() {
  var startKeys = {};
  var notifications = readNotifications_();
  for (var i = 0; i < notifications.length; i += 1) {
    if (notifications[i].type === 'start' && notifications[i].eventKey) {
      startKeys[notifications[i].eventKey] = true;
    }
  }
  var records = readLog_();
  var candidates = [];
  for (var j = 0; j < records.length; j += 1) {
    var record = records[j];
    if (record.source !== 'live' || !record.car || record.car === 'unassigned') continue;
    if (record.kWh !== null && record.kWh !== undefined) continue;
    if (record.teslaKey) continue;
    if (!startKeys[record.id + ':start']) continue;
    candidates.push(record);
  }
  return candidates.length === 1 ? candidates[0] : null;
}

function enqueueChargeStoppedNotification_(record, observedAt) {
  if (!record || !record.id) return null;
  if (findNotificationByEventKey_(record.id + ':end')) return null;
  if (!findNotificationByEventKey_(record.id + ':start')) return null;
  var existing = findNotificationByEventKey_(record.id + ':stopped');
  if (existing) return existing;
  var car = findCar_(record.car);
  return appendNotification_({
    eventKey: record.id + ':stopped',
    type: 'charge_stopped',
    recordId: record.id,
    car: record.car,
    carName: (car && car.name) || record.car,
    startAt: effectiveStartIso_(record),
    endAt: observedAt || '',
    status: 'pending',
  });
}
```

- [ ] **Step 4: Run the tests and verify they pass**

Run:

```bash
node --test test/apps-script-charge-stopped.test.mjs
```

Expected: all helper tests pass.

- [ ] **Step 5: Commit**

```bash
git add apps-script/Heartbeat.gs test/apps-script-charge-stopped.test.mjs
git commit -m "feat: add charge-stopped notification helper"
```

## Task 2: Detect the end transition with one fresh status read

**Files:**
- Modify: `apps-script/Tesla.gs:289-310` (charger status cache).
- Modify: `apps-script/Heartbeat.gs:258-296` (heartbeat not-charging branch).
- Modify: `test/apps-script-charge-stopped.test.mjs`.

**Interfaces:**
- Consumes: `openLiveClaimWithStart_`, `enqueueChargeStoppedNotification_`, `chargerLiveStatus_`, `syncAction_`.
- Produces: `chargerLiveStatus_(forceFresh)` where `forceFresh === true` bypasses the 600-second cache; `maybeEnqueueChargeStopped_(status)` returns the created row or `null`.

- [ ] **Step 1: Write the failing heartbeat tests**

Append to `test/apps-script-charge-stopped.test.mjs`:

```js
function heartbeatEnv(status) {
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
    return status;
  };
  env.context.syncAction_ = () => ({ skipped: true });
  return env;
}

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
  const rows = plain(env.call('readNotifications_')).filter(
    (row) => row.eventKey === 'live-1:stopped',
  );
  assert.equal(rows.length, 1);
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
  assert.equal(plain(env.call('readNotifications_')).filter(
    (row) => row.eventKey === 'live-1:stopped',
  ).length, 0);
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
```

- [ ] **Step 2: Run the tests and verify they fail**

Run:

```bash
node --test test/apps-script-charge-stopped.test.mjs
```

Expected: `charge_stopped` row is missing, and/or `chargerLiveStatus_` is not called with a fresh argument.

- [ ] **Step 3: Add the fresh-read parameter**

Change `chargerLiveStatus_` in `apps-script/Tesla.gs` to:

```js
function chargerLiveStatus_(forceFresh) {
  var cache = typeof CacheService !== 'undefined' ? CacheService.getScriptCache() : null;
  var cached = cache ? cache.get('chargerLiveStatus') : null;
  if (!forceFresh && cached) {
    try {
      return JSON.parse(cached);
    } catch (error) {
      // fall through to a fresh read
    }
  }
  var siteId = discoverSiteId_();
  var payload = teslaGet_(
    '/api/1/energy_sites/' + encodeURIComponent(siteId) + '/charger_live_status',
    {},
  );
  var status = normalizeChargerLive_(payload);
  if (cache) cache.put('chargerLiveStatus', JSON.stringify(status), 600);
  return status;
}
```

- [ ] **Step 4: Add `maybeEnqueueChargeStopped_`**

Add this function after `enqueueChargeStoppedNotification_` in `apps-script/Heartbeat.gs`:

```js
function maybeEnqueueChargeStopped_(status) {
  if (!status || status.charging) return null;
  var state = String(status.state || '');
  if (state !== '4' && state !== '5') return null;
  var claim = openLiveClaimWithStart_();
  if (!claim) return null;
  return enqueueChargeStoppedNotification_(claim, status.sampledAt || '');
}
```

- [ ] **Step 5: Wire it into `heartbeatTick`**

In the `!status.charging` branch, after `heartbeatResetEpisode_()` and the existing end sync, add the fresh read and provisional call:

```js
    var endedEpisode = heartbeatProp_(props, 'EPISODE');
    heartbeatResetEpisode_();
    if (!endedEpisode) return { ok: true, skipped: 'not_charging', claimed: false };
    var freshStatus = null;
    try {
      freshStatus = chargerLiveStatus_(true);
    } catch (error) {
      cleanupWarn_('charge-stopped status failed: ' + String((error && error.message) || error));
    }
    // The scheduled sync is only every 30 minutes. A completed live episode
    // should enqueue its end notification promptly, so run one full sync now.
    var endSync = null;
    var endSyncError = '';
    try {
      endSync = syncAction_({});
    } catch (error) {
      endSyncError = String(error.message || error);
      cleanupWarn_('heartbeat end sync failed: ' + endSyncError);
    }
    var provisional = null;
    try {
      provisional = maybeEnqueueChargeStopped_(freshStatus || status);
    } catch (error) {
      cleanupWarn_('charge-stopped enqueue failed: ' + String((error && error.message) || error));
    }
    return {
      ok: true,
      skipped: 'not_charging',
      claimed: false,
      endSync: endSync && {
        matched: endSync.matched,
        fetched: endSync.fetched,
        skipped: endSync.skipped,
      },
      endSyncError: endSyncError || undefined,
      provisional: provisional && {
        id: provisional.id,
        type: provisional.type,
        eventKey: provisional.eventKey,
      },
    };
```

- [ ] **Step 6: Run the tests and verify they pass**

Run:

```bash
node --test test/apps-script-charge-stopped.test.mjs
```

Expected: all tests pass; state 4 creates one row, state 2 creates none, and status calls are `[false, true]`.

- [ ] **Step 7: Commit**

```bash
git add apps-script/Tesla.gs apps-script/Heartbeat.gs test/apps-script-charge-stopped.test.mjs
git commit -m "feat: enqueue charge-stopped on fresh charger transition"
```

## Task 3: Add the WhatsApp formatter and poller registry entry

**Files:**
- Modify: `tools/wa-bot/src/messages.mjs`
- Modify: `tools/wa-bot/src/poller.mjs`
- Modify: `tools/wa-bot/test/messages.test.mjs`
- Modify: `tools/wa-bot/test/poller.test.mjs`

**Interfaces:**
- Consumes: `notification.carName`, `notification.endAt`, `notification.kWh`, `notification.cost`.
- Produces: `formatChargeStopped(notification): string`; `formatEnd(notification): string` with the settlement copy; poller formatter registry includes `charge_stopped`.

- [ ] **Step 1: Write the failing formatter tests**

In `tools/wa-bot/test/messages.test.mjs`, replace the existing import line with the one below (it adds `formatChargeStopped`), then add the test:

```js
import { formatStart, formatEnd, formatBill, formatChargeStopped } from '../src/messages.mjs';

test('formatChargeStopped uses neutral stopped wording', () => {
  assert.equal(
    formatChargeStopped({ carName: 'iX3' }),
    '⚡ iX3 充電已停止\n仍插住槍 · 結算中，最終 kWh / 費用稍後補上',
  );
});
```

Replace the existing `formatEnd` expectations with:

```js
  assert.equal(
    formatEnd({ carName: 'Vigo', endAt: '2026-12-05T07:59:00.000Z', kWh: 25.288, cost: 35.875 }),
    '✅ Vigo 結算完成（15:59 完成）\n25.3 kWh — HK$35.88',
  );
  assert.equal(
    formatEnd({ carName: 'Vigo', kWh: 25.288, cost: 35.875 }),
    '✅ Vigo 結算完成\n25.3 kWh — HK$35.88',
  );
```

- [ ] **Step 2: Run the formatter tests and verify they fail**

Run:

```bash
npm --prefix tools/wa-bot test -- --test-name-pattern="formatChargeStopped|formatEnd"
```

Expected: missing export/incorrect copy.

- [ ] **Step 3: Implement the formatters**

Add to `tools/wa-bot/src/messages.mjs`:

```js
export function formatChargeStopped(notification) {
  return `⚡ ${notification.carName} 充電已停止\n仍插住槍 · 結算中，最終 kWh / 費用稍後補上`;
}

export function formatEnd(notification) {
  const kwh = Number(notification.kWh).toFixed(1);
  const cost = Number(notification.cost || 0).toFixed(2);
  const time = notification.endAt ? `（${hkTime(notification.endAt)} 完成）` : '';
  return `✅ ${notification.carName} 結算完成${time}\n${kwh} kWh — HK$${cost}`;
}
```

- [ ] **Step 4: Register the type in the poller**

In `tools/wa-bot/src/poller.mjs`, import and add a default formatter:

```js
import {
  formatStart as defaultFormatStart,
  formatEnd as defaultFormatEnd,
  formatBill as defaultFormatBill,
  formatChargeStopped as defaultFormatChargeStopped,
} from './messages.mjs';

export function createPoller({
  client,
  sock,
  groupJid,
  intervalMs = 45000,
  formatStart = defaultFormatStart,
  formatEnd = defaultFormatEnd,
  formatBill = defaultFormatBill,
  formatChargeStopped = defaultFormatChargeStopped,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
}) {
```

Change the registry line to:

```js
        const formatters = {
          start: formatStart,
          end: formatEnd,
          bill: formatBill,
          charge_stopped: formatChargeStopped,
        };
```

- [ ] **Step 5: Add the poller registry test**

Append to `tools/wa-bot/test/poller.test.mjs`:

```js
test('poller dispatches charge_stopped through the registry', async () => {
  const event = { id: 'n-stopped', type: 'charge_stopped', status: 'pending' };
  const sent = [];
  const acks = [];
  const client = {
    fetchPending: async () => ({ enabled: true, notifications: [event] }),
    ack: async (payload) => { acks.push(payload); },
  };
  const sock = { sendMessage: async (jid, payload) => { sent.push({ jid, text: payload.text }); } };
  const poller = createPoller({
    client,
    sock,
    groupJid: '120363000000000000@g.us',
    formatChargeStopped: (notification) => `stopped:${notification.id}`,
  });
  await poller.pollOnce();
  assert.deepEqual(sent, [{ jid: '120363000000000000@g.us', text: 'stopped:n-stopped' }]);
  assert.deepEqual(acks, [{ id: 'n-stopped', status: 'sent', error: '' }]);
});
```

- [ ] **Step 6: Run the wa-bot tests**

Run:

```bash
npm --prefix tools/wa-bot test
```

Expected: all wa-bot tests pass.

- [ ] **Step 7: Commit**

```bash
git add tools/wa-bot/src/messages.mjs tools/wa-bot/src/poller.mjs tools/wa-bot/test/messages.test.mjs tools/wa-bot/test/poller.test.mjs
git commit -m "feat: format charge-stopped WhatsApp messages"
```

## Task 4: Add UI hints and latest-month default

**Files:**
- Modify: `logic.js`
- Modify: `owner.js`
- Modify: `family.js`
- Modify: `test/integration-harness.mjs`
- Modify: `test/integration-ui.test.mjs`
- Modify: `test/logic.test.mjs`

**Interfaces:**
- Consumes: `live.state`, `live.available`, open live claim state.
- Produces: `defaultPeriodValue({ billOptions, monthOptions, monthTouched, selectedMonth }): string`; UI hints for state 4/5 and state 2; harness `liveState` option.

- [ ] **Step 1: Write the failing logic test**

Add to `test/logic.test.mjs`:

```js
import { defaultPeriodValue } from '../logic.js';

test('period default prefers the latest month over a bill, unless the user chose', () => {
  assert.equal(
    defaultPeriodValue({
      billOptions: ['bill:2026-10-03:2026-11-04'],
      monthOptions: ['2026-12', '2026-11'],
    }),
    '2026-12',
  );
  assert.equal(
    defaultPeriodValue({
      billOptions: ['bill:2026-10-03:2026-11-04'],
      monthOptions: ['2026-12', '2026-11'],
      monthTouched: true,
      selectedMonth: 'bill:2026-10-03:2026-11-04',
    }),
    'bill:2026-10-03:2026-11-04',
  );
  assert.equal(
    defaultPeriodValue({
      billOptions: ['bill:2026-10-03:2026-11-04'],
      monthOptions: ['2026-12', '2026-11'],
      monthTouched: true,
      selectedMonth: 'missing',
    }),
    '2026-12',
  );
});
```

- [ ] **Step 2: Run the logic test and verify it fails**

Run:

```bash
node --test test/logic.test.mjs --test-name-pattern="period default"
```

Expected: `defaultPeriodValue` is not exported.

- [ ] **Step 3: Add the helper**

Add to `logic.js`:

```js
export function defaultPeriodValue({
  billOptions = [],
  monthOptions = [],
  monthTouched = false,
  selectedMonth = '',
} = {}) {
  const all = [...billOptions, ...monthOptions];
  if (monthTouched && all.includes(selectedMonth)) return selectedMonth;
  return monthOptions[0] || billOptions[0] || '';
}
```

- [ ] **Step 4: Use the helper in owner and family**

In `family.js`, import `defaultPeriodValue` next to `defaultMonth`, then replace the fallback block:

```js
    const selected = defaultPeriodValue({
      billOptions,
      monthOptions,
      monthTouched: state.monthTouched,
      selectedMonth: state.selectedMonth,
    });
```

In `owner.js`, import `defaultPeriodValue` and replace:

```js
    const selected = defaultPeriodValue({
      billOptions: billOptions.map((option) => option.value),
      monthOptions,
      monthTouched: state.monthTouched,
      selectedMonth: state.selectedMonth,
    });
```

- [ ] **Step 5: Add the UI live hint**

In `owner.js` `renderLive`, add `stateValue` and the stopped branch:

```js
    const stateValue = String(live.state || '');
    const stopped = !charging && (stateValue === '4' || stateValue === '5');
    els.liveState.textContent = !live.available
      ? '狀態不可用'
      : charging
        ? '充電中'
        : stopped
          ? '已停止'
          : '未充電';
```

and change the final hint branch:

```js
    else if (stopped && (liveClaim || manualRow)) {
      parts.push('充電已停止（仍插槍）· 等待最終結算。');
    } else if (stateValue === '2' && (liveClaim || manualRow)) {
      parts.push('已拔槍 · 等待最終結算。');
    } else parts.push('充電樁而家未充電。');
```

In `family.js` `renderLive`, apply the same `stateValue`/`stopped` calculation and use `claimed`:

```js
    const stateValue = String(live.state || '');
    const stopped = !charging && (stateValue === '4' || stateValue === '5');
    els.liveState.textContent = !live.available
      ? '狀態不可用'
      : charging
        ? '充電中'
        : stopped
          ? '已停止'
          : '未充電';
```

and:

```js
    else if (stopped && claimed) {
      parts.push('充電已停止（仍插槍）· 等待最終結算。');
    } else if (stateValue === '2' && claimed) {
      parts.push('已拔槍 · 等待最終結算。');
    } else parts.push('充電樁而家未充電。');
```

- [ ] **Step 6: Add the harness `liveState` option**

In `test/integration-harness.mjs`, add `liveState` to `createHarness`:

```js
export async function createHarness({ sheets, teslaSessions = [], fuel = fuelPage, tariff = tariffPage, livePowerW = 0, liveState } = {}) {
  const state = {
    teslaSessions: [...teslaSessions],
    fuel,
    tariff,
    livePowerW,
    liveState: liveState === undefined ? (livePowerW > 0 ? 1 : 0) : liveState,
  };
```

In the existing `charger_live_status` response branch, replace the wall-connector object with:

```js
      if (url.indexOf('/charger_live_status') !== -1) {
        return response(200, JSON.stringify({
          response: {
            wall_connectors: [{
              wall_connector_state: state.liveState,
              wall_connector_power: state.livePowerW,
            }],
          },
        }));
      }
```

- [ ] **Step 7: Add UI tests**

Append to `test/integration-ui.test.mjs`. The file already imports `BILLS_HEADER`, `createHarness`, `defaultSheets`, `waitFor`, and `monthKey`; do not add duplicate imports.

```js
const liveClaim = {
  id: 'live-1',
  car: 'model3',
  startAt: '2026-12-08T13:20:44.000Z',
  kWh: null,
  durationSec: null,
  teslaStartAt: '',
  teslaEndAt: '',
  peakKWh: null,
  offPeakKWh: null,
  teslaKey: '',
  source: 'live',
};

test('family and owner show a still-plugged stopped hint for state 4', { timeout: 20000 }, async () => {
  const harness = await createHarness({
    sheets: defaultSheets({ records: [liveClaim] }),
    livePowerW: 0,
    liveState: 4,
  });
  const family = await loadUi({ apiUrl: harness.apiUrl, query: '?car=model3' });
  await waitFor(() => family.document.getElementById('familyStatus').textContent === '已連接', 12000);
  assert.match(family.document.getElementById('familyLiveHint').textContent, /充電已停止（仍插槍）/);

  const owner = await loadUi({ apiUrl: harness.apiUrl, query: '?owner=1' });
  await waitFor(() => owner.document.getElementById('ownerStatus').textContent === '已連接', 12000);
  assert.match(owner.document.getElementById('ownerLiveHint').textContent, /充電已停止（仍插槍）/);
});

test('owner and family default to the latest month when a bill exists', { timeout: 20000 }, async () => {
  const sheets = defaultSheets({ records: [{
    id: 'r-1', car: 'model3', startAt: '2026-12-01T05:00:00.000Z',
    kWh: 12, durationSec: 3600, teslaStartAt: '2026-12-01T05:00:00.000Z',
    teslaEndAt: '2026-12-01T06:00:00.000Z', peakKWh: 0, offPeakKWh: 12,
    teslaKey: 'din:r-1', source: 'tesla',
  }] });
  sheets.Bills = [BILLS_HEADER, [
    '2026-10-03', '2026-11-04', '2026-11-04T14:59:00.000Z',
    886, 77, 809, 0, 0, 0, 1280, 'bill.pdf',
    '2026-12-07T13:02:31.987Z', '2026-12-07T13:02:31.987Z',
  ]];
  const currentMonth = monthKey(new Date().toISOString());
  const harness = await createHarness({ sheets });
  const owner = await loadUi({ apiUrl: harness.apiUrl, query: '?owner=1' });
  await waitFor(() => owner.document.getElementById('ownerStatus').textContent === '已連接', 12000);
  assert.equal(owner.document.getElementById('ownerMonth').value, currentMonth);

  const family = await loadUi({ apiUrl: harness.apiUrl, query: '?car=model3' });
  await waitFor(() => family.document.getElementById('familyStatus').textContent === '已連接', 12000);
  assert.equal(family.document.getElementById('monthSelect').value, currentMonth);
});
```

- [ ] **Step 8: Run the root tests**

Run:

```bash
npm test
```

Expected: all logic and UI tests pass.

- [ ] **Step 9: Commit**

```bash
git add logic.js owner.js family.js test/logic.test.mjs test/integration-harness.mjs test/integration-ui.test.mjs
git commit -m "feat: show stopped hint and default period to latest month"
```

## Task 5: Document behavior and run full verification

**Files:**
- Modify: `README.md`
- All changed files from Tasks 1–4.

**Interfaces:**
- Consumes: completed implementation.
- Produces: documented behavior; verification evidence.

- [ ] **Step 1: Update README notification and period copy**

In the Notifications section, add:

```markdown
A charge that stops while the car is still plugged in (`wall_connector_state` 4/5) enqueues one `charge_stopped` message. It is intentionally neutral: the wall connector cannot distinguish a full battery from a scheduled or load-management pause. Unplugging (`state` 2) produces no separate WhatsApp message. The later `end` message is the final settlement with kWh and cost.
```

In the UI/period-selector section, add:

```markdown
The owner and family period selectors default to the latest month, not the latest bill period. Bill periods remain available in the same selector.
```

- [ ] **Step 2: Run the required checks**

```bash
npm test
npm --prefix tools/wa-bot test
npm run test:relay
```

Expected: all three commands pass. Record the command output counts in the execution report.

- [ ] **Step 3: Inspect the diff**

```bash
git status --short
git diff --check
```

Expected: no unintended files, no whitespace errors.

- [ ] **Step 4: Commit**

```bash
git add README.md
git commit -m "docs: document charge-stopped notifications and latest-month default"
```

- [ ] **Step 5: Do not deploy**

This plan stops at local code and tests. Apps Script deployment, WhatsApp sender rebuild/redeploy, and live verification require explicit owner approval and the procedures in `AGENTS.md`.

## Self-Review

- Spec coverage: charge-stopped event, state 4/5 only, state 2 no WhatsApp, fresh read once per episode, final settlement copy, UI hints, latest-month default, tests, and docs are all mapped to tasks.
- Placeholder scan: no TBD/TODO/placeholder steps; every code/test step contains concrete code or commands.
- Type consistency: `charge_stopped` is used consistently in the notification type, formatter registry, tests, and query; `defaultPeriodValue` is the single period fallback helper; `liveState` is the harness option that feeds `wall_connector_state`.
- Known gate: `wall_connector_state` 5 is not observed on this site; it is explicitly treated like 4. No deployment is authorized by this plan.
