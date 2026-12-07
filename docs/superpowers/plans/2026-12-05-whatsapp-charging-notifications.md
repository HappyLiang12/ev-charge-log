# WhatsApp Charging Notifications Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Automatically download a car identity at charging start, create a live claim, and send start/end WhatsApp messages to one family group, with a non-WhatsApp Phase 1 that can be verified independently.

**Architecture:** Apps Script owns start detection, adaptive polling, identification, auto-claim, and a durable `Notifications` outbox. Phase 1 ships and verifies those non-WhatsApp changes. Phase 2 adds a Pi Baileys sender that polls a signed outbox API and can send only to one configured group.

**Tech Stack:** Google Apps Script, Google Sheets, Tesla Fleet API, Cloud Vision, DeepSeek VLM, Node.js, Node test runner, Raspberry Pi systemd, Baileys v7.

**Spec:** `docs/superpowers/specs/2026-12-05-whatsapp-charging-notifications-design.md`

## Global Constraints

- Phase 1 must not add Baileys, WhatsApp auth, group JID, or a WhatsApp sender.
- Phase 2 starts only after the user explicitly accepts Phase 1 verification.
- `startWatchTick` is internal Apps Script; it has no public endpoint and no HMAC.
- Manual start is completely removed: no family button, no `append` API, no `start=1` QR.
- Historical `source=manual` rows remain read-only and must not break billing/history.
- A start notification is written only after a live claim is created.
- Identification failure is silent: no claim, no notification, later manual claim is allowed.
- End notification is written only when a start notification already exists for that record.
- Late claim/assign of a completed unassigned session must not create an end notification.
- The WhatsApp sender must have exactly one `WA_GROUP_JID` ending in `@g.us`.
- The sender must not register inbound handlers, sync history, log chat content, or send to any other JID.
- Every send must go through `sendToConfiguredGroup()`; no other `sendMessage` call site is allowed.
- Never commit or print WhatsApp credentials, auth state, group JID, Sheet IDs, or API keys.
- Use the existing `RELAY_HMAC_SECRET` for Pi outbox reads/acks.

---

## Phase 1 — Non-WhatsApp Changes

### File Structure

| File | Responsibility |
| --- | --- |
| `apps-script/SheetRepo.gs` | Add `Notifications` schema and CRUD; add `waBot.enabled` config default |
| `apps-script/StartWatch.gs` | Adaptive plan, startWatch tick, auto-claim, outbox actions, end notification helper |
| `apps-script/Code.gs` | Route `outbox`/`ackNotification`; remove `append`; remove manual-start-only constants |
| `apps-script/Tesla.gs` | Enqueue end notification after a live claim completes |
| `family.js` | Remove manual start button, local pending queue, and `start=1` behavior; keep live-claim hint |
| `index.html` | Remove start button and cancel control; keep claim hint |
| `owner.js` | QR uses a plain family-page URL, not `start=1` |
| `logic.js` | Replace `familyStartUrl` with `familyPageUrl`; remove manual pending helpers |
| `api.js` | Remove `postRecord` |
| `app.js` | Remove `autoStart` argument |
| `test/fake-apps-script.mjs` | Load `StartWatch.gs` in the VM |
| `test/apps-script-notifications.test.mjs` | Notifications/outbox tests |
| `test/apps-script-startwatch.test.mjs` | Plan/tick/auto-claim/end tests |
| `test/apps-script-api.test.mjs` | Manual append removal; outbox signed actions |
| `test/integration-ui.test.mjs` | No start button; QR/link behavior; live claim still works |
| `test/logic.test.mjs` | URL and pending-helper changes |
| `test/api.test.mjs` | Remove `postRecord` coverage |

---

### Task 1: Add Notifications sheet repository

**Files:**
- Modify: `apps-script/SheetRepo.gs`
- Create: `test/apps-script-notifications.test.mjs`

**Interfaces:**
- Produces: `NOTIFICATIONS_COLUMNS`, `readNotifications_()`, `appendNotification_(event)`, `updateNotification_(id, patch)`, `findNotificationByEventKey_(eventKey)`
- Event shape: `{ id, eventKey, type, recordId, car, carName, startAt, kWh, cost, status, attempts, lastError, createdAt, sentAt }`

- [ ] **Step 1: Write failing repository tests**

Create `test/apps-script-notifications.test.mjs`:

```js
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/apps-script-notifications.test.mjs`

Expected: FAIL with `appendNotification_ is not defined`.

- [ ] **Step 3: Implement the repository**

Add to `apps-script/SheetRepo.gs` next to the other column constants:

```js
var NOTIFICATIONS_COLUMNS = [
  'id', 'eventKey', 'type', 'recordId', 'car', 'carName', 'startAt',
  'kWh', 'cost', 'status', 'attempts', 'lastError', 'createdAt', 'sentAt',
  LOCAL_STAMP_COLUMN,
];

function normalizeNotificationRow_(row) {
  return {
    id: String(row.id || '').trim(),
    eventKey: String(row.eventKey || '').trim(),
    type: String(row.type || '').trim(),
    recordId: String(row.recordId || '').trim(),
    car: String(row.car || '').trim(),
    carName: String(row.carName || '').trim(),
    startAt: isoValue_(row.startAt) || '',
    kWh: numberOrNull_(row.kWh),
    cost: numberOrNull_(row.cost),
    status: String(row.status || 'pending').trim(),
    attempts: Number(row.attempts) || 0,
    lastError: String(row.lastError || '').trim(),
    createdAt: isoValue_(row.createdAt) || '',
    sentAt: isoValue_(row.sentAt) || '',
  };
}

function readNotifications_() {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Notifications', NOTIFICATIONS_COLUMNS);
  return readObjects_(sheet, NOTIFICATIONS_COLUMNS).map(normalizeNotificationRow_);
}

function findNotificationByEventKey_(eventKey) {
  var rows = readNotifications_();
  for (var i = 0; i < rows.length; i += 1) {
    if (rows[i].eventKey === String(eventKey)) return rows[i];
  }
  return null;
}

function appendNotification_(event) {
  var existing = findNotificationByEventKey_(event.eventKey);
  if (existing) return existing;
  var sheet = sheetNamed_(openSpreadsheet_(), 'Notifications', NOTIFICATIONS_COLUMNS);
  var createdAt = event.createdAt || new Date().toISOString();
  var row = {
    id: event.id || 'n-' + Date.now() + '-' + Math.floor(Math.random() * 100000),
    eventKey: event.eventKey,
    type: event.type,
    recordId: event.recordId,
    car: event.car,
    carName: event.carName || event.car,
    startAt: event.startAt,
    kWh: event.kWh,
    cost: event.cost,
    status: event.status || 'pending',
    attempts: event.attempts || 0,
    lastError: event.lastError || '',
    createdAt: createdAt,
    sentAt: event.sentAt || '',
  };
  row[LOCAL_STAMP_COLUMN] = hkStamp_(createdAt);
  sheet.appendRow(headerRow_(sheet).map(function (column) {
    var value = row[column];
    return value === undefined || value === null ? '' : value;
  }));
  return normalizeNotificationRow_(row);
}

function updateNotification_(id, patch) {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Notifications', NOTIFICATIONS_COLUMNS);
  var values = sheet.getDataRange().getValues();
  if (!values.length) return null;
  var header = values[0].map(function (value) { return String(value || '').trim(); });
  var idCol = header.indexOf('id');
  if (idCol === -1) return null;
  for (var i = 1; i < values.length; i += 1) {
    if (String(values[i][idCol] || '') !== String(id)) continue;
    var current = {};
    for (var j = 0; j < header.length; j += 1) current[header[j]] = values[i][j];
    for (var key in patch) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) current[key] = patch[key];
    }
    sheet.getRange(i + 1, 1, 1, header.length).setValues([
      header.map(function (column) { return current[column] === undefined || current[column] === null ? '' : current[column]; }),
    ]);
    return normalizeNotificationRow_(current);
  }
  return null;
}
```

Add `'waBot.enabled': 'false'` to `CONFIG_DEFAULTS` in `apps-script/SheetRepo.gs`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/apps-script-notifications.test.mjs`

Expected: 3 PASS.

- [ ] **Step 5: Commit**

```bash
git add apps-script/SheetRepo.gs test/apps-script-notifications.test.mjs
git commit -m "feat: add notifications outbox repository"
```

---

### Task 2: Add signed outbox and acknowledgement actions

**Files:**
- Modify: `apps-script/Code.gs`
- Modify: `apps-script/StartWatch.gs` (create in Task 3; this task may create the file with these actions first)
- Modify: `test/fake-apps-script.mjs` to load `StartWatch.gs`
- Modify: `test/apps-script-api.test.mjs`

**Interfaces:**
- Produces: `outboxAction_(data)` and `ackNotificationAction_(data)`
- `outbox` signature: `HMAC(secret, "outbox\n" + at)`
- `ackNotification` signature: `HMAC(secret, "ackNotification\n" + id + "\n" + status + "\n" + at + "\n" + error)`, where `error` is the raw error string as sent; only the stored `lastError` is truncated to 200 characters.
- Response: `{ ok: true, enabled, notifications: [...] }`

- [ ] **Step 1: Write failing action tests**

Add to `test/apps-script-api.test.mjs`:

```js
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
```

Add this constant after the imports in `test/apps-script-api.test.mjs`:

```js
const SNAPSHOT_SECRET = 'test-relay-secret';
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/apps-script-api.test.mjs --test-name-pattern "outbox|ackNotification"`

Expected: FAIL with `Invalid action` or `outboxAction_ is not defined`.

- [ ] **Step 3: Implement signed actions**

In `apps-script/StartWatch.gs` add:

```js
function outboxAction_(data) {
  var at = String(data.at || '');
  var secret = scriptProperty_('RELAY_HMAC_SECRET');
  if (!secret) throw new Error('Missing RELAY_HMAC_SECRET');
  if (Math.abs(Date.now() - Date.parse(at)) > SNAPSHOT_MAX_AGE_MS_) throw new Error('Outbox timestamp outside window');
  var expected = hmacHex_('outbox\n' + at, secret);
  if (String(data.signature || '') !== expected) throw new Error('Invalid signature');
  var config = readConfigMap_().values;
  return {
    enabled: String(config['waBot.enabled'] || 'false') === 'true',
    notifications: readNotifications_().filter(function (row) { return row.status === 'pending'; }),
  };
}

function ackNotificationAction_(data) {
  var id = String(data.id || '');
  var status = String(data.status || '');
  var at = String(data.at || '');
  if (status !== 'sent' && status !== 'failed') throw new Error('Invalid notification status');
  var secret = scriptProperty_('RELAY_HMAC_SECRET');
  if (!secret) throw new Error('Missing RELAY_HMAC_SECRET');
  if (Math.abs(Date.now() - Date.parse(at)) > SNAPSHOT_MAX_AGE_MS_) throw new Error('Ack timestamp outside window');
  // The Pi signs the raw error string, so the signature must cover it untruncated.
  // Only the stored lastError is bounded.
  var rawError = String(data.error || '');
  var expected = hmacHex_('ackNotification\n' + id + '\n' + status + '\n' + at + '\n' + rawError, secret);
  if (String(data.signature || '') !== expected) throw new Error('Invalid signature');
  var error = rawError.slice(0, 200);
  var current = findNotificationById_(id);
  if (!current) throw new Error('Unknown notification');
  if (status === 'sent') {
    return { notification: updateNotification_(id, { status: 'sent', attempts: current.attempts + 1, sentAt: at, lastError: '' }) };
  }
  var attempts = current.attempts + 1;
  return {
    notification: updateNotification_(id, {
      status: attempts >= 3 ? 'failed' : 'pending',
      attempts: attempts,
      lastError: error,
    }),
  };
}
```

Add `findNotificationById_` to `SheetRepo.gs`:

```js
function findNotificationById_(id) {
  var rows = readNotifications_();
  for (var i = 0; i < rows.length; i += 1) {
    if (rows[i].id === String(id)) return rows[i];
  }
  return null;
}
```

Route the actions inside the existing locked `doPost` try block, before the other action branches:

```js
if (action === 'outbox') result = outboxAction_(data);
else if (action === 'ackNotification') result = ackNotificationAction_(data);
else if (action === 'append') result = appendAction_(data);
```

Add `'StartWatch.gs'` to the source list in `test/fake-apps-script.mjs`:

```js
const sources = ['Logic.gs', 'SheetRepo.gs', 'Tesla.gs', 'Rates.gs', 'Vision.gs', 'StartWatch.gs', 'Code.gs'].map((name) => (
  readFileSync(new URL(`../apps-script/${name}`, import.meta.url), 'utf8')
));
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/apps-script-api.test.mjs --test-name-pattern "outbox|ackNotification"`

Expected: 4 PASS.

- [ ] **Step 5: Commit**

```bash
git add apps-script/Code.gs apps-script/StartWatch.gs apps-script/SheetRepo.gs test/fake-apps-script.mjs test/apps-script-api.test.mjs
git commit -m "feat: add signed notification outbox actions"
```

---

### Task 3: Add adaptive start-watch plan

**Files:**
- Modify: `apps-script/StartWatch.gs`
- Modify: `test/apps-script-startwatch.test.mjs` (create)

**Interfaces:**
- Produces: `startWatchPlan_(records, nowMs)`, `startWatchDue_(plan, nowMs, lastCheckAt)`, `refreshStartWatchPlan_(nowMs)`, `installStartWatch()`, `removeStartWatch()`
- Plan: `{ version: 1, highHours: number[], highMinutes: 1, lowMinutes: 15, sampleStarts: number, updatedAt: string }`

- [ ] **Step 1: Write failing plan tests**

Create `test/apps-script-startwatch.test.mjs`:

```js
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

test('startWatchPlan_ finds high-probability HKT hours and caps at six', () => {
  const records = [];
  for (let i = 0; i < 10; i += 1) records.push(hkRecord(21, `h21-${i}`));
  for (let i = 0; i < 8; i += 1) records.push(hkRecord(9, `h9-${i}`));
  for (let i = 0; i < 2; i += 1) records.push(hkRecord(13, `h13-${i}`));
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  const plan = plain(env.call('startWatchPlan_', records, Date.parse('2026-12-05T02:00:00.000Z')));
  assert.deepEqual(plan.highHours, [21, 9]);
  assert.equal(plan.highMinutes, 1);
  assert.equal(plan.lowMinutes, 15);
});

test('startWatchPlan_ uses the default plan for a small sample', () => {
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  const plan = plain(env.call('startWatchPlan_', [hkRecord(9)], Date.parse('2026-12-05T02:00:00.000Z')));
  assert.deepEqual(plan.highHours, [9, 21, 22, 23]);
});

test('startWatchDue_ honors high and low intervals', () => {
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  const plan = { highHours: [9], highMinutes: 1, lowMinutes: 15 };
  const nine = Date.parse('2026-12-05T01:00:30.000Z'); // 09:00 HKT
  assert.equal(env.call('startWatchDue_', plan, nine, nine - 60000), true);
  assert.equal(env.call('startWatchDue_', plan, nine, nine - 30000), false);
  assert.equal(env.call('startWatchDue_', plan, nine, nine - 20000), false);
  const eleven = Date.parse('2026-12-05T03:00:30.000Z'); // 11:00 HKT
  assert.equal(env.call('startWatchDue_', plan, eleven, eleven - 14 * 60000), false);
  assert.equal(env.call('startWatchDue_', plan, eleven, eleven - 16 * 60000), true);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/apps-script-startwatch.test.mjs`

Expected: FAIL with `startWatchPlan_ is not defined`.

- [ ] **Step 3: Implement plan and trigger functions**

Add to `apps-script/StartWatch.gs`:

```js
var START_WATCH_DEFAULT_HIGH_HOURS_ = [9, 21, 22, 23];
var START_WATCH_HIGH_MINUTES_ = 1;
var START_WATCH_LOW_MINUTES_ = 15;
var START_WATCH_PLAN_VERSION_ = 1;

function startWatchPlan_(records, nowMs) {
  var now = new Date(nowMs || Date.now());
  var cutoff = now.getTime() - 90 * 86400000;
  var counts = {};
  var total = 0;
  for (var i = 0; i < (records || []).length; i += 1) {
    var record = records[i];
    if (!record || record.source === 'legacy' || !validIso_(record.startAt)) continue;
    var at = Date.parse(record.startAt);
    if (!isFinite(at) || at < cutoff) continue;
    var hour = Number(Utilities.formatDate(new Date(at), 'Asia/Hong_Kong', 'H'));
    counts[hour] = (counts[hour] || 0) + 1;
    total += 1;
  }
  var highHours = START_WATCH_DEFAULT_HIGH_HOURS_.slice();
  if (total >= 20) {
    var mean = total / 24;
    var threshold = Math.max(3, mean * 1.5);
    highHours = Object.keys(counts)
      .map(Number)
      .filter(function (hour) { return counts[hour] >= threshold; })
      .sort(function (a, b) { return counts[b] - counts[a] || a - b; })
      .slice(0, 6);
  }
  return {
    version: START_WATCH_PLAN_VERSION_,
    highHours: highHours,
    highMinutes: START_WATCH_HIGH_MINUTES_,
    lowMinutes: START_WATCH_LOW_MINUTES_,
    sampleStarts: total,
    updatedAt: new Date(nowMs || Date.now()).toISOString(),
  };
}

function startWatchHour_(nowMs) {
  return Number(Utilities.formatDate(new Date(nowMs), 'Asia/Hong_Kong', 'H'));
}

function startWatchDue_(plan, nowMs, lastCheckAt) {
  var interval = (plan.highHours || []).indexOf(startWatchHour_(nowMs)) !== -1
    ? Number(plan.highMinutes || 1)
    : Number(plan.lowMinutes || 15);
  return !lastCheckAt || nowMs - lastCheckAt >= interval * 60000;
}

function refreshStartWatchPlan_(nowMs) {
  var plan = startWatchPlan_(readLog_(), nowMs);
  PropertiesService.getScriptProperties().setProperty('START_WATCH_PLAN', JSON.stringify(plan));
  return plan;
}

function installStartWatch() {
  var existing = ScriptApp.getProjectTriggers().filter(function (trigger) {
    return trigger.getHandlerFunction() === 'startWatchTick';
  });
  existing.forEach(function (trigger) { ScriptApp.deleteTrigger(trigger); });
  refreshStartWatchPlan_(Date.now());
  ScriptApp.newTrigger('startWatchTick').timeBased().everyMinutes(1).create();
  return { ok: true, minutes: 1, replaced: existing.length };
}

function removeStartWatch() {
  var existing = ScriptApp.getProjectTriggers().filter(function (trigger) {
    return trigger.getHandlerFunction() === 'startWatchTick';
  });
  existing.forEach(function (trigger) { ScriptApp.deleteTrigger(trigger); });
  return { ok: true, removed: existing.length };
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/apps-script-startwatch.test.mjs`

Expected: 3 PASS.

- [ ] **Step 5: Commit**

```bash
git add apps-script/StartWatch.gs test/apps-script-startwatch.test.mjs
git commit -m "feat: add adaptive start watch plan"
```

---

### Task 4: StartWatch tick, identification, and auto-claim

**Files:**
- Modify: `apps-script/StartWatch.gs`
- Modify: `test/apps-script-startwatch.test.mjs`

**Interfaces:**
- Consumes: `startWatchPlan_`, `startWatchDue_`, `chargerLiveStatus_`, `readLatestSnapshot_`, `readDriveImageBase64_`, `vlmIdentify_`, `policyAllowsRows_`, `readCarPhotos_`, `appendLog_`, `appendNotification_`
- Produces: `startWatchTick(event)` returning `{ ok, skipped?, claimed?, notification?, status? }`. The time-driven trigger calls it with an event object; any non-number argument uses `Date.now()`. Tests pass an explicit numeric now for determinism, and one test passes the trigger event object.

- [ ] **Step 1: Write failing tick tests**

Append to `test/apps-script-startwatch.test.mjs`:

```js
function tickEnv({ charging = true, vision = 'unknown', vlm = null } = {}) {
  let visionCalls = 0;
  let vlmCalls = 0;
  const env = createAppsScriptEnv({
    props: { SHEET_ID: 'fake-sheet', RELAY_HMAC_SECRET: 'secret', CLOUD_VISION_API_KEY: 'key', DEEPSEEK_API_KEY: 'key' },
    sheets: {
      Config: [
        ['key', 'value', 'updatedAt', 'notes'],
        ['vision.engine', 'plate+vlm', '', ''],
        ['vision.vlmModel', 'deepseek-flash', '', ''],
        ['vision.minConfidence', '0.8', '', ''],
      ],
      Cars: [['id', 'name', 'active', 'createdAt'], ['vigo', 'Vigo', 'TRUE', '']],
      CarPhotos: [['carId', 'fileId', 'lighting', 'active', 'createdAt', 'view'], ['vigo', 'ref-1', 'day', 'TRUE', '', 'side']],
      Snapshots: [['id', 'capturedAt', 'driveFileId'], ['snap-1', '2026-12-05T01:31:00.000Z', 'file-1']],
    },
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

test('startWatchTick creates one live claim and one start notification', () => {
  const { env } = tickEnv();
  const result = plain(env.call('startWatchTick', Date.parse('2026-12-05T01:31:30.000Z')));
  assert.equal(result.claimed, true);
  assert.equal(result.notification.type, 'start');
  const records = plain(env.call('readLog_'));
  assert.equal(records.length, 1);
  assert.equal(records[0].source, 'live');
  assert.equal(records[0].car, 'vigo');
  assert.equal(plain(env.call('readNotifications_')).length, 1);
});

test('startWatchTick accepts the time-driven trigger event object', () => {
  // Apps Script calls a time-driven handler with an event object, not a number.
  // The object must never reach `new Date(...)`; the numeric now path is used.
  const { env } = tickEnv();
  const result = plain(env.call('startWatchTick', { triggerUid: 't-1', authMode: 'FULL' }));
  assert.equal(result.ok, true);
  assert.equal(result.claimed, true);
  assert.equal(result.notification.type, 'start');
  const checkedAt = Date.parse(env.props.START_WATCH_LAST_CHECK_AT);
  assert.equal(Number.isNaN(checkedAt), false);
  assert.ok(Math.abs(Date.now() - checkedAt) < 60000);
});

test('startWatchTick retries the start row after a notification append failure', () => {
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
    () => env.call('startWatchTick', Date.parse('2026-12-05T01:31:30.000Z')),
    /Notifications sheet unavailable/,
  );
  // The live claim exists, but the episode stays retryable so the start row is
  // not lost; without clearing START_WATCH_ATTEMPTED the end gate would also
  // suppress the end row for this session.
  const claimed = plain(env.call('readLog_'));
  assert.equal(claimed.length, 1);
  assert.equal(env.props.START_WATCH_ATTEMPTED, undefined);
  assert.equal(plain(env.call('readNotifications_')).length, 0);

  const retry = plain(env.call('startWatchTick', Date.parse('2026-12-05T01:32:30.000Z')));
  assert.equal(retry.claimed, true);
  assert.equal(retry.claim.id, claimed[0].id);
  const notifications = plain(env.call('readNotifications_'));
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].eventKey, claimed[0].id + ':start');
});

test('startWatchTick is idempotent for the same charging episode', () => {
  const { env, calls } = tickEnv();
  env.call('startWatchTick', Date.parse('2026-12-05T01:31:30.000Z'));
  const second = plain(env.call('startWatchTick', Date.parse('2026-12-05T01:32:30.000Z')));
  assert.equal(second.skipped, 'attempted');
  assert.equal(plain(env.call('readLog_')).length, 1);
  assert.equal(plain(env.call('readNotifications_')).length, 1);
});

test('startWatchTick sends nothing when identification fails', () => {
  const { env } = tickEnv({ vlm: '{"carId":"unknown","confidence":0.2,"reason":"unclear"}' });
  const result = plain(env.call('startWatchTick', Date.parse('2026-12-05T01:31:30.000Z')));
  assert.equal(result.claimed, false);
  assert.equal(plain(env.call('readLog_')).length, 0);
  assert.equal(plain(env.call('readNotifications_')).length, 0);
});

test('startWatchTick does nothing when the charger is idle', () => {
  const { env } = tickEnv({ charging: false });
  const result = plain(env.call('startWatchTick', Date.parse('2026-12-05T01:31:30.000Z')));
  assert.equal(result.skipped, 'not_charging');
  assert.equal(plain(env.call('readLog_')).length, 0);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/apps-script-startwatch.test.mjs --test-name-pattern "startWatchTick"`

Expected: FAIL with `startWatchTick is not defined`.

- [ ] **Step 3: Implement the tick**

Add to `apps-script/StartWatch.gs`:

```js
function startWatchResetEpisode_() {
  var props = PropertiesService.getScriptProperties();
  props.deleteProperty('START_WATCH_EPISODE');
  props.deleteProperty('START_WATCH_ATTEMPTED');
}

function startWatchMatch_(image, plan) {
  var vlm = vlmIdentify_(image, plan.cars, plan.minConfidence, plan.vlmModel, plan.photos, plan.lighting);
  if (vlm.status !== 'matched' || !vlm.usedReferences) return vlm;
  if (!policyAllowsRows_(plan.feedback, plan.policy.minSamples, plan.policy.minPrecision, 'vlm', vlm.car, plan.lighting)) {
    return { engine: 'vlm', car: '', confidence: vlm.confidence, plate: '', status: 'unknown', reason: 'policy gate' };
  }
  return vlm;
}

function startWatchClaim_(match, snapshot, nowMs) {
  var car = findCar_(match.car);
  if (!car || !car.active) return null;
  var records = readLog_();
  for (var i = 0; i < records.length; i += 1) {
    var record = records[i];
    if (record.source === 'live' && record.car === car.id && record.kWh === null && !record.teslaKey) return record;
  }
  var nowIso = new Date(nowMs).toISOString();
  var claim = {
    id: 'live-' + nowMs + '-' + Math.floor(Math.random() * 100000),
    car: car.id,
    startAt: nowIso,
    date: hkDateString_(nowIso),
    time: hkTimeString_(nowIso),
    kWh: null,
    durationSec: null,
    teslaStartAt: null,
    teslaEndAt: null,
    peakKWh: null,
    offPeakKWh: null,
    teslaKey: null,
    source: 'live',
    evidenceUrl: snapshot.driveUrl || '',
  };
  appendLog_(claim);
  return claim;
}

function startWatchTick(event) {
  var now = typeof event === 'number' ? event : Date.now();
  var props = PropertiesService.getScriptProperties();
  var plan = null;
  try { plan = JSON.parse(props.getProperty('START_WATCH_PLAN') || 'null'); } catch (error) { plan = null; }
  if (!plan || !plan.updatedAt || now - Date.parse(plan.updatedAt) > 86400000) {
    plan = refreshStartWatchPlan_(now);
  }
  var lastCheck = Date.parse(props.getProperty('START_WATCH_LAST_CHECK_AT') || '');
  if (!startWatchDue_(plan, now, lastCheck)) return { ok: true, skipped: 'not_due' };
  props.setProperty('START_WATCH_LAST_CHECK_AT', new Date(now).toISOString());

  var status = chargerLiveStatus_();
  if (!status.available) return { ok: true, skipped: 'status_unavailable' };
  if (!status.charging) {
    startWatchResetEpisode_();
    return { ok: true, skipped: 'not_charging' };
  }
  var episode = props.getProperty('START_WATCH_EPISODE');
  if (!episode) {
    props.setProperty('START_WATCH_EPISODE', new Date(now).toISOString());
    props.deleteProperty('START_WATCH_ATTEMPTED');
  }
  if (props.getProperty('START_WATCH_ATTEMPTED') === 'true') return { ok: true, skipped: 'attempted' };

  var config = readConfigMap_().values;
  var engine = String(configRaw_(config, 'vision.engine', 'plate') || 'plate').toLowerCase();
  if (engine === 'off') {
    props.setProperty('START_WATCH_ATTEMPTED', 'true');
    return { ok: true, skipped: 'vision_off' };
  }
  var snapshot = readLatestSnapshot_();
  if (!snapshot) {
    props.setProperty('START_WATCH_ATTEMPTED', 'true');
    return { ok: true, skipped: 'no_snapshot' };
  }
  var image = readDriveImageBase64_(snapshot.driveFileId);
  var planForMatch = {
    cars: readCars_(),
    photos: readCarPhotos_(),
    feedback: readFeedback_(),
    lighting: lightingFor_(snapshot.capturedAt),
    minConfidence: configNumber_(config, 'vision.minConfidence', 0.8, 0.5, 0.99),
    vlmModel: String(configRaw_(config, 'vision.vlmModel', '') || ''),
    policy: {
      minSamples: configInt_(config, 'policy.minSamples', 5),
      minPrecision: configNumber_(config, 'policy.minPrecision', 0.9, 0.5, 0.99),
    },
  };
  var match = startWatchMatch_(image, planForMatch);
  props.setProperty('START_WATCH_ATTEMPTED', 'true');
  if (match.status !== 'matched' || !match.car) {
    return { ok: true, skipped: 'unknown', status: match.status };
  }
  var claim = withScriptLock_(function () {
    var created = startWatchClaim_(match, snapshot, now);
    if (!created) return null;
    var notification;
    try {
      notification = appendNotification_({
        eventKey: created.id + ':start',
        type: 'start',
        recordId: created.id,
        car: created.car,
        carName: (findCar_(created.car) || {}).name || created.car,
        startAt: created.startAt,
        status: 'pending',
      });
    } catch (error) {
      // The live claim is already written, so retry the start row on the next
      // tick instead of losing it (and with it the end row): clearing the
      // attempt lets the existing-claim path recreate it, and the eventKey
      // dedupe keeps a partially written row from duplicating.
      props.deleteProperty('START_WATCH_ATTEMPTED');
      throw error;
    }
    return { claim: created, notification: notification };
  });
  if (!claim) return { ok: true, skipped: 'existing_claim' };
  return { ok: true, claimed: true, claim: claim.claim, notification: claim.notification, status: match.status };
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/apps-script-startwatch.test.mjs --test-name-pattern "startWatchTick"`

Expected: 6 PASS (the event-object contract and the notification-append retry are part of this task).

- [ ] **Step 5: Commit**

```bash
git add apps-script/StartWatch.gs test/apps-script-startwatch.test.mjs
git commit -m "feat: auto-claim at charging start"
```

---

### Task 5: Enqueue end notification after sync completion

**Files:**
- Modify: `apps-script/StartWatch.gs`
- Modify: `apps-script/Tesla.gs`
- Modify: `test/apps-script-startwatch.test.mjs`

**Interfaces:**
- Produces: `notificationCost_(record, rates)`, `enqueueEndNotification_(record)`
- Consumes: existing `selectRateRow_`, `hkMonth_`, `findNotificationByEventKey_`

- [ ] **Step 1: Write failing end-notification tests**

Append to `test/apps-script-startwatch.test.mjs`:

```js
test('enqueueEndNotification_ writes an end row only when a start exists', () => {
  const env = createAppsScriptEnv({
    props: { SHEET_ID: 'fake-sheet' },
    sheets: {
      Rates: [
        ['month', 'basicOffPeak', 'basicPeak', 'fuelAdjustment', 'rebate', 'peakStart', 'peakEnd'],
        ['2026-12', 94.5, 137.5, 47.4, 0, '16:00', '23:00'],
      ],
      Notifications: [
        ['id', 'eventKey', 'type', 'recordId', 'car', 'carName', 'startAt', 'kWh', 'cost', 'status', 'attempts'],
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/apps-script-startwatch.test.mjs --test-name-pattern "enqueueEndNotification"`

Expected: FAIL with `enqueueEndNotification_ is not defined`.

- [ ] **Step 3: Implement end notifications and wire sync**

Add to `apps-script/StartWatch.gs`:

```js
function notificationCost_(record, rates) {
  if (!record || record.kWh === null || record.kWh === undefined) return null;
  var rate = selectRateRow_(hkMonth_(record.teslaStartAt || record.startAt), rates);
  if (!rate) return null;
  var offRate = Number(rate.basicOffPeak) + Number(rate.fuelAdjustment) - Number(rate.rebate);
  var peakRate = Number(rate.basicPeak) + Number(rate.fuelAdjustment) - Number(rate.rebate);
  return (Number(record.offPeakKWh || 0) * offRate + Number(record.peakKWh || 0) * peakRate) / 100;
}

function enqueueEndNotification_(record) {
  if (!record || !record.id || record.kWh === null || record.kWh === undefined) return null;
  if (!findNotificationByEventKey_(record.id + ':start')) return null;
  var existing = findNotificationByEventKey_(record.id + ':end');
  if (existing) return existing;
  var car = findCar_(record.car);
  return appendNotification_({
    eventKey: record.id + ':end',
    type: 'end',
    recordId: record.id,
    car: record.car,
    carName: (car && car.name) || record.car,
    startAt: record.teslaStartAt || record.startAt,
    kWh: record.kWh,
    cost: notificationCost_(record, readRates_()),
    status: 'pending',
  });
}
```

In `apps-script/Tesla.gs`, inside the successful `liveFilled` branch, after `updateLog_` returns:

```js
if (liveFilled) {
  enqueueEndNotification_(liveFilled);
  knownKeys[session.teslaKey] = true;
  // existing liveRows/records splice and matched += 1 code stays unchanged
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/apps-script-startwatch.test.mjs --test-name-pattern "enqueueEndNotification"`

Expected: 2 PASS.

- [ ] **Step 5: Commit**

```bash
git add apps-script/StartWatch.gs apps-script/Tesla.gs test/apps-script-startwatch.test.mjs
git commit -m "feat: enqueue end notifications after sync"
```

---

### Task 6: Remove manual start backend API

**Files:**
- Modify: `apps-script/Code.gs`
- Modify: `api.js`
- Modify: `test/apps-script-api.test.mjs`
- Modify: `test/api.test.mjs`

**Interfaces:**
- Removes: `append` action, `appendAction_`, `PENDING_DUPLICATE_WINDOW_MS_`, `PENDING_START_LOOKBACK_MS_`, `PENDING_START_FUTURE_MS_`, `postRecord`
- Keeps: historical `source=manual` reads, `delete` for legacy pending, `liveClaim`

- [ ] **Step 1: Replace append tests with rejection tests**

In `test/apps-script-api.test.mjs`, replace the append tests with:

```js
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
```

Delete the `postRecord` test from `test/api.test.mjs`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/apps-script-api.test.mjs --test-name-pattern "removed manual append"`

Expected: FAIL because `append` still succeeds.

- [ ] **Step 3: Remove backend append path and client helper**

In `apps-script/Code.gs`:

- Delete the `if (action === 'append') result = appendAction_(data);` route.
- Delete the entire `appendAction_` function.
- Delete `PENDING_DUPLICATE_WINDOW_MS_`, `PENDING_START_LOOKBACK_MS_`, and `PENDING_START_FUTURE_MS_` constants.
- Keep `isPendingManual_`, `pendingMaxAgeMs_`, and `prunePendingStarts_` for live-claim expiry and legacy pending cleanup.

In `api.js`, delete `postRecord` and its export, then remove the now-unused `formatHkDate` and `formatHkTime` imports from the top of the file:

```js
export async function postRecord(apiUrl, record, car, fetchImpl = fetch) {
  return apiPost(apiUrl, {
    id: record.id,
    car,
    startAt: record.startAt,
    date: formatHkDate(record.startAt),
    time: formatHkTime(record.startAt),
  }, fetchImpl);
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run:

```bash
node --test test/apps-script-api.test.mjs --test-name-pattern "removed manual append"
node --test test/api.test.mjs
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps-script/Code.gs api.js test/apps-script-api.test.mjs test/api.test.mjs
git commit -m "refactor: remove manual start API"
```

---

### Task 7: Remove family start UI, local queue, and QR auto-start

**Files:**
- Modify: `index.html`
- Modify: `app.js`
- Modify: `family.js`
- Modify: `owner.js`
- Modify: `logic.js`
- Modify: `test/integration-ui.test.mjs`
- Modify: `test/logic.test.mjs`

**Interfaces:**
- Produces: `familyPageUrl(href, carId)` replacing `familyStartUrl`
- Removes: `startBtn`, `familyStartCancel`, `state.starting`, `state.pending`, `onStart`, `retryPending`, `migrateLegacyPending`, `isRecentDuplicate`, `dropSyncedPending`
- Keeps: `familyStartHint` / `familyStartHintText` for live-claim status

- [ ] **Step 1: Write failing UI tests**

Update `test/integration-ui.test.mjs`:

- Delete the tests named `family UI: start=1 records a start and clears the query parameter`, `family UI: QR start is refused while the charger is charging`, and `family UI: start=1 does not duplicate an existing pending start`.
- Add:

```js
test('family UI: manual start button is absent', { timeout: 20000 }, async () => {
  const harness = await createHarness();
  const ui = await loadUi({ apiUrl: harness.apiUrl, query: '?car=model3' });
  try {
    await waitFor(() => ui.document.getElementById('familyStatus').textContent === '已連接', 12000);
    assert.equal(ui.document.getElementById('startBtn'), null);
    assert.equal(ui.document.getElementById('familyStartCancel'), null);
  } finally {
    ui.close();
    await harness.close();
  }
});
```

Update the QR test around `owner UI: dedupe rates...` to assert the QR contains a plain car URL. Replace the `familyStartUrl` expectation with:

```js
assert.match(qrSvg, /car=model3/);
assert.doesNotMatch(qrSvg, /start=1/);
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/integration-ui.test.mjs --test-name-pattern "manual start button is absent|QR"`

Expected: FAIL because the button and `start=1` URL still exist.

- [ ] **Step 3: Remove manual start UI and queue**

In `index.html`, remove:

```html
<button id="startBtn" class="primary" type="button">⚡ 開始充電</button>
```

and the `familyStartCancel` button. Keep the `familyStartHint` container and `familyStartHintText`; change the hint copy only where it refers to a manual start.

In `app.js`, remove:

```js
const autoStart = params.has('start');
```

Pass only `{ apiUrl, carId: car.id }` to `initFamily`.

In `family.js`:

- Remove `startBtn`, `startCancel`, `starting`, and local pending state/queue code.
- Remove `onStart`, `retryPending`, `migrateLegacyPending`, `pendingStartRecord` manual branch, and `updateStartButton`.
- Replace `mergeRecords(state.server, state.pending)` with `state.server`.
- Remove `postRecord` import.
- Remove the query-parameter `start` cleanup block.
- Keep `maybeClaimLive`, `state.claimAttempted`, `state.claimError`, and render the live claim/error through `familyStartHintText`.
- Rename `updateStartButton` to `renderLiveClaimStatus` and make it only render status/hint; do not touch a start button.

In `logic.js`, replace `familyStartUrl` with:

```js
export function familyPageUrl(href, carId) {
  const url = new URL(href);
  url.search = '';
  url.searchParams.set('car', carId);
  url.hash = '';
  return url.toString();
}
```

Remove `migrateLegacyPending`, `isRecentDuplicate`, `dropSyncedPending`, and the `pending` storage key if no longer referenced.

In `owner.js`, replace `familyStartUrl` with `familyPageUrl` for the QR payload. Keep the QR UI.

Update `test/logic.test.mjs` to replace the `familyStartUrl` expectation with:

```js
test('familyPageUrl builds a plain car URL', () => {
  assert.equal(
    familyPageUrl('https://example.test/ev-charge-log/?owner=1', 'model3'),
    'https://example.test/ev-charge-log/?car=model3',
  );
});
```

- [ ] **Step 4: Run tests to verify they pass**

Run:

```bash
node --test test/integration-ui.test.mjs
node --test test/logic.test.mjs
```

Expected: PASS, including the existing live-claim test and claim/delete tests.

- [ ] **Step 5: Commit**

```bash
git add index.html app.js family.js owner.js logic.js test/integration-ui.test.mjs test/logic.test.mjs
git commit -m "refactor: remove manual start UI and QR auto-start"
```

---

### Task 8: Phase 1 documentation and deployment verification

**Files:**
- Modify: `README.md`
- Modify: `AGENTS.md`
- Modify: `docs/superpowers/specs/2026-12-05-whatsapp-charging-notifications-design.md` only if verification exposes a mismatch

**Interfaces:**
- Adds: `installStartWatch()`, `removeStartWatch()`, `START_WATCH_PLAN`, `startWatchTick`
- Documents: no manual start; startWatch auto-claim; signed outbox; P1/P2 gate

- [ ] **Step 1: Update README and AGENTS**

In `README.md`:

- Remove manual-start feature copy, QR auto-start copy, and `append` API documentation.
- Add `Notifications` to the tabs list and document its role.
- Add `startWatchTick`, `installStartWatch`, `removeStartWatch`, `START_WATCH_PLAN`, `outbox`, and `ackNotification`.
- State that auto-claim is evidence-backed and failure is silent.
- State that `waBot.enabled` is P2 and has no effect in P1.

In `AGENTS.md`:

- Add `startWatchTick`, `START_WATCH_PLAN`, and `outbox` to the verification/high-risk sections.
- Require Phase 1 live verification before P2.
- Add the WhatsApp isolation rules: one group JID, no inbound handlers, no history sync, no other JIDs, no chat content in logs.

- [ ] **Step 2: Run full local tests**

Run:

```bash
npm test
npm run test:relay
```

Expected: all PASS.

- [ ] **Step 3: Deploy Phase 1 (requires approval)**

Use the deployment procedure in `AGENTS.md`:

- Verify live Apps Script file list includes `StartWatch.gs`, `Vision.gs`, `Rates.gs`, `Code.gs`, `Logic.gs`, `SheetRepo.gs`, `Tesla.gs`.
- Deploy a new version on the active deployment; keep the URL.
- Run `installStartWatch()` from the editor.
- Confirm `START_WATCH_PLAN` exists and has `highHours`, `highMinutes`, `lowMinutes`.
- Deploy the frontend.

- [ ] **Step 4: Live Phase 1 verification**

Verify:

- Family page has no start button.
- QR encodes only `?car=<id>`.
- While charging, `startWatchTick` creates one live claim and one `start` Notifications row.
- A second tick in the same episode creates no duplicate.
- `outbox` with a valid signature returns the pending row; invalid signature is rejected.
- Completing and syncing the session creates one `end` row with kWh/cost.
- A failed identification creates no claim and no notification.
- Freeze the plan and do not start Phase 2 until the user accepts the results.

- [ ] **Step 5: Commit documentation**

```bash
git add README.md AGENTS.md
git commit -m "docs: document phase 1 auto-claim and outbox"
```

---

## Phase 2 — WhatsApp Integration

> Do not start Phase 2 until the user explicitly accepts the Phase 1 verification.

### File Structure

| File | Responsibility |
| --- | --- |
| `tools/wa-bot/package.json` | Pi-only Baileys dependencies and test script |
| `tools/wa-bot/.env.example` | Required env names, no real values |
| `tools/wa-bot/src/config.mjs` | Env parsing and one-group JID validation |
| `tools/wa-bot/src/messages.mjs` | Exact start/end message formatting |
| `tools/wa-bot/src/outbox-client.mjs` | HMAC-signed `outbox`/`ackNotification` calls |
| `tools/wa-bot/src/sender.mjs` | Single `sendToConfiguredGroup()` wrapper |
| `tools/wa-bot/src/poller.mjs` | Poll, send, ack, retry, enabled gate |
| `tools/wa-bot/src/index.mjs` | Baileys socket, QR pairing, lifecycle |
| `tools/wa-bot/test/*.test.mjs` | Config, messages, sender isolation, poller, source isolation |
| `tools/wa-bot/ev-wa-bot.service` | systemd unit |
| `tools/wa-bot/README.md` | Pi install, pairing, test-group, kill switch |

---

### Task 9: Add Pi bot config, message formatting, and send-only wrapper

**Files:**
- Create: `tools/wa-bot/package.json`
- Create: `tools/wa-bot/src/config.mjs`
- Create: `tools/wa-bot/src/messages.mjs`
- Create: `tools/wa-bot/src/sender.mjs`
- Create: `tools/wa-bot/test/config.test.mjs`
- Create: `tools/wa-bot/test/messages.test.mjs`
- Create: `tools/wa-bot/test/sender.test.mjs`

**Interfaces:**
- `readConfig(env)` returns `{ apiUrl, relaySecret, groupJid }`
- `formatStart(notification)` and `formatEnd(notification)` return strings
- `sendToConfiguredGroup(sock, groupJid, text)` throws on any other JID

- [ ] **Step 1: Create package and failing tests**

Run:

```bash
mkdir -p tools/wa-bot/src tools/wa-bot/test
cd tools/wa-bot
npm init -y
npm install @whiskeysockets/baileys@7 pino qrcode-terminal
```

Update `tools/wa-bot/package.json` scripts:

```json
{
  "type": "module",
  "engines": { "node": ">=20" },
  "scripts": {
    "test": "node --test test/*.test.mjs",
    "start": "node src/index.mjs"
  }
}
```

Create `tools/wa-bot/test/config.test.mjs`:

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { readConfig } from '../src/config.mjs';

const valid = {
  WA_API_URL: 'https://example.test/exec',
  RELAY_HMAC_SECRET: 'secret',
  WA_GROUP_JID: '120363000000000000@g.us',
};

test('readConfig accepts one group JID', () => {
  assert.deepEqual(readConfig(valid), {
    apiUrl: 'https://example.test/exec',
    relaySecret: 'secret',
    groupJid: '120363000000000000@g.us',
  });
});

test('readConfig rejects non-group JIDs', () => {
  assert.throws(() => readConfig({ ...valid, WA_GROUP_JID: '85291234567@s.whatsapp.net' }), /@g\.us/);
});
```

Create `tools/wa-bot/test/messages.test.mjs`:

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatStart, formatEnd } from '../src/messages.mjs';

test('formatStart uses HKT 24-hour time', () => {
  assert.equal(formatStart({ carName: 'Vigo', startAt: '2026-12-05T02:31:39.555Z' }), '🚗 Vigo 開始充電（10:31）');
  assert.equal(formatStart({ carName: 'Vigo', startAt: '2026-12-05T14:31:39.555Z' }), '🚗 Vigo 開始充電（22:31）');
});

test('formatEnd uses one decimal kWh, two decimal cost, and HKT end time', () => {
  assert.equal(formatEnd({ carName: 'Vigo', endAt: '2026-12-05T07:59:00.000Z', kWh: 25.288, cost: 35.875 }), '✅ Vigo 完成（15:59）：25.3 kWh，HK$35.88');
  assert.equal(formatEnd({ carName: 'Vigo', kWh: 25.288, cost: 35.875 }), '✅ Vigo 完成：25.3 kWh，HK$35.88');
});
```

Create `tools/wa-bot/test/sender.test.mjs`:

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { sendToConfiguredGroup } from '../src/sender.mjs';

test('sendToConfiguredGroup sends only to the configured group', async () => {
  const sent = [];
  const sock = { sendMessage: async (jid, payload) => { sent.push({ jid, payload }); } };
  await sendToConfiguredGroup(sock, '120363000000000000@g.us', 'hello');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].jid, '120363000000000000@g.us');
});

test('sendToConfiguredGroup rejects any other JID', async () => {
  const sock = { sendMessage: async () => { throw new Error('must not send'); } };
  await assert.rejects(
    () => sendToConfiguredGroup(sock, '120363000000000000@g.us', 'hello', '85291234567@s.whatsapp.net'),
    /group/i,
  );
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd tools/wa-bot && npm test`

Expected: FAIL with missing modules.

- [ ] **Step 3: Implement config, messages, and sender**

Create `tools/wa-bot/src/config.mjs`:

```js
export function readConfig(env = process.env) {
  const apiUrl = String(env.WA_API_URL || '').trim();
  const relaySecret = String(env.RELAY_HMAC_SECRET || '').trim();
  const groupJid = String(env.WA_GROUP_JID || '').trim();
  if (!apiUrl) throw new Error('Missing WA_API_URL');
  if (!relaySecret) throw new Error('Missing RELAY_HMAC_SECRET');
  if (!groupJid.endsWith('@g.us')) throw new Error('WA_GROUP_JID must be a group JID ending in @g.us');
  return { apiUrl, relaySecret, groupJid };
}
```

Create `tools/wa-bot/src/messages.mjs`:

```js
function hkTime(iso) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Hong_Kong',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(iso));
}

export function formatStart(notification) {
  return `🚗 ${notification.carName} 開始充電（${hkTime(notification.startAt)}）`;
}

export function formatEnd(notification) {
  const kwh = Number(notification.kWh).toFixed(1);
  const cost = Number(notification.cost || 0).toFixed(2);
  const time = notification.endAt ? `（${hkTime(notification.endAt)}）` : '';
  return `✅ ${notification.carName} 完成${time}：${kwh} kWh，HK$${cost}`;
}
```

Create `tools/wa-bot/src/sender.mjs`:

```js
export async function sendToConfiguredGroup(sock, groupJid, text, targetJid = groupJid) {
  if (targetJid !== groupJid || !String(groupJid).endsWith('@g.us')) {
    throw new Error('Refusing to send outside the configured group');
  }
  return sock.sendMessage(groupJid, { text });
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd tools/wa-bot && npm test`

Expected: 5 PASS.

- [ ] **Step 5: Commit**

```bash
git add tools/wa-bot/package.json tools/wa-bot/package-lock.json tools/wa-bot/src/config.mjs tools/wa-bot/src/messages.mjs tools/wa-bot/src/sender.mjs tools/wa-bot/test/config.test.mjs tools/wa-bot/test/messages.test.mjs tools/wa-bot/test/sender.test.mjs
git commit -m "feat: add WhatsApp sender primitives"
```

---

### Task 10: Add signed outbox client and poller

**Files:**
- Create: `tools/wa-bot/src/outbox-client.mjs`
- Create: `tools/wa-bot/src/poller.mjs`
- Create: `tools/wa-bot/test/outbox-client.test.mjs`
- Create: `tools/wa-bot/test/poller.test.mjs`

**Interfaces:**
- `createOutboxClient({ apiUrl, secret, now })` returns `{ fetchPending, ack }`
- `createPoller({ client, sock, groupJid, intervalMs, formatStart, formatEnd, sleep })` returns `{ pollOnce, start, stop }`

- [ ] **Step 1: Write failing client and poller tests**

Create `tools/wa-bot/test/outbox-client.test.mjs`:

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createOutboxClient } from '../src/outbox-client.mjs';

test('fetchPending signs the canonical outbox payload', async () => {
  const calls = [];
  const client = createOutboxClient({
    apiUrl: 'https://example.test/exec',
    secret: 'secret',
    now: () => '2026-12-05T02:40:00.000Z',
    fetchImpl: async (url, init) => {
      calls.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ ok: true, enabled: true, notifications: [] }) };
    },
  });
  await client.fetchPending();
  const expected = crypto.createHmac('sha256', 'secret').update('outbox\n2026-12-05T02:40:00.000Z').digest('hex');
  assert.equal(calls[0].action, 'outbox');
  assert.equal(calls[0].signature, expected);
});

test('ack signs id, status, time, and error', async () => {
  const calls = [];
  const client = createOutboxClient({
    apiUrl: 'https://example.test/exec',
    secret: 'secret',
    now: () => '2026-12-05T02:40:00.000Z',
    fetchImpl: async (url, init) => {
      calls.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ ok: true, notification: { id: 'n-1', status: 'sent' } }) };
    },
  });
  await client.ack({ id: 'n-1', status: 'sent', error: '' });
  const expected = crypto.createHmac('sha256', 'secret').update('ackNotification\nn-1\nsent\n2026-12-05T02:40:00.000Z\n').digest('hex');
  assert.equal(calls[0].signature, expected);
});
```

Create `tools/wa-bot/test/poller.test.mjs`:

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPoller } from '../src/poller.mjs';

test('poller sends a pending event and acks it', async () => {
  const events = [{ id: 'n-1', type: 'start', carName: 'Vigo', startAt: '2026-12-05T02:31:39.555Z', status: 'pending' }];
  const acks = [];
  const sent = [];
  const client = {
    fetchPending: async () => ({ enabled: true, notifications: events }),
    ack: async (row) => { acks.push(row); },
  };
  const sock = { sendMessage: async (jid, payload) => { sent.push({ jid, text: payload.text }); } };
  const poller = createPoller({ client, sock, groupJid: '120363000000000000@g.us', formatStart: () => 'start', formatEnd: () => 'end' });
  await poller.pollOnce();
  assert.deepEqual(sent, [{ jid: '120363000000000000@g.us', text: 'start' }]);
  assert.deepEqual(acks, [{ id: 'n-1', status: 'sent', error: '' }]);
});

test('poller does nothing when waBot is disabled', async () => {
  const sent = [];
  const client = { fetchPending: async () => ({ enabled: false, notifications: [] }), ack: async () => {} };
  const sock = { sendMessage: async () => { sent.push('bad'); } };
  const poller = createPoller({ client, sock, groupJid: '120363000000000000@g.us' });
  await poller.pollOnce();
  assert.deepEqual(sent, []);
});

test('poller backs off after a failed send', async () => {
  let clock = 0;
  let attempts = 0;
  const acks = [];
  const event = { id: 'n-1', type: 'start', carName: 'Vigo', startAt: '2026-12-05T02:31:39.555Z', status: 'pending', attempts: 0 };
  const client = {
    fetchPending: async () => ({ enabled: true, notifications: [event] }),
    ack: async (row) => { acks.push(row); },
  };
  const sock = { sendMessage: async () => { attempts += 1; throw new Error('network'); } };
  const poller = createPoller({ client, sock, groupJid: '120363000000000000@g.us', now: () => clock, formatStart: () => 'start' });
  await poller.pollOnce();
  assert.equal(attempts, 1);
  await poller.pollOnce();
  assert.equal(attempts, 1);
  clock += 31000;
  await poller.pollOnce();
  assert.equal(attempts, 2);
  assert.deepEqual(acks, [
    { id: 'n-1', status: 'failed', error: 'network' },
    { id: 'n-1', status: 'failed', error: 'network' },
  ]);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd tools/wa-bot && npm test -- --test-name-pattern "outbox|poller"`

Expected: FAIL with missing modules.

- [ ] **Step 3: Implement client and poller**

Create `tools/wa-bot/src/outbox-client.mjs`:

```js
import crypto from 'node:crypto';

function hmac(secret, text) {
  return crypto.createHmac('sha256', secret).update(text).digest('hex');
}

export function createOutboxClient({
  apiUrl,
  secret,
  now = () => new Date().toISOString(),
  fetchImpl = fetch,
}) {
  async function post(body) {
    const response = await fetchImpl(apiUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
    });
    const payload = await response.json();
    if (!payload || payload.ok !== true) throw new Error((payload && payload.error) || 'Outbox API error');
    return payload;
  }

  return {
    async fetchPending() {
      const at = now();
      const payload = await post({ action: 'outbox', at, signature: hmac(secret, `outbox\n${at}`) });
      return { enabled: payload.enabled === true, notifications: payload.notifications || [] };
    },
    async ack({ id, status, error = '' }) {
      const at = now();
      const text = `ackNotification\n${id}\n${status}\n${at}\n${error}`;
      return post({ action: 'ackNotification', id, status, at, error, signature: hmac(secret, text) });
    },
  };
}
```

Create `tools/wa-bot/src/poller.mjs`:

```js
import { sendToConfiguredGroup } from './sender.mjs';
import { formatStart as defaultFormatStart, formatEnd as defaultFormatEnd } from './messages.mjs';

export function createPoller({
  client,
  sock,
  groupJid,
  intervalMs = 45000,
  formatStart = defaultFormatStart,
  formatEnd = defaultFormatEnd,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
}) {
  let stopped = false;
  const retryAfter = new Map();

  async function pollOnce() {
    const outbox = await client.fetchPending();
    if (!outbox.enabled) return { sent: 0, disabled: true };
    let sent = 0;
    for (const notification of outbox.notifications) {
      if ((retryAfter.get(notification.id) || 0) > now()) continue;
      try {
        const text = notification.type === 'start' ? formatStart(notification) : formatEnd(notification);
        await sendToConfiguredGroup(sock, groupJid, text);
        await client.ack({ id: notification.id, status: 'sent', error: '' });
        retryAfter.delete(notification.id);
        sent += 1;
      } catch (error) {
        const message = String(error.message || error).slice(0, 200);
        await client.ack({ id: notification.id, status: 'failed', error: message });
        const attempts = Number(notification.attempts || 0) + 1;
        retryAfter.set(notification.id, now() + Math.min(300000, 15000 * (2 ** attempts)));
      }
    }
    return { sent, disabled: false };
  }

  async function start() {
    while (!stopped) {
      try { await pollOnce(); } catch (error) { console.error('outbox poll failed', error.message); }
      await sleep(intervalMs);
    }
  }

  return { pollOnce, start, stop() { stopped = true; } };
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd tools/wa-bot && npm test`

Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add tools/wa-bot/src/outbox-client.mjs tools/wa-bot/src/poller.mjs tools/wa-bot/test/outbox-client.test.mjs tools/wa-bot/test/poller.test.mjs
git commit -m "feat: add signed outbox poller"
```

---

### Task 11: Add Baileys connection, isolation checks, and systemd unit

**Files:**
- Create: `tools/wa-bot/src/index.mjs`
- Create: `tools/wa-bot/test/source-isolation.test.mjs`
- Create: `tools/wa-bot/ev-wa-bot.service`
- Create: `tools/wa-bot/README.md`
- Modify: `tools/wa-bot/.env.example`

**Interfaces:**
- `index.mjs` reads config, opens Baileys with history sync disabled, starts poller, and never registers inbound handlers
- Source isolation test scans `index.mjs`, `poller.mjs`, and `sender.mjs`

- [ ] **Step 1: Write failing source-isolation test**

Create `tools/wa-bot/test/source-isolation.test.mjs`:

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const index = readFileSync(new URL('../src/index.mjs', import.meta.url), 'utf8');
const poller = readFileSync(new URL('../src/poller.mjs', import.meta.url), 'utf8');
const sender = readFileSync(new URL('../src/sender.mjs', import.meta.url), 'utf8');

test('Baileys disables history sync and online presence', () => {
  assert.match(index, /syncFullHistory:\s*false/);
  assert.match(index, /shouldSyncHistoryMessage:\s*\(\)\s*=>\s*false/);
  assert.match(index, /markOnlineOnConnect:\s*false/);
});

test('no inbound message handler is registered', () => {
  assert.doesNotMatch(index, /messages\.upsert/);
  assert.doesNotMatch(index, /messages\.update/);
});

test('no non-send WhatsApp operations are used', () => {
  for (const name of [
    'sendPresenceUpdate', 'readMessages', 'groupMetadata', 'profilePictureUrl',
    'fetchStatus', 'updateProfileStatus', 'sendReceipt', 'groupParticipantsUpdate',
  ]) {
    assert.doesNotMatch(index, new RegExp(name));
  }
});

test('the only sendMessage call site is the configured-group wrapper', () => {
  assert.equal((index.match(/sendMessage\(/g) || []).length, 0);
  assert.equal((poller.match(/sendMessage\(/g) || []).length, 0);
  assert.equal((sender.match(/sendMessage\(/g) || []).length, 1);
});

test('history and presence are never enabled', () => {
  assert.doesNotMatch(index, /syncFullHistory:\s*true/);
  assert.doesNotMatch(index, /markOnlineOnConnect:\s*true/);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd tools/wa-bot && npm test -- --test-name-pattern "Baileys|inbound|sendMessage|history"`

Expected: FAIL because `src/index.mjs` does not exist.

- [ ] **Step 3: Implement the send-only socket**

Create `tools/wa-bot/src/index.mjs`:

```js
import makeWASocket, { useMultiFileAuthState } from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { readConfig } from './config.mjs';
import { createOutboxClient } from './outbox-client.mjs';
import { createPoller } from './poller.mjs';

const config = readConfig();
const client = createOutboxClient({ apiUrl: config.apiUrl, secret: config.relaySecret });
const logger = pino({ level: 'warn' });

async function main() {
  const { state, saveCreds } = await useMultiFileAuthState('/var/lib/ev-wa-bot/auth');
  const sock = makeWASocket({
    auth: state,
    logger,
    printQRInTerminal: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: false,
  });
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', (update) => {
    if (update.qr) qrcode.generate(update.qr, { small: true });
    if (update.connection === 'close') process.exit(1);
  });
  const poller = createPoller({ client, sock, groupJid: config.groupJid });
  await poller.start();
}

main().catch((error) => {
  console.error('ev-wa-bot failed', error.message);
  process.exit(1);
});
```

Create `tools/wa-bot/.env.example`:

```env
WA_API_URL=https://script.google.com/macros/s/REPLACE/exec
RELAY_HMAC_SECRET=REPLACE
WA_GROUP_JID=REPLACE@g.us
```

Create `tools/wa-bot/ev-wa-bot.service`:

```ini
[Unit]
Description=EV Charge Log WhatsApp group sender
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=evwabot
WorkingDirectory=/opt/ev-wa-bot
EnvironmentFile=/etc/ev-wa-bot.env
ExecStart=/usr/bin/node /opt/ev-wa-bot/src/index.mjs
Restart=on-failure
RestartSec=10
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=/var/lib/ev-wa-bot

[Install]
WantedBy=multi-user.target
```

Create `tools/wa-bot/README.md` with the exact Pi install steps:

```markdown
# EV Charge Log WhatsApp Sender

This service sends notifications from the `Notifications` outbox to exactly one
WhatsApp group. It does not read chats, register inbound handlers, sync history,
or send to any other JID.

## Install

1. `sudo useradd --system --home /var/lib/ev-wa-bot --shell /usr/sbin/nologin evwabot`
2. `sudo install -d -o evwabot -g evwabot /var/lib/ev-wa-bot/auth`
3. `sudo install -d /opt/ev-wa-bot`
4. Copy `package.json`, `package-lock.json`, `src/`, and `node_modules/` from `tools/wa-bot/` to `/opt/ev-wa-bot/`.
5. `sudo install -m 600 /dev/null /etc/ev-wa-bot.env`
6. Fill `WA_API_URL`, `RELAY_HMAC_SECRET`, and `WA_GROUP_JID` in `/etc/ev-wa-bot.env`.
7. `sudo install -m 644 ev-wa-bot.service /etc/systemd/system/ev-wa-bot.service`
8. `sudo systemctl daemon-reload && sudo systemctl enable --now ev-wa-bot`
9. Watch `journalctl -u ev-wa-bot -f` for the pairing QR.
10. Scan the QR with the main WhatsApp account.
11. Add the account to the temporary test group.
12. Set `WA_GROUP_JID` to that group's JID and restart the service.

## Safety

- `WA_GROUP_JID` must end in `@g.us`.
- The service has no inbound handler and disables history sync.
- Logs must not contain message bodies or other JIDs.
- Stop delivery with `sudo systemctl stop ev-wa-bot` or `waBot.enabled=false`.
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd tools/wa-bot && npm test`

Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add tools/wa-bot/src/index.mjs tools/wa-bot/test/source-isolation.test.mjs tools/wa-bot/ev-wa-bot.service tools/wa-bot/README.md tools/wa-bot/.env.example
git commit -m "feat: add send-only Baileys service"
```

---

### Task 12: Phase 2 temporary-group verification

**Files:**
- No code changes unless verification exposes a mismatch.

- [ ] **Step 1: Verify Phase 1 acceptance**

Confirm the user has accepted Phase 1 live results: one auto-claim, one start outbox row, one end outbox row, no duplicate, no manual start UI.

- [ ] **Step 2: Prepare a temporary test group**

Create a WhatsApp group containing only the owner and the bot account. Set `WA_GROUP_JID` to that group. Do not use the real family group for the first run.

- [ ] **Step 3: Dry-run isolation**

With `waBot.enabled=false`, pair the bot and confirm no message is sent.

Set `waBot.enabled=true` for one dry-run row and verify:

- The message appears only in the temporary test group.
- No other group or 1:1 chat receives anything.
- Logs contain only notification id/status/error class.
- `ackNotification` marks the row sent.
- Invalid `WA_GROUP_JID` prevents startup.
- `systemctl stop ev-wa-bot` stops delivery.
- `waBot.enabled=false` stops delivery.

- [ ] **Step 4: Live charge test**

Run one real charging session:

- Verify one start message in the test group.
- Verify one end message with kWh/cost.
- Verify no duplicate messages after a bot restart.
- Verify a second group JID is rejected by the sender wrapper.

- [ ] **Step 5: Record results and stop**

Record the actual results and the observed Pi CPU/RSS. Do not switch to the real family group until the user explicitly approves the temporary-group results.

- [ ] **Step 6: Commit any verification-only documentation**

```bash
git add tools/wa-bot/README.md
git commit -m "docs: record WhatsApp sender verification"
```

---

## Self-Review

### Spec coverage

- Goal and non-goals: Tasks 4, 5, 7, 9, 10, 11.
- Adaptive polling and cost: Task 3.
- Auto-claim and silent failure: Task 4.
- Notifications outbox and signed Pi access: Tasks 1, 2, 5.
- Pi sender and one-group isolation: Tasks 9, 10, 11, 12.
- Manual start removal: Tasks 6 and 7.
- Phase gate: Tasks 8 and 12.
- Tests and live verification: Tasks 1–12.

### Placeholder scan

No TBD/TODO placeholders remain. The plan contains exact paths, signatures, commands, and test assertions.

### Type consistency

- Event fields match between `SheetRepo.gs`, `StartWatch.gs`, `poller.mjs`, and `messages.mjs`.
- `startWatchTick(event)` is called by the trigger with an event object (it falls back to `Date.now()` for any non-number argument); tests pass either an explicit numeric now or the event object.
- `startWatchPlan_` returns the same `highHours`, `highMinutes`, and `lowMinutes` fields used by `startWatchDue_`.
- `outbox`/`ackNotification` canonical strings match between `StartWatch.gs` and `outbox-client.mjs`.
- `sendToConfiguredGroup()` is the only sender call site.
